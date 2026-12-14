// Routing Planner phase 1 - static checks of the foundations migration and its rollback (no database here, so the SQL is
// checked for the properties that matter: every new table is manager-only, nothing existing is dropped or rewritten, and
// the rollback removes exactly what was added).
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const MIGRATION = 'supabase/migrations/20261203100000_routing_foundations.sql';
const ROLLBACK = 'supabase/rollbacks/20261203100000_routing_foundations_rollback.sql';
const strip = (sql: string) => sql.replace(/--[^\n]*/g, '').replace(/\r\n/g, '\n');
const sql = strip(readFileSync(MIGRATION, 'utf8'));
const rollback = strip(readFileSync(ROLLBACK, 'utf8'));

const NEW_TABLES = ['capabilities', 'vans', 'van_capabilities', 'technician_capabilities', 'crew_days', 'job_routing_profiles', 'job_required_capabilities', 'building_routing', 'routing_zones'];

test('creates exactly the new routing tables', () => {
  const created = [...sql.matchAll(/create table public\.(\w+)/g)].map((m) => m[1]).sort();
  assert.deepEqual(created, [...NEW_TABLES].sort());
});

test('every new table: RLS on, manager_full_access only, anon revoked (via the loop over all of them)', () => {
  const loop = sql.slice(sql.indexOf('do $$'), sql.lastIndexOf('$$;'));
  for (const t of NEW_TABLES) assert.match(loop.split('foreach t in array array[')[1].split(']')[0], new RegExp(`'${t}'`), t);
  assert.match(loop, /enable row level security/);
  assert.match(loop, /create policy manager_full_access on public\.%I for all using \(private\.current_app_role\(\) = ''manager''\) with check \(private\.current_app_role\(\) = ''manager''\)/);
  assert.match(loop, /revoke all on public\.%I from anon/);
  assert.doesNotMatch(sql, /security definer/i, 'no definer functions: everything runs under the caller\'s RLS');
});

test('touches nothing existing except ADDING routing columns/constraints to app_settings', () => {
  assert.doesNotMatch(sql, /\bdrop\b/i);
  // Data-changing statements (not the word "update" in trigger definitions such as "before update on").
  assert.doesNotMatch(sql, /^\s*(update\s+public\.|delete\s+from|insert\s+into|truncate)\b/im, 'no data changes');
  const altered = [...sql.matchAll(/alter table public\.(\w+)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(altered)], ['app_settings']);
  const appSettings = sql.slice(sql.indexOf('alter table public.app_settings'), sql.indexOf(';', sql.indexOf('alter table public.app_settings')));
  for (const line of appSettings.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('alter table'))) {
    assert.match(line, /^(add column|add constraint|\(|and |routing_|\))/, `only additions: ${line}`);
  }
  // New not-null columns all have defaults, so the existing settings row is valid immediately.
  for (const m of appSettings.matchAll(/add column (\w+) [^,]*not null(?! default)/g)) assert.fail(`not null without default: ${m[1]}`);
});

test('foreign keys never cascade deletes into jobs, buildings, technicians or visits', () => {
  // The one cascade: a technician's own tickets go when the technician is deleted (admin-users Delete user).
  const cascades = sql.match(/references public\.\w+ \(id\) on delete cascade/g) ?? [];
  assert.equal(cascades.length, 1);
  assert.match(sql, /technician_id uuid not null references public\.technicians \(id\) on delete cascade/);
  assert.equal(
    (sql.match(/references public\.\w+ \(id\) on delete restrict/g) ?? []).length + cascades.length,
    (sql.match(/references public\./g) ?? []).length,
  );
});

test('crew-days: one crew per person per day, active people/vans only, serialised per date', () => {
  assert.match(sql, /pg_advisory_xact_lock\(hashtextextended\('crew-day:' \|\| new\.work_date::text, 0\)\)/);
  assert.match(sql, /A technician can only be on one crew per day\./);
  assert.match(sql, /Cannot put an inactive technician on a crew\./);
  assert.match(sql, /Cannot plan an inactive van\./);
  assert.match(sql, /constraint crew_days_second_differs_check check \(second_technician_id is null or second_technician_id <> lead_technician_id\)/);
  assert.match(sql, /constraint crew_days_van_date_key unique \(work_date, van_id\)/);
});

test('job profiles keep the 1- and 2-person durations as separate, independent values', () => {
  assert.match(sql, /duration_1p_min integer,\n\s+duration_2p_min integer,/);
  assert.doesNotMatch(sql, /duration_2p_min[^,\n]*duration_1p_min\s*\/\s*2/);
});

test('rollback drops every new table and every added app_settings column, nothing else', () => {
  for (const t of NEW_TABLES) assert.match(rollback, new RegExp(`drop table if exists public\\.${t};`), t);
  const added = [...sql.matchAll(/add column (\w+)/g)].map((m) => m[1]);
  for (const c of added) assert.match(rollback, new RegExp(`drop column if exists ${c}\\b`), c);
  const dropped = [...rollback.matchAll(/drop table if exists public\.(\w+)/g)].map((m) => m[1]).sort();
  assert.deepEqual(dropped, [...NEW_TABLES].sort());
});

test('follow-up 20261203110000: the two nullable IN checks are null-safe (found by the DEV constraint run)', () => {
  const fix = readFileSync('supabase/migrations/20261203110000_routing_constraint_fixes.sql', 'utf8');
  // `x in (...)` with x null is NULL, and a NULL check passes - each rule must say "is not null" explicitly.
  assert.match(fix, /preferred_technician_id is not null and preference_strength is not null and preference_strength in \('preferred', 'required'\)/);
  assert.match(fix, /lat is not null and geocode_source is not null and geocode_source in \('manual', 'postcode', 'address'\)/);
  assert.doesNotMatch(fix, /^\s*(update\s+public\.|delete\s+from|insert\s+into|truncate)\b/im, 'no data changes');
  const rb = readFileSync('supabase/rollbacks/20261203110000_routing_constraint_fixes_rollback.sql', 'utf8');
  assert.match(rb, /drop constraint job_routing_profiles_preference_check/);
  assert.match(rb, /drop constraint building_routing_geocode_source_check/);
});
