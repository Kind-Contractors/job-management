// Tests for the REAL routing-ai-extract Edge Function code, run in Node. Faked: the Deno runtime, the database (a small
// fake PostgREST + auth server) and Gemini. No real request is made; any other host fails the test.
//
// Proved: manager only, kill switch, test records only until approved, allowlist (no access codes / address / notes in
// the payload, key only in a header), idempotent replay, unchanged jobs not re-sent, retries only on rate limits, failures
// recorded, invented values never stored, earlier pending suggestions superseded.
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

const ENV: Record<string, string | undefined> = {};
let handler: (req: Request) => Promise<Response> = async () => new Response('no handler', { status: 500 });
(globalThis as any).Deno = { serve: (h: typeof handler) => { handler = h; }, env: { get: (k: string) => ENV[k] } };

const KEY = 'gemini-key-NEVER-LEAK';
const JOB = '11111111-1111-4111-8111-111111111111';
const REQ1 = '22222222-2222-4222-8222-222222222221';
const REQ2 = '22222222-2222-4222-8222-222222222222';

const world = {
  role: 'manager', active: true,
  job: null as any,
  reports: [] as any[],
  /** The job's building's building_routing row (only `notes` may ever be read for Gemini). */
  buildingRouting: null as any,
  tablesRead: [] as string[],
  caps: [{ code: 'water_fed_pole', label: 'Water-fed pole', kind: 'equipment' }],
  runs: [] as any[],
  suggestions: [] as any[],
  gemini: [] as { url: string; headers: Headers; body: any }[],
  geminiReplies: [] as (() => Response)[],
  unexpected: [] as string[],
};
let seq = 0;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const answer = (obj: unknown) => () => json(200, { candidates: [{ content: { parts: [{ text: JSON.stringify(obj) }] } }] });
const goodAnswer = {
  min_crew: { value: 2, status: 'explicit', confidence: 'high', evidence: [{ source: 'jobs.job_summary', quote: 'needs two operatives' }], reason: 'stated' },
  required_capabilities: { value: ['water_fed_pole'], status: 'explicit', confidence: 'high', evidence: [{ source: 'jobs.job_summary', quote: 'water-fed pole' }], reason: 'stated' },
  vehicle_height_limit_m: { value: 2.1, status: 'explicit', confidence: 'high', evidence: [{ source: 'buildings.extra_requirements', quote: 'height barrier 2.1m' }], reason: 'stated' },
  duration_1p_min: { value: 120, status: 'inferred', confidence: 'low', evidence: [{ source: 'jobs.job_summary', quote: 'usually two hours' }], reason: 'guess' },
};

function reset() {
  Object.assign(ENV, {
    SUPABASE_URL: 'https://tests.invalid', SUPABASE_ANON_KEY: 'anon', GEMINI_API_KEY: KEY, GEMINI_EXTRACTION_ENABLED: 'true',
    GEMINI_ALLOW_REAL_DATA: undefined, GEMINI_INCLUDE_JOB_NOTES: undefined, GEMINI_MODEL: undefined,
  });
  world.role = 'manager'; world.active = true;
  world.job = {
    id: JOB, building_id: 'b-1', job_summary: 'Windows - needs two operatives and the water-fed pole', job_type: 'window_cleaning', frequency_type: 'monthly',
    job_notes: 'INTERNAL NOTE: client slow to pay', lifecycle_status: 'active',
    buildings: { name: 'ZZ Test House', extra_requirements: 'Key safe code 4821 by the door. Car park height barrier 2.1m.' },
    schedules: { notes: null },
  };
  world.buildingRouting = null;
  world.tablesRead = [];
  world.reports = [{ scheduled_date: '2026-11-01', reports: { review_status: 'approved', work_carried_out: 'Done. Call 07700 900123 if late.', technician_notes: null } }];
  world.runs = []; world.suggestions = []; world.gemini = []; world.unexpected = [];
  world.geminiReplies = [answer(goodAnswer)];
}

function table(name: string, method: string, url: URL, body: any, wantsObject: boolean): Response {
  const p = url.searchParams;
  const eq = (k: string) => p.get(k)?.replace(/^eq\./, '');
  const out = (rows: any[]) => (wantsObject ? (rows.length ? json(200, rows[0]) : json(406, { code: 'PGRST116', message: 'no rows' })) : json(200, rows));
  const maybe = (rows: any[]) => (wantsObject ? json(200, rows[0] ?? null) : json(200, rows));
  world.tablesRead.push(`${name}?${p.get('select') ?? ''}`);
  if (name === 'app_users') return json(200, { role: world.role, is_active: world.active });
  if (name === 'building_routing') return maybe(world.buildingRouting && eq('building_id') === world.buildingRouting.building_id ? [world.buildingRouting] : []);
  if (name === 'jobs') return maybe(eq('id') === world.job?.id ? [world.job] : []);
  if (name === 'visits') return json(200, world.reports);
  if (name === 'capabilities') return json(200, world.caps);
  if (name === 'routing_ai_runs') {
    if (method === 'GET') {
      let rows = world.runs;
      if (eq('request_id')) rows = rows.filter((r) => r.request_id === eq('request_id'));
      if (eq('input_hash')) rows = rows.filter((r) => r.input_hash === eq('input_hash') && r.status === eq('status') && r.job_id === eq('job_id'));
      return maybe(rows);
    }
    if (method === 'POST') {
      if (world.runs.some((r) => r.request_id === body.request_id)) return json(409, { code: '23505', message: 'duplicate key' });
      const row = { id: `run-${++seq}`, error_code: null, error: null, ...body };
      world.runs.push(row);
      return out([row]);
    }
    if (method === 'PATCH') {
      const row = world.runs.find((r) => r.id === eq('id'));
      Object.assign(row, body);
      return json(200, [row]);
    }
  }
  if (name === 'routing_field_suggestions') {
    if (method === 'GET') {
      let rows = world.suggestions;
      if (eq('run_id')) rows = rows.filter((r) => r.run_id === eq('run_id'));
      if (eq('review_state')) rows = rows.filter((r) => r.job_id === eq('job_id') && r.review_state === eq('review_state'));
      return json(200, rows);
    }
    if (method === 'PATCH') {
      for (const r of world.suggestions) if (r.job_id === eq('job_id') && r.review_state === eq('review_state')) Object.assign(r, body);
      return json(200, []);
    }
    if (method === 'POST') {
      const rows = (body as any[]).map((r) => ({ id: `s-${++seq}`, review_state: 'pending', ...r }));
      world.suggestions.push(...rows);
      return json(201, rows);
    }
  }
  world.unexpected.push(`${method} ${name}`);
  return json(404, { message: 'unexpected' });
}

globalThis.fetch = (async (input: any, init?: any) => {
  const url = new URL(typeof input === 'string' ? input : input.url);
  const method = (init?.method ?? 'GET').toUpperCase();
  const headers = new Headers(init?.headers);
  const body = typeof init?.body === 'string' && /^[[{]/.test(init.body) ? JSON.parse(init.body) : init?.body;
  if (url.host === 'generativelanguage.googleapis.com') {
    world.gemini.push({ url: url.toString(), headers, body });
    const reply = world.geminiReplies.shift();
    return reply ? reply() : json(500, { error: { message: 'no more replies' } });
  }
  if (url.host === 'tests.invalid') {
    if (url.pathname === '/auth/v1/user') return json(200, { id: 'u1', aud: 'authenticated', email: 'luke@kindcontractors.co.uk' });
    const name = url.pathname.replace('/rest/v1/', '');
    return table(name, method, url, body, (headers.get('accept') ?? '').includes('vnd.pgrst.object'));
  }
  world.unexpected.push(`host ${url.host}`);
  return json(500, {});
}) as typeof fetch;
for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) (console as any)[level] = () => {};

beforeEach(reset);
afterEach(() => assert.deepEqual(world.unexpected, []));

await import('../supabase/functions/routing-ai-extract/index.ts');

const call = async (body: Record<string, unknown>) => {
  const res = await handler(new Request('https://fn.test/routing-ai-extract', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' }, body: JSON.stringify(body) }));
  const text = await res.text();
  assert.doesNotMatch(text, new RegExp(KEY), 'the key never comes back');
  return { status: res.status, out: JSON.parse(text) };
};
const extract = (requestId = REQ1) => call({ action: 'extract', jobId: JOB, requestId });

test('PERMISSION: not a manager -> 403, no Gemini call, nothing stored', async () => {
  world.role = 'technician';
  const r = await extract();
  assert.equal(r.status, 403);
  assert.equal(world.gemini.length + world.runs.length, 0);
});

test('KILL SWITCH: anything but exactly "true" -> 503, no call', async () => {
  for (const v of [undefined, 'TRUE', '1', 'yes']) {
    ENV.GEMINI_EXTRACTION_ENABLED = v;
    assert.equal((await extract()).status, 503);
  }
  assert.equal(world.gemini.length, 0);
});

test('TEST RECORDS ONLY: a real (non-ZZ) building is refused before anything is sent or stored', async () => {
  world.job.buildings.name = 'Flair House';
  const r = await extract();
  assert.deepEqual([r.status, r.out.code], [409, 'REAL_DATA_BLOCKED']);
  assert.equal(world.gemini.length + world.runs.length, 0);
  ENV.GEMINI_ALLOW_REAL_DATA = 'true';
  assert.equal((await extract()).status, 200, 'only once explicitly allowed');
});

test('HAPPY PATH: allowlisted, scrubbed payload; key in the header only; checked suggestions stored; run recorded', async () => {
  const r = await extract();
  assert.equal(r.status, 200);
  assert.equal(r.out.outcome, 'extracted');
  assert.equal(world.gemini.length, 1);
  const g = world.gemini[0];
  assert.equal(g.headers.get('x-goog-api-key'), KEY);
  assert.doesNotMatch(g.url, new RegExp(KEY));
  assert.match(g.url, /models\/gemini-3\.5-flash-lite:generateContent$/);
  const sent = JSON.stringify(g.body);
  assert.doesNotMatch(sent, /4821|07700|slow to pay|ZZ Test House/, 'no codes, phone numbers, internal notes or building name');
  assert.match(sent, /height barrier 2\.1m/);
  const by = Object.fromEntries(world.suggestions.map((s) => [s.field, s]));
  assert.equal(world.suggestions.length, 8);
  assert.equal(by.min_crew.value, 2);
  assert.deepEqual(by.required_capabilities.value, ['water_fed_pole']);
  assert.equal(by.vehicle_height_limit_m.value, 2.1);
  assert.deepEqual([by.duration_1p_min.status, by.duration_1p_min.value], ['missing', null], 'an invented duration (quote not in the text) is not stored');
  const run = world.runs[0];
  assert.equal(run.status, 'succeeded');
  assert.equal(run.model, 'gemini-3.5-flash-lite');
  assert.equal(run.suggestion_count, 3);
  assert.equal(run.created_by, 'luke@kindcontractors.co.uk');
  assert.ok(!run.input_fields.includes('jobs.job_notes'));
  assert.ok(run.finished_at);
});

test('IDEMPOTENT: the same request id never calls Gemini twice; an unchanged job is not re-sent', async () => {
  await extract(REQ1);
  const again = await extract(REQ1);
  assert.equal(again.out.outcome, 'replayed');
  const unchanged = await extract(REQ2);
  assert.equal(unchanged.out.outcome, 'unchanged');
  assert.equal(world.gemini.length, 1);
  assert.equal(world.runs.length, 1);
});

test('A changed job is sent again and its new answer supersedes what was still pending', async () => {
  await extract(REQ1);
  world.job.job_summary = 'Windows - needs two operatives and the water-fed pole. Now quarterly.';
  world.geminiReplies = [answer(goodAnswer)];
  const r = await extract(REQ2);
  assert.equal(r.out.outcome, 'extracted');
  assert.equal(world.suggestions.filter((s) => s.review_state === 'superseded').length, 8);
  assert.equal(world.suggestions.filter((s) => s.review_state === 'pending').length, 8);
});

test('RATE LIMITED: no same-model retry - straight to the next pinned model, which answers; the model used is recorded', async () => {
  world.geminiReplies = [() => json(429, { error: { status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded', details: [{ violations: [{ quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier' }] }] } }), answer(goodAnswer)];
  const r = await extract();
  assert.equal(r.status, 200);
  assert.deepEqual(world.gemini.map((g) => g.url.match(/models\/([^:]+)/)![1]), ['gemini-3.5-flash-lite', 'gemini-3.8-flash']);
  assert.deepEqual([world.runs[0].model, world.runs[0].attempts], ['gemini-3.8-flash', 2]);
});

test('TRANSIENT: a 500 is retried once on the same model', async () => {
  world.geminiReplies = [() => json(500, { error: { status: 'INTERNAL' } }), answer(goodAnswer)];
  await extract();
  assert.deepEqual(world.gemini.map((g) => g.url.match(/models\/([^:]+)/)![1]), ['gemini-3.5-flash-lite', 'gemini-3.5-flash-lite']);
});

test('FAILURE: a bad request is not retried; the run is recorded as failed; nothing is suggested', async () => {
  world.geminiReplies = [() => json(400, { error: { message: 'Invalid schema' } })];
  const r = await extract();
  assert.deepEqual([r.status, r.out.code], [502, 'GEMINI_BAD_REQUEST']);
  assert.equal(world.gemini.length, 1);
  assert.deepEqual([world.runs[0].status, world.runs[0].error_code], ['failed', 'GEMINI_BAD_REQUEST']);
  assert.equal(world.suggestions.length, 0);
});

test('FAILURE: an answer that is not JSON is recorded as failed', async () => {
  world.geminiReplies = [() => json(200, { candidates: [{ content: { parts: [{ text: 'Sure! Here are the facts' }] } }] })];
  const r = await extract();
  assert.equal(r.out.code, 'GEMINI_BAD_RESPONSE');
  assert.equal(world.runs[0].status, 'failed');
});

test('CONFIG: no key, or a model alias, is refused before anything is sent', async () => {
  ENV.GEMINI_API_KEY = undefined;
  assert.equal((await extract()).out.code, 'NOT_CONFIGURED');
  ENV.GEMINI_API_KEY = KEY;
  ENV.GEMINI_MODEL = 'gemini-flash-latest';
  assert.equal((await extract(REQ2)).out.code, 'NOT_CONFIGURED');
  assert.equal(world.gemini.length, 0);
});

test('OVERLOADED: each busy model is tried once, in order, until one answers', async () => {
  const busy = () => json(503, { error: { status: 'UNAVAILABLE', message: 'This model is currently experiencing high demand.' } });
  world.geminiReplies = [busy, busy, answer(goodAnswer)];
  const r = await extract();
  assert.equal(r.status, 200);
  assert.deepEqual(world.gemini.map((g) => g.url.match(/models\/([^:]+)/)![1]), ['gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-4-hydrogen']);
  assert.deepEqual([world.runs[0].model, world.runs[0].attempts], ['gemini-4-hydrogen', 3]);
});

test('ALL BUSY: a clear temporary message (503, retryable), one call per model, the trail recorded, nothing stored', async () => {
  const busy = () => json(503, { error: { status: 'UNAVAILABLE', message: 'This model is currently experiencing high demand.' } });
  world.geminiReplies = [busy, busy, busy];
  const r = await extract();
  assert.deepEqual([r.status, r.out.code, r.out.retryable], [503, 'GEMINI_BUSY', true]);
  assert.match(r.out.error, /busy right now \(tried gemini-3\.5-flash-lite, gemini-3\.8-flash, gemini-4-hydrogen\)\. Nothing was changed and nothing you entered is lost/);
  assert.equal(world.gemini.length, 3);
  assert.equal(world.runs[0].status, 'failed');
  assert.match(world.runs[0].error, /gemini-3\.5-flash-lite 503 \d+ms; gemini-3\.8-flash 503 \d+ms; gemini-4-hydrogen 503 \d+ms/);
  assert.equal(world.suggestions.length, 0);
  // and the same job can simply be asked again
  world.geminiReplies = [answer(goodAnswer)];
  assert.equal((await extract(REQ2)).status, 200);
});

test('A bad request is never retried on the fallback model', async () => {
  world.geminiReplies = [() => json(400, { error: { message: 'bad' } })];
  await extract();
  assert.equal(world.gemini.length, 1);
});

test('BUILDING ROUTING NOTES: read for the job\u2019s own building (notes only), scrubbed, sent and listed as read; building access is never read', async () => {
  world.buildingRouting = { building_id: 'b-1', notes: 'Loading bay round the back. Gate code 7734 at night. Call 07700 900456.' };
  const r = await extract();
  assert.equal(r.status, 200, JSON.stringify(r.out));
  const sent = JSON.stringify(world.gemini[0].body);
  assert.match(sent, /building_routing\.notes/);
  assert.match(sent, /Loading bay round the back/);
  assert.doesNotMatch(sent, /7734|07700 900456/, 'codes and phone numbers are scrubbed');
  assert.ok(world.runs[0].input_fields.includes('building_routing.notes'));
  const routingReads = world.tablesRead.filter((t) => t.startsWith('building_routing?'));
  assert.deepEqual(routingReads, ['building_routing?notes'], 'only the notes column is read');
  assert.ok(!world.tablesRead.some((t) => t.startsWith('building_access')), 'building_access is never read');
});

test('BUILDING ROUTING NOTES: no routing record (or empty notes) - nothing extra is sent and the extraction works as before', async () => {
  const r = await extract();
  assert.equal(r.status, 200);
  assert.ok(!world.runs[0].input_fields.includes('building_routing.notes'));
  assert.doesNotMatch(JSON.stringify(world.gemini[0].body), /building_routing\.notes/);
});
