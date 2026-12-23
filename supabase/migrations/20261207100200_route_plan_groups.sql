-- Routing Planner - geographic groups on a route plan (written 2026-12-04, NOT yet applied anywhere).
-- Requires 20261204100000_route_plans, 20261204110000_route_plans_fixes, 20261205110000_route_optimisation and
-- 20261206100000_planning_areas.
--
-- A group is a set of a DRAFT plan's stops that sit close together (by planning area and/or real distance). It is purely
-- geographic: it has no date, crew, van or order, and saving groups never changes where or when a stop is placed, its
-- lock, or its times. Groups are saved only through route_plan_save_groups (one transaction, refused if the plan changed
-- since it was loaded), which snapshots the plan before and after, exactly like applying an optimisation - so every
-- grouping can be restored. Nothing is ever approved or published by grouping.
--
-- Additive: one new table, one new column on route_plan_stops, one new column + widened source list on
-- route_plan_revisions, two new functions, and new versions of route_plan_snapshot / route_plan_restore_revision that
-- also carry groups (snapshots made before this migration have groups = null and restoring them leaves groups alone).
-- No existing row changes. Rollback: supabase/rollbacks/20261207100200_route_plan_groups_rollback.sql.

-- 1. Groups ----------------------------------------------------------------------------------------------------------------
create table public.route_plan_groups (
  id uuid primary key default gen_random_uuid(),
  plan_id uuid not null references public.route_plans (id) on delete restrict,
  name text not null,
  colour text not null,
  -- The planning area it was built from, if any (a label only: membership is by the stops' own group_id).
  area_id uuid references public.planning_areas (id) on delete set null,
  sort_order integer not null default 0,
  -- 'suggested' = made by the grouping suggestion (then possibly edited); 'manual' = made by hand from selected stops.
  source text not null default 'manual',
  -- Why these stops are together, in plain words (e.g. "Area East · 4 visits within 2.3 km").
  basis text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint route_plan_groups_plan_key unique (id, plan_id),
  constraint route_plan_groups_name_check check (char_length(btrim(name)) between 1 and 80),
  constraint route_plan_groups_colour_check check (colour ~ '^#[0-9A-Fa-f]{6}$'),
  constraint route_plan_groups_source_check check (source in ('suggested', 'manual')),
  constraint route_plan_groups_basis_check check (basis is null or char_length(basis) <= 300)
);
create unique index route_plan_groups_name_key on public.route_plan_groups (plan_id, lower(btrim(name)));
comment on table public.route_plan_groups is
  'Routing: a geographic group of a draft route plan''s stops (no date or crew). Saved only via route_plan_save_groups. Internal only.';

alter table public.route_plan_groups enable row level security;
create policy manager_full_access on public.route_plan_groups
  for all using (private.current_app_role() = 'manager') with check (private.current_app_role() = 'manager');
revoke all on public.route_plan_groups from anon;
grant select, insert, update, delete on public.route_plan_groups to authenticated, service_role;
create trigger jms_set_updated_at before update on public.route_plan_groups
  for each row execute function public.jms_set_updated_at();

-- Written only by the functions below (they set the transaction-local internal flag), so every change is snapshotted.
create function public.route_plan_groups_guard() returns trigger
language plpgsql
set search_path to 'public'
as $$
begin
  if coalesce(current_setting('jms.route_plan_internal', true), '') = 'on' then
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;
  -- A planning area being deleted clears its label on groups (on delete set null); that alone is allowed.
  if tg_op = 'UPDATE' then
    if new.area_id is null and old.area_id is not null
       and (to_jsonb(new) - 'area_id' - 'updated_at') = (to_jsonb(old) - 'area_id' - 'updated_at') then
      return new;
    end if;
  end if;
  raise exception 'Groups are changed with Save groups on the Organise tab.' using errcode = 'P0001';
end;
$$;
revoke execute on function public.route_plan_groups_guard() from public, anon;
create trigger route_plan_groups_guard
  before insert or update or delete on public.route_plan_groups
  for each row execute function public.route_plan_groups_guard();

-- 2. A stop's group (same plan only - the composite key makes a group from another plan impossible) ---------------------
alter table public.route_plan_stops add column group_id uuid;
alter table public.route_plan_stops
  add constraint route_plan_stops_group_fkey foreign key (group_id, plan_id)
  references public.route_plan_groups (id, plan_id) on delete set null (group_id);
create index route_plan_stops_group_idx on public.route_plan_stops (group_id) where group_id is not null;
comment on column public.route_plan_stops.group_id is 'Routing: the geographic group the stop is in (route_plan_groups), or null. Independent of its crew-day.';

-- 3. Revisions also keep the groups ---------------------------------------------------------------------------------------
alter table public.route_plan_revisions add column groups jsonb;
alter table public.route_plan_revisions drop constraint route_plan_revisions_source_check;
alter table public.route_plan_revisions add constraint route_plan_revisions_source_check
  check (source in ('before_optimisation', 'optimiser', 'before_restore', 'restored', 'before_grouping', 'grouping'));
alter table public.route_plan_revisions add constraint route_plan_revisions_groups_check
  check (groups is null or jsonb_typeof(groups) = 'array');
comment on column public.route_plan_revisions.groups is 'The plan''s groups when the snapshot was taken (null for snapshots made before groups existed).';

create or replace function public.route_plan_snapshot(p_plan_id uuid, p_source text, p_run_id uuid, p_label text)
returns uuid
language plpgsql
security invoker
set search_path to 'public'
as $$
declare
  v_id uuid;
begin
  insert into route_plan_revisions (plan_id, snapshot_no, source, plan_revision, run_id, label, stops, routes, groups, created_by)
  select p_plan_id,
         coalesce((select max(snapshot_no) from route_plan_revisions where plan_id = p_plan_id), 0) + 1,
         p_source, p.revision, p_run_id, p_label,
         coalesce((select jsonb_agg(jsonb_build_object(
                     'stop_id', s.id, 'crew_day_id', s.crew_day_id, 'sequence', s.sequence, 'locked', s.locked,
                     'planned_arrival', s.planned_arrival, 'planned_start', s.planned_start, 'planned_end', s.planned_end,
                     'travel_minutes', s.travel_minutes, 'travel_km', s.travel_km, 'group_id', s.group_id) order by s.id)
                   from route_plan_stops s where s.plan_id = p_plan_id and s.published_visit_id is null), '[]'::jsonb),
         coalesce((select jsonb_agg(to_jsonb(r) - 'id' - 'plan_id' - 'created_at') from route_plan_routes r where r.plan_id = p_plan_id), '[]'::jsonb),
         coalesce((select jsonb_agg(jsonb_build_object(
                     'id', g.id, 'name', g.name, 'colour', g.colour, 'area_id', g.area_id, 'sort_order', g.sort_order,
                     'source', g.source, 'basis', g.basis) order by g.sort_order, g.id)
                   from route_plan_groups g where g.plan_id = p_plan_id), '[]'::jsonb),
         coalesce(nullif(auth.jwt() ->> 'email', ''), 'unknown')
  from route_plans p where p.id = p_plan_id
  returning id into v_id;
  return v_id;
end;
$$;

-- 4. Writing a whole grouping (internal to save and restore; checks role, draft and every id itself) --------------------
-- p_groups: [{id, name, colour, area_id, sort_order, source, basis}] - the plan's complete set of groups (others are removed).
-- p_assign: [{stop_id, group_id}] - every grouped stop; the plan's other unpublished stops end up in no group.
create function public.route_plan_write_groups(p_plan_id uuid, p_groups jsonb, p_assign jsonb)
returns integer
language plpgsql
security invoker
set search_path to 'public'
as $$
declare
  v_status text;
  v_count int;
begin
  if private.current_app_role() is distinct from 'manager' then
    raise exception 'Not authorized.' using errcode = 'P0001';
  end if;
  select status into v_status from route_plans where id = p_plan_id for update;
  if v_status is distinct from 'draft' then
    raise exception 'Only a draft plan''s groups can be changed (this one is %). Reopen it first.', coalesce(v_status, 'missing') using errcode = 'P0001';
  end if;
  if p_groups is null or jsonb_typeof(p_groups) <> 'array' or p_assign is null or jsonb_typeof(p_assign) <> 'array' then
    raise exception 'The groups were not sent correctly.' using errcode = 'P0001';
  end if;
  if (select count(*) from jsonb_array_elements(p_groups) e where nullif(e ->> 'id', '') is null) > 0
     or (select count(distinct e ->> 'id') from jsonb_array_elements(p_groups) e) <> jsonb_array_length(p_groups) then
    raise exception 'Each group needs its own id.' using errcode = 'P0001';
  end if;
  if (select count(distinct lower(btrim(e ->> 'name'))) from jsonb_array_elements(p_groups) e) <> jsonb_array_length(p_groups) then
    raise exception 'Two groups have the same name. Give each group its own name.' using errcode = 'P0001';
  end if;
  if exists (select 1 from jsonb_array_elements(p_groups) e
             join route_plan_groups g on g.id = (e ->> 'id')::uuid where g.plan_id <> p_plan_id) then
    raise exception 'A group belongs to another plan.' using errcode = 'P0001';
  end if;
  if (select count(distinct e ->> 'stop_id') from jsonb_array_elements(p_assign) e) <> jsonb_array_length(p_assign) then
    raise exception 'A visit is in more than one group.' using errcode = 'P0001';
  end if;
  if exists (select 1 from jsonb_array_elements(p_assign) e
             where not exists (select 1 from route_plan_stops s where s.id = (e ->> 'stop_id')::uuid and s.plan_id = p_plan_id and s.published_visit_id is null)
                or not exists (select 1 from jsonb_array_elements(p_groups) g where g ->> 'id' = e ->> 'group_id')) then
    raise exception 'The plan has changed since the groups were made (a visit was removed or published). Refresh and try again.' using errcode = 'P0001';
  end if;

  perform set_config('jms.route_plan_internal', 'on', true);
  delete from route_plan_groups g
   where g.plan_id = p_plan_id
     and not exists (select 1 from jsonb_array_elements(p_groups) e where (e ->> 'id')::uuid = g.id);
  -- Kept groups get a temporary unique name first, so swapping two names in one save cannot collide.
  update route_plan_groups set name = id::text where plan_id = p_plan_id;
  insert into route_plan_groups (id, plan_id, name, colour, area_id, sort_order, source, basis)
  select (e ->> 'id')::uuid, p_plan_id, btrim(e ->> 'name'), e ->> 'colour',
         (select a.id from planning_areas a where a.id = nullif(e ->> 'area_id', '')::uuid),
         coalesce(nullif(e ->> 'sort_order', '')::int, 0), coalesce(nullif(e ->> 'source', ''), 'manual'), nullif(btrim(coalesce(e ->> 'basis', '')), '')
  from jsonb_array_elements(p_groups) e
  on conflict (id) do update
     set name = excluded.name, colour = excluded.colour, area_id = excluded.area_id, sort_order = excluded.sort_order,
         source = excluded.source, basis = excluded.basis;
  update route_plan_stops set group_id = null where plan_id = p_plan_id and published_visit_id is null and group_id is not null;
  update route_plan_stops s set group_id = (e ->> 'group_id')::uuid
    from jsonb_array_elements(p_assign) e
   where s.id = (e ->> 'stop_id')::uuid and s.plan_id = p_plan_id;
  get diagnostics v_count = row_count;
  -- One revision step for the whole change (the stop guard was bypassed row by row). Placements are untouched, so the
  -- crews' planned times and routes stay as they are.
  update route_plans set revision = revision + 1 where id = p_plan_id;
  perform set_config('jms.route_plan_internal', 'off', true);
  return v_count;
end;
$$;
revoke execute on function public.route_plan_write_groups(uuid, jsonb, jsonb) from public, anon;
grant execute on function public.route_plan_write_groups(uuid, jsonb, jsonb) to authenticated, service_role;

-- 5. Saving groups: snapshot, write, snapshot - refused if the plan changed since it was loaded --------------------------
create function public.route_plan_save_groups(p_plan_id uuid, p_plan_revision integer, p_groups jsonb, p_assign jsonb, p_label text default null)
returns jsonb
language plpgsql
security invoker
set search_path to 'public'
as $$
declare
  v_plan route_plans%rowtype;
  v_before uuid;
  v_after uuid;
  v_grouped int;
begin
  if private.current_app_role() is distinct from 'manager' then
    raise exception 'Not authorized.' using errcode = 'P0001';
  end if;
  select * into v_plan from route_plans where id = p_plan_id for update;
  if not found then raise exception 'This plan no longer exists.' using errcode = 'P0001'; end if;
  if v_plan.status <> 'draft' then
    raise exception 'Only a draft plan''s groups can be changed (this one is %). Reopen it first.', v_plan.status using errcode = 'P0001';
  end if;
  if v_plan.revision <> p_plan_revision then
    raise exception 'The plan has changed since it was loaded. Your groups are kept on screen - refresh the plan and save again.' using errcode = 'P0001';
  end if;
  v_before := public.route_plan_snapshot(p_plan_id, 'before_grouping', null, 'Before grouping change');
  v_grouped := public.route_plan_write_groups(p_plan_id, p_groups, p_assign);
  v_after := public.route_plan_snapshot(p_plan_id, 'grouping', null, coalesce(nullif(btrim(coalesce(p_label, '')), ''), 'Groups saved'));
  return jsonb_build_object('groups', jsonb_array_length(p_groups), 'grouped', v_grouped,
                            'revision', (select revision from route_plans where id = p_plan_id),
                            'before_revision_id', v_before, 'after_revision_id', v_after);
end;
$$;
revoke execute on function public.route_plan_save_groups(uuid, integer, jsonb, jsonb, text) from public, anon;
grant execute on function public.route_plan_save_groups(uuid, integer, jsonb, jsonb, text) to authenticated, service_role;

-- 6. Restoring a version also puts its groups back (when it has them) ----------------------------------------------------
create or replace function public.route_plan_restore_revision(p_revision_id uuid, p_plan_revision integer)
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
  if v_rev.groups is not null then
    perform public.route_plan_write_groups(
      v_plan.id,
      v_rev.groups,
      coalesce((select jsonb_agg(jsonb_build_object('stop_id', e ->> 'stop_id', 'group_id', e ->> 'group_id')) from jsonb_array_elements(v_rev.stops) e
                where nullif(e ->> 'group_id', '') is not null
                  and exists (select 1 from route_plan_stops s where s.id = (e ->> 'stop_id')::uuid and s.plan_id = v_plan.id and s.published_visit_id is null)), '[]'::jsonb));
  end if;
  perform public.route_plan_snapshot(v_plan.id, 'restored', v_rev.run_id, 'Restored version ' || v_rev.snapshot_no);
  return jsonb_build_object('placed', v_placed);
end;
$$;
