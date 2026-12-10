-- Rollback of 20261210100000_waste_reports_manager_edit.sql: puts back the read-only waste reports exactly as 20261103100000 /
-- 20261103110000 made them.
--
-- REFUSES (and changes nothing) while any report has been edited, any media is hidden, or the office has added photos: rolling back
-- would silently make hidden media visible again, lose the edit history's details, and leave office photos with no way to tell them
-- from the reporter's own. Those must be dealt with first, deliberately. Office photo FILES are never removed by this script.
do $$
begin
  if exists (select 1 from public.waste_report_events where event_type = 'edited')
     or exists (select 1 from public.waste_report_media where hidden_at is not null or added_by_user_id is not null) then
    raise exception 'Rollback refused: waste reports have been edited (edits, hidden media or office photos exist). Nothing was changed.';
  end if;
end $$;

drop function if exists public.manager_waste_update_report(uuid, integer, text, date, date, text, jsonb, jsonb);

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
  order by (m.phase = 'after'), m.sort_order, m.id
$$;

drop policy if exists manager_waste_office_insert on storage.objects;
drop policy if exists manager_waste_office_unattached_delete on storage.objects;
drop function if exists private.waste_manager_can_upload_object(text);
drop function if exists private.waste_office_unattached_limit();
drop function if exists private.waste_office_object_name_ok(text);

drop policy reporter_read_own on public.waste_report_media;
create policy reporter_read_own on public.waste_report_media for select to authenticated
  using (exists (
    select 1 from public.waste_reports r
    where r.id = waste_report_id and r.reporter_user_id = private.current_waste_reporter_id()
  ));

alter table public.waste_report_events drop constraint waste_report_events_type_check;
alter table public.waste_report_events add constraint waste_report_events_type_check
  check (event_type in ('submitted', 'marked_sent', 'unmarked_sent', 'archived', 'restored'));
alter table public.waste_report_events drop constraint if exists waste_report_events_details_check;
alter table public.waste_report_events drop column if exists details;

alter table public.waste_report_media drop constraint if exists waste_report_media_office_photo_check;
alter table public.waste_report_media drop constraint if exists waste_report_media_added_pair_check;
alter table public.waste_report_media drop constraint if exists waste_report_media_hidden_pair_check;
alter table public.waste_report_media drop column if exists added_by_user_id;
alter table public.waste_report_media drop column if exists added_by;
alter table public.waste_report_media drop column if exists hidden_by_user_id;
alter table public.waste_report_media drop column if exists hidden_by;
alter table public.waste_report_media drop column if exists hidden_at;

alter table public.waste_reports drop constraint if exists waste_reports_version_check;
alter table public.waste_reports drop column if exists version;
