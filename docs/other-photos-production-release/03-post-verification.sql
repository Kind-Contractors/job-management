-- PRODUCTION POST-MIGRATION VERIFICATION (read-only). Run after both migrations and both history records.
-- Fingerprints are compared with any CR removed (the SQL editor may paste with CRLF; the code is the same either way).
select
  enum_range(null::public.photo_phase)::text = '{before,during,after,other}' as enum_has_four_phases,
  (select pg_get_constraintdef(oid) from pg_constraint
    where conname = 'report_videos_phase_allowed' and conrelid = 'public.report_videos'::regclass)
    like '%''before''::text, ''during''::text, ''after''::text%' as video_constraint_three_phases,
  (select count(*) from public.report_videos where phase::text not in ('before', 'during', 'after')) as unexpected_other_videos,
  md5(replace(pg_get_functiondef('public.technician_submit_report(uuid,text,text,text,timestamptz,timestamptz,jsonb,boolean)'::regprocedure), chr(13), ''))
    = '20c87c3fda3a975890ebd739cc19e9fe' as submit_is_migration_2,
  md5(replace(pg_get_functiondef('public.technician_resubmit_report(uuid,text,text,text,jsonb,boolean)'::regprocedure), chr(13), ''))
    = '54b4414010169810b462a0a6d97056c0' as resubmit_is_migration_2,
  pg_get_functiondef('public.technician_submit_report(uuid,text,text,text,timestamptz,timestamptz,jsonb,boolean)'::regprocedure)
    like '%current_app_role() <> ''technician'' or v_technician_id is null%'
  and pg_get_functiondef('public.technician_submit_report(uuid,text,text,text,timestamptz,timestamptz,jsonb,boolean)'::regprocedure)
    like '%private.is_visit_participant(p_visit_id, v_technician_id)%' as submit_auth_checks_kept,
  pg_get_functiondef('public.technician_resubmit_report(uuid,text,text,text,jsonb,boolean)'::regprocedure)
    like '%current_app_role() <> ''technician'' or v_technician_id is null%'
  and pg_get_functiondef('public.technician_resubmit_report(uuid,text,text,text,jsonb,boolean)'::regprocedure)
    like '%private.is_visit_participant(v_visit_id, v_technician_id)%' as resubmit_auth_checks_kept,
  md5(pg_get_functiondef('public.technician_attach_video(uuid,text,text,text,text,bigint,numeric)'::regprocedure))
    = '967516fcb56c2d6f4b2fd10695cbaa5c' as attach_video_unchanged,  -- production's own value from P1 (its text contains CRs)
  (select count(*) from supabase_migrations.schema_migrations where version = '20261207100000') as history_m1,
  (select count(*) from supabase_migrations.schema_migrations where version = '20261207100100') as history_m2;
-- Expected: every true/false column true, unexpected_other_videos 0, history_m1 1, history_m2 1.
