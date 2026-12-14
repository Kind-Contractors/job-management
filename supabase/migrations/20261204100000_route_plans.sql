-- Routing Planner phase 2 - manual route plans (written 2026-12-03, NOT yet applied anywhere).
-- Requires 20261203100000_routing_foundations and 20261203110000_routing_constraint_fixes.
--
-- A route plan is a DRAFT schedule for a period: one stop per job occurrence that still needs a visit, placed by the
-- manager on a crew-day (van + people) in an order. Nothing here is visible to technicians. Only publishing turns stops
-- into ordinary booked visits - in ONE transaction, refusing everything if any stop breaks a hard rule, and never twice.
--
-- Additive only: two new tables, five functions, triggers on the new tables and one new trigger on crew_days (from the
-- previous routing migration). No existing table, row, policy or function changes. Publishing writes visits,
-- visit_technicians, activity_events and day order (visits/activities sort_order) through the SAME rules as booking by
-- hand: SECURITY INVOKER, the manager's own RLS, and every existing visit trigger (inactive technicians etc.) applies.
-- Rollback: supabase/rollbacks/20261204100000_route_plans_rollback.sql.

-- 1. Plans ------------------------------------------------------------------------------------------------------------
create table public.route_plans (
  id uuid primary key default gen_random_uuid(),
  period_from date not null,
  period_to date not null,
  status text not null default 'draft',
  -- Bumped by every change to the plan's stops (and to a crew it uses); approval is for one exact revision.
  revision integer not null default 1,
  approved_revision integer,
  approved_at timestamptz,
  approved_by text,
  approval_note text,
  published_at timestamptz,
  published_by text,
  publish_result jsonb,
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint route_plans_period_check check (period_to >= period_from and period_to - period_from <= 62),
  constraint route_plans_status_check check (status in ('draft', 'approved', 'published', 'cancelled')),
  constraint route_plans_approval_check check (
    (status in ('approved', 'published')) = (approved_at is not null and approved_revision is not null)
    or status = 'cancelled'),
  constraint route_plans_published_check check ((status = 'published') = (published_at is not null)),
  constraint route_plans_note_check check (approval_note is null or char_length(approval_note) <= 1000)
);
-- One open (draft/approved) plan per period at a time.
create unique index route_plans_open_period_key on public.route_plans (period_from, period_to) where status in ('draft', 'approved');
comment on table public.route_plans is
  'Routing: a draft schedule for a period, approved for one exact revision and then published (as ordinary visits) once. Internal only; technicians never read it.';

-- 2. Stops: one per job occurrence ---------------------------------------------------------------------------------------
create table public.route_plan_stops (
  id uuid primary key default gen_random_uuid(),
  plan_id uuid not null references public.route_plans (id) on delete restrict,
  job_id uuid not null references public.jobs (id) on delete restrict,
  -- The occurrence it stands for (src/lib/occurrences.ts): its nominal date, or 'YYYY-MM' for a whole-month one.
  occurrence_key text not null,
  nominal_date date,
  -- Dates it may be planned on, and the wider band in which an existing visit already counts as it (duplicate guard).
  window_from date not null,
  window_to date not null,
  match_from date not null,
  match_to date not null,
  -- Where it is placed: a crew-day and its position in that crew's day. Both null = not placed yet.
  crew_day_id uuid references public.crew_days (id) on delete set null,
  sequence integer,
  published_visit_id uuid references public.visits (id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint route_plan_stops_occurrence_key unique (plan_id, job_id, occurrence_key),
  constraint route_plan_stops_key_check check (occurrence_key ~ '^\d{4}-\d{2}(-\d{2})?$'),
  constraint route_plan_stops_window_check check (window_to >= window_from and match_from <= window_from and match_to >= window_to),
  constraint route_plan_stops_placed_check check ((crew_day_id is null) = (sequence is null)),
  constraint route_plan_stops_sequence_check check (sequence is null or sequence >= 1)
);
create index route_plan_stops_crew_day_idx on public.route_plan_stops (crew_day_id) where crew_day_id is not null;
create index route_plan_stops_job_idx on public.route_plan_stops (job_id);
comment on table public.route_plan_stops is
  'Routing: one job occurrence in a route plan and where it is placed (crew-day + order). Becomes a visit only when the plan is published.';

-- 3. RLS, grants, updated_at ------------------------------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array['route_plans', 'route_plan_stops'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('create policy manager_full_access on public.%I for all using (private.current_app_role() = ''manager'') with check (private.current_app_role() = ''manager'')', t);
    execute format('revoke all on public.%I from anon', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated, service_role', t);
    execute format('create trigger jms_set_updated_at before update on public.%I for each row execute function public.jms_set_updated_at()', t);
  end loop;
end;
$$;

-- 4. Guards ----------------------------------------------------------------------------------------------------------------
-- Internal writes (the functions below, and the stop trigger bumping the revision) set this transaction-local flag.
-- Nothing else can set it: the app reaches the database only through PostgREST, one statement per request.
create function private.route_plan_internal() returns boolean
language sql stable
as $$ select coalesce(current_setting('jms.route_plan_internal', true), '') = 'on' $$;
revoke execute on function private.route_plan_internal() from public, anon;
grant execute on function private.route_plan_internal() to authenticated, service_role;

-- Plans: created as a fresh draft; status moves only draft/approved -> cancelled or approved -> draft by hand;
-- approving and publishing happen only through the functions; a published or cancelled plan never changes again.
create function public.route_plans_guard() returns trigger
language plpgsql
set search_path to 'public'
as $$
begin
  if tg_op = 'INSERT' then
    if new.status <> 'draft' or new.revision <> 1 or new.approved_at is not null or new.published_at is not null then
      raise exception 'A new route plan starts as a draft.' using errcode = 'P0001';
    end if;
    return new;
  end if;
  if tg_op = 'DELETE' then
    raise exception 'Route plans are kept. Cancel the plan instead.' using errcode = 'P0001';
  end if;
  if private.route_plan_internal() then
    return new;
  end if;
  if old.status in ('published', 'cancelled') then
    raise exception 'This plan is % and can no longer be changed.', old.status using errcode = 'P0001';
  end if;
  if new.status is distinct from old.status and new.status <> 'cancelled' and not (old.status = 'approved' and new.status = 'draft') then
    raise exception 'Approve and publish a plan with its buttons.' using errcode = 'P0001';
  end if;
  if new.status = 'draft' and old.status = 'approved' then
    new.approved_at := null; new.approved_by := null; new.approved_revision := null; new.approval_note := null;
  end if;
  if new.revision is distinct from old.revision or new.approved_revision is distinct from old.approved_revision
     or new.approved_at is distinct from old.approved_at or new.published_at is distinct from old.published_at
     or new.period_from is distinct from old.period_from or new.period_to is distinct from old.period_to then
    raise exception 'That part of a plan cannot be edited directly.' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
revoke execute on function public.route_plans_guard() from public, anon;
create trigger route_plans_guard
  before insert or update or delete on public.route_plans
  for each row execute function public.route_plans_guard();

-- Stops: only in an open plan; every change bumps the plan's revision and takes back an approval (a changed plan must
-- be approved again). The publish function itself is exempt (it only fills published_visit_id).
create function public.route_plan_stops_guard() returns trigger
language plpgsql
set search_path to 'public'
as $$
declare
  v_plan_id uuid;
  v_status text;
begin
  -- NEW is only read for INSERT/UPDATE and OLD only for UPDATE/DELETE (nested IFs: SQL does not promise short-circuit AND).
  if tg_op = 'DELETE' then v_plan_id := old.plan_id; else v_plan_id := new.plan_id; end if;
  if private.route_plan_internal() then
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;
  -- A crew-day being deleted clears crew_day_id here (on delete set null); the stop is then simply not placed.
  if tg_op = 'UPDATE' then
    if new.crew_day_id is null then
      new.sequence := null;
    end if;
  end if;
  select status into v_status from route_plans where id = v_plan_id for update;
  -- A cancelled plan's stops follow their crew-day being deleted (unplaced), and nothing else.
  if v_status = 'cancelled' and tg_op = 'UPDATE' then
    if new.crew_day_id is null and old.crew_day_id is not null and new.published_visit_id is not distinct from old.published_visit_id then
      return new;
    end if;
  end if;
  if v_status in ('published', 'cancelled') then
    raise exception 'This plan is % and can no longer be changed.', v_status using errcode = 'P0001';
  end if;
  if tg_op = 'UPDATE' then
    if new.plan_id <> old.plan_id or new.job_id <> old.job_id or new.occurrence_key <> old.occurrence_key
       or new.published_visit_id is distinct from old.published_visit_id then
      raise exception 'A stop''s job and occurrence cannot be changed.' using errcode = 'P0001';
    end if;
  elsif tg_op = 'INSERT' then
    if new.published_visit_id is not null then
      raise exception 'A new stop cannot already be published.' using errcode = 'P0001';
    end if;
  end if;
  perform set_config('jms.route_plan_internal', 'on', true);
  update route_plans
     set revision = revision + 1,
         status = case when status = 'approved' then 'draft' else status end,
         approved_at = case when status = 'approved' then null else approved_at end,
         approved_by = case when status = 'approved' then null else approved_by end,
         approved_revision = case when status = 'approved' then null else approved_revision end,
         approval_note = case when status = 'approved' then null else approval_note end
   where id = v_plan_id;
  perform set_config('jms.route_plan_internal', 'off', true);
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;
revoke execute on function public.route_plan_stops_guard() from public, anon;
create trigger route_plan_stops_guard
  before insert or update or delete on public.route_plan_stops
  for each row execute function public.route_plan_stops_guard();

-- Crews used by a plan: changing the people or van takes back that plan's approval; a crew used by a PUBLISHED plan is
-- history (its visits exist) and is not changed here - change the visits on the Schedule instead.
create function public.crew_days_plan_guard() returns trigger
language plpgsql
set search_path to 'public'
as $$
begin
  if exists (select 1 from route_plan_stops s join route_plans p on p.id = s.plan_id
             where s.crew_day_id = old.id and p.status = 'published') then
    raise exception 'This crew''s day has been published. Change its visits on the Schedule instead.' using errcode = 'P0001';
  end if;
  if tg_op = 'UPDATE' then
    perform set_config('jms.route_plan_internal', 'on', true);
    update route_plans p
       set revision = p.revision + 1, status = 'draft', approved_at = null, approved_by = null, approved_revision = null, approval_note = null
     where p.status = 'approved' and exists (select 1 from route_plan_stops s where s.plan_id = p.id and s.crew_day_id = old.id);
    update route_plans p
       set revision = p.revision + 1
     where p.status = 'draft' and exists (select 1 from route_plan_stops s where s.plan_id = p.id and s.crew_day_id = old.id);
    perform set_config('jms.route_plan_internal', 'off', true);
    return new;
  end if;
  return old;
end;
$$;
revoke execute on function public.crew_days_plan_guard() from public, anon;
create trigger crew_days_plan_guard
  before update of work_date, van_id, lead_technician_id, second_technician_id or delete on public.crew_days
  for each row execute function public.crew_days_plan_guard();

-- 5. Hard rules (the same ones the app shows as blocking) -----------------------------------------------------------------
-- One row per broken rule for the plan's PLACED stops. Unplaced stops are simply not booked, so they block nothing.
create function public.route_plan_blocking_issues(p_plan_id uuid)
returns table (stop_id uuid, rule text, message text)
language sql
stable
security invoker
set search_path to 'public'
as $$
  with s as (
    select st.*, cd.work_date, cd.van_id, cd.lead_technician_id, cd.second_technician_id, j.lifecycle_status, j.building_id,
           pr.status as profile_status, pr.min_crew, pr.duration_1p_min, pr.duration_2p_min, pr.preferred_technician_id, pr.preference_strength
    from route_plan_stops st
    join crew_days cd on cd.id = st.crew_day_id
    join jobs j on j.id = st.job_id
    left join job_routing_profiles pr on pr.job_id = st.job_id
    where st.plan_id = p_plan_id
  )
  select s.id, 'job_not_active', 'The job is no longer active.' from s where s.lifecycle_status <> 'active'
  union all
  select s.id, 'not_approved', 'Its routing details are not approved.' from s where s.profile_status is distinct from 'approved'
  union all
  select s.id, 'outside_window', 'Placed on ' || to_char(s.work_date, 'DD/MM') || ', outside its allowed dates ('
         || to_char(s.window_from, 'DD/MM') || '-' || to_char(s.window_to, 'DD/MM') || ').'
  from s where s.work_date not between s.window_from and s.window_to
  union all
  select s.id, 'needs_two', 'Needs two people but the crew has one.' from s where s.min_crew = 2 and s.second_technician_id is null
  union all
  select s.id, 'no_duration', 'Has no time on site for this crew size.' from s
  where (case when s.second_technician_id is null then s.duration_1p_min else coalesce(s.duration_2p_min, case when s.min_crew = 2 then null else s.duration_1p_min end) end) is null
  union all
  select s.id, 'required_technician', 'Must be done by a named technician who is not on this crew.' from s
  where s.preference_strength = 'required' and s.preferred_technician_id is not null
    and s.preferred_technician_id not in (s.lead_technician_id, coalesce(s.second_technician_id, s.lead_technician_id))
  union all
  select s.id, 'missing_equipment', 'The van does not carry: ' || string_agg(c.label, ', ' order by c.label) || '.' from s
  join job_required_capabilities r on r.job_id = s.job_id
  join capabilities c on c.id = r.capability_id and c.kind = 'equipment'
  where not exists (select 1 from van_capabilities vc where vc.van_id = s.van_id and vc.capability_id = c.id)
  group by s.id
  union all
  select s.id, 'missing_ticket', 'Nobody on the crew holds: ' || string_agg(c.label, ', ' order by c.label) || '.' from s
  join job_required_capabilities r on r.job_id = s.job_id
  join capabilities c on c.id = r.capability_id and c.kind = 'ticket'
  where not exists (select 1 from technician_capabilities tc
                    where tc.capability_id = c.id
                      and tc.technician_id in (s.lead_technician_id, coalesce(s.second_technician_id, s.lead_technician_id))
                      and (tc.expires_on is null or tc.expires_on >= s.work_date))
  group by s.id
  union all
  select s.id, 'inactive_crew', 'Someone on the crew, or the van, is no longer active.' from s
  where exists (select 1 from technicians t where t.id in (s.lead_technician_id, coalesce(s.second_technician_id, s.lead_technician_id)) and t.is_active is not true)
     or not exists (select 1 from vans v where v.id = s.van_id and v.is_active)
  union all
  select s.id, 'too_tall', 'The van is taller than the site''s height limit.' from s
  join vans v on v.id = s.van_id
  join building_routing br on br.building_id = s.building_id
  where v.height_m is not null and br.vehicle_height_limit_m is not null and v.height_m > br.vehicle_height_limit_m
  union all
  select s.id, 'already_booked', 'The job already has a visit on ' || to_char(min(v.scheduled_date), 'DD/MM') || ' for this occurrence.' from s
  join visits v on v.job_id = s.job_id and v.status <> 'cancelled' and v.scheduled_date between s.match_from and s.match_to
   and v.id is distinct from s.published_visit_id
  group by s.id
  union all
  select st.id, 'duplicate_in_plan', 'Another stop in this plan is for the same job on the same day.' from route_plan_stops st
  join route_plan_stops o on o.plan_id = st.plan_id and o.job_id = st.job_id and o.id <> st.id
  join crew_days a on a.id = st.crew_day_id
  join crew_days b on b.id = o.crew_day_id and b.work_date = a.work_date
  where st.plan_id = p_plan_id
$$;
revoke execute on function public.route_plan_blocking_issues(uuid) from public, anon;
grant execute on function public.route_plan_blocking_issues(uuid) to authenticated, service_role;

-- 6. Placing stops (drag and drop saves through this: all moved stops in one transaction) ------------------------------
create function public.route_plan_place_stops(p_plan_id uuid, p_items jsonb)
returns void
language plpgsql
security invoker
set search_path to 'public'
as $$
declare
  v_count int;
  v_updated int;
begin
  if private.current_app_role() is distinct from 'manager' then
    raise exception 'Not authorized.' using errcode = 'P0001';
  end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'Nothing to place.' using errcode = 'P0001';
  end if;
  v_count := jsonb_array_length(p_items);
  if (select count(distinct e ->> 'stop_id') from jsonb_array_elements(p_items) e) <> v_count then
    raise exception 'A stop appears more than once.' using errcode = 'P0001';
  end if;
  update route_plan_stops st
     set crew_day_id = nullif(e ->> 'crew_day_id', '')::uuid,
         sequence = nullif(e ->> 'sequence', '')::int
    from jsonb_array_elements(p_items) e
   where st.id = (e ->> 'stop_id')::uuid and st.plan_id = p_plan_id;
  get diagnostics v_updated = row_count;
  if v_updated <> v_count then
    raise exception 'The plan has changed since it was loaded. Refresh and try again.' using errcode = 'P0001';
  end if;
end;
$$;
revoke execute on function public.route_plan_place_stops(uuid, jsonb) from public, anon;
grant execute on function public.route_plan_place_stops(uuid, jsonb) to authenticated, service_role;

-- 7. Approving one exact revision ---------------------------------------------------------------------------------------------
create function public.route_plan_approve(p_plan_id uuid, p_revision integer, p_note text default null)
returns void
language plpgsql
security invoker
set search_path to 'public'
as $$
declare
  v_plan route_plans%rowtype;
  v_issue record;
begin
  if private.current_app_role() is distinct from 'manager' then
    raise exception 'Not authorized.' using errcode = 'P0001';
  end if;
  select * into v_plan from route_plans where id = p_plan_id for update;
  if not found then raise exception 'This plan no longer exists.' using errcode = 'P0001'; end if;
  if v_plan.status <> 'draft' then raise exception 'Only a draft plan can be approved (this one is %).', v_plan.status using errcode = 'P0001'; end if;
  if v_plan.revision <> p_revision then
    raise exception 'The plan has changed since it was checked. Refresh and approve again.' using errcode = 'P0001';
  end if;
  if not exists (select 1 from route_plan_stops where plan_id = p_plan_id and crew_day_id is not null) then
    raise exception 'Place at least one visit before approving.' using errcode = 'P0001';
  end if;
  select * into v_issue from public.route_plan_blocking_issues(p_plan_id) limit 1;
  if found then
    raise exception 'Cannot approve: %', v_issue.message using errcode = 'P0001';
  end if;
  perform set_config('jms.route_plan_internal', 'on', true);
  update route_plans
     set status = 'approved', approved_revision = revision, approved_at = now(),
         approved_by = coalesce(nullif(auth.jwt() ->> 'email', ''), 'unknown'),
         approval_note = nullif(btrim(coalesce(p_note, '')), '')
   where id = p_plan_id;
  perform set_config('jms.route_plan_internal', 'off', true);
end;
$$;
revoke execute on function public.route_plan_approve(uuid, integer, text) from public, anon;
grant execute on function public.route_plan_approve(uuid, integer, text) to authenticated, service_role;

-- 8. Publishing: approved revision -> ordinary booked visits, all or nothing, once ------------------------------------------
-- Locks: the plan row, then each affected date's day-order lock (the one set_day_order takes) in date order, then each
-- job's row in id order. Re-checks every hard rule under those locks. For each placed stop, in date / van / position
-- order: a booked visit (lead = visits.technician_id, second = visit_technicians), an activity event, and its place in the
-- day: everything already on that date keeps its relative order and the published stops follow it in route order.
-- A published plan returns its stored result again and changes nothing (safe to retry after a lost response).
create function public.route_plan_publish(p_plan_id uuid, p_revision integer)
returns jsonb
language plpgsql
security invoker
set search_path to 'public'
as $$
declare
  v_plan route_plans%rowtype;
  v_issue record;
  v_date date;
  v_stop record;
  v_visit uuid;
  v_actor text := coalesce(nullif(auth.jwt() ->> 'email', ''), 'unknown');
  v_now timestamptz := now();
  v_created int := 0;
  v_dates date[];
  v_next numeric;
  v_result jsonb;
begin
  if private.current_app_role() is distinct from 'manager' then
    raise exception 'Not authorized.' using errcode = 'P0001';
  end if;
  select * into v_plan from route_plans where id = p_plan_id for update;
  if not found then raise exception 'This plan no longer exists.' using errcode = 'P0001'; end if;
  if v_plan.status = 'published' then
    return v_plan.publish_result || jsonb_build_object('already_published', true);
  end if;
  if v_plan.status <> 'approved' then
    raise exception 'Approve the plan before publishing it.' using errcode = 'P0001';
  end if;
  if v_plan.revision <> p_revision or v_plan.approved_revision <> v_plan.revision then
    raise exception 'The plan has changed since it was approved. Check it and approve it again.' using errcode = 'P0001';
  end if;

  select coalesce(array_agg(distinct cd.work_date order by cd.work_date), '{}') into v_dates
  from route_plan_stops st join crew_days cd on cd.id = st.crew_day_id
  where st.plan_id = p_plan_id;
  if cardinality(v_dates) = 0 then
    raise exception 'There is nothing placed to publish.' using errcode = 'P0001';
  end if;
  foreach v_date in array v_dates loop
    perform pg_advisory_xact_lock(hashtextextended('day-order:' || v_date::text, 0));
  end loop;
  perform 1 from jobs where id in (select job_id from route_plan_stops where plan_id = p_plan_id and crew_day_id is not null)
   order by id for update;

  select * into v_issue from public.route_plan_blocking_issues(p_plan_id) limit 1;
  if found then
    raise exception 'Cannot publish: %', v_issue.message using errcode = 'P0001';
  end if;

  perform set_config('jms.route_plan_internal', 'on', true);
  foreach v_date in array v_dates loop
    -- Number what is already on the day 1..n in its current order (as the Schedule shows it), so it keeps its order.
    with live as (
      select 'visit' as kind, v.id, v.sort_order, v.created_at from visits v join jobs j on j.id = v.job_id
       where v.scheduled_date = v_date and v.status <> 'cancelled' and j.lifecycle_status = 'active'
      union all
      select 'activity', a.id, a.sort_order, a.created_at from activities a where a.scheduled_date = v_date and a.cancelled_at is null
    ), ordered as (
      select kind, id, row_number() over (order by sort_order asc nulls last, created_at asc, id) as ord from live
    )
    update visits v set sort_order = o.ord from ordered o where o.kind = 'visit' and v.id = o.id and v.sort_order is distinct from o.ord;
    with live as (
      select 'visit' as kind, v.id, v.sort_order, v.created_at from visits v join jobs j on j.id = v.job_id
       where v.scheduled_date = v_date and v.status <> 'cancelled' and j.lifecycle_status = 'active'
      union all
      select 'activity', a.id, a.sort_order, a.created_at from activities a where a.scheduled_date = v_date and a.cancelled_at is null
    ), ordered as (
      select kind, id, row_number() over (order by sort_order asc nulls last, created_at asc, id) as ord from live
    )
    update activities a set sort_order = o.ord from ordered o where o.kind = 'activity' and a.id = o.id and a.sort_order is distinct from o.ord;
    select coalesce(max(x), 0) into v_next from (
      select v.sort_order as x from visits v join jobs j on j.id = v.job_id
       where v.scheduled_date = v_date and v.status <> 'cancelled' and j.lifecycle_status = 'active'
      union all
      select a.sort_order from activities a where a.scheduled_date = v_date and a.cancelled_at is null
    ) m;

    for v_stop in
      select st.id, st.job_id, cd.lead_technician_id, cd.second_technician_id
      from route_plan_stops st
      join crew_days cd on cd.id = st.crew_day_id
      join vans vn on vn.id = cd.van_id
      where st.plan_id = p_plan_id and cd.work_date = v_date
      order by lower(vn.name), vn.id, st.sequence, st.id
    loop
      v_next := v_next + 1;
      insert into visits (job_id, technician_id, scheduled_date, status, sort_order)
      values (v_stop.job_id, v_stop.lead_technician_id, v_date, 'booked', v_next)
      returning id into v_visit;
      if v_stop.second_technician_id is not null then
        insert into visit_technicians (visit_id, technician_id) values (v_visit, v_stop.second_technician_id);
      end if;
      update route_plan_stops set published_visit_id = v_visit where id = v_stop.id;
      insert into activity_events (entity_type, entity_id, event_type, detail, actor, occurred_at)
      values ('visit', v_visit, 'visit_created', 'Booked from the route plan for '
              || to_char(v_plan.period_from, 'DD/MM/YYYY') || '-' || to_char(v_plan.period_to, 'DD/MM/YYYY'), v_actor, v_now);
      v_created := v_created + 1;
    end loop;
  end loop;

  v_result := jsonb_build_object('visits_created', v_created, 'dates', to_jsonb(v_dates), 'published_at', v_now);
  update route_plans set status = 'published', published_at = v_now, published_by = v_actor, publish_result = v_result
   where id = p_plan_id;
  perform set_config('jms.route_plan_internal', 'off', true);
  return v_result;
end;
$$;
revoke execute on function public.route_plan_publish(uuid, integer) from public, anon;
grant execute on function public.route_plan_publish(uuid, integer) to authenticated, service_role;
