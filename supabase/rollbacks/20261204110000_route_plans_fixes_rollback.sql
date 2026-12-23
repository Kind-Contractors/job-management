-- Hand-run rollback for 20261204110000_route_plans_fixes.sql. NEVER applied by any tool.
-- Puts back the helper and the two guard functions exactly as 20261204100000_route_plans.sql created them (which
-- re-introduces the two bugs that migration fixed: Reopen refused, service-role writes refused). Changes no data.
begin;

create function private.route_plan_internal() returns boolean
language sql stable
as $$ select coalesce(current_setting('jms.route_plan_internal', true), '') = 'on' $$;
revoke execute on function private.route_plan_internal() from public, anon;
grant execute on function private.route_plan_internal() to authenticated, service_role;

create or replace function public.route_plans_guard() returns trigger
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

create or replace function public.route_plan_stops_guard() returns trigger
language plpgsql
set search_path to 'public'
as $$
declare
  v_plan_id uuid;
  v_status text;
begin
  if tg_op = 'DELETE' then v_plan_id := old.plan_id; else v_plan_id := new.plan_id; end if;
  if private.route_plan_internal() then
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;
  if tg_op = 'UPDATE' then
    if new.crew_day_id is null then
      new.sequence := null;
    end if;
  end if;
  select status into v_status from route_plans where id = v_plan_id for update;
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

commit;
