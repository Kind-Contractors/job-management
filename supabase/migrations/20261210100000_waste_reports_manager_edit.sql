-- Waste reports: the manager may EDIT a submitted report (written 2026-12-09; APPLIED TO DEV ONLY on 2026-12-09, not to production).
-- Requires 20261103100000_waste_reports, 20261103100100, 20261103100200 and 20261103110000_waste_reports_manager.
--
-- WHAT CHANGES. Until now a submitted waste report was never changed. From this migration an ACTIVE MANAGER (Users page:
-- "Administrator") may, through ONE checked database function, manager_waste_update_report():
--   * change the address, the work start / end dates (future dates allowed) and the description;
--   * hide / restore any photo or video, move it between Before and After, and reorder it - nothing is ever deleted;
--   * add new PHOTOS (never videos) uploaded to a separate office folder of the bucket and checked by the server
--     (Edge Function manager-waste-photo-check) exactly like the reporter's photos.
-- Every save is one transaction, refused if the report changed since it was opened (version), refused while the report is archived,
-- and recorded as one "edited" event with the before/after values, the media changes and the added photos.
--
-- WHAT DOES NOT CHANGE. The reporter's submission (waste_submit_report), his storage policies, the waste-media-check function and
-- every media validation rule stay exactly as they are. The reporter, submitted time and sent/archived states are never edited here
-- (sent keeps its own Mark as sent / Unmark). Video links are never revoked: resolve_waste_video_link() is untouched, so a link to a
-- video that is later hidden keeps working - PDFs a client already has stay valid. Technicians and waste reporters gain nothing.
--
-- OFFICE-ONLY. The waste reporter's own read policy on media is narrowed to the files HE submitted, so photos the office adds never
-- appear in his app; he has no access to the events table, so the edit history is never shown to him. (He continues to read his
-- reports' current address, dates and description, as before.)
--
-- Additive except: the events type CHECK is widened, the reporter's media read policy is narrowed (tightened, not loosened), and
-- manager_waste_video_link_plan() leaves hidden videos out (no new links are made for them; existing links are untouched).
-- Rollback: supabase/rollbacks/20261210100000_waste_reports_manager_edit_rollback.sql (refuses once edits exist). After the feature
-- is in use, switch it off instead (nothing lost): ..._manager_edit_disable.sql / ..._manager_edit_enable.sql. Office photos left
-- behind by an unfinished edit: ..._waste_office_photos_abandoned_preview.sql (read-only; removal via the Storage API).
-- Compared read-only against DEV (oewjoxttcxrgwhqcstqc) on 2026-12-09: every table, constraint, policy and function this relies on or
-- replaces matches the repo's waste migrations (manager_waste_video_link_plan's live body is the one restored by the rollback).

-- 1. Columns ----------------------------------------------------------------------------------------------------------------------
-- The edit version: every save must name the version it started from (optimistic concurrency). The reporter's submission inserts 1.
alter table public.waste_reports add column version integer not null default 1;
alter table public.waste_reports add constraint waste_reports_version_check check (version >= 1);

-- Hidden media (never deleted) and photos the office added (null = submitted by the reporter).
alter table public.waste_report_media add column hidden_at timestamptz;
alter table public.waste_report_media add column hidden_by text;
alter table public.waste_report_media add column hidden_by_user_id uuid;
alter table public.waste_report_media add column added_by text;
alter table public.waste_report_media add column added_by_user_id uuid;
alter table public.waste_report_media add constraint waste_report_media_hidden_pair_check check ((hidden_at is null) = (hidden_by is null));
alter table public.waste_report_media add constraint waste_report_media_added_pair_check check ((added_by is null) = (added_by_user_id is null));
-- Only photos are ever added by the office, and only from the office folder.
alter table public.waste_report_media add constraint waste_report_media_office_photo_check check (
  added_by_user_id is null
  or (kind = 'photo' and storage_path ~ '^office/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png)$'));

-- The edit record: which fields went from what to what, which media changed, which photos were added.
alter table public.waste_report_events add column details jsonb;
alter table public.waste_report_events add constraint waste_report_events_details_check check (details is null or jsonb_typeof(details) = 'object');
alter table public.waste_report_events drop constraint waste_report_events_type_check;
alter table public.waste_report_events add constraint waste_report_events_type_check
  check (event_type in ('submitted', 'marked_sent', 'unmarked_sent', 'archived', 'restored', 'edited'));

-- 2. The reporter sees only the files he submitted (office photos stay office-only) ---------------------------------------------
drop policy reporter_read_own on public.waste_report_media;
create policy reporter_read_own on public.waste_report_media for select to authenticated
  using (
    added_by_user_id is null
    and exists (
      select 1 from public.waste_reports r
      where r.id = waste_report_id and r.reporter_user_id = private.current_waste_reporter_id()
    )
  );

-- 3. Office photo storage ------------------------------------------------------------------------------------------------------------
-- office/{report uuid}/{file uuid}.{jpg|png} - lower-case uuids only. The reporter's own name rule is untouched.
create or replace function private.waste_office_object_name_ok(p_name text)
returns boolean
language sql
immutable
as $$
  select coalesce(p_name ~ '^office/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png)$', false)
$$;

-- Most office photos uploaded for one report and not (yet) part of it: stops the bucket filling with photos no save will use.
create or replace function private.waste_office_unattached_limit()
returns integer
language sql
immutable
as $$ select 40 $$;

-- An active manager may upload an office photo for an existing, NOT archived report.
create or replace function private.waste_manager_can_upload_object(p_name text)
returns boolean
language plpgsql
stable
security definer
set search_path to 'public'
as $$
declare
  v_report uuid;
  v_unattached integer;
begin
  if private.current_app_role() is distinct from 'manager' or not private.waste_office_object_name_ok(p_name) then
    return false;
  end if;
  v_report := split_part(p_name, '/', 2)::uuid;
  if not exists (select 1 from public.waste_reports where id = v_report and archived_at is null) then
    return false;
  end if;
  select count(*) into v_unattached
  from storage.objects o
  where o.bucket_id = 'waste-report-media'
    and o.name like 'office/' || v_report::text || '/%'
    and private.waste_media_object_unreferenced(o.name);
  return v_unattached < private.waste_office_unattached_limit();
end;
$$;

revoke execute on function private.waste_office_object_name_ok(text) from public;
revoke execute on function private.waste_office_unattached_limit() from public;
revoke execute on function private.waste_manager_can_upload_object(text) from public;
grant execute on function private.waste_office_object_name_ok(text) to authenticated;
grant execute on function private.waste_office_unattached_limit() to authenticated;
grant execute on function private.waste_manager_can_upload_object(text) to authenticated;

-- Manager: upload office photos; remove ONLY his OWN office photos no report uses (a cancelled edit). No update policy for anyone
-- (a stored file is never overwritten), and no manager delete of anything a report uses, of another manager's upload, or of the
-- reporter's files. (Direct SQL deletes from storage.objects are blocked by Supabase's storage.protect_delete trigger; removal goes
-- through the Storage API, which applies this policy.)
create policy manager_waste_office_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'waste-report-media' and private.waste_manager_can_upload_object(name));

create policy manager_waste_office_unattached_delete on storage.objects for delete to authenticated
  using (
    bucket_id = 'waste-report-media'
    and private.current_app_role() = 'manager'
    and owner_id = auth.uid()::text
    and private.waste_office_object_name_ok(name)
    and private.waste_media_object_unreferenced(name)
  );

-- 4. The edit ----------------------------------------------------------------------------------------------------------------------------
-- p_media: EVERY existing media row of the report, as it should be: [{ "id": uuid, "phase": "before"|"after", "sort_order": int,
--          "hidden": bool }]
-- p_new_photos: photos to add: [{ "id": uuid, "storage_path": "office/{report}/{id}.jpg|png", "phase": ..., "sort_order": int }]
-- Returns { "version": new version, "changed": bool }. Nothing changed -> nothing written, version unchanged.
create or replace function public.manager_waste_update_report(
  p_report_id uuid,
  p_expected_version integer,
  p_address text,
  p_work_start_date date,
  p_work_end_date date,
  p_description text,
  p_media jsonb,
  p_new_photos jsonb
)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_row public.waste_reports%rowtype;
  v_by text;
  v_me uuid := auth.uid();
  v_address text := btrim(coalesce(p_address, ''));
  v_description text := coalesce(p_description, '');
  v_item jsonb;
  v_media public.waste_report_media%rowtype;
  v_check public.waste_media_checks%rowtype;
  v_object_created timestamptz;
  v_object_size bigint;
  v_fields jsonb := '{}'::jsonb;
  v_changes jsonb := '[]'::jsonb;
  v_added jsonb := '[]'::jsonb;
  v_ids uuid[] := '{}';
  v_phase text;
  v_order integer;
  v_hidden boolean;
  v_count integer;
  v_path text;
  v_object_owner text;
  v_before jsonb;
begin
  if private.current_app_role() is distinct from 'manager' then
    raise exception 'Not authorized.';
  end if;
  select * into v_row from public.waste_reports where id = p_report_id for update;
  if not found then
    raise exception 'This waste report does not exist.';
  end if;
  if v_row.archived_at is not null then
    raise exception 'This report is archived. Restore it before editing.';
  end if;
  if p_expected_version is null or p_expected_version <> v_row.version then
    raise exception 'This report was changed by someone else since you opened it. Your changes were not saved - reload it and edit again.';
  end if;

  -- Fields (the submission's rules, except that future work dates are allowed).
  if length(v_address) = 0 then raise exception 'Enter the job address.'; end if;
  if length(v_address) > 500 then raise exception 'The address is too long (500 characters at most).'; end if;
  if p_work_start_date is null or p_work_end_date is null then raise exception 'Enter the start and end dates.'; end if;
  if p_work_end_date < p_work_start_date then raise exception 'The end date cannot be before the start date.'; end if;
  if p_work_end_date - p_work_start_date > 366 then raise exception 'The work cannot span more than a year.'; end if;
  if length(v_description) > 10000 then raise exception 'The description is too long (10,000 characters at most).'; end if;

  if v_address <> v_row.address then v_fields := v_fields || jsonb_build_object('address', jsonb_build_object('from', v_row.address, 'to', v_address)); end if;
  if p_work_start_date <> v_row.work_start_date then v_fields := v_fields || jsonb_build_object('work_start_date', jsonb_build_object('from', v_row.work_start_date, 'to', p_work_start_date)); end if;
  if p_work_end_date <> v_row.work_end_date then v_fields := v_fields || jsonb_build_object('work_end_date', jsonb_build_object('from', v_row.work_end_date, 'to', p_work_end_date)); end if;
  if v_description <> v_row.description then v_fields := v_fields || jsonb_build_object('description', jsonb_build_object('from', v_row.description, 'to', v_description)); end if;

  -- Existing media: every row must be listed exactly once.
  if p_media is null or jsonb_typeof(p_media) <> 'array' then raise exception 'The list of photos and videos is missing.'; end if;
  if p_new_photos is null or jsonb_typeof(p_new_photos) <> 'array' then raise exception 'The list of new photos is missing.'; end if;
  if jsonb_array_length(p_new_photos) > 20 then raise exception 'Add at most 20 photos at a time.'; end if;
  select count(*) into v_count from public.waste_report_media where waste_report_id = p_report_id;
  if jsonb_array_length(p_media) <> v_count then
    raise exception 'The report''s photos and videos changed since you opened it. Reload it and edit again.';
  end if;
  for v_item in select * from jsonb_array_elements(p_media) loop
    -- Shape first, so a malformed list gets a plain message rather than a cast error.
    if jsonb_typeof(v_item) <> 'object' or coalesce(v_item->>'id', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'The report''s photos and videos changed since you opened it. Reload it and edit again.';
    end if;
    if jsonb_typeof(v_item->'sort_order') is distinct from 'number' or (v_item->>'sort_order') !~ '^[0-9]{1,6}$'
       or coalesce(v_item->>'phase', '') not in ('before', 'after')
       or (v_item ? 'hidden' and jsonb_typeof(v_item->'hidden') not in ('boolean', 'null')) then
      raise exception 'Every photo and video needs a section and a position.';
    end if;
    v_phase := v_item->>'phase';
    v_order := (v_item->>'sort_order')::integer;
    v_hidden := coalesce((v_item->>'hidden')::boolean, false);
    select * into v_media from public.waste_report_media where id = (v_item->>'id')::uuid and waste_report_id = p_report_id;
    if not found or v_media.id = any (v_ids) then
      raise exception 'The report''s photos and videos changed since you opened it. Reload it and edit again.';
    end if;
    v_ids := v_ids || v_media.id;
    if v_hidden <> (v_media.hidden_at is not null) then
      v_changes := v_changes || jsonb_build_object('id', v_media.id, 'kind', v_media.kind, 'change', case when v_hidden then 'hidden' else 'restored' end, 'phase', v_phase);
    end if;
    if v_phase <> v_media.phase then
      v_changes := v_changes || jsonb_build_object('id', v_media.id, 'kind', v_media.kind, 'change', 'moved', 'from', v_media.phase, 'to', v_phase);
    elsif v_order <> v_media.sort_order then
      v_changes := v_changes || jsonb_build_object('id', v_media.id, 'kind', v_media.kind, 'change', 'reordered', 'phase', v_phase, 'from', v_media.sort_order, 'to', v_order);
    end if;
  end loop;

  -- New office photos: each checked by the server (manager-waste-photo-check), unchanged since, not used anywhere yet.
  for v_item in select * from jsonb_array_elements(p_new_photos) loop
    if jsonb_typeof(v_item) <> 'object' or coalesce(v_item->>'id', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'Every new photo must have an id.';
    end if;
    if jsonb_typeof(v_item->'sort_order') is distinct from 'number' or (v_item->>'sort_order') !~ '^[0-9]{1,6}$'
       or coalesce(v_item->>'phase', '') not in ('before', 'after') then
      raise exception 'Every new photo needs a section and a position.';
    end if;
    v_path := v_item->>'storage_path';
    v_phase := v_item->>'phase';
    v_order := (v_item->>'sort_order')::integer;
    if v_path is null or not private.waste_office_object_name_ok(v_path)
       or v_path not like 'office/' || p_report_id::text || '/' || (v_item->>'id') || '.%' then
      raise exception 'A new photo is not stored for this report.';
    end if;
    if (v_item->>'id')::uuid = any (v_ids) or exists (select 1 from public.waste_report_media where id = (v_item->>'id')::uuid) then
      raise exception 'A new photo is listed twice.';
    end if;
    v_ids := v_ids || (v_item->>'id')::uuid;
    if not private.waste_media_object_unreferenced(v_path) then
      raise exception 'A new photo is already part of a report.';
    end if;
    select * into v_check from public.waste_media_checks where storage_path = v_path;
    if not found or not v_check.ok or v_check.kind <> 'photo' then
      raise exception 'A new photo has not passed its check yet. Wait for it to finish uploading.';
    end if;
    select o.created_at, (o.metadata->>'size')::bigint, o.owner_id into v_object_created, v_object_size, v_object_owner
    from storage.objects o where o.bucket_id = 'waste-report-media' and o.name = v_path;
    if not found or v_object_size is distinct from v_check.size_bytes then
      raise exception 'A new photo is missing from storage. Remove it and add it again.';
    end if;
    -- Only photos THIS manager uploaded and had checked can be added by him.
    if v_object_owner is distinct from v_me::text or v_check.owner_user_id is distinct from v_me then
      raise exception 'A new photo was uploaded by someone else. Remove it and add it again.';
    end if;
    if v_object_created > v_check.checked_at then
      raise exception 'A new photo changed after it was checked. Remove it and add it again.';
    end if;
    v_added := v_added || jsonb_build_object('id', (v_item->>'id')::uuid, 'phase', v_phase, 'sort_order', v_order);
  end loop;

  if v_fields = '{}'::jsonb and jsonb_array_length(v_changes) = 0 and jsonb_array_length(v_added) = 0 then
    return jsonb_build_object('version', v_row.version, 'changed', false);
  end if;

  v_by := private.current_manager_label();

  -- What each section shows before the save (for the limit check below).
  select coalesce(jsonb_object_agg(phase || ':' || kind, n), '{}'::jsonb) into v_before
  from (select phase, kind, count(*) n from public.waste_report_media
        where waste_report_id = p_report_id and hidden_at is null group by phase, kind) b;

  -- Apply. (Media rows keep their file; only section, position and the hidden mark change.)
  for v_item in select * from jsonb_array_elements(p_media) loop
    v_hidden := coalesce((v_item->>'hidden')::boolean, false);
    update public.waste_report_media m
    set phase = v_item->>'phase',
        sort_order = (v_item->>'sort_order')::integer,
        hidden_at = case when v_hidden then coalesce(m.hidden_at, now()) end,
        hidden_by = case when v_hidden then coalesce(m.hidden_by, v_by) end,
        hidden_by_user_id = case when v_hidden then coalesce(m.hidden_by_user_id, v_me) end
    where m.id = (v_item->>'id')::uuid;
  end loop;

  insert into public.waste_report_media (id, waste_report_id, kind, phase, storage_path, thumbnail_path, mime_type, size_bytes, duration_seconds, sort_order, added_by, added_by_user_id)
  select (n->>'id')::uuid, p_report_id, 'photo', n->>'phase', n->>'storage_path', null, c.detected_mime, c.size_bytes, null, (n->>'sort_order')::integer, v_by, v_me
  from jsonb_array_elements(p_new_photos) n
  join public.waste_media_checks c on c.storage_path = n->>'storage_path';

  -- The section limits the reporter's submission applies (30 photos, 5 videos), on what is visible after the edit - checked only for a
  -- section the edit made bigger, so a report that is somehow already over a limit can still be corrected (e.g. by hiding).
  if exists (
    select 1 from (
      select phase, kind, count(*) n from public.waste_report_media
      where waste_report_id = p_report_id and hidden_at is null group by phase, kind
    ) a
    where a.n > case when a.kind = 'photo' then 30 else 5 end
      and a.n > coalesce((v_before->>(a.phase || ':' || a.kind))::integer, 0)
  ) then
    raise exception 'A section can show at most 30 photos and 5 videos. Hide some first.';
  end if;

  update public.waste_reports
  set address = v_address, work_start_date = p_work_start_date, work_end_date = p_work_end_date, description = v_description,
      version = version + 1
  where id = p_report_id;

  insert into public.waste_report_events (waste_report_id, event_type, actor, actor_user_id, details)
  values (p_report_id, 'edited', v_by, v_me, jsonb_build_object(
    'from_version', v_row.version,
    'to_version', v_row.version + 1,
    'was_sent', v_row.sent_to_client_at is not null,
    'fields', v_fields,
    'media', v_changes,
    'added_photos', v_added));

  return jsonb_build_object('version', v_row.version + 1, 'changed', true);
end;
$$;
revoke execute on function public.manager_waste_update_report(uuid, integer, text, date, date, text, jsonb, jsonb) from public, anon;
grant execute on function public.manager_waste_update_report(uuid, integer, text, date, date, text, jsonb, jsonb) to authenticated;

-- 5. New links are made only for videos that are shown (hidden videos keep any link they already have) ------------------------------
create or replace function public.manager_waste_video_link_plan(p_report_id uuid, p_min_remaining_days integer default 30)
returns table(video_id uuid, link_id uuid, token_hash bytea, expires_at timestamptz)
language sql
stable
security definer
set search_path to 'public'
as $$
  select m.id, l.id, l.token_hash, l.expires_at
  from public.waste_report_media m
  left join lateral (
    select x.id, x.token_hash, x.expires_at
    from public.waste_video_links x
    where x.media_id = m.id and x.revoked_at is null
      and x.expires_at > now() + make_interval(days => greatest(coalesce(p_min_remaining_days, 30), 0))
    order by x.expires_at desc
    limit 1
  ) l on true
  where private.current_app_role() = 'manager'
    and m.waste_report_id = p_report_id
    and m.kind = 'video'
    and m.hidden_at is null
  order by (m.phase = 'after'), m.sort_order, m.id
$$;
