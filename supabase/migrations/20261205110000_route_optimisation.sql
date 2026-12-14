-- Routing Planner phase 4 - OptimoRoute optimisation records, plan revisions and locks (written 2026-12-03, NOT yet applied).
-- Requires 20261204100000_route_plans and 20261204110000_route_plans_fixes.
--
-- JMS stays the source of truth. The optimoroute Edge Function sends a DRAFT plan's approved planning data to OptimoRoute,
-- and stores what comes back as a PROPOSAL on its optimisation run. Nothing in the plan changes until the manager applies
-- the proposal; applying first saves the plan as it was (a revision that can be restored), so the manager's own edits are
-- never lost, and it is refused if the plan changed while OptimoRoute was working. Approved/published plans are never
-- touched (optimising and applying need a draft). Nothing is ever published or sent to drivers from OptimoRoute.
--
-- Additive: new columns on route_plan_stops (lock + planned times), three new tables, three functions, one trigger.
-- No existing data changes. Rollback: supabase/rollbacks/20261205110000_route_optimisation_rollback.sql.

-- 1. Locks and planned times on stops ---------------------------------------------------------------------------------
alter table public.route_plan_stops
  add column locked boolean not null default false,
  add column planned_arrival time without time zone,
  add column planned_start time without time zone,
  add column planned_end time without time zone,
  add column travel_minutes integer,
  add column travel_km numeric(8, 2),
  add constraint route_plan_stops_lock_check check (not locked or crew_day_id is not null),
  add constraint route_plan_stops_times_check check (
    (planned_start is null or crew_day_id is not null)
    and (planned_end is null or planned_start is null or planned_end >= planned_start)
    and (travel_minutes is null or travel_minutes >= 0) and (travel_km is null or travel_km >= 0));
comment on column public.route_plan_stops.locked is 'Locked to its crew-day: re-optimising keeps it on this van and day.';
comment on column public.route_plan_stops.planned_start is 'Estimated start of work from the applied optimisation; cleared when the crew''s day is changed by hand.';

-- 2. Route summary per crew-day (from the applied optimisation) --------------------------------------------------------
create table public.route_plan_routes (
  id uuid primary key default gen_random_uuid(),
  plan_id uuid not null references public.route_plans (id) on delete restrict,
  crew_day_id uuid not null references public.crew_days (id) on delete cascade,
  run_id uuid,
  leave_yard time without time zone,
  back_at_yard time without time zone,
  drive_minutes integer,
  distance_km numeric(8, 2),
  route_minutes integer,
  created_at timestamptz not null default now(),
  constraint route_plan_routes_crew_key unique (plan_id, crew_day_id),
  constraint route_plan_routes_numbers_check check ((drive_minutes is null or drive_minutes >= 0) and (route_minutes is null or route_minutes >= 0) and (distance_km is null or distance_km >= 0))
);
comment on table public.route_plan_routes is 'Routing: estimated leave/return times, driving and distance for one crew-day, from the applied optimisation.';

-- 3. Revisions: snapshots of a plan's placements --------------------------------------------------------------------------
create table public.route_plan_revisions (
  id uuid primary key default gen_random_uuid(),
  plan_id uuid not null references public.route_plans (id) on delete restrict,
  snapshot_no integer not null,
  source text not null,
  plan_revision integer not null,
  run_id uuid,
  label text,
  -- [{stop_id, crew_day_id, sequence, locked, planned_arrival, planned_start, planned_end, travel_minutes, travel_km}]
  stops jsonb not null,
  routes jsonb not null default '[]'::jsonb,
  created_by text,
  created_at timestamptz not null default now(),
  constraint route_plan_revisions_no_key unique (plan_id, snapshot_no),
  constraint route_plan_revisions_source_check check (source in ('before_optimisation', 'optimiser', 'before_restore', 'restored')),
  constraint route_plan_revisions_stops_check check (jsonb_typeof(stops) = 'array')
);
comment on table public.route_plan_revisions is 'Routing: a saved copy of a plan''s placements (before and after each optimisation or restore), so no version is ever lost.';

-- 4. Optimisation runs --------------------------------------------------------------------------------------------------
create table public.optimisation_runs (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null,
  plan_id uuid not null references public.route_plans (id) on delete restrict,
  base_revision integer not null,
  status text not null default 'sending',
  mode text,
  period_from date not null,
  period_to date not null,
  planning_ids jsonb not null default '[]'::jsonb,
  -- { "<orderNo>": { "stop_id": ..., "duration": minutes } } - what was sent, to map the answer back and to delete afterwards.
  sent_orders jsonb not null default '{}'::jsonb,
  sent_drivers jsonb not null default '[]'::jsonb,
  excluded jsonb not null default '[]'::jsonb,
  result jsonb,
  orders_deleted boolean not null default false,
  error_code text,
  error text,
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  finished_at timestamptz,
  constraint optimisation_runs_request_key unique (request_id),
  constraint optimisation_runs_status_check check (status in ('sending', 'planning', 'proposed', 'applied', 'discarded', 'failed', 'cancelled')),
  constraint optimisation_runs_mode_check check (mode is null or mode in ('weekly', 'daily')),
  constraint optimisation_runs_period_check check (period_to >= period_from and period_to - period_from <= 13),
  constraint optimisation_runs_error_check check (error is null or char_length(error) <= 1000)
);
create unique index optimisation_runs_one_active on public.optimisation_runs (plan_id) where status in ('sending', 'planning');
create index optimisation_runs_plan_idx on public.optimisation_runs (plan_id, created_at desc);
comment on table public.optimisation_runs is
  'Routing: one OptimoRoute optimisation of a draft plan - what was sent, what was left out and why, and the proposal that came back (applied only by the manager).';

do $$
declare
  t text;
begin
  foreach t in array array['route_plan_routes', 'route_plan_revisions', 'optimisation_runs'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('create policy manager_full_access on public.%I for all using (private.current_app_role() = ''manager'') with check (private.current_app_role() = ''manager'')', t);
    execute format('revoke all on public.%I from anon', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated, service_role', t);
  end loop;
  execute 'create trigger jms_set_updated_at before update on public.optimisation_runs for each row execute function public.jms_set_updated_at()';
end;
$$;

-- 5. Moving a stop by hand makes the estimated times of the crews it left and joined out of date: clear them -------------
create function public.route_plan_stops_clear_times() returns trigger
language plpgsql
set search_path to 'public'
as $$
begin
  if coalesce(current_setting('jms.route_plan_internal', true), '') = 'on' then
    return null;
  end if;
  if new.crew_day_id is not distinct from old.crew_day_id and new.sequence is not distinct from old.sequence then
    return null;
  end if;
  perform set_config('jms.route_plan_internal', 'on', true);
  update route_plan_stops
     set planned_arrival = null, planned_start = null, planned_end = null, travel_minutes = null, travel_km = null
   where plan_id = new.plan_id
     and (crew_day_id in (old.crew_day_id, new.crew_day_id) or id = new.id);
  delete from route_plan_routes where plan_id = new.plan_id and crew_day_id in (old.crew_day_id, new.crew_day_id);
  perform set_config('jms.route_plan_internal', 'off', true);
  return null;
end;
$$;
revoke execute on function public.route_plan_stops_clear_times() from public, anon;
create trigger route_plan_stops_clear_times
  after update of crew_day_id, sequence on public.route_plan_stops
  for each row execute function public.route_plan_stops_clear_times();

-- A stop taken off its crew (by hand, or because its crew-day was deleted) cannot stay locked.
create function public.route_plan_stops_unlock_unplaced() returns trigger
language plpgsql
set search_path to 'public'
as $$
begin
  if new.crew_day_id is null then
    new.locked := false;
  end if;
  return new;
end;
$$;
revoke execute on function public.route_plan_stops_unlock_unplaced() from public, anon;
create trigger route_plan_stops_unlock_unplaced
  before insert or update on public.route_plan_stops
  for each row execute function public.route_plan_stops_unlock_unplaced();

-- 6. Snapshot helper -------------------------------------------------------------------------------------------------------
create function public.route_plan_snapshot(p_plan_id uuid, p_source text, p_run_id uuid, p_label text)
returns uuid
language plpgsql
security invoker
set search_path to 'public'
as $$
declare
  v_id uuid;
begin
  insert into route_plan_revisions (plan_id, snapshot_no, source, plan_revision, run_id, label, stops, routes, created_by)
  select p_plan_id,
         coalesce((select max(snapshot_no) from route_plan_revisions where plan_id = p_plan_id), 0) + 1,
         p_source, p.revision, p_run_id, p_label,
         coalesce((select jsonb_agg(jsonb_build_object(
                     'stop_id', s.id, 'crew_day_id', s.crew_day_id, 'sequence', s.sequence, 'locked', s.locked,
                     'planned_arrival', s.planned_arrival, 'planned_start', s.planned_start, 'planned_end', s.planned_end,
                     'travel_minutes', s.travel_minutes, 'travel_km', s.travel_km) order by s.id)
                   from route_plan_stops s where s.plan_id = p_plan_id and s.published_visit_id is null), '[]'::jsonb),
         coalesce((select jsonb_agg(to_jsonb(r) - 'id' - 'plan_id' - 'created_at') from route_plan_routes r where r.plan_id = p_plan_id), '[]'::jsonb),
         coalesce(nullif(auth.jwt() ->> 'email', ''), 'unknown')
  from route_plans p where p.id = p_plan_id
  returning id into v_id;
  return v_id;
end;
$$;
revoke execute on function public.route_plan_snapshot(uuid, text, uuid, text) from public, anon;
grant execute on function public.route_plan_snapshot(uuid, text, uuid, text) to authenticated, service_role;

-- Writes a set of placements (from a proposal or a snapshot) onto the plan's stops, in one go. Internal to the two
-- functions below; the plan must already be locked and checked by the caller.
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
  insert into route_plan_routes (plan_id, crew_day_id, run_id, leave_yard, back_at_yard, drive_minutes, distance_km, route_minutes)
  select p_plan_id, (r ->> 'crew_day_id')::uuid, p_run_id, nullif(r ->> 'leave_yard', '')::time, nullif(r ->> 'back_at_yard', '')::time,
         nullif(r ->> 'drive_minutes', '')::int, nullif(r ->> 'distance_km', '')::numeric, nullif(r ->> 'route_minutes', '')::int
  from jsonb_array_elements(coalesce(p_routes, '[]'::jsonb)) r
  where exists (select 1 from crew_days c where c.id = (r ->> 'crew_day_id')::uuid);
  -- One revision step for the whole change (the stop guard was bypassed row by row).
  update route_plans set revision = revision + 1 where id = p_plan_id;
  perform set_config('jms.route_plan_internal', 'off', true);
  return v_count;
end;
$$;
-- Callable by managers (it checks the role and that the plan is a draft itself): it is no more powerful than dragging stops,
-- and the apply/restore functions call it as the signed-in manager.
revoke execute on function public.route_plan_write_placements(uuid, jsonb, jsonb, jsonb, uuid) from public, anon;
grant execute on function public.route_plan_write_placements(uuid, jsonb, jsonb, jsonb, uuid) to authenticated, service_role;

-- 7. Applying a proposal -------------------------------------------------------------------------------------------------
create function public.route_plan_apply_optimisation(p_run_id uuid, p_plan_revision integer)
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
revoke execute on function public.route_plan_apply_optimisation(uuid, integer) from public, anon;
grant execute on function public.route_plan_apply_optimisation(uuid, integer) to authenticated, service_role;

-- 8. Restoring a saved revision -------------------------------------------------------------------------------------------
create function public.route_plan_restore_revision(p_revision_id uuid, p_plan_revision integer)
returns jsonb
language plpgsql
security invoker
set search_path to 'public'
as $$
declare
  v_rev route_plan_revisions%rowtype;
  v_plan route_plans%rowtype;
  v_placed int;
begin
  if private.current_app_role() is distinct from 'manager' then
    raise exception 'Not authorized.' using errcode = 'P0001';
  end if;
  select * into v_rev from route_plan_revisions where id = p_revision_id;
  if not found then raise exception 'That saved version no longer exists.' using errcode = 'P0001'; end if;
  select * into v_plan from route_plans where id = v_rev.plan_id for update;
  if v_plan.status <> 'draft' then
    raise exception 'Only a draft plan can be changed (this one is %). Reopen it first.', v_plan.status using errcode = 'P0001';
  end if;
  if v_plan.revision <> p_plan_revision then
    raise exception 'The plan has changed since it was loaded. Refresh and try again.' using errcode = 'P0001';
  end if;
  perform public.route_plan_snapshot(v_plan.id, 'before_restore', null, 'Before restoring version ' || v_rev.snapshot_no);
  -- Stops added to the plan after the snapshot are left as they are; stops in the snapshot are put back.
  v_placed := public.route_plan_write_placements(
    v_plan.id,
    coalesce((select jsonb_agg(e) from jsonb_array_elements(v_rev.stops) e
              where exists (select 1 from route_plan_stops s where s.id = (e ->> 'stop_id')::uuid and s.published_visit_id is null)
                and ((e ->> 'crew_day_id') is null or exists (select 1 from crew_days c where c.id = (e ->> 'crew_day_id')::uuid))), '[]'::jsonb),
    v_rev.routes, '[]'::jsonb, v_rev.run_id);
  perform public.route_plan_snapshot(v_plan.id, 'restored', v_rev.run_id, 'Restored version ' || v_rev.snapshot_no);
  return jsonb_build_object('placed', v_placed);
end;
$$;
revoke execute on function public.route_plan_restore_revision(uuid, integer) from public, anon;
grant execute on function public.route_plan_restore_revision(uuid, integer) to authenticated, service_role;
