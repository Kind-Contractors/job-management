// The optimoroute Edge Function's GOOGLE path (ROUTE_OPTIMISER_PROVIDER=google, DEV only), through its REAL code in Node. Faked:
// the Deno runtime, the database (the same small PostgREST fake as the OptimoRoute tests) and the Cloud Run relay.
//
// Proved: the JMS safeguards are all kept on this path - manager only, the kill switch, a draft at its current revision, test
// records only, the 250 cap, one active run per plan, idempotent request ids, locked stops - and the relay gets the caller's own
// session (never a key) with the request id as its Idempotency-Key; the answer becomes a checked PROPOSAL; relay failures fail
// the run (or are retried when temporary) and never change the plan; OptimoRoute runs and Google runs never mix.
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

const ENV: Record<string, string | undefined> = {};
let handler: (req: Request) => Promise<Response> = async () => new Response('no handler', { status: 500 });
(globalThis as any).Deno = { serve: (h: typeof handler) => { handler = h; }, env: { get: (k: string) => ENV[k] } };

const PLAN = '33333333-3333-4333-8333-333333333333';
const REQ = '44444444-4444-4444-8444-44444444444A';
const REQ2 = '44444444-4444-4444-8444-444444444442';
const SESSION = 'Bearer caller.session.token';

type Row = Record<string, any>;
let db: Record<string, Row[]> = {};
let role = 'manager';
let relayCalls: { method: string; path: string; headers: Headers; body: any }[] = [];
let relay: { start: (b: any) => Response; poll: (id: string) => Response } = { start: () => okStart(), poll: () => json(200, { ok: true, done: false, error: null, response: null }) };
let seq = 0;
const unexpected: string[] = [];

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const okStart = () => json(202, { ok: true, replayed: false, operationId: 'op-123', done: false });

function reset() {
  for (const k of Object.keys(ENV)) delete ENV[k];
  Object.assign(ENV, { SUPABASE_URL: 'https://tests.invalid', SUPABASE_ANON_KEY: 'anon', ROUTE_OPTIMISER_PROVIDER: 'google', GOOGLE_ROUTE_OPTIMISATION_ENABLED: 'true', GOOGLE_RELAY_URL: 'https://relay.test' });
  role = 'manager';
  relayCalls = [];
  relay = { start: () => okStart(), poll: () => json(200, { ok: true, done: false, error: null, response: null }) };
  unexpected.length = 0;
  db = {
    route_plans: [{ id: PLAN, status: 'draft', revision: 5, period_from: '2031-03-01', period_to: '2031-03-31' }],
    route_plan_stops: [
      { id: 's1', plan_id: PLAN, job_id: 'j1', window_from: '2031-03-17', window_to: '2031-03-18', crew_day_id: null, sequence: null, locked: false, published_visit_id: null },
      { id: 's2', plan_id: PLAN, job_id: 'j2', window_from: '2031-03-18', window_to: '2031-03-18', crew_day_id: 'cA18', sequence: 1, locked: true, published_visit_id: null },
    ],
    crew_days: [
      { id: 'cA17', work_date: '2031-03-17', van_id: 'vA', lead_technician_id: 't1', second_technician_id: 't2', starts_at: null, ends_at: null },
      { id: 'cA18', work_date: '2031-03-18', van_id: 'vA', lead_technician_id: 't1', second_technician_id: null, starts_at: null, ends_at: null },
    ],
    vans: [{ id: 'vA', name: 'ZZ Van A', is_active: true, height_m: null, optimoroute_driver_external_id: null, van_capabilities: [] }],
    capabilities: [], technician_capabilities: [],
    technicians: [{ id: 't1', is_active: true }, { id: 't2', is_active: true }],
    job_routing_profiles: [
      { job_id: 'j1', status: 'approved', min_crew: 1, duration_1p_min: 60, duration_2p_min: 40, window_from: null, window_to: null, preferred_technician_id: null, preference_strength: null },
      { job_id: 'j2', status: 'approved', min_crew: 1, duration_1p_min: 30, duration_2p_min: 20, window_from: null, window_to: null, preferred_technician_id: null, preference_strength: null },
    ],
    job_required_capabilities: [],
    jobs: [
      { id: 'j1', building_id: 'b1', lifecycle_status: 'active', buildings: { name: 'ZZ E2E House One, 1 Secret Street' } },
      { id: 'j2', building_id: 'b2', lifecycle_status: 'active', buildings: { name: 'ZZ E2E House Two' } },
    ],
    building_routing: [
      { building_id: 'b1', lat: 51.5, lng: -0.1, vehicle_height_limit_m: null, access_from: null, access_to: null },
      { building_id: 'b2', lat: 51.6, lng: -0.2, vehicle_height_limit_m: null, access_from: null, access_to: null },
    ],
    app_settings: [{ id: true, routing_yard_lat: 51.6321, routing_yard_lng: 0.290187, routing_first_arrival: '07:00:00', routing_return_by: '16:00:00' }],
    optimisation_runs: [],
  };
}

function filterRows(rows: Row[], params: URLSearchParams): Row[] {
  let out = rows;
  for (const [k, v] of params) {
    if (['select', 'order', 'limit', 'on_conflict', 'columns'].includes(k)) continue;
    const [op, ...rest] = v.split('.');
    const val = rest.join('.');
    const cmp = (r: Row) => String(r[k]);
    if (op === 'eq') out = out.filter((r) => cmp(r) === val);
    else if (op === 'gte') out = out.filter((r) => cmp(r) >= val);
    else if (op === 'lte') out = out.filter((r) => cmp(r) <= val);
    else if (op === 'in') { const set = val.replace(/^\(|\)$/g, '').split(','); out = out.filter((r) => set.includes(cmp(r))); }
    else unexpected.push(`filter ${k}=${v}`);
  }
  return out;
}

function rest(name: string, method: string, url: URL, body: any, single: boolean): Response {
  const rows = db[name];
  if (!rows) { unexpected.push(`${method} ${name}`); return json(404, { message: 'unknown table' }); }
  const result = (list: Row[]) => (single ? (list.length ? json(200, list[0]) : json(200, null)) : json(200, list));
  if (method === 'GET') return result(filterRows(rows, url.searchParams));
  if (method === 'POST') {
    if (name === 'optimisation_runs') {
      if (rows.some((r) => r.request_id === body.request_id)) return json(409, { code: '23505', message: 'duplicate request' });
      if (rows.some((r) => r.plan_id === body.plan_id && ['sending', 'planning'].includes(r.status))) return json(409, { code: '23505', message: 'one active run' });
    }
    const row = { id: `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`, created_at: new Date().toISOString(), orders_deleted: false, planning_ids: [], result: null, error_code: null, error: null, finished_at: null, ...body };
    rows.push(row);
    return result([row]);
  }
  if (method === 'PATCH') {
    const hit = filterRows(rows, url.searchParams);
    for (const r of hit) Object.assign(r, body);
    return result(hit);
  }
  unexpected.push(`${method} ${name}`);
  return json(400, {});
}

globalThis.fetch = (async (input: any, init?: any) => {
  const url = new URL(typeof input === 'string' ? input : input.url);
  const method = (init?.method ?? 'GET').toUpperCase();
  const headers = new Headers(init?.headers);
  const body = typeof init?.body === 'string' && /^[[{]/.test(init.body) ? JSON.parse(init.body) : init?.body;
  if (url.host === 'relay.test') {
    relayCalls.push({ method, path: url.pathname, headers, body });
    if (method === 'POST' && url.pathname === '/v1/optimize') return relay.start(body);
    if (method === 'GET' && url.pathname.startsWith('/v1/operations/')) return relay.poll(decodeURIComponent(url.pathname.slice('/v1/operations/'.length)));
    unexpected.push(`relay ${method} ${url.pathname}`);
    return json(404, {});
  }
  if (url.host === 'tests.invalid') {
    if (url.pathname === '/auth/v1/user') return json(200, { id: 'u1', aud: 'authenticated', email: 'luke@kindcontractors.co.uk' });
    const name = url.pathname.replace('/rest/v1/', '');
    if (name === 'app_users') return json(200, { role, is_active: true });
    return rest(name, method, url, body, (headers.get('accept') ?? '').includes('vnd.pgrst.object'));
  }
  unexpected.push(`host ${url.host}`);
  return json(500, {});
}) as typeof fetch;
for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) (console as any)[level] = () => {};

test('PROVIDER ACTION: tells the screen which optimiser is set up without any outside call; managers only; Google is the default, OptimoRoute only when explicitly set', async () => {
  // Google switched on.
  assert.deepEqual((await call({ action: 'provider' })).out, { ok: true, provider: 'google', enabled: true });
  // Google selected but its kill switch off: the screen still learns it is Google (and that it is off).
  ENV.GOOGLE_ROUTE_OPTIMISATION_ENABLED = 'false';
  assert.deepEqual((await call({ action: 'provider' })).out, { ok: true, provider: 'google', enabled: false });
  // Nothing selected: Google - even with OptimoRoute fully set up.
  ENV.ROUTE_OPTIMISER_PROVIDER = undefined;
  ENV.GOOGLE_ROUTE_OPTIMISATION_ENABLED = 'true';
  ENV.OPTIMOROUTE_ENABLED = 'true';
  ENV.OPTIMOROUTE_API_KEY = 'optimo-key';
  assert.deepEqual((await call({ action: 'provider' })).out, { ok: true, provider: 'google', enabled: true });
  // Any other value, including a differently spelt one, is Google too.
  for (const v of ['', 'Google', 'OptimoRoute', 'OPTIMOROUTE', ' optimoroute', 'something']) {
    ENV.ROUTE_OPTIMISER_PROVIDER = v;
    assert.equal((await call({ action: 'provider' })).out.provider, 'google', JSON.stringify(v));
  }
  // Only exactly "optimoroute" selects OptimoRoute (and then its own switch decides "enabled").
  ENV.ROUTE_OPTIMISER_PROVIDER = 'optimoroute';
  assert.deepEqual((await call({ action: 'provider' })).out, { ok: true, provider: 'optimoroute', enabled: true });
  ENV.OPTIMOROUTE_ENABLED = 'false';
  assert.deepEqual((await call({ action: 'provider' })).out, { ok: true, provider: 'optimoroute', enabled: false });
  // A technician is refused, and no relay or optimiser call is made by any of this.
  role = 'technician';
  assert.equal((await call({ action: 'provider' })).status, 403);
  assert.equal(relayCalls.length, 0);
});

beforeEach(reset);
afterEach(() => assert.deepEqual(unexpected, []));

await import('../supabase/functions/optimoroute/index.ts');

const call = async (body: Record<string, unknown>) => {
  const res = await handler(new Request('https://fn.test/optimoroute', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: SESSION }, body: JSON.stringify(body) }));
  return { status: res.status, out: JSON.parse(await res.text()) };
};
// The helper asks for day changes ('weekly') unless a test says otherwise: the existing tests are about the flexible model. Missing mode = keep is tested below.
const start = (over: Record<string, unknown> = {}) => call({ action: 'start', planId: PLAN, revision: 5, from: '2031-03-17', to: '2031-03-18', requestId: REQ, mode: 'weekly', ...over });
const stopsBefore = () => JSON.stringify(db.route_plan_stops);

test('PERMISSION, KILL SWITCH, SET-UP: refused before the relay is called', async () => {
  role = 'technician';
  assert.equal((await start()).status, 403);
  role = 'manager';
  ENV.GOOGLE_ROUTE_OPTIMISATION_ENABLED = 'TRUE';
  assert.equal((await start()).out.code, 'DISABLED');
  ENV.GOOGLE_ROUTE_OPTIMISATION_ENABLED = 'true';
  ENV.GOOGLE_RELAY_URL = 'http://relay.test';
  assert.equal((await start()).out.code, 'NOT_CONFIGURED');
  ENV.GOOGLE_RELAY_URL = 'https://relay.test/some/path';
  assert.equal((await start()).out.code, 'NOT_CONFIGURED');
  assert.equal(relayCalls.length, 0);
  assert.equal(db.optimisation_runs.length, 0);
});

test('ONLY A DRAFT AT ITS CURRENT REVISION; the 14-day limit', async () => {
  assert.equal((await start({ revision: 4 })).out.code, 'STALE');
  assert.equal((await start({ to: '2031-03-31' })).out.code, 'BAD_RANGE');
  db.route_plans[0].status = 'approved';
  assert.equal((await start()).out.code, 'NOT_DRAFT');
  assert.equal(relayCalls.length, 0);
});

test('START: the model goes to the relay with the CALLER’s own session and the request id as Idempotency-Key; the run is recorded as Google; the plan is untouched', async () => {
  const before = stopsBefore();
  const r = await start();
  assert.equal(r.status, 200, JSON.stringify(r.out));
  assert.equal(relayCalls.length, 1);
  const c = relayCalls[0];
  assert.equal(c.headers.get('authorization'), SESSION);
  assert.equal(c.headers.get('idempotency-key'), REQ.toLowerCase());
  assert.deepEqual(Object.keys(c.body).sort(), ['model', 'options']);
  assert.deepEqual(c.body.options, { considerRoadTraffic: false }, 'no road paths are asked for');
  assert.doesNotMatch(JSON.stringify(c.body), /Secret Street|ZZ E2E House|s1|cA17|anon/);
  assert.equal(c.body.model.shipments.length, 2);
  const run = db.optimisation_runs[0];
  assert.deepEqual([run.status, run.sent_drivers.provider, run.planning_ids, run.base_revision], ['planning', 'google', [{ provider: 'google', operation: 'op-123' }], 5]);
  assert.equal(Object.values(run.sent_orders as Record<string, any>).find((o) => o.stop_id === 's2').locked, true);
  assert.equal(stopsBefore(), before);
});

test('TEST RECORDS ONLY and the 250 CAP still apply', async () => {
  db.jobs[0].buildings = { name: 'Real Customer Ltd' };
  await start();
  const run = db.optimisation_runs[0];
  assert.ok(run.excluded.some((e: any) => e.stop_id === 's1' && /Not a ZZ E2E test record/.test(e.reason)));
  assert.equal(relayCalls[0].body.model.shipments.length, 1);
  reset();
  ENV.GOOGLE_ROUTE_OPTIMISATION_MAX_SHIPMENTS = '1';
  const capped = await start();
  assert.deepEqual([capped.status, capped.out.code], [422, 'TOO_MANY_ORDERS']);
  ENV.GOOGLE_ROUTE_OPTIMISATION_MAX_SHIPMENTS = '9999';
  db.route_plan_stops = Array.from({ length: 251 }, (_, n) => ({ id: `y${n}`, plan_id: PLAN, job_id: 'j1', window_from: '2031-03-17', window_to: '2031-03-18', crew_day_id: null, sequence: null, locked: false, published_visit_id: null }));
  assert.equal((await start()).out.code, 'TOO_MANY_ORDERS', 'the environment can lower the cap, never raise it');
  assert.equal(relayCalls.length, 0);
});

test('DUPLICATES: the same request id replays without calling the relay again; one active run per plan', async () => {
  await start();
  const replay = await start();
  assert.equal(replay.out.replayed, true);
  assert.equal((await start({ requestId: REQ2 })).out.code, 'RUN_ACTIVE');
  assert.equal(relayCalls.length, 1);
});

test('RELAY ERRORS on start: the run fails with the reason, the plan is untouched, nothing is retried silently', async () => {
  const before = stopsBefore();
  relay.start = () => json(403, { ok: false, code: 'NOT_AUTHORIZED', error: 'Only an active manager can optimise routes.' });
  const denied = await start();
  assert.deepEqual([denied.status, denied.out.code], [403, 'NOT_AUTHORIZED']);
  assert.match(denied.out.error, /Nothing in the plan was changed/);
  assert.deepEqual([db.optimisation_runs[0].status, db.optimisation_runs[0].error_code], ['failed', 'NOT_AUTHORIZED']);
  reset();
  relay.start = () => json(503, { ok: false, code: 'GOOGLE_RATE_LIMITED', error: 'Google is limiting requests just now.' });
  assert.equal((await start()).status, 502);
  assert.equal(db.optimisation_runs[0].status, 'failed');
  assert.equal(stopsBefore(), before);
});

test('POLL: running -> no percentage; a temporary relay problem keeps the run; Google’s answer becomes a checked PROPOSAL', async () => {
  await start();
  const run = db.optimisation_runs[0];
  const running = await call({ action: 'poll', runId: run.id });
  assert.deepEqual([running.out.run.status, running.out.percentage], ['planning', null]);
  assert.equal(relayCalls.at(-1)!.path, '/v1/operations/op-123');
  assert.equal(relayCalls.at(-1)!.headers.get('authorization'), SESSION);
  relay.poll = () => json(504, { ok: false, code: 'GOOGLE_TIMEOUT', error: 'Google did not answer in time.' });
  const blip = await call({ action: 'poll', runId: run.id });
  assert.deepEqual([blip.out.retry, db.optimisation_runs[0].status], [true, 'planning']);

  const labels = run.sent_drivers.shipment_labels as string[];
  const labelOf = (stop: string) => labels.find((l) => run.sent_orders[l].stop_id === stop);
  relay.poll = () => json(200, {
    ok: true, done: true, error: null,
    response: {
      routes: [
        { vehicleLabel: 'V001', vehicleStartTime: '2031-03-17T06:30:00Z', vehicleEndTime: '2031-03-17T08:00:00Z', visits: [{ shipmentLabel: labelOf('s1'), startTime: '2031-03-17T07:00:00Z' }], transitions: [{ travelDuration: '1800s', travelDistanceMeters: 20000 }], metrics: { travelDuration: '3600s', travelDistanceMeters: 40000 }, routePolyline: { points: 'abc' } },
        { vehicleLabel: 'V002', vehicleStartTime: '2031-03-18T06:30:00Z', vehicleEndTime: '2031-03-18T08:00:00Z', visits: [{ shipmentLabel: labelOf('s2'), startTime: '2031-03-18T07:00:00Z' }], transitions: [{ travelDuration: '1200s', travelDistanceMeters: 9000 }], metrics: { travelDuration: '2400s', travelDistanceMeters: 18000 } },
      ],
    },
  });
  const before = stopsBefore();
  const done = await call({ action: 'poll', runId: run.id });
  assert.equal(done.out.run.status, 'proposed');
  const result = db.optimisation_runs[0].result;
  assert.equal(result.provider, 'google');
  assert.deepEqual(result.stops.map((s: any) => [s.stop_id, s.crew_day_id, s.planned_start, s.planned_end, s.locked ?? false]), [['s1', 'cA17', '07:00', '07:40', false], ['s2', 'cA18', '07:00', '07:30', true]]);
  assert.equal(result.routes[0].polyline, null, 'Google’s road path is never kept');
  assert.equal(stopsBefore(), before, 'the plan only changes when the manager applies the proposal');
});

test('POLL: Google’s failure fails the run; an unknown operation fails it; too long -> TIMEOUT without asking the relay', async () => {
  await start();
  relay.poll = () => json(200, { ok: true, done: true, error: { code: 3, message: 'The model is infeasible.' }, response: null });
  await call({ action: 'poll', runId: db.optimisation_runs[0].id });
  assert.deepEqual([db.optimisation_runs[0].status, db.optimisation_runs[0].error_code], ['failed', 'PLANNING_FAILED']);
  reset();
  await start();
  relay.poll = () => json(404, { ok: false, code: 'NOT_FOUND', error: 'That optimisation does not exist.' });
  await call({ action: 'poll', runId: db.optimisation_runs[0].id });
  assert.equal(db.optimisation_runs[0].status, 'failed');
  reset();
  await start();
  db.optimisation_runs[0].created_at = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  const calls = relayCalls.length;
  await call({ action: 'poll', runId: db.optimisation_runs[0].id });
  assert.deepEqual([db.optimisation_runs[0].status, db.optimisation_runs[0].error_code, relayCalls.length], ['failed', 'TIMEOUT', calls]);
});

test('CANCEL and DISCARD: no relay call; PROBE reports Google; OptimoRoute and Google runs never mix', async () => {
  await start();
  await call({ action: 'cancel', runId: db.optimisation_runs[0].id });
  assert.equal(db.optimisation_runs[0].status, 'cancelled');
  assert.equal(relayCalls.length, 1);
  assert.deepEqual((await call({ action: 'probe' })).out, { ok: true, provider: 'google', keyOk: true, weeklyPlanning: 'available', drivers: [] });

  db.optimisation_runs.push({ id: '00000000-0000-4000-8000-0000000000aa', plan_id: PLAN, status: 'planning', sent_drivers: { crew_by_driver_date: {} }, planning_ids: [{ planningId: 1 }], created_at: new Date().toISOString() });
  assert.equal((await call({ action: 'poll', runId: '00000000-0000-4000-8000-0000000000aa' })).out.code, 'PROVIDER_MISMATCH');
  ENV.ROUTE_OPTIMISER_PROVIDER = 'optimoroute'; // OptimoRoute is only ever used when explicitly selected
  Object.assign(ENV, { OPTIMOROUTE_ENABLED: 'true', OPTIMOROUTE_API_KEY: 'k' });
  assert.equal((await call({ action: 'poll', runId: db.optimisation_runs[0].id })).out.code, 'PROVIDER_MISMATCH', 'the OptimoRoute path never touches a Google run');
  assert.equal((await call({ action: 'cancel', runId: db.optimisation_runs[0].id })).out.code, 'PROVIDER_MISMATCH');
});

const placeS1 = () => { db.route_plan_stops[0].crew_day_id = 'cA17'; db.route_plan_stops[0].sequence = 1; };

test('MODE: no mode means KEEP - each placed visit has one allowed vehicle and the run records "daily"', async () => {
  placeS1();
  const r = await call({ action: 'start', planId: PLAN, revision: 5, from: '2031-03-17', to: '2031-03-18', requestId: REQ });
  assert.equal(r.status, 200, JSON.stringify(r.out));
  assert.equal(relayCalls[0].body.model.shipments.length, 2);
  assert.ok(relayCalls[0].body.model.shipments.every((s: any) => s.allowedVehicleIndices.length === 1));
  assert.equal(db.optimisation_runs[0].mode, 'daily');
  assert.deepEqual(Object.keys(relayCalls[0].body).sort(), ['model', 'options'], 'mode is never sent to Google');
});

test('MODE: an unknown mode also means KEEP; "daily" keeps; an unplaced visit is left out with its reason', async () => {
  for (const mode of ['bogus', 'daily', 'WEEKLY', 7, null]) {
    reset();
    placeS1();
    assert.equal((await start({ mode })).status, 200);
    assert.equal(db.optimisation_runs[0].mode, 'daily', String(mode));
    assert.ok(relayCalls[0].body.model.shipments.every((s: any) => s.allowedVehicleIndices.length === 1), String(mode));
  }
  reset();
  await start({ mode: 'daily' });
  assert.equal(relayCalls[0].body.model.shipments.length, 1, 'only the locked visit: s1 is not placed');
  assert.ok(db.optimisation_runs[0].excluded.some((e: any) => e.stop_id === 's1' && /not placed on a crew-day yet/.test(e.reason)));
});

test('MODE: explicit "weekly" lets a flexible visit be offered every eligible crew-day, and the run records "weekly"', async () => {
  placeS1();
  assert.equal((await start({ mode: 'weekly' })).status, 200);
  assert.equal(db.optimisation_runs[0].mode, 'weekly');
  assert.ok(relayCalls[0].body.model.shipments.some((s: any) => s.allowedVehicleIndices.length > 1), 'the placed flexible visit may move');
});

test('MODE: keep mode records the one allowed crew-day per visit, so the answer check refuses any move', async () => {
  placeS1();
  await start({ mode: 'daily' });
  const sent = db.optimisation_runs[0].sent_orders as Record<string, any>;
  assert.deepEqual(Object.values(sent).find((o) => o.stop_id === 's1').allowed_crew_day_ids, ['cA17']);
});

test('DEFAULT PROVIDER: with ROUTE_OPTIMISER_PROVIDER unset, a start goes to Google through the relay - OptimoRoute is never called, even fully set up', async () => {
  ENV.ROUTE_OPTIMISER_PROVIDER = undefined;
  ENV.OPTIMOROUTE_ENABLED = 'true';
  ENV.OPTIMOROUTE_API_KEY = 'optimo-key';
  const r = await start();
  assert.equal(r.status, 200, JSON.stringify(r.out));
  assert.equal(relayCalls.length, 1);
  assert.equal(relayCalls[0].path, '/v1/optimize');
  assert.equal(db.optimisation_runs[0].sent_drivers.provider, 'google');
  // the fetch stub records any host other than the relay and the database as unexpected (checked after every test) - so no
  // request reached OptimoRoute; probe is answered by the Google path without any outside call
  assert.deepEqual((await call({ action: 'probe' })).out, { ok: true, provider: 'google', keyOk: true, weeklyPlanning: 'available', drivers: [] });
  assert.equal(relayCalls.length, 1);
});
