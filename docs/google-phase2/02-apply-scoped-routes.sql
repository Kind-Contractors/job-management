-- DEV ONLY (project oewjoxttcxrgwhqcstqc, kind-contractors-dev). APPLIES migration 20261211100000_route_plan_scoped_routes (function changes only: no table, column or row is touched).
-- One transaction: if any check or statement fails, NOTHING is changed. Run with:
--   npx supabase db query --remote=oewjoxttcxrgwhqcstqc --yes -f docs/google-phase2/<this file>
-- Never against production (rgcxybsnoqjnbywzycfx); never with "supabase db push".

begin;
set local lock_timeout = '10s';
set local statement_timeout = '60s';

-- Guard: this database must still be exactly what the migration was written against (reviewed 2026-12-14), and not yet migrated.
do $guard$
declare v_n int; v_args text; v_md5 text;
begin
  select count(*) into v_n from pg_proc where pronamespace = 'public'::regnamespace and proname = 'route_plan_write_placements';
  if v_n <> 1 then raise exception 'Stopping: expected exactly one route_plan_write_placements, found % (already migrated?)', v_n; end if;
  select pg_get_function_identity_arguments(oid), md5(regexp_replace(prosrc, '[[:space:]]+', ' ', 'g')) into v_args, v_md5 from pg_proc where pronamespace = 'public'::regnamespace and proname = 'route_plan_write_placements';
  if v_args <> 'p_plan_id uuid, p_stops jsonb, p_routes jsonb, p_unplace jsonb, p_run_id uuid' then raise exception 'Stopping: write_placements has unexpected arguments: %', v_args; end if;
  if v_md5 <> '078d4f67b0971cb1dea7f5829ed1a80f' then raise exception 'Stopping: write_placements is not the reviewed version (md5 %)', v_md5; end if;
  select md5(regexp_replace(prosrc, '[[:space:]]+', ' ', 'g')) into v_md5 from pg_proc where pronamespace = 'public'::regnamespace and proname = 'route_plan_apply_optimisation';
  if v_md5 is distinct from 'a738e2c5e2ce7e884ee5f506db9d91c9' then raise exception 'Stopping: apply_optimisation is not the reviewed version (md5 %)', v_md5; end if;
  if exists (select 1 from optimisation_runs where status in ('sending', 'planning')) then raise exception 'Stopping: an optimisation is in progress'; end if;
  if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'route_plan_routes' and column_name = 'polyline') then raise exception 'Stopping: route_plan_routes.polyline is missing (20261209100000 not applied)'; end if;
end
$guard$;

-- ---- the migration, verbatim ----
-- Routing Planner - applying an optimisation only replaces the route estimates of the crew-days it covers
-- (written 2026-12-11, NOT applied anywhere; needs 20261205110000_route_optimisation and 20261209100000_route_plan_route_paths).
--
-- PROBLEM: route_plan_write_placements deleted EVERY stored route estimate of the plan (leave / back-at-yard times, driving minutes,
-- distance, path) and inserted only the proposal's. Applying the optimisation of one week therefore erased the estimates of every
-- other week, and of days arranged another way. The visits' own planned times were not touched, so the plan looked half-estimated.
--
-- FIX: route_plan_write_placements gets an optional 6th argument, p_scoped_routes (default false = exactly the old behaviour,
-- which restoring a saved version and saving groups still rely on: they replace the whole state). With it on, only the route rows
-- of the crew-days this change touches are replaced: those it gives routes or stops to, and those it takes stops from (moved
-- elsewhere or taken off). Visits left on a touched crew-day that the change did not place lose their estimated times, as when a
-- crew-day is changed by hand (route_plan_stops_clear_times). route_plan_apply_optimisation now passes true.
--
-- Changes: the 5-argument write_placements is dropped and re-created with the 6th argument (callers with 5 arguments keep working
-- through the default); route_plan_apply_optimisation re-created with one changed argument. No table, column or row changes.
-- Rollback: supabase/rollbacks/20261211100000_route_plan_scoped_routes_rollback.sql.

drop function public.route_plan_write_placements(uuid, jsonb, jsonb, jsonb, uuid);

create function public.route_plan_write_placements(p_plan_id uuid, p_stops jsonb, p_routes jsonb, p_unplace jsonb, p_run_id uuid, p_scoped_routes boolean default false)
returns integer
language plpgsql
security invoker
set search_path to 'public'
as $$
declare
  v_count int;
  v_status text;
  v_touched uuid[] := '{}';
begin
  if private.current_app_role() is distinct from 'manager' then
    raise exception 'Not authorized.' using errcode = 'P0001';
  end if;
  select status into v_status from route_plans where id = p_plan_id for update;
  if v_status is distinct from 'draft' then
    raise exception 'Only a draft plan can be changed.' using errcode = 'P0001';
  end if;
  if exists (select 1 from jsonb_array_elements(p_stops) e
             where not exists (select 1 from route_plan_stops s where s.id = (e ->> 'stop_id')::uuid and s.plan_id = p_plan_id and s.published_visit_id is null)
                or ((e ->> 'crew_day_id') is not null and not exists (
                     select 1 from crew_days c join route_plans p on p.id = p_plan_id
                     where c.id = (e ->> 'crew_day_id')::uuid and c.work_date between p.period_from and p.period_to))) then
    raise exception 'The placements no longer fit this plan (a visit or crew has changed). Optimise again.' using errcode = 'P0001';
  end if;
  -- Scoped mode (applying an optimisation): the crew-days this change touches - those it gives routes or stops to, and those it takes
  -- stops away from (placed elsewhere or unplaced). Only their stored route estimates are replaced; every other day keeps its own.
  if p_scoped_routes then
    select coalesce(array_agg(distinct t.d), '{}') into v_touched from (
      select nullif(r ->> 'crew_day_id', '')::uuid as d from jsonb_array_elements(coalesce(p_routes, '[]'::jsonb)) r
      union select nullif(e ->> 'crew_day_id', '')::uuid from jsonb_array_elements(coalesce(p_stops, '[]'::jsonb)) e
      union select s.crew_day_id from route_plan_stops s
             where s.plan_id = p_plan_id and s.crew_day_id is not null
               and (s.id in (select (e ->> 'stop_id')::uuid from jsonb_array_elements(coalesce(p_stops, '[]'::jsonb)) e)
                    or s.id in (select (x #>> '{}')::uuid from jsonb_array_elements(coalesce(p_unplace, '[]'::jsonb)) x))
    ) t where t.d is not null;
  end if;
  perform set_config('jms.route_plan_internal', 'on', true);
  update route_plan_stops s
     set crew_day_id = nullif(e ->> 'crew_day_id', '')::uuid,
         sequence = nullif(e ->> 'sequence', '')::int,
         locked = coalesce((e ->> 'locked')::boolean, s.locked) and (e ->> 'crew_day_id') is not null,
         planned_arrival = nullif(e ->> 'planned_arrival', '')::time,
         planned_start = nullif(e ->> 'planned_start', '')::time,
         planned_end = nullif(e ->> 'planned_end', '')::time,
         travel_minutes = nullif(e ->> 'travel_minutes', '')::int,
         travel_km = nullif(e ->> 'travel_km', '')::numeric
    from jsonb_array_elements(p_stops) e
   where s.id = (e ->> 'stop_id')::uuid and s.plan_id = p_plan_id;
  get diagnostics v_count = row_count;
  update route_plan_stops s
     set crew_day_id = null, sequence = null, locked = false, planned_arrival = null, planned_start = null, planned_end = null,
         travel_minutes = null, travel_km = null
   where s.plan_id = p_plan_id and s.published_visit_id is null
     and s.id in (select (x #>> '{}')::uuid from jsonb_array_elements(coalesce(p_unplace, '[]'::jsonb)) x);
  if p_scoped_routes then
    -- Visits left on a touched crew-day that this change did not place lose their estimated times (the route they belonged to is gone).
    update route_plan_stops s
       set planned_arrival = null, planned_start = null, planned_end = null, travel_minutes = null, travel_km = null
     where s.plan_id = p_plan_id and s.published_visit_id is null and s.crew_day_id = any (v_touched)
       and s.id not in (select (e ->> 'stop_id')::uuid from jsonb_array_elements(coalesce(p_stops, '[]'::jsonb)) e);
    delete from route_plan_routes where plan_id = p_plan_id and crew_day_id = any (v_touched);
  else
    delete from route_plan_routes where plan_id = p_plan_id;
  end if;
  insert into route_plan_routes (plan_id, crew_day_id, run_id, leave_yard, back_at_yard, drive_minutes, distance_km, route_minutes, polyline)
  select p_plan_id, (r ->> 'crew_day_id')::uuid, p_run_id, nullif(r ->> 'leave_yard', '')::time, nullif(r ->> 'back_at_yard', '')::time,
         nullif(r ->> 'drive_minutes', '')::int, nullif(r ->> 'distance_km', '')::numeric, nullif(r ->> 'route_minutes', '')::int,
         nullif(r ->> 'polyline', '')
  from jsonb_array_elements(coalesce(p_routes, '[]'::jsonb)) r
  where exists (select 1 from crew_days c where c.id = (r ->> 'crew_day_id')::uuid);
  -- One revision step for the whole change (the stop guard was bypassed row by row).
  update route_plans set revision = revision + 1 where id = p_plan_id;
  perform set_config('jms.route_plan_internal', 'off', true);
  return v_count;
end;
$$;

revoke execute on function public.route_plan_write_placements(uuid, jsonb, jsonb, jsonb, uuid, boolean) from public, anon;
grant execute on function public.route_plan_write_placements(uuid, jsonb, jsonb, jsonb, uuid, boolean) to authenticated, service_role;

-- Applying an optimisation uses the scoped replacement (only the last argument of the call differs from 20261205110000).
create or replace function public.route_plan_apply_optimisation(p_run_id uuid, p_plan_revision integer)
returns jsonb
language plpgsql
security invoker
set search_path to 'public'
as $$
declare
  v_run optimisation_runs%rowtype;
  v_plan route_plans%rowtype;
  v_before uuid;
  v_after uuid;
  v_placed int;
begin
  if private.current_app_role() is distinct from 'manager' then
    raise exception 'Not authorized.' using errcode = 'P0001';
  end if;
  select * into v_run from optimisation_runs where id = p_run_id for update;
  if not found then raise exception 'That optimisation no longer exists.' using errcode = 'P0001'; end if;
  select * into v_plan from route_plans where id = v_run.plan_id for update;
  if v_run.status = 'applied' then
    return jsonb_build_object('already_applied', true);
  end if;
  if v_run.status <> 'proposed' or v_run.result is null then
    raise exception 'This optimisation has no proposal to apply.' using errcode = 'P0001';
  end if;
  if v_plan.status <> 'draft' then
    raise exception 'Only a draft plan can take an optimised route (this one is %). Reopen it first.', v_plan.status using errcode = 'P0001';
  end if;
  if v_plan.revision <> v_run.base_revision or v_plan.revision <> p_plan_revision then
    raise exception 'The plan has been changed since it was sent to OptimoRoute, so the route would undo those changes. Optimise again.' using errcode = 'P0001';
  end if;
  v_before := public.route_plan_snapshot(v_plan.id, 'before_optimisation', p_run_id, 'Before optimisation');
  v_placed := public.route_plan_write_placements(v_plan.id, v_run.result -> 'stops', v_run.result -> 'routes', v_run.result -> 'unscheduled', p_run_id, true);
  update optimisation_runs set status = 'applied', finished_at = coalesce(finished_at, now()) where id = p_run_id;
  v_after := public.route_plan_snapshot(v_plan.id, 'optimiser', p_run_id, 'Optimised route');
  return jsonb_build_object('placed', v_placed, 'before_revision_id', v_before, 'after_revision_id', v_after);
end;
$$;

-- ---- end of migration ----

-- Post-conditions, still inside the transaction: anything wrong rolls everything back.
do $post$
declare v_n int; v_args text; v_acl text;
begin
  select count(*) into v_n from pg_proc where pronamespace = 'public'::regnamespace and proname = 'route_plan_write_placements';
  if v_n <> 1 then raise exception 'Post-check failed: % write_placements functions', v_n; end if;
  select pg_get_function_identity_arguments(oid), proacl::text into v_args, v_acl from pg_proc where pronamespace = 'public'::regnamespace and proname = 'route_plan_write_placements';
  if v_args <> 'p_plan_id uuid, p_stops jsonb, p_routes jsonb, p_unplace jsonb, p_run_id uuid, p_scoped_routes boolean' then raise exception 'Post-check failed: arguments are %', v_args; end if;
  if (select pg_get_function_arguments(oid) from pg_proc where pronamespace = 'public'::regnamespace and proname = 'route_plan_write_placements') !~ 'p_scoped_routes boolean DEFAULT false' then raise exception 'Post-check failed: the sixth argument does not default to false'; end if;
  if v_acl !~ 'authenticated=X' or v_acl !~ 'service_role=X' or v_acl ~ 'anon=' then raise exception 'Post-check failed: grants are %', v_acl; end if;
  if (select prosrc from pg_proc where pronamespace = 'public'::regnamespace and proname = 'route_plan_apply_optimisation') !~ 'p_run_id, true\)' then raise exception 'Post-check failed: apply_optimisation does not ask for scoped mode'; end if;
  if (select prosrc from pg_proc where pronamespace = 'public'::regnamespace and proname = 'route_plan_restore_revision') ~ 'p_run_id, true' then raise exception 'Post-check failed: restore must stay unscoped'; end if;
end
$post$;

commit;
