// Static checks of the phase 3 (Gemini) and phase 4 (OptimoRoute) migrations and their rollbacks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const ai = readFileSync('supabase/migrations/20261205100000_routing_ai.sql', 'utf8');
const aiRb = readFileSync('supabase/rollbacks/20261205100000_routing_ai_rollback.sql', 'utf8');
const opt = readFileSync('supabase/migrations/20261205110000_route_optimisation.sql', 'utf8');
const optRb = readFileSync('supabase/rollbacks/20261205110000_route_optimisation_rollback.sql', 'utf8');
const noData = /^\s*(update\s+public\.|delete\s+from\s+public\.|insert\s+into\s+public\.|truncate)\b/im;

test('AI: manager-only RLS, no anon, nothing written outside the new tables, rollback drops only them', () => {
  assert.match(ai, /foreach t in array array\['routing_ai_runs', 'routing_field_suggestions'\]/);
  assert.match(ai, /manager_full_access/);
  assert.match(ai, /revoke all on public\.%I from anon/);
  assert.doesNotMatch(ai, /alter table public\.(?!routing_|%I)/i);
  assert.doesNotMatch(ai, noData);
  for (const t of ['routing_field_suggestions', 'routing_ai_runs']) assert.match(aiRb, new RegExp(`drop table if exists public\\.${t};`));
});

test('AI: a value needs evidence; missing has no value; one pending suggestion per field; content is immutable', () => {
  assert.match(ai, /routing_field_suggestions_value_check check \(\(status in \('missing', 'conflicting'\)\) = \(value is null\)\)/);
  assert.match(ai, /status = 'missing' or jsonb_array_length\(evidence\) > 0/);
  assert.match(ai, /create unique index routing_field_suggestions_one_pending on public\.routing_field_suggestions \(job_id, field\) where review_state = 'pending'/);
  assert.match(ai, /A suggestion''s content cannot be changed/);
  assert.match(ai, /routing_ai_runs_model_check check \(model !~\* '\(latest\|preview\|exp\)'\)/);
  assert.match(ai, /constraint routing_ai_runs_request_key unique \(request_id\)/);
  assert.doesNotMatch(ai, /prompt_text|input_text/, 'neither the prompt nor the job text is stored');
});

test('OPTIMISATION: additive (only new columns on route_plan_stops), manager-only RLS, one active run per plan', () => {
  const alters = [...opt.matchAll(/alter table public\.(\w+)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(alters)], ['route_plan_stops']);
  assert.doesNotMatch(opt.replace(/^--.*$/gm, ''), /drop column|drop table/i);
  assert.match(opt, /foreach t in array array\['route_plan_routes', 'route_plan_revisions', 'optimisation_runs'\]/);
  assert.match(opt, /create unique index optimisation_runs_one_active on public\.optimisation_runs \(plan_id\) where status in \('sending', 'planning'\)/);
  assert.match(opt, /constraint optimisation_runs_request_key unique \(request_id\)/);
});

test('OPTIMISATION: applying needs a draft at the exact revision it was optimised from, and saves the plan first', () => {
  const fn = opt.slice(opt.indexOf('create function public.route_plan_apply_optimisation'));
  assert.match(fn, /v_plan\.status <> 'draft'/);
  assert.match(fn, /v_plan\.revision <> v_run\.base_revision or v_plan\.revision <> p_plan_revision/);
  assert.ok(fn.indexOf("route_plan_snapshot(v_plan.id, 'before_optimisation'") < fn.indexOf('route_plan_write_placements('), 'snapshot before writing');
  const write = opt.slice(opt.indexOf('create function public.route_plan_write_placements'), opt.indexOf('-- 7. Applying'));
  assert.match(write, /v_status is distinct from 'draft'/);
  assert.match(write, /private\.current_app_role\(\) is distinct from 'manager'/);
});

test('OPTIMISATION: moving a stop by hand clears the estimated times of the crews it touched; unplaced stops cannot stay locked', () => {
  assert.match(opt, /after update of crew_day_id, sequence on public\.route_plan_stops/);
  assert.match(opt, /constraint route_plan_stops_lock_check check \(not locked or crew_day_id is not null\)/);
  assert.match(opt, /if new\.crew_day_id is null then\s+new\.locked := false;/);
});

test('OPTIMISATION rollback: drops what was added, keeps placements', () => {
  for (const t of ['optimisation_runs', 'route_plan_revisions', 'route_plan_routes']) assert.match(optRb, new RegExp(`drop table if exists public\\.${t};`));
  for (const c of ['locked', 'planned_arrival', 'planned_start', 'planned_end', 'travel_minutes', 'travel_km']) assert.match(optRb, new RegExp(`drop column if exists ${c}\\b`));
  assert.doesNotMatch(optRb, /drop column if exists (crew_day_id|sequence)\b/);
});
