// Static checks of 20261209100000_route_plan_route_paths.sql and its rollback. Behaviour (path kept on apply, carried by
// versions and restored, removed with a hand change, the unplace fix, rollback) was run on an in-memory Postgres with the
// whole routing migration chain.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const sql = readFileSync('supabase/migrations/20261209100000_route_plan_route_paths.sql', 'utf8');
const rb = readFileSync('supabase/rollbacks/20261209100000_route_plan_route_paths_rollback.sql', 'utf8');
const prev = readFileSync('supabase/migrations/20261205110000_route_optimisation.sql', 'utf8');
const fnBody = (src: string, name: string) => {
  const start = src.search(new RegExp(`create (or replace )?function public\\.${name}\\(`));
  assert.ok(start >= 0, `${name} not found`);
  const end = src.indexOf('$$;', src.indexOf('$$', src.indexOf('as $$', start) + 5)) + 3;
  return src.slice(start, end).replace(/create (or replace )?function/, 'create function').replace(/\s+/g, ' ');
};

test('additive: one nullable column; no data written outside functions', () => {
  assert.match(sql, /alter table public\.route_plan_routes add column polyline text;/);
  assert.doesNotMatch(sql.replace(/\$\$[\s\S]*?\$\$/g, ''), /^\s*(update|delete from|insert into|truncate)\b/im);
  assert.doesNotMatch(sql, /drop (table|column)/i);
});

test('write_placements: identical to 20261205110000 except that it also copies the path', () => {
  const now = fnBody(sql, 'route_plan_write_placements');
  const before = fnBody(prev, 'route_plan_write_placements');
  const strip = (s: string) => s.replace(/, polyline\)/, ')').replace(/, nullif\(r ->> 'polyline', ''\)/, '');
  assert.equal(strip(now), before);
});

test('the unplace fix only clears times when the stop has no crew-day', () => {
  const f = fnBody(sql, 'route_plan_stops_unlock_unplaced');
  assert.match(f, /if new\.crew_day_id is null then new\.locked := false; new\.planned_arrival := null; new\.planned_start := null; new\.planned_end := null; new\.travel_minutes := null; new\.travel_km := null; end if;/);
});

test('rollback restores both functions exactly and drops the column', () => {
  for (const f of ['route_plan_write_placements', 'route_plan_stops_unlock_unplaced']) assert.equal(fnBody(rb, f), fnBody(prev, f), f);
  assert.match(rb, /alter table public\.route_plan_routes drop column if exists polyline;/);
});
