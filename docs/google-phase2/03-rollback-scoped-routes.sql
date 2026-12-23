-- DEV ONLY (project oewjoxttcxrgwhqcstqc, kind-contractors-dev). ROLLS BACK migration 20261211100000 (restores both functions exactly as they were; no data touched).
-- One transaction: if any check or statement fails, NOTHING is changed. Run with:
--   npx supabase db query --remote=oewjoxttcxrgwhqcstqc --yes -f docs/google-phase2/<this file>
-- Never against production (rgcxybsnoqjnbywzycfx); never with "supabase db push".

begin;
set local lock_timeout = '10s';
set local statement_timeout = '60s';

do $guard$
declare v_args text;
begin
  select pg_get_function_identity_arguments(oid) into v_args from pg_proc where pronamespace = 'public'::regnamespace and proname = 'route_plan_write_placements';
  if v_args is distinct from 'p_plan_id uuid, p_stops jsonb, p_routes jsonb, p_unplace jsonb, p_run_id uuid, p_scoped_routes boolean' then
    raise exception 'Stopping: the scoped version is not what is installed (found: %)', coalesce(v_args, 'nothing');
  end if;
end
$guard$;

-- ---- the rollback, verbatim ----
-- Rollback of 20261211100000_route_plan_scoped_routes.sql: route_plan_write_placements back to its 5-argument form (exactly as
-- 20261209100000 made it) and route_plan_apply_optimisation as 20261205110000 made it, then the 6-argument version dropped.
-- Stored routes and placements are not touched.
create function public.route_plan_write_placements(p_plan_id uuid, p_stops jsonb, p_routes jsonb, p_unplace jsonb, p_run_id uuid)
returns integer
language plpgsql
security invoker
set search_path to 'public'
as $$
declare
  v_count int;
  v_status text;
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
  delete from route_plan_routes where plan_id = p_plan_id;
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

revoke execute on function public.route_plan_write_placements(uuid, jsonb, jsonb, jsonb, uuid) from public, anon;
grant execute on function public.route_plan_write_placements(uuid, jsonb, jsonb, jsonb, uuid) to authenticated, service_role;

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
  v_placed := public.route_plan_write_placements(v_plan.id, v_run.result -> 'stops', v_run.result -> 'routes', v_run.result -> 'unscheduled', p_run_id);
  update optimisation_runs set status = 'applied', finished_at = coalesce(finished_at, now()) where id = p_run_id;
  v_after := public.route_plan_snapshot(v_plan.id, 'optimiser', p_run_id, 'Optimised route');
  return jsonb_build_object('placed', v_placed, 'before_revision_id', v_before, 'after_revision_id', v_after);
end;
$$;

drop function public.route_plan_write_placements(uuid, jsonb, jsonb, jsonb, uuid, boolean);

-- ---- end of rollback ----

do $post$
declare v_n int;
begin
  select count(*) into v_n from pg_proc where pronamespace = 'public'::regnamespace and proname = 'route_plan_write_placements';
  if v_n <> 1 then raise exception 'Post-check failed: % write_placements functions', v_n; end if;
  if (select md5(regexp_replace(prosrc, '[[:space:]]+', ' ', 'g')) from pg_proc where pronamespace = 'public'::regnamespace and proname = 'route_plan_write_placements') <> '078d4f67b0971cb1dea7f5829ed1a80f' then raise exception 'Post-check failed: write_placements is not back to the original'; end if;
  if (select md5(regexp_replace(prosrc, '[[:space:]]+', ' ', 'g')) from pg_proc where pronamespace = 'public'::regnamespace and proname = 'route_plan_apply_optimisation') <> 'a738e2c5e2ce7e884ee5f506db9d91c9' then raise exception 'Post-check failed: apply_optimisation is not back to the original'; end if;
end
$post$;

commit;
