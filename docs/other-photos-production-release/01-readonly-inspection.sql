-- PRODUCTION READ-ONLY INSPECTION (rgcxybsnoqjnbywzycfx). Every query only reads catalog/data; nothing is written.
-- Run each block ALONE in the production SQL editor and save the output. Confirm the open project is PRODUCTION first.

-- P1: schema state (catalog only - safe even if report_videos does not exist)
select 'pg_version' as item, version() as value
union all select 'photo_phase_values', (select enum_range(null::public.photo_phase)::text)
union all select 'report_videos_table_exists', (to_regclass('public.report_videos') is not null)::text
union all select 'report_videos_phase_allowed_count', (select count(*)::text from pg_constraint where conname = 'report_videos_phase_allowed')
union all select 'report_videos_constraints', (select string_agg(conname || ' = ' || pg_get_constraintdef(oid), ' || ' order by conname)
                                               from pg_constraint where conrelid = to_regclass('public.report_videos'))
union all select 'photos_by_phase', (select string_agg(phase || '=' || n, ', ' order by phase)
                                     from (select phase::text as phase, count(*) as n from public.photos group by 1) x)
union all select 'other_photos_now', (select count(*)::text from public.photos where phase::text = 'other')
union all select 'helper_current_technician_id_active_only', (pg_get_functiondef('private.current_technician_id()'::regprocedure) like '%is_active%')::text
union all select 'helper_current_app_role_active_only', (pg_get_functiondef('private.current_app_role()'::regprocedure) like '%is_active%')::text
union all select 'app_users_role_nullable', (select is_nullable from information_schema.columns
                                             where table_schema = 'public' and table_name = 'app_users' and column_name = 'role')
union all select 'technician_functions', (select string_agg(p.oid::regprocedure::text || ' md5=' || md5(pg_get_functiondef(p.oid))
                                                            || ' md5_without_CR=' || md5(replace(pg_get_functiondef(p.oid), chr(13), '')),
                                                            ' || ' order by p.oid::regprocedure::text)
                                          from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                                          where n.nspname = 'public'
                                            and p.proname in ('technician_submit_report', 'technician_resubmit_report', 'technician_attach_video'))
union all select 'technician_function_attributes', (select string_agg(p.oid::regprocedure::text || ' owner=' || pg_get_userbyid(p.proowner)
                                                                      || ' secdef=' || p.prosecdef || ' config=' || coalesce(p.proconfig::text, '-')
                                                                      || ' grants=' || coalesce(p.proacl::text, '-'),
                                                                      ' || ' order by p.oid::regprocedure::text)
                                                    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                                                    where n.nspname = 'public' and p.proname in ('technician_submit_report', 'technician_resubmit_report'))
union all select 'history_columns', (select string_agg(column_name || ':' || data_type || ':' || is_nullable, ', ' order by ordinal_position)
                                     from information_schema.columns
                                     where table_schema = 'supabase_migrations' and table_name = 'schema_migrations')
union all select 'history_other_photos_versions', (select count(*)::text from supabase_migrations.schema_migrations
                                                   where version in ('20261207100000', '20261207100100'))
union all select 'history_versions_since_20261001', (select string_agg(version, ', ' order by version)
                                                     from supabase_migrations.schema_migrations where version >= '20261001');

-- P2: only if report_videos_table_exists = true - videos by section (expect before/during/after only)
select phase::text as phase, count(*) as videos from public.report_videos group by 1 order by 1;

-- P3: the exact production definitions of the two functions migration 2 replaces (needed to build the production rollback,
-- and a production-specific migration 2 if production differs from DEV). base64 so nothing is altered by copying.
select p.oid::regprocedure as fn, md5(pg_get_functiondef(p.oid)) as md5,
       encode(convert_to(pg_get_functiondef(p.oid), 'UTF8'), 'base64') as definition_base64
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.proname in ('technician_submit_report', 'technician_resubmit_report')
order by 1;
