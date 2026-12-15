// Saving a day's order (Dec 2026). Saving an order made on screen:
//  - reads the whole day fresh, exactly as set_day_order counts it (non-cancelled visits of ACTIVE jobs + live activities -
//    the current set_day_order refuses a list containing a visit of a job that is not active; fix 2026-12-03),
//  - keeps every item that was not on screen in its exact place and applies the new order to the on-screen items only,
//  - saves the complete day with set_day_order (always - also on a jobs-only day), and
//  - refuses, without saving, when the on-screen items were reordered/removed elsewhere since the screen loaded.
// The real repository code runs; only the network is a small fake Supabase server that records every request.
import { readFileSync, readdirSync } from 'node:fs';
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { saveDayItemOrder } from '../src/repository/techniciansRepository';
import { DAY_CHANGED_MESSAGE, dayItemKey, isLiveDayItem, mergeDayItems, mergeVisibleOrder, orderByTime, type DayItem } from '../src/lib/dayItems';
import type { ScheduleActivity, WeekVisit } from '../src/domain/types';

interface Logged { method: string; path: string; search: string; body: any }
const server = { log: [] as Logged[], visitRows: [] as any[], activityRows: [] as any[], rpcStatus: 204, rpcBody: undefined as unknown };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = (async (input: any, init?: any) => {
  const url = new URL(typeof input === 'string' ? input : input.url);
  const method = (init?.method ?? 'GET').toUpperCase();
  const path = decodeURIComponent(url.pathname);
  server.log.push({ method, path, search: decodeURIComponent(url.search), body: init?.body ? JSON.parse(init.body) : undefined });
  if (path === '/rest/v1/visits' && method === 'GET') return json(200, server.visitRows);
  if (path === '/rest/v1/activities' && method === 'GET') return json(200, server.activityRows);
  if (path.startsWith('/rest/v1/rpc/') && method === 'POST') {
    return server.rpcBody === undefined ? new Response(null, { status: server.rpcStatus }) : json(server.rpcStatus, server.rpcBody);
  }
  return json(404, { message: `unexpected request ${method} ${path}` });
}) as typeof fetch;
beforeEach(() => {
  server.log = [];
  server.visitRows = [];
  server.activityRows = [];
  server.rpcStatus = 204;
  server.rpcBody = undefined;
});
const calls = (re: RegExp) => server.log.filter((l) => re.test(`${l.method} ${l.path}`));

const DAY = '2026-12-07';
const vRow = (id: string, sort: number | null, over: Record<string, unknown> = {}) => ({
  id, job_id: `j-${id}`, technician_id: 'mo', visit_technicians: [], sort_order: sort, created_at: `2026-12-01T08:00:0${id.slice(-1)}Z`, scheduled_date: DAY, status: 'booked', start_time: null, end_time: null, ...over,
});
const aRow = (id: string, sort: number | null) => ({
  id, description: id, scheduled_date: DAY, technician_id: 'mo', location: null, notes: null, start_time: null, end_time: null, sort_order: sort, created_at: '2026-12-01T09:00:00Z', done_at: null, cancelled_at: null,
});
/** What Schedule has on screen for a row from the database (its own mapping of the same columns). */
const wv = (r: ReturnType<typeof vRow>): WeekVisit => ({
  id: r.id, jobId: r.job_id, technicianId: r.technician_id as string | null, additionalTechnicianIds: [], sortOrder: r.sort_order, createdAt: r.created_at,
  scheduledDate: r.scheduled_date, status: r.status as WeekVisit['status'], startTime: (r.start_time as string | null) ?? null, endTime: null,
});
const sa = (r: ReturnType<typeof aRow>): ScheduleActivity => ({
  id: r.id, description: r.description, scheduledDate: r.scheduled_date, technicianId: r.technician_id, location: null, notes: null, startTime: null, endTime: null,
  sortOrder: r.sort_order, createdAt: r.created_at, doneAt: null, cancelledAt: null,
});
const saved = () => calls(/rpc\/set_day_order$/).map((c) => c.body.p_items.map((i: { id: string }) => i.id));

test('READ: the whole day is read fresh exactly as set_day_order counts it - visits of ACTIVE jobs, not cancelled; live activities', async () => {
  server.visitRows = [vRow('v1', 1), vRow('v2', 2)];
  const seen = mergeDayItems([wv(vRow('v1', 1)), wv(vRow('v2', 2))], []);
  await saveDayItemOrder(DAY, seen, [seen[1], seen[0]]);
  const [visits] = calls(/^GET \/rest\/v1\/visits$/);
  assert.match(visits.search, /scheduled_date=eq\.2026-12-07/);
  assert.match(visits.search, /status=neq\.cancelled/);
  assert.match(visits.search, /jobs!inner/, 'joined to the job');
  assert.match(visits.search, /jobs\.lifecycle_status=eq\.active/, 'only visits of active jobs - the same rule as set_day_order');
  const [acts] = calls(/^GET \/rest\/v1\/activities$/);
  assert.match(acts.search, /scheduled_date=eq\.2026-12-07/);
  assert.match(acts.search, /cancelled_at=is\.null/);
});

test('NOT ON SCREEN keeps its exact place: an item on the day that the screen did not show (e.g. booked since it loaded) is not moved or left out', async () => {
  // Database day: v1, H (not on screen), v2, a1, v3.
  server.visitRows = [vRow('v1', 1), vRow('vH', 2), vRow('v2', 3), vRow('v3', 5)];
  server.activityRows = [aRow('a1', 4)];
  const seen = mergeDayItems([wv(vRow('v1', 1)), wv(vRow('v2', 3)), wv(vRow('v3', 5))], [sa(aRow('a1', 4))]);
  assert.deepEqual(seen.map((i) => i.id), ['v1', 'v2', 'a1', 'v3']);
  // On screen: v3 moved to the top.
  await saveDayItemOrder(DAY, seen, [seen[3], seen[0], seen[1], seen[2]]);
  assert.deepEqual(saved(), [['v3', 'vH', 'v1', 'v2', 'a1']], 'H stays 2nd; the on-screen items fill the other places in the new order');
});

test('ALWAYS set_day_order - also on a day with no activity (one save path, with the exact-set check in the database)', async () => {
  server.visitRows = [vRow('v1', 1), vRow('vH', 2), vRow('v2', 3)];
  const seen = mergeDayItems([wv(vRow('v1', 1)), wv(vRow('v2', 3))], []);
  await saveDayItemOrder(DAY, seen, [seen[1], seen[0]]);
  assert.deepEqual(saved(), [['v2', 'vH', 'v1']]);
  assert.equal(calls(/rpc\/set_visit_order$/).length, 0);
  // Only the order is sent: each item is just its kind and id.
  const [rpc] = calls(/rpc\/set_day_order$/);
  assert.deepEqual(Object.keys(rpc.body), ['p_date', 'p_items']);
  assert.ok(rpc.body.p_items.every((i: object) => JSON.stringify(Object.keys(i)) === '["kind","id"]'));
});

test('STALE SCREEN: if the on-screen items were reordered elsewhere since loading, nothing is saved and the day must be refreshed', async () => {
  server.visitRows = [vRow('v1', 2), vRow('v2', 1)]; // someone else already put v2 first
  const seen = mergeDayItems([wv(vRow('v1', 1)), wv(vRow('v2', 2))], []); // the screen still shows v1, v2
  await assert.rejects(saveDayItemOrder(DAY, seen, [seen[1], seen[0]]), new RegExp(DAY_CHANGED_MESSAGE.replace(/[.]/g, '\\.')));
  assert.equal(calls(/rpc\//).length, 0, 'no save attempted');
});

test('STALE SCREEN: an on-screen item that is no longer on the day (cancelled or moved meanwhile) - nothing is saved', async () => {
  server.visitRows = [vRow('v1', 1)];
  const seen = mergeDayItems([wv(vRow('v1', 1)), wv(vRow('v2', 2))], []);
  await assert.rejects(saveDayItemOrder(DAY, seen, [seen[1], seen[0]]), /The day has changed since it was loaded/);
  assert.equal(calls(/rpc\//).length, 0);
});

test('ADDED ELSEWHERE: an item booked since the screen loaded is not on screen - it keeps its place and the save goes ahead', async () => {
  server.visitRows = [vRow('v1', 1), vRow('v2', 2), vRow('vNew', null)];
  const seen = mergeDayItems([wv(vRow('v1', 1)), wv(vRow('v2', 2))], []);
  await saveDayItemOrder(DAY, seen, [seen[1], seen[0]]);
  assert.deepEqual(saved(), [['v2', 'v1', 'vNew']]);
});

test('ORDER BY TIME with a timed item that was not on screen: only the on-screen items are arranged; that one is not moved', async () => {
  server.visitRows = [vRow('v1', 1), vRow('vH', 2, { start_time: '07:00:00' }), vRow('v2', 3, { start_time: '15:00:00' }), vRow('v3', 4, { start_time: '08:00:00' })];
  const seen = mergeDayItems([wv(vRow('v1', 1)), { ...wv(vRow('v2', 3)), startTime: '15:00' }, { ...wv(vRow('v3', 4)), startTime: '08:00' }], []);
  await saveDayItemOrder(DAY, seen, orderByTime(seen));
  assert.deepEqual(saved(), [['v3', 'vH', 'v2', 'v1']], 'on-screen: v3 (08:00), v2 (15:00), v1 (no time); H keeps place 2');
});

test('A REFUSAL from the database (e.g. the day changed between the read and the save) is passed on unchanged', async () => {
  server.visitRows = [vRow('v1', 1), vRow('v2', 2)];
  server.rpcStatus = 400;
  server.rpcBody = { code: 'P0001', message: DAY_CHANGED_MESSAGE };
  const seen = mergeDayItems([wv(vRow('v1', 1)), wv(vRow('v2', 2))], []);
  await assert.rejects(saveDayItemOrder(DAY, seen, [seen[1], seen[0]]), /The day has changed since it was loaded/);
});

test('mergeVisibleOrder (many random days): hidden items never move, on-screen items get exactly the new order, nothing is lost', () => {
  let seed = 11;
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  for (let round = 0; round < 500; round++) {
    const n = 1 + rand(10);
    const visits: WeekVisit[] = [];
    for (let k = 0; k < n; k++) visits.push(wv(vRow(`v${k}`, rand(3) === 0 ? null : rand(15))));
    const fullDay = mergeDayItems(visits, []).filter(isLiveDayItem);
    const hidden = new Set(fullDay.filter(() => rand(3) === 0).map(dayItemKey));
    const seen = fullDay.filter((i) => !hidden.has(dayItemKey(i)));
    const shuffled = [...seen].sort(() => rand(3) - 1);
    const next = mergeVisibleOrder(fullDay, seen, shuffled);
    fullDay.forEach((item, idx) => {
      if (hidden.has(dayItemKey(item))) assert.equal(dayItemKey(next[idx]), dayItemKey(item), `round ${round}: hidden item kept its place`);
    });
    assert.deepEqual(next.filter((i) => !hidden.has(dayItemKey(i))).map(dayItemKey), shuffled.map(dayItemKey), `round ${round}`);
    assert.equal(next.length, fullDay.length);
  }
});

test('mergeVisibleOrder refuses a new order that is not the same items as were seen', () => {
  const day: DayItem[] = mergeDayItems([wv(vRow('v1', 1)), wv(vRow('v2', 2))], []);
  assert.throws(() => mergeVisibleOrder(day, day, [day[0]]), /The day has changed/);
});

test('MATCHES THE DATABASE: the current set_day_order counts only non-cancelled visits of ACTIVE jobs (what the save reads)', () => {
  const dir = 'supabase/migrations';
  const latest = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()
    .filter((f) => /function public\.set_day_order/.test(readFileSync(`${dir}/${f}`, 'utf8'))).pop()!;
  const sql = readFileSync(`${dir}/${latest}`, 'utf8');
  const body = sql.slice(sql.indexOf('function public.set_day_order'));
  assert.match(body, /v\.status <> 'cancelled' and j\.lifecycle_status = 'active'/, `${latest}: live visits = active jobs only`);
  const repo = readFileSync('src/repository/techniciansRepository.ts', 'utf8');
  const read = repo.slice(repo.indexOf('async function listDayOrderVisits'), repo.indexOf('/** Creates a technician'));
  assert.match(read, /\.neq\('status', 'cancelled'\)\s*\.eq\('jobs\.lifecycle_status', 'active'\)/);
});
