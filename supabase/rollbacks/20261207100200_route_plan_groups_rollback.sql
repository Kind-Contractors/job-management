-- Rollback of 20261207100200_route_plan_groups.sql. Removes groups and the grouping snapshots, and puts
-- route_plan_snapshot / route_plan_restore_revision back exactly as 20261205110000_route_optimisation created them.
-- Stops keep their placements (crew-day, order, locks, times); only their group is lost. Saved versions made by grouping
-- ('before_grouping' / 'grouping') are deleted, because the old source list does not allow them.

drop function if exists public.route_plan_save_groups(uuid, integer, jsonb, jsonb, text);
drop function if exists public.route_plan_write_groups(uuid, jsonb, jsonb);

alter table public.route_plan_stops drop constraint if exists route_plan_stops_group_fkey;
drop index if exists public.route_plan_stops_group_idx;
alter table public.route_plan_stops drop column if exists group_id;

drop table if exists public.route_plan_groups;
drop function if exists public.route_plan_groups_guard();

delete from public.route_plan_revisions where source in ('before_grouping', 'grouping');
alter table public.route_plan_revisions drop constraint if exists route_plan_revisions_groups_check;
alter table public.route_plan_revisions drop column if exists groups;
alter table public.route_plan_revisions drop constraint route_plan_revisions_source_check;
alter table public.route_plan_revisions add constraint route_plan_revisions_source_check
  check (source in ('before_optimisation', 'optimiser', 'before_restore', 'restored'));

create or replace function public.route_plan_snapshot(p_plan_id uuid, p_source text, p_run_id uuid, p_label text)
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
  perform public.route_plan_snapshot(v_plan.id, 'restored', v_rev.run_id, 'Restored version ' || v_rev.snapshot_no);
  return jsonb_build_object('placed', v_placed);
end;
$$;
