// Static checks of the route plans migration (20261204100000_route_plans.sql) and its rollback.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const sql = readFileSync('supabase/migrations/20261204100000_route_plans.sql', 'utf8');
const rollback = readFileSync('supabase/rollbacks/20261204100000_route_plans_rollback.sql', 'utf8');

test('additive: no existing table altered, no data written outside the new functions', () => {
  assert.doesNotMatch(sql, /^\s*alter table public\.(?!route_plans|route_plan_stops)/im);
  assert.doesNotMatch(sql, /^\s*(drop table|truncate)\b/im);
  assert.doesNotMatch(sql, /create or replace function public\.(set_day_order|create_visit_with_technicians|cancel_job_work)/);
});

test('both new tables: RLS on, manager-only policy, anon revoked', () => {
  assert.match(sql, /foreach t in array array\['route_plans', 'route_plan_stops'\]/);
  assert.match(sql, /enable row level security/);
  assert.match(sql, /create policy manager_full_access on public\.%I for all using \(private\.current_app_role\(\) = ''manager''\)/);
  assert.match(sql, /revoke all on public\.%I from anon/);
});

test('one stop per job occurrence per plan, and one open plan per period', () => {
  assert.match(sql, /constraint route_plan_stops_occurrence_key unique \(plan_id, job_id, occurrence_key\)/);
  assert.match(sql, /create unique index route_plans_open_period_key on public\.route_plans \(period_from, period_to\) where status in \('draft', 'approved'\)/);
});

test('publishing: security invoker, manager only, exact approved revision, re-checks the hard rules under day-order locks, idempotent', () => {
  const fn = sql.slice(sql.indexOf('create function public.route_plan_publish'));
  assert.match(fn, /security invoker/);
  assert.match(fn, /private\.current_app_role\(\) is distinct from 'manager'/);
  assert.match(fn, /if v_plan\.status = 'published' then\s+return v_plan\.publish_result/);
  assert.match(fn, /v_plan\.revision <> p_revision or v_plan\.approved_revision <> v_plan\.revision/);
  assert.match(fn, /pg_advisory_xact_lock\(hashtextextended\('day-order:' \|\| v_date::text, 0\)\)/);
  assert.match(fn, /route_plan_blocking_issues\(p_plan_id\)/);
  assert.match(fn, /insert into visits \(job_id, technician_id, scheduled_date, status, sort_order\)/);
  assert.match(fn, /insert into visit_technicians \(visit_id, technician_id\)/);
  assert.match(fn, /insert into activity_events/);
  assert.doesNotMatch(fn, /security definer/);
});

test('the duplicate guard compares against every non-cancelled visit of the job in the occurrence band', () => {
  assert.match(sql, /join visits v on v\.job_id = s\.job_id and v\.status <> 'cancelled' and v\.scheduled_date between s\.match_from and s\.match_to/);
});

test('editing a plan takes back its approval; published and cancelled plans are frozen', () => {
  assert.match(sql, /status = case when status = 'approved' then 'draft' else status end/);
  assert.match(sql, /raise exception 'This plan is % and can no longer be changed\.'/);
  assert.match(sql, /raise exception 'Route plans are kept\. Cancel the plan instead\.'/);
});

test('deleting a crew-day unplaces its stops (sequence cleared) instead of failing', () => {
  assert.match(sql, /crew_day_id uuid references public\.crew_days \(id\) on delete set null/);
  assert.match(sql, /if new\.crew_day_id is null then\s+new\.sequence := null;/);
});

test('rollback drops only what was added and refuses while published plans exist', () => {
  for (const name of ['route_plan_stops', 'route_plans']) assert.match(rollback, new RegExp(`drop table if exists public\\.${name};`));
  for (const fn of ['route_plan_publish', 'route_plan_approve', 'route_plan_place_stops', 'route_plan_blocking_issues', 'crew_days_plan_guard']) {
    assert.match(rollback, new RegExp(`drop function if exists public\\.${fn}\\(`));
  }
  assert.match(rollback, /Published route plans exist/);
  assert.doesNotMatch(rollback, /delete from public\.visits|drop table if exists public\.visits/);
});

test('follow-up 20261204110000: Reopen allowed, no private-schema helper, deletes only under the deliberate flag', () => {
  const fix = readFileSync('supabase/migrations/20261204110000_route_plans_fixes.sql', 'utf8');
  const guard = fix.slice(fix.indexOf('create or replace function public.route_plans_guard'), fix.indexOf('create or replace function public.route_plan_stops_guard'));
  // The "cannot be edited directly" check runs on what the caller sent - BEFORE the guard clears the approval fields.
  assert.ok(guard.indexOf('That part of a plan cannot be edited directly') < guard.indexOf('new.approved_at := null'));
  assert.doesNotMatch(fix.replace(/^--.*$/gm, '').replace(/^drop function private\.route_plan_internal\(\);$/m, ''), /private\.route_plan_internal\(\)\s*(then|;|\))/, 'no guard calls the private helper any more');
  assert.match(fix, /drop function private\.route_plan_internal\(\);/);
  assert.match(guard, /if tg_op = 'DELETE' then\s+if v_internal then\s+return old;/);
  assert.doesNotMatch(fix, /^\s*(update\s+public\.|delete\s+from|insert\s+into|truncate|alter table)\b/im, 'functions only, no data or table changes');
});
