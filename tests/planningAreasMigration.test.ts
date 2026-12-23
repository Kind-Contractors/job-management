// Static checks of the planning areas migration (20261206100000_planning_areas.sql) and its rollback.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const sql = readFileSync('supabase/migrations/20261206100000_planning_areas.sql', 'utf8');
const rb = readFileSync('supabase/rollbacks/20261206100000_planning_areas_rollback.sql', 'utf8');

test('additive, manager-only, anon revoked; no data written', () => {
  assert.deepEqual([...sql.matchAll(/create table public\.(\w+)/g)].map((m) => m[1]), ['planning_areas']);
  assert.doesNotMatch(sql, /alter table public\.(?!planning_areas)/);
  assert.doesNotMatch(sql, /^\s*(update|delete from|insert into|truncate)\b/im);
  assert.match(sql, /enable row level security/);
  assert.match(sql, /create policy manager_full_access on public\.planning_areas\s+for all using \(private\.current_app_role\(\) = 'manager'\)/);
  assert.match(sql, /revoke all on public\.planning_areas from anon/);
});

test('districts and colour are checked without subqueries (CHECK constraints cannot hold one)', () => {
  const check = sql.slice(sql.indexOf('planning_areas_districts_check'), sql.indexOf('create unique index'));
  assert.doesNotMatch(check, /\bselect\b/i);
  assert.match(sql, /colour ~ '\^#\[0-9A-Fa-f\]\{6\}\$'/);
  assert.match(sql, /create unique index planning_areas_name_key on public\.planning_areas \(lower\(btrim\(name\)\)\)/);
});

test('rollback drops only the areas table', () => {
  assert.match(rb, /drop table if exists public\.planning_areas;/);
  assert.equal((rb.match(/drop table/g) ?? []).length, 1);
});
