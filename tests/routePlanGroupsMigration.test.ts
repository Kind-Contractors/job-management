// Static checks of the route-plan groups migration (20261207100200_route_plan_groups.sql) and its rollback. The functions
// themselves were exercised on an in-memory Postgres running the whole routing migration chain (see the increment notes).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const sql = readFileSync('supabase/migrations/20261207100200_route_plan_groups.sql', 'utf8');
const rb = readFileSync('supabase/rollbacks/20261207100200_route_plan_groups_rollback.sql', 'utf8');
const prev = readFileSync('supabase/migrations/20261205110000_route_optimisation.sql', 'utf8');

const fnBody = (src: string, name: string) => {
  const start = src.search(new RegExp(`create (or replace )?function public\\.${name}\\(`));
  assert.ok(start >= 0, `${name} not found`);
  const end = src.indexOf('$$;', src.indexOf('$$', src.indexOf('as $$', start) + 5)) + 3;
  return src.slice(start, end).replace(/create (or replace )?function/, 'create function').replace(/\s+/g, ' ');
};

test('additive: one new table, a new nullable column on stops and revisions, no data written', () => {
  assert.deepEqual([...sql.matchAll(/create table public\.(\w+)/g)].map((m) => m[1]), ['route_plan_groups']);
  assert.match(sql, /alter table public\.route_plan_stops add column group_id uuid;/);
  assert.match(sql, /alter table public\.route_plan_revisions add column groups jsonb;/);
  const outsideFunctions = sql.replace(/\$\$[\s\S]*?\$\$/g, '');
  assert.doesNotMatch(outsideFunctions, /^\s*(update|delete from|insert into|truncate)\b/im, 'no data written (writes happen only inside the functions)');
  assert.doesNotMatch(sql, /drop (table|column)/i);
});

test('manager-only RLS, anon revoked; groups written only through the functions (guard), area deletion still allowed', () => {
  assert.match(sql, /create policy manager_full_access on public\.route_plan_groups\s+for all using \(private\.current_app_role\(\) = 'manager'\)/);
  assert.match(sql, /revoke all on public\.route_plan_groups from anon/);
  assert.match(sql, /create trigger route_plan_groups_guard\s+before insert or update or delete on public\.route_plan_groups/);
  assert.match(sql, /Groups are changed with Save groups on the Organise tab\./);
  assert.match(sql, /new\.area_id is null and old\.area_id is not null/);
  for (const f of ['route_plan_save_groups(uuid, integer, jsonb, jsonb, text)', 'route_plan_write_groups(uuid, jsonb, jsonb)']) {
    assert.ok(sql.includes(`revoke execute on function public.${f} from public, anon;`), f);
    assert.ok(sql.includes(`grant execute on function public.${f} to authenticated, service_role;`), f);
  }
});

test('a stop can only be in a group of its own plan (composite key); grouping is geography only', () => {
  assert.match(sql, /constraint route_plan_groups_plan_key unique \(id, plan_id\)/);
  assert.match(sql, /foreign key \(group_id, plan_id\)\s+references public\.route_plan_groups \(id, plan_id\) on delete set null \(group_id\)/);
  const groups = sql.slice(sql.indexOf('create table public.route_plan_groups'), sql.indexOf('create unique index route_plan_groups_name_key'));
  assert.doesNotMatch(groups, /crew_day|work_date|technician|van_id|sequence/, 'no date or crew on a group');
  const write = fnBody(sql, 'route_plan_write_groups');
  assert.doesNotMatch(write, /set crew_day_id|sequence =|locked =|planned_/, 'writing groups never touches placements, locks or times');
});

test('save: manager, draft only, exact revision, snapshot before and after', () => {
  const save = fnBody(sql, 'route_plan_save_groups');
  assert.match(save, /private\.current_app_role\(\) is distinct from 'manager'/);
  assert.match(save, /v_plan\.status <> 'draft'/);
  assert.match(save, /v_plan\.revision <> p_plan_revision/);
  assert.ok(save.indexOf("'before_grouping'") < save.indexOf('route_plan_write_groups') && save.indexOf('route_plan_write_groups') < save.indexOf("'grouping'"));
});

test('rollback: drops what was added and puts snapshot/restore back exactly as 20261205110000 made them', () => {
  assert.match(rb, /drop function if exists public\.route_plan_save_groups/);
  assert.match(rb, /drop function if exists public\.route_plan_write_groups/);
  assert.match(rb, /drop table if exists public\.route_plan_groups;/);
  assert.match(rb, /alter table public\.route_plan_stops drop column if exists group_id;/);
  assert.match(rb, /delete from public\.route_plan_revisions where source in \('before_grouping', 'grouping'\);/);
  for (const f of ['route_plan_snapshot', 'route_plan_restore_revision']) assert.equal(fnBody(rb, f), fnBody(prev, f), f);
});
