-- Routing Planner - driving paths for the map (written 2026-12-04, NOT yet applied anywhere).
-- Requires 20261205110000_route_optimisation (and 20261207100200_route_plan_groups, which last replaced nothing here).
--
-- OptimoRoute can return each route's driving path (get_routes includeRoutePolyline, an encoded polyline). The optimoroute
-- function keeps it in the run's proposal; this adds where an APPLIED route keeps it, so the Organise map can draw the road
-- path of the current plan and of saved versions (route_plan_snapshot copies whole route rows, so versions carry it too).
-- A crew-day changed by hand already loses its route row (route_plan_stops_clear_times), so a stale path never remains.
--
-- Additive: one nullable column, and route_plan_write_placements re-created identically except that it also copies the path.
-- Plus one bug fix to an existing trigger (section 2).
-- No existing row changes. Rollback: supabase/rollbacks/20261209100000_route_plan_route_paths_rollback.sql.

alter table public.route_plan_routes add column polyline text;
alter table public.route_plan_routes add constraint route_plan_routes_polyline_check check (polyline is null or char_length(polyline) <= 200000);
comment on column public.route_plan_routes.polyline is 'Routing: OptimoRoute''s encoded driving path for this crew-day (Google polyline format), or null - the map then joins the stops in order with straight lines.';

-- 1. Applying placements also copies the path.
create or replace function public.route_plan_write_placements(p_plan_id uuid, p_stops jsonb, p_routes jsonb, p_unplace jsonb, p_run_id uuid)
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

-- 2. FIX (found while testing this increment): taking an optimised stop off its crew - dragging it back to "not placed", or
--    deleting its crew-day - failed with route_plan_stops_times_check, because the stop kept its planned times while its
--    crew-day became null (the trigger that clears times runs AFTER the row is checked). An unplaced stop now loses its
--    planned times and driving figures here, in the same BEFORE trigger that already unlocks it.
create or replace function public.route_plan_stops_unlock_unplaced() returns trigger
language plpgsql
set search_path to 'public'
as $$
begin
  if new.crew_day_id is null then
    new.locked := false;
    new.planned_arrival := null;
    new.planned_start := null;
    new.planned_end := null;
    new.travel_minutes := null;
    new.travel_km := null;
  end if;
  return new;
end;
$$;
