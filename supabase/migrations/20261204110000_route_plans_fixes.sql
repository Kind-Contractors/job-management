-- Routing Planner phase 2 - fixes to 20261204100000_route_plans found by the DEV workflow check (written 2026-12-03,
-- NOT yet applied anywhere).
--
-- 1. "Reopen to change" (approved -> draft by hand) was always refused: the plan guard cleared the approval fields and
--    then its own "cannot be edited directly" check saw them change. The check now compares what the CALLER sent with
--    the stored row, before the guard clears anything.
-- 2. The two guards called private.route_plan_internal(); the service role has no access to the private schema, so any
--    service-role write to plans/stops failed with "permission denied for schema private". They now read the
--    transaction-local flag directly, and the helper is dropped (nothing else uses it).
-- 3. Plans and stops can be deleted only inside a transaction that has deliberately set the internal flag (an admin SQL
--    cleanup, e.g. of test data). The app never sets it, so for the app nothing changes: plans are kept, cancelled not
--    deleted.
-- Only these two trigger functions change (create or replace) and one helper is dropped. No table, data or policy changes.
-- Rollback: supabase/rollbacks/20261204110000_route_plans_fixes_rollback.sql.

create or replace function public.route_plans_guard() returns trigger
language plpgsql
set search_path to 'public'
as $$
declare
  v_internal boolean := coalesce(current_setting('jms.route_plan_internal', true), '') = 'on';
begin
  if tg_op = 'INSERT' then
    if new.status <> 'draft' or new.revision <> 1 or new.approved_at is not null or new.published_at is not null then
      raise exception 'A new route plan starts as a draft.' using errcode = 'P0001';
    end if;
    return new;
  end if;
  if tg_op = 'DELETE' then
    if v_internal then
      return old;
    end if;
    raise exception 'Route plans are kept. Cancel the plan instead.' using errcode = 'P0001';
  end if;
  if v_internal then
    return new;
  end if;
  if old.status in ('published', 'cancelled') then
    raise exception 'This plan is % and can no longer be changed.', old.status using errcode = 'P0001';
  end if;
  if new.status is distinct from old.status and new.status <> 'cancelled' and not (old.status = 'approved' and new.status = 'draft') then
    raise exception 'Approve and publish a plan with its buttons.' using errcode = 'P0001';
  end if;
  -- What the caller sent, compared with the stored row - before the guard itself clears anything below.
  if new.revision is distinct from old.revision or new.approved_revision is distinct from old.approved_revision
     or new.approved_at is distinct from old.approved_at or new.approved_by is distinct from old.approved_by
     or new.published_at is distinct from old.published_at or new.publish_result is distinct from old.publish_result
     or new.period_from is distinct from old.period_from or new.period_to is distinct from old.period_to then
    raise exception 'That part of a plan cannot be edited directly.' using errcode = 'P0001';
  end if;
  if new.status = 'draft' and old.status = 'approved' then
    new.approved_at := null; new.approved_by := null; new.approved_revision := null; new.approval_note := null;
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
  -- NEW is only read for INSERT/UPDATE and OLD only for UPDATE/DELETE (nested IFs: SQL does not promise short-circuit AND).
  if tg_op = 'DELETE' then v_plan_id := old.plan_id; else v_plan_id := new.plan_id; end if;
  if coalesce(current_setting('jms.route_plan_internal', true), '') = 'on' then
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

drop function private.route_plan_internal();
