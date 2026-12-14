// Google Route Optimization results are never drawn on OpenStreetMap: every routes source now uses a Google map (or none without the
// key). Proved: the map rule for every source; the database check for an applied Google optimisation (still used for the wording);
// each run says which provider made it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routesMapKind } from '../src/lib/routeView';
import { mapRun, planHasGoogleRoutes } from '../src/repository/routeOptimisationRepository';

test('MAP RULE: every routes source is drawn on a Google map with the key, and on no map without it - never on OpenStreetMap', () => {
  assert.equal(routesMapKind({ googleMapsConfigured: true }), 'google');
  assert.equal(routesMapKind({ googleMapsConfigured: false }), 'hidden');
});

test('RUN PROVIDER: runs made by the Google path say google; every other run (all existing ones) is OptimoRoute', () => {
  const base = { id: 'r', plan_id: 'p', base_revision: 1, status: 'proposed', mode: 'weekly', period_from: '2031-03-17', period_to: '2031-03-18', sent_orders: {}, excluded: [], result: null };
  assert.equal(mapRun({ ...base, sent_drivers: { provider: 'google', warnings: [] } }).provider, 'google');
  assert.equal(mapRun({ ...base, sent_drivers: { crew_by_driver_date: {}, warnings: [] } }).provider, 'optimoroute');
  assert.equal(mapRun({ ...base, sent_drivers: null }).provider, 'optimoroute');
});

test('APPLIED-GOOGLE CHECK: asks for an applied run of this plan made by Google; a failure is an error (the map then stays hidden)', async () => {
  const urls: URL[] = [];
  const realFetch = globalThis.fetch;
  let answer: unknown = [];
  let status = 200;
  globalThis.fetch = (async (input: any) => {
    urls.push(new URL(typeof input === 'string' ? input : input.url));
    return new Response(JSON.stringify(answer), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try {
    assert.equal(await planHasGoogleRoutes('plan-1'), false);
    const p = urls[0].searchParams;
    assert.equal(urls[0].pathname, '/rest/v1/optimisation_runs');
    assert.deepEqual([p.get('plan_id'), p.get('status'), p.get('sent_drivers->>provider'), p.get('limit')], ['eq.plan-1', 'eq.applied', 'eq.google', '1']);
    answer = [{ id: 'run-1' }];
    assert.equal(await planHasGoogleRoutes('plan-1'), true);
    status = 500;
    answer = { message: 'boom' };
    await assert.rejects(planHasGoogleRoutes('plan-1'));
  } finally {
    globalThis.fetch = realFetch;
  }
});
