// Tests for the REAL optimoroute Edge Function code, run in Node. Faked: the Deno runtime, the database (a small generic
// PostgREST + auth fake over in-memory tables) and OptimoRoute (records every call). No real request is made.
//
// Proved: manager only; kill switch; a draft plan at its current revision only; drivers checked before any order is sent;
// orders carry no names/addresses; the key never leaves in a response; weekly planning falls back to day-by-day; the answer
// becomes a PROPOSAL (the plan's stops are not touched); only this run's own order numbers are deleted, never all orders;
// one active run per plan; cancel stops planning and cleans up; a run that takes too long is stopped.
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

const ENV: Record<string, string | undefined> = {};
let handler: (req: Request) => Promise<Response> = async () => new Response('no handler', { status: 500 });
(globalThis as any).Deno = { serve: (h: typeof handler) => { handler = h; }, env: { get: (k: string) => ENV[k] } };

const KEY = 'optimo-key-NEVER-LEAK';
const PLAN = '33333333-3333-4333-8333-333333333333';
const REQ = '44444444-4444-4444-8444-444444444441';
const REQ2 = '44444444-4444-4444-8444-444444444442';

type Row = Record<string, any>;
let db: Record<string, Row[]> = {};
let role = 'manager';
let optimo: { method: string; body: any; query: Record<string, string> }[] = [];
let optimoBehaviour: { unknownDrivers: string[]; weekly: boolean; status: string; routes: Record<string, any[]> } = { unknownDrivers: [], weekly: true, status: 'F', routes: {} };
let seq = 0;
const unexpected: string[] = [];

function reset() {
  Object.assign(ENV, { SUPABASE_URL: 'https://tests.invalid', SUPABASE_ANON_KEY: 'anon', ROUTE_OPTIMISER_PROVIDER: 'optimoroute', OPTIMOROUTE_API_KEY: KEY, OPTIMOROUTE_ENABLED: 'true', OPTIMOROUTE_ALLOW_REAL_DATA: undefined, OPTIMOROUTE_WEEKLY_PLANNING: undefined });
  role = 'manager';
  optimo = [];
  optimoBehaviour = { unknownDrivers: [], weekly: true, status: 'F', routes: {} };
  unexpected.length = 0;
  db = {
    route_plans: [{ id: PLAN, status: 'draft', revision: 5, period_from: '2031-03-01', period_to: '2031-03-31' }],
    route_plan_stops: [
      { id: 's1', plan_id: PLAN, job_id: 'j1', window_from: '2031-03-17', window_to: '2031-03-21', crew_day_id: null, sequence: null, locked: false, published_visit_id: null },
      { id: 's2', plan_id: PLAN, job_id: 'j2', window_from: '2031-03-18', window_to: '2031-03-18', crew_day_id: 'cA18', sequence: 1, locked: true, published_visit_id: null },
    ],
    crew_days: [
      { id: 'cA17', work_date: '2031-03-17', van_id: 'vA', lead_technician_id: 't1', second_technician_id: 't2', starts_at: null, ends_at: null },
      { id: 'cA18', work_date: '2031-03-18', van_id: 'vA', lead_technician_id: 't1', second_technician_id: null, starts_at: null, ends_at: null },
    ],
    vans: [{ id: 'vA', name: 'ZZ Van A', is_active: true, height_m: null, optimoroute_driver_external_id: 'VAN-A', van_capabilities: [] }],
    capabilities: [], technician_capabilities: [],
    technicians: [{ id: 't1', is_active: true }, { id: 't2', is_active: true }],
    job_routing_profiles: [
      { job_id: 'j1', status: 'approved', min_crew: 1, duration_1p_min: 60, duration_2p_min: 40, window_from: null, window_to: null, preferred_technician_id: null, preference_strength: null },
      { job_id: 'j2', status: 'approved', min_crew: 1, duration_1p_min: 30, duration_2p_min: 20, window_from: null, window_to: null, preferred_technician_id: null, preference_strength: null },
    ],
    job_required_capabilities: [],
    jobs: [
      { id: 'j1', building_id: 'b1', lifecycle_status: 'active', buildings: { name: 'ZZ House One, 1 Secret Street' } },
      { id: 'j2', building_id: 'b2', lifecycle_status: 'active', buildings: { name: 'ZZ House Two' } },
    ],
    building_routing: [
      { building_id: 'b1', lat: 51.5, lng: -0.1, vehicle_height_limit_m: null, access_from: null, access_to: null },
      { building_id: 'b2', lat: 51.6, lng: -0.2, vehicle_height_limit_m: null, access_from: null, access_to: null },
    ],
    app_settings: [{ id: true, routing_yard_lat: 51.4, routing_yard_lng: -0.05, routing_first_arrival: '07:00:00', routing_return_by: '16:00:00' }],
    optimisation_runs: [],
  };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function filterRows(rows: Row[], params: URLSearchParams): Row[] {
  let out = rows;
  for (const [k, v] of params) {
    if (['select', 'order', 'limit', 'on_conflict', 'columns'].includes(k)) continue;
    const [op, ...rest] = v.split('.');
    const val = rest.join('.');
    const cmp = (r: Row) => String(r[k]);
    if (op === 'eq') out = out.filter((r) => cmp(r) === val);
    else if (op === 'neq') out = out.filter((r) => cmp(r) !== val);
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

function optimoApi(method: string, body: any, query: Record<string, string>): Response {
  if (query.key !== KEY) return json(200, { success: false, code: 'AUTH_KEY_UNKNOWN' });
  switch (method) {
    case 'get_routes': {
      if (query.includeRoutePolyline !== 'true') unexpected.push('get_routes without includeRoutePolyline');
      const routes = optimoBehaviour.routes[query.date] ?? [];
      return json(200, { success: true, routes });
    }
    case 'update_drivers_parameters':
      return json(200, { success: true, updates: body.updates.map((u: any) => (optimoBehaviour.unknownDrivers.includes(u.driver.externalId) ? { success: false, driver: u.driver, date: u.date, code: 'ERR_DRIVER_NOT_FOUND' } : { success: true, driver: u.driver, date: u.date })) });
    case 'create_or_update_orders':
      return json(200, { success: true, orders: body.orders.map((o: any) => ({ success: true, orderNo: o.orderNo, id: `opt-${o.orderNo}` })) });
    case 'start_planning':
      if (body.dateRange && !optimoBehaviour.weekly) return json(200, { success: false, code: 'ERR_UNSUPPORTED_BY_PRICING_PLAN' });
      if (body.dateRange && body.useDrivers?.length === 0) return json(200, { success: false, code: 'ERR_OPT_NO_REQUESTS' });
      return json(200, { success: true, planningId: 100 + optimo.filter((c) => c.method === 'start_planning').length });
    case 'get_planning_status':
      return json(200, { success: true, status: optimoBehaviour.status, percentageComplete: optimoBehaviour.status === 'F' ? 100 : 40 });
    case 'stop_planning':
      return json(200, { success: true });
    case 'delete_orders':
      return json(200, { success: true, orders: body.orders.map((o: any) => ({ success: true, orderNo: o.orderNo })) });
  }
  unexpected.push(`optimoroute ${method}`);
  return json(404, {});
}

globalThis.fetch = (async (input: any, init?: any) => {
  const url = new URL(typeof input === 'string' ? input : input.url);
  const method = (init?.method ?? 'GET').toUpperCase();
  const headers = new Headers(init?.headers);
  const body = typeof init?.body === 'string' && /^[[{]/.test(init.body) ? JSON.parse(init.body) : init?.body;
  if (url.host === 'api.optimoroute.com') {
    const m = url.pathname.replace('/v1/', '');
    const query = Object.fromEntries(url.searchParams);
    optimo.push({ method: m, body, query });
    return optimoApi(m, body, query);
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

beforeEach(reset);
afterEach(() => {
  assert.deepEqual(unexpected, []);
  assert.ok(!optimo.some((c) => c.method === 'delete_all_orders'), 'never delete_all_orders');
});

await import('../supabase/functions/optimoroute/index.ts');

const call = async (body: Record<string, unknown>) => {
  const res = await handler(new Request('https://fn.test/optimoroute', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' }, body: JSON.stringify(body) }));
  const text = await res.text();
  assert.doesNotMatch(text, new RegExp(KEY));
  return { status: res.status, out: JSON.parse(text) };
};
const start = (over: Record<string, unknown> = {}) => call({ action: 'start', planId: PLAN, revision: 5, from: '2031-03-17', to: '2031-03-18', requestId: REQ, ...over });
const calls = (m: string) => optimo.filter((c) => c.method === m);
const stopsBefore = () => JSON.stringify(db.route_plan_stops);

test('PERMISSION and KILL SWITCH: refused before any OptimoRoute call', async () => {
  role = 'technician';
  assert.equal((await start()).status, 403);
  role = 'manager';
  ENV.OPTIMOROUTE_ENABLED = 'TRUE';
  assert.equal((await start()).status, 503);
  assert.equal(optimo.length, 0);
});

test('ONLY A DRAFT AT ITS CURRENT REVISION', async () => {
  assert.equal((await start({ revision: 4 })).out.code, 'STALE');
  db.route_plans[0].status = 'approved';
  assert.equal((await start()).out.code, 'NOT_DRAFT');
  assert.equal(optimo.length, 0);
});

test('START: drivers, then orders (no names or addresses), then one weekly planning job; the plan itself is untouched', async () => {
  const before = stopsBefore();
  const r = await start();
  assert.equal(r.status, 200, JSON.stringify(r.out));
  assert.deepEqual(optimo.map((c) => c.method), ['update_drivers_parameters', 'create_or_update_orders', 'start_planning']);
  const orders = calls('create_or_update_orders')[0].body.orders;
  assert.equal(orders.length, 2);
  assert.doesNotMatch(JSON.stringify(orders), /Secret Street|ZZ House/);
  const locked = orders.find((o: any) => o.assignedTo);
  assert.deepEqual([locked.assignedTo, locked.date], [{ externalId: 'VAN-A' }, '2031-03-18']);
  const sp = calls('start_planning')[0].body;
  assert.deepEqual(sp.dateRange, { from: '2031-03-17', to: '2031-03-18' });
  assert.equal(sp.useOrderObjects.length, 2);
  const run = db.optimisation_runs[0];
  assert.deepEqual([run.status, run.mode, run.base_revision], ['planning', 'weekly', 5]);
  assert.equal(stopsBefore(), before);
});

test('DRIVERS FIRST: a van unknown to OptimoRoute stops the run before any order is sent', async () => {
  optimoBehaviour.unknownDrivers = ['VAN-A'];
  const r = await start();
  assert.equal(r.out.code, 'DRIVER_NOT_SET_UP');
  assert.equal(calls('create_or_update_orders').length, 0);
  assert.equal(db.optimisation_runs[0].status, 'failed');
});

test('NO WEEKLY PLANNING: falls back to day by day - unplaced visits are left out with the reason, placed ones planned per day', async () => {
  optimoBehaviour.weekly = false;
  const r = await start();
  assert.equal(r.status, 200, JSON.stringify(r.out));
  const run = db.optimisation_runs[0];
  assert.equal(run.mode, 'daily');
  assert.ok(calls('delete_orders').length >= 1, 'the week’s orders were removed before resending');
  const lastOrders = calls('create_or_update_orders').at(-1)!.body.orders;
  assert.equal(lastOrders.length, 1, 'only the visit already on a day');
  assert.ok(run.excluded.some((e: any) => /Weekly planning is not available/.test(e.reason)));
  assert.deepEqual(calls('start_planning').at(-1)!.body.date, '2031-03-18');
});

test('ONE ACTIVE RUN per plan; the same request id replays', async () => {
  await start();
  assert.equal((await start({ requestId: REQ2 })).out.code, 'RUN_ACTIVE');
  const replay = await start();
  assert.equal(replay.out.replayed, true);
  assert.equal(calls('start_planning').length, 1);
});

test('POLL: still running -> percentage; finished -> proposal stored, plan untouched, only this run’s orders deleted', async () => {
  await start();
  const run = db.optimisation_runs[0];
  optimoBehaviour.status = 'R';
  assert.equal((await call({ action: 'poll', runId: run.id })).out.percentage, 40);
  optimoBehaviour.status = 'F';
  const nos = Object.keys(run.sent_orders);
  optimoBehaviour.routes['2031-03-17'] = [{ driverExternalId: 'VAN-A', duration: 120, distance: 20, stops: [{ orderNo: nos.find((n) => run.sent_orders[n].stop_id === 's1'), scheduledAt: '07:00', arrivalTimeDt: '2031-03-17 07:00:00', travelTime: 1200, distance: 9000 }] }];
  optimoBehaviour.routes['2031-03-18'] = [{ driverExternalId: 'VAN-A', duration: 60, distance: 10, stops: [{ orderNo: nos.find((n) => run.sent_orders[n].stop_id === 's2'), scheduledAt: '08:00', travelTime: 600, distance: 4000 }, { orderNo: 'SOMEONE-ELSE', scheduledAt: '09:00' }] }];
  const before = stopsBefore();
  const r = await call({ action: 'poll', runId: run.id });
  assert.equal(r.out.run.status, 'proposed');
  const result = db.optimisation_runs[0].result;
  assert.deepEqual(result.stops.map((s: any) => [s.stop_id, s.crew_day_id, s.planned_start, s.planned_end]), [['s1', 'cA17', '07:00', '08:00'], ['s2', 'cA18', '08:00', '08:30']]);
  assert.equal(stopsBefore(), before, 'the plan is changed only when the manager applies the proposal');
  const deleted = calls('delete_orders').flatMap((c) => c.body.orders.map((o: any) => o.orderNo)).sort();
  assert.deepEqual(deleted, nos.sort());
  assert.ok(deleted.every((n) => n.startsWith('JMS-')));
  assert.equal(db.optimisation_runs[0].orders_deleted, true);
});

test('CANCEL: planning stopped, orders deleted, run cancelled; a TIMEOUT does the same', async () => {
  await start();
  const run = db.optimisation_runs[0];
  await call({ action: 'cancel', runId: run.id });
  assert.equal(run.status, 'cancelled');
  assert.equal(calls('stop_planning').length, 1);
  assert.equal(calls('delete_orders').length, 1);

  reset();
  await start();
  db.optimisation_runs[0].created_at = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  optimoBehaviour.status = 'R';
  await call({ action: 'poll', runId: db.optimisation_runs[0].id });
  assert.deepEqual([db.optimisation_runs[0].status, db.optimisation_runs[0].error_code], ['failed', 'TIMEOUT']);
});

test('PROBE: key, weekly planning and drivers are reported without touching real dates', async () => {
  const r = await call({ action: 'probe' });
  assert.equal(r.out.keyOk, true);
  assert.equal(r.out.weeklyPlanning, 'available');
  assert.deepEqual(r.out.drivers.map((d: any) => [d.van, d.found]), [['ZZ Van A', true]]);
  assert.ok(optimo.every((c) => JSON.stringify(c).includes('2035-')), 'only the far-future probe date is used');
});
