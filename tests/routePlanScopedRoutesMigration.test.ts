// Static checks of 20261211100000_route_plan_scoped_routes.sql and its rollback. Behaviour (one-week proposal leaves the other days'
// estimates; moved and unplaced stops touch the day they left; stops left on a touched day lose their times; restore and the 5-argument
// call still replace everything; versions still saved; rollback and re-apply) was run on an in-memory Postgres (PGlite) with the whole
// routing migration chain. Nothing is applied anywhere.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const sql = readFileSync('supabase/migrations/20261211100000_route_plan_scoped_routes.sql', 'utf8');
const rb = readFileSync('supabase/rollbacks/20261211100000_route_plan_scoped_routes_rollback.sql', 'utf8');
const paths = readFileSync('supabase/migrations/20261209100000_route_plan_route_paths.sql', 'utf8');
const opt = readFileSync('supabase/migrations/20261205110000_route_optimisation.sql', 'utf8');
const body = (src: string, name: string) => {
  const start = src.search(new RegExp(`create (or replace )?function public\\.${name}\\(`));
  assert.ok(start >= 0, `${name} not found`);
  const end = src.indexOf('$$;', src.indexOf('as $$', start) + 5) + 3;
  return src.slice(start, end).replace(/--.*$/gm, '').replace(/create (or replace )?function/, 'create function').replace(/\s+/g, ' ');
};

test('changes functions only: no table, column or row is touched; not applied anywhere', () => {
  assert.match(sql, /NOT applied anywhere/);
  const code = sql.replace(/--.*$/gm, '').replace(/\$\$[\s\S]*?\$\$/g, '');
  assert.doesNotMatch(code, /\b(alter table|create table|drop table|drop column|truncate|insert into|delete from)\b/i);
  assert.match(code, /drop function public\.route_plan_write_placements\(uuid, jsonb, jsonb, jsonb, uuid\);/);
});

test('write_placements: the 6th argument defaults to the old behaviour (replace every route); otherwise identical to 20261209100000 apart from the scoped additions', () => {
  const now = body(sql, 'route_plan_write_placements');
  assert.match(now, /p_run_id uuid, p_scoped_routes boolean default false\)/);
  assert.match(now, /else delete from route_plan_routes where plan_id = p_plan_id; end if;/, 'the unscoped branch is the old delete');
  // Take the scoped additions back out: what is left is exactly the previous function.
  const reverted = now
    .replace(', p_scoped_routes boolean default false', '')
    .replace(" v_touched uuid[] := '{}';", '')
    .replace(/if p_scoped_routes then select coalesce\(array_agg\(distinct t\.d\).*?\) t where t\.d is not null; end if; (perform set_config\('jms\.route_plan_internal', 'on', true\);)/, '$1')
    .replace(/if p_scoped_routes then update route_plan_stops s set planned_arrival = null.*?else (delete from route_plan_routes where plan_id = p_plan_id;) end if;/, '$1');
  assert.equal(reverted, body(paths, 'route_plan_write_placements'));
});

test('scoped mode: touches only crew-days it gives routes or stops to, or takes stops from; replaces only those routes; clears the times of stops left behind', () => {
  const now = body(sql, 'route_plan_write_placements');
  assert.match(now, /select nullif\(r ->> 'crew_day_id', ''\)::uuid as d from jsonb_array_elements\(coalesce\(p_routes/);
  assert.match(now, /union select nullif\(e ->> 'crew_day_id', ''\)::uuid from jsonb_array_elements\(coalesce\(p_stops/);
  assert.match(now, /union select s\.crew_day_id from route_plan_stops s where s\.plan_id = p_plan_id and s\.crew_day_id is not null and \(s\.id in \(select \(e ->> 'stop_id'\)::uuid from jsonb_array_elements\(coalesce\(p_stops.*or s\.id in \(select \(x #>> '\{\}'\)::uuid from jsonb_array_elements\(coalesce\(p_unplace/);
  assert.match(now, /delete from route_plan_routes where plan_id = p_plan_id and crew_day_id = any \(v_touched\);/);
  assert.match(now, /set planned_arrival = null, planned_start = null, planned_end = null, travel_minutes = null, travel_km = null where s\.plan_id = p_plan_id and s\.published_visit_id is null and s\.crew_day_id = any \(v_touched\) and s\.id not in/);
  // The touched set is computed BEFORE the stops are moved (it needs where they were).
  assert.ok(now.indexOf('v_touched') < now.indexOf('update route_plan_stops s set crew_day_id'));
});

test('apply_optimisation: identical to 20261205110000 except that it asks for the scoped replacement', () => {
  const now = body(sql, 'route_plan_apply_optimisation');
  assert.equal(now.replace("p_run_id, true);", 'p_run_id);'), body(opt, 'route_plan_apply_optimisation'));
  assert.match(now, /p_run_id, true\);/);
});

test('restore and group-saving keep calling with five arguments: they still replace the whole state', () => {
  const groups = readFileSync('supabase/migrations/20261207100200_route_plan_groups.sql', 'utf8');
  assert.match(groups, /v_rev\.routes, '\[\]'::jsonb, v_rev\.run_id\);/, 'restore: five arguments');
  for (const f of ['20261205110000_route_optimisation.sql', '20261207100200_route_plan_groups.sql', '20261209100000_route_plan_route_paths.sql']) {
    assert.doesNotMatch(readFileSync(`supabase/migrations/${f}`, 'utf8'), /p_scoped_routes|p_run_id, true\)/, `${f} knows nothing of scoped mode`);
  }
  assert.equal([...sql.matchAll(/p_run_id, true\);/g)].length, 1, 'only apply_optimisation asks for it');
});

test('privileges: the new signature is granted exactly like the old one', () => {
  assert.match(sql, /revoke execute on function public\.route_plan_write_placements\(uuid, jsonb, jsonb, jsonb, uuid, boolean\) from public, anon;/);
  assert.match(sql, /grant execute on function public\.route_plan_write_placements\(uuid, jsonb, jsonb, jsonb, uuid, boolean\) to authenticated, service_role;/);
});

test('rollback: both functions exactly as before, the 6-argument function dropped last', () => {
  assert.equal(body(rb, 'route_plan_write_placements'), body(paths, 'route_plan_write_placements'));
  assert.equal(body(rb, 'route_plan_apply_optimisation'), body(opt, 'route_plan_apply_optimisation'));
  assert.ok(rb.trim().endsWith('drop function public.route_plan_write_placements(uuid, jsonb, jsonb, jsonb, uuid, boolean);'));
  assert.match(rb, /grant execute on function public\.route_plan_write_placements\(uuid, jsonb, jsonb, jsonb, uuid\) to authenticated, service_role;/);
});
