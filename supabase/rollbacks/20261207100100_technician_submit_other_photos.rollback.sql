-- ROLLBACK of supabase/migrations/20261207100100_technician_submit_other_photos.sql - run BY HAND, as ONE transaction, DEV first,
-- never by a tool. Take the Other Photos frontend away FIRST (the app before feature/other-photos), so nothing is still offering it.
--
-- Puts technician_submit_report and technician_resubmit_report back EXACTLY as they were before the migration (the reviewed live
-- DEV definitions, fingerprints 115a2db7... / 04471d9a...): a technician photo in 'other' is refused again.
--
-- REFUSES while any photo is in Other Photos. Those are real report photos: an app without Other Photos would not show them
-- anywhere, and would leave them out of client PDFs without saying so. Nothing here moves, deletes or changes them - decide what
-- to do with them first (for example move each one to another section in Report review, which keeps its file and inclusion).
--
-- Also refuses unless both functions are still exactly what the migration installed on DEV, so a later change made by someone
-- else is never silently overwritten. On DEV the migration was run from the SQL editor, which pasted it with CRLF line endings:
-- the installed functions are the reviewed text with CR characters, fingerprints 4aa6433c... / 8ab6b3c3... (the same text with
-- LF endings would be 20c87c3f... / 54b44140...; that is NOT what DEV has, so it is not accepted here).
--
-- Line endings: each original definition is restored through replace(..., chr(13), ''), so it is byte-identical to the original
-- (LF) however this file is pasted, and the final check refuses - undoing everything - unless both functions are back at exactly
-- 115a2db7... / 04471d9a....
--
-- Does NOT touch 20261207100000_photo_phase_other.sql: the 'other' enum value and report_videos_phase_allowed stay (see that
-- migration's rollback file for why). This file does not edit the migration history either.

begin;

-- 1. Refuse unless it is safe and the installed functions are exactly the ones 20261207100100 put on DEV.
do $$
declare
  n integer;
begin
  select count(*) into n from public.photos where phase::text = 'other';
  if n > 0 then
    raise exception 'Rollback refused: % photo(s) are in Other Photos. Move or deal with them first; nothing was changed.', n;
  end if;
  if md5(pg_get_functiondef('public.technician_submit_report(uuid,text,text,text,timestamptz,timestamptz,jsonb,boolean)'::regprocedure))
     is distinct from '4aa6433c47109f8c1410b663090424c8' then
    raise exception 'Rollback refused: technician_submit_report is not the definition installed by 20261207100100 on DEV; nothing was changed.';
  end if;
  if md5(pg_get_functiondef('public.technician_resubmit_report(uuid,text,text,text,jsonb,boolean)'::regprocedure))
     is distinct from '8ab6b3c34cc9a9ec94f79fcd82b30c21' then
    raise exception 'Rollback refused: technician_resubmit_report is not the definition installed by 20261207100100 on DEV; nothing was changed.';
  end if;
end $$;

-- 2. The live DEV definition of technician_submit_report before 20261207100100 (verbatim; CR characters removed).
do $restore$
begin
  execute replace($def$CREATE OR REPLACE FUNCTION public.technician_submit_report(p_visit_id uuid, p_work_carried_out text, p_technician_notes text, p_issues text, p_on_site_start timestamp with time zone, p_on_site_end timestamp with time zone, p_photos jsonb, p_spec_met boolean)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_technician_id uuid;
  v_technician_name text;
  v_pricing_type job_pricing_type;
  v_price_per_visit numeric;
  v_report_id uuid;
  v_review_status report_review_status;
  v_primary uuid;
  v_has_contrib boolean;
  v_multi boolean;
  v_new boolean := false;
  v_mine report_contributions%rowtype;
  v_photo jsonb;
  v_storage_path text;
  v_phase text;
begin
  v_technician_id := private.current_technician_id();
  if private.current_app_role() <> 'technician' or v_technician_id is null then
    raise exception 'Not authorized.';
  end if;

  if p_visit_id is null or not private.is_visit_participant(p_visit_id, v_technician_id) then
    raise exception 'This visit is not assigned to you.';
  end if;

  -- Two technicians submitting at the same moment must not both try to create the report.
  perform pg_advisory_xact_lock(hashtextextended('report:' || p_visit_id::text, 0));

  select id, review_status into v_report_id, v_review_status from reports where visit_id = p_visit_id;
  select technician_id into v_primary from visits where id = p_visit_id;
  v_has_contrib := v_report_id is not null
    and exists (select 1 from report_contributions where report_id = v_report_id);
  v_multi := v_has_contrib or exists (select 1 from visit_technicians where visit_id = p_visit_id);

  if v_report_id is not null then
    if not v_multi then
      raise exception 'A report already exists for this visit.';
    end if;
    if not v_has_contrib then
      -- A report from before extra technicians were assigned (no contribution rows).
      if v_primary = v_technician_id then
        raise exception 'A report already exists for this visit.';
      end if;
      raise exception 'This visit''s report was submitted before additional technicians were added to it; please ask the office.';
    end if;

    select * into v_mine from report_contributions
    where report_id = v_report_id and technician_id = v_technician_id;
    if found and v_mine.submitted_at is not null then
      raise exception 'A report already exists for this visit.';
    end if;
    if v_review_status = 'approved' then
      raise exception 'This report has already been approved; please ask the office if something needs adding.';
    end if;
  end if;

  if p_on_site_start is null or p_on_site_end is null then
    raise exception 'Arrival and departure times are required.';
  end if;
  if p_on_site_end < p_on_site_start then
    raise exception 'Departure time cannot be before arrival time.';
  end if;

  if p_photos is null or jsonb_typeof(p_photos) <> 'array' or jsonb_array_length(p_photos) < 1 then
    raise exception 'At least one photo is required to submit this report.';
  end if;

  for v_photo in select * from jsonb_array_elements(p_photos) loop
    v_storage_path := v_photo->>'storage_path';
    v_phase := v_photo->>'phase';

    if v_storage_path is null or length(trim(v_storage_path)) = 0 then
      raise exception 'Every photo must have a storage path.';
    end if;
    if v_phase is null or v_phase not in ('before', 'during', 'after') then
      raise exception 'Every photo must have a valid phase (before, during, or after).';
    end if;
    if (storage.foldername(v_storage_path))[1] is distinct from p_visit_id::text then
      raise exception 'Photo % does not belong to this visit.', v_storage_path;
    end if;
    if not exists (
      select 1 from storage.objects where bucket_id = 'visit-photos' and name = v_storage_path
    ) then
      raise exception 'Photo % was not found in storage.', v_storage_path;
    end if;
    if v_multi then
      -- Several technicians share the visit's photo folder: a photo may only be
      -- claimed by the login that uploaded it, and only once.
      if not exists (
        select 1 from storage.objects
        where bucket_id = 'visit-photos' and name = v_storage_path and owner_id = auth.uid()::text
      ) then
        raise exception 'Photo % was not uploaded by you.', v_storage_path;
      end if;
      if exists (select 1 from photos where storage_path = v_storage_path) then
        raise exception 'Photo % has already been submitted.', v_storage_path;
      end if;
    end if;
  end loop;

  select name into v_technician_name from technicians where id = v_technician_id;

  select j.pricing_type, j.price_per_visit into v_pricing_type, v_price_per_visit
  from jobs j join visits v on v.job_id = j.id where v.id = p_visit_id;

  if v_report_id is null then
    insert into reports (
      visit_id, submitted_by, submitted_at, on_site_start, on_site_end,
      work_carried_out, technician_notes, issues, spec_met,
      include_photos, include_notes, include_issues, include_price
    ) values (
      p_visit_id, v_technician_name, now(), p_on_site_start, p_on_site_end,
      p_work_carried_out, p_technician_notes, p_issues, coalesce(p_spec_met, true),
      true, true, true, false
    ) returning id into v_report_id;
    v_new := true;
  end if;

  insert into photos (report_id, phase, storage_path, upload_status, uploaded_at, technician_id)
  select v_report_id, (p->>'phase')::photo_phase, p->>'storage_path', 'uploaded', now(), v_technician_id
  from jsonb_array_elements(p_photos) p;

  if v_multi then
    if v_mine.id is not null then
      -- This technician had been waived by the office; submitting lifts the waiver.
      update report_contributions set
        work_carried_out = p_work_carried_out, technician_notes = p_technician_notes, issues = p_issues,
        spec_met = coalesce(p_spec_met, true), on_site_start = p_on_site_start, on_site_end = p_on_site_end,
        submitted_at = now(), waived_at = null, waived_by = null
      where id = v_mine.id;
    else
      insert into report_contributions (
        report_id, technician_id, work_carried_out, technician_notes, issues, spec_met,
        on_site_start, on_site_end, submitted_at
      ) values (
        v_report_id, v_technician_id, p_work_carried_out, p_technician_notes, p_issues, coalesce(p_spec_met, true),
        p_on_site_start, p_on_site_end, now()
      );
    end if;
    perform private.recompose_report(v_report_id);
  end if;

  -- Only when the report is CREATED, and only for a still due/booked visit:
  -- a later technician's contribution never touches visit status, price or
  -- completion time (see 20260929100100_technician_submit_report_preserve_visit_state).
  if v_new and v_pricing_type = 'fixed' then
    update visits set status = 'completed', price_charged = v_price_per_visit, completed_at = p_on_site_end
    where id = p_visit_id and status in ('due', 'booked');
  end if;

  insert into activity_events (entity_type, entity_id, event_type, actor, occurred_at)
  values ('report', v_report_id, case when v_new then 'report_submitted' else 'report_contribution_added' end, v_technician_name, now());

  return v_report_id;
end;
$function$$def$, chr(13), '');
end
$restore$;

-- 3. The live DEV definition of technician_resubmit_report before 20261207100100 (verbatim; CR characters removed).
do $restore$
begin
  execute replace($def$CREATE OR REPLACE FUNCTION public.technician_resubmit_report(p_report_id uuid, p_work_carried_out text, p_technician_notes text, p_issues text, p_additional_photos jsonb, p_spec_met boolean)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_technician_id uuid;
  v_visit_id uuid;
  v_review_status report_review_status;
  v_primary uuid;
  v_has_contrib boolean;
  v_mine report_contributions%rowtype;
  v_photo jsonb;
  v_storage_path text;
  v_phase text;
begin
  v_technician_id := private.current_technician_id();
  if private.current_app_role() <> 'technician' or v_technician_id is null then
    raise exception 'Not authorized.';
  end if;

  select r.visit_id, r.review_status, v.technician_id
  into v_visit_id, v_review_status, v_primary
  from reports r
  join visits v on v.id = r.visit_id
  where r.id = p_report_id;

  if v_visit_id is null or not private.is_visit_participant(v_visit_id, v_technician_id) then
    raise exception 'This report is not available to you.';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('report:' || v_visit_id::text, 0));

  v_has_contrib := exists (select 1 from report_contributions where report_id = p_report_id);

  if v_has_contrib then
    select * into v_mine from report_contributions
    where report_id = p_report_id and technician_id = v_technician_id;
    if not found or v_mine.submitted_at is null then
      raise exception 'This report is not available to you.';
    end if;
    if not v_mine.needs_correction then
      raise exception 'This report is not awaiting correction.';
    end if;
  else
    if v_primary is distinct from v_technician_id then
      raise exception 'This report is not available to you.';
    end if;
    if v_review_status <> 'returned_for_correction' then
      raise exception 'This report is not awaiting correction.';
    end if;
  end if;

  if p_additional_photos is not null and jsonb_typeof(p_additional_photos) = 'array' and jsonb_array_length(p_additional_photos) > 0 then
    for v_photo in select * from jsonb_array_elements(p_additional_photos) loop
      v_storage_path := v_photo->>'storage_path';
      v_phase := v_photo->>'phase';

      if v_storage_path is null or length(trim(v_storage_path)) = 0 then
        raise exception 'Every photo must have a storage path.';
      end if;
      if v_phase is null or v_phase not in ('before', 'during', 'after') then
        raise exception 'Every photo must have a valid phase (before, during, or after).';
      end if;
      if (storage.foldername(v_storage_path))[1] is distinct from v_visit_id::text then
        raise exception 'Photo % does not belong to this visit.', v_storage_path;
      end if;
      if not exists (
        select 1 from storage.objects where bucket_id = 'visit-photos' and name = v_storage_path
      ) then
        raise exception 'Photo % was not found in storage.', v_storage_path;
      end if;
      if v_has_contrib then
        if not exists (
          select 1 from storage.objects
          where bucket_id = 'visit-photos' and name = v_storage_path and owner_id = auth.uid()::text
        ) then
          raise exception 'Photo % was not uploaded by you.', v_storage_path;
        end if;
        if exists (select 1 from photos where storage_path = v_storage_path) then
          raise exception 'Photo % has already been submitted.', v_storage_path;
        end if;
      end if;
    end loop;

    insert into photos (report_id, phase, storage_path, upload_status, uploaded_at, technician_id)
    select p_report_id, (p->>'phase')::photo_phase, p->>'storage_path', 'uploaded', now(), v_technician_id
    from jsonb_array_elements(p_additional_photos) p;
  end if;

  if v_has_contrib then
    update report_contributions set
      work_carried_out = p_work_carried_out,
      technician_notes = p_technician_notes,
      issues = p_issues,
      spec_met = coalesce(p_spec_met, true),
      submitted_at = now(),
      needs_correction = false,
      correction_reason = null
    where id = v_mine.id;
    perform private.recompose_report(p_report_id);
  else
    update reports set
      work_carried_out = p_work_carried_out,
      technician_notes = p_technician_notes,
      issues = p_issues,
      spec_met = coalesce(p_spec_met, true),
      review_status = 'awaiting_review',
      return_reason = null
    where id = p_report_id;
  end if;

  insert into activity_events (entity_type, entity_id, event_type, actor, occurred_at)
  select 'report', p_report_id, 'report_resubmitted', name, now() from technicians where id = v_technician_id;
end;
$function$$def$, chr(13), '');
end
$restore$;

-- 4. Refuse - undoing all of the above - unless both functions are back EXACTLY as they were.
do $$
begin
  if md5(pg_get_functiondef('public.technician_submit_report(uuid,text,text,text,timestamptz,timestamptz,jsonb,boolean)'::regprocedure))
     is distinct from '115a2db78366d96e554088bd56868da5' then
    raise exception 'Rollback check failed: technician_submit_report is not back at 115a2db7...; nothing was changed.';
  end if;
  if md5(pg_get_functiondef('public.technician_resubmit_report(uuid,text,text,text,jsonb,boolean)'::regprocedure))
     is distinct from '04471d9a4488eb1dc7cd63994c467675' then
    raise exception 'Rollback check failed: technician_resubmit_report is not back at 04471d9a...; nothing was changed.';
  end if;
end $$;

commit;
