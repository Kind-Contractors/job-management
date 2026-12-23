// Tests for the REAL routing-ai-plan Edge Function code, run in Node. Faked: the Deno runtime, the database (a small fake
// PostgREST + auth server) and Gemini. No real request is made; any other host fails the test.
//
// Proved: manager only, kill switch, test plans only until approved, draft only, what Gemini is sent (vocabulary and the
// scrubbed conversation only - no addresses, postcodes, coordinates, prices; key only in a header), unknown names and
// out-of-period dates become questions with the instruction unchanged, follow-ups start from the current instruction,
// conflict when the conversation moved on, idempotent replay, Gemini busy -> 503 retryable and nothing stored.
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_INTENT } from '../supabase/functions/_shared/planningIntent';

const ENV: Record<string, string | undefined> = {};
let handler: (req: Request) => Promise<Response> = async () => new Response('no handler', { status: 500 });
(globalThis as any).Deno = { serve: (h: typeof handler) => { handler = h; }, env: { get: (k: string) => ENV[k] } };

const KEY = 'gemini-key-NEVER-LEAK';
const PLAN = '11111111-1111-4111-8111-111111111111';
const REQ = (n: number) => `22222222-2222-4222-8222-${String(n).padStart(12, '0')}`;

const world = {
  role: 'manager', active: true,
  plan: null as any,
  areas: [] as any[],
  stops: [] as any[],
  conversations: [] as any[],
  messages: [] as any[],
  gemini: [] as { url: string; headers: Headers; body: any }[],
  geminiReplies: [] as (() => Response)[],
  rpcRefuse: null as string | null,
  unexpected: [] as string[],
};
let seq = 0;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const answer = (obj: unknown) => () => json(200, { candidates: [{ content: { parts: [{ text: JSON.stringify(obj) }] } }] });
const busy = () => json(503, { error: { status: 'UNAVAILABLE', message: 'high demand' } });
const intent = (over: Record<string, unknown> = {}) => ({ ...DEFAULT_INTENT, ...over });

function reset() {
  Object.assign(ENV, {
    SUPABASE_URL: 'https://tests.invalid', SUPABASE_ANON_KEY: 'anon', GEMINI_API_KEY: KEY, GEMINI_PLANNING_ENABLED: 'true',
    GEMINI_ALLOW_REAL_DATA: undefined, GEMINI_MODEL: undefined, GEMINI_PLANNING_FALLBACK_MODELS: undefined,
  });
  world.role = 'manager'; world.active = true;
  world.plan = { id: PLAN, status: 'draft', period_from: '2027-03-01', period_to: '2027-03-31' };
  world.areas = [{ name: 'ZZ Central' }, { name: 'ZZ East' }];
  // What the stops embed looks like; address/postcode/price exist in the "database" but must never be sent.
  world.stops = [
    { jobs: { buildings: { address: '1 Secret Street', postcode: 'E1 6AN', clients: { company_name: 'ZZ Client A' } }, price_per_visit: 999 } },
    { jobs: { buildings: { address: '2 Hidden Road', postcode: 'EC2R 8AH', clients: { company_name: 'ZZ Client B' } }, price_per_visit: 999 } },
  ];
  world.conversations = []; world.messages = []; world.gemini = []; world.unexpected = []; world.rpcRefuse = null;
  world.geminiReplies = [answer({ reply: 'Grouping by nearest location now.', clarification: '', unknownNames: [], intent: intent({ mode: 'proximity' }) })];
}

function table(name: string, method: string, url: URL, body: any, wantsObject: boolean): Response {
  const p = url.searchParams;
  const eq = (k: string) => p.get(k)?.replace(/^eq\./, '');
  const maybe = (rows: any[]) => (wantsObject ? json(200, rows[0] ?? null) : json(200, rows));
  if (name === 'app_users') return json(200, { role: world.role, is_active: world.active });
  if (name === 'route_plans') return maybe(eq('id') === world.plan.id ? [world.plan] : []);
  if (name === 'planning_areas') return json(200, world.areas);
  if (name === 'route_plan_stops') return json(200, world.stops);
  if (name === 'planning_conversations') {
    if (method === 'POST') {
      const row = { id: `33333333-3333-4333-8333-${String(++seq).padStart(12, '0')}`, message_count: 0, ...body };
      world.conversations.push(row);
      return json(201, row);
    }
    return maybe(world.conversations.filter((c) => c.id === eq('id')));
  }
  if (name === 'planning_messages') {
    let rows = world.messages;
    if (eq('request_id')) rows = rows.filter((m) => m.request_id === eq('request_id'));
    if (eq('conversation_id')) rows = rows.filter((m) => m.conversation_id === eq('conversation_id'));
    if (eq('seq')) rows = rows.filter((m) => String(m.seq) === eq('seq'));
    const ids = p.get('id')?.match(/^in\.\((.*)\)$/)?.[1]?.split(',').map((x) => x.replace(/"/g, ''));
    if (ids) rows = rows.filter((m) => ids.includes(m.id));
    return maybe([...rows].sort((a, b) => a.seq - b.seq));
  }
  if (name === 'rpc/planning_record_turn') {
    if (world.rpcRefuse) return json(400, { code: 'P0001', message: world.rpcRefuse });
    const conv = world.conversations.find((c) => c.id === body.p_conversation_id);
    const prior = world.messages.find((m) => m.request_id === body.p_request_id);
    if (prior) return json(200, { replayed: true, manager_message_id: prior.id, assistant_message_id: world.messages.find((m) => m.seq === prior.seq + 1 && m.conversation_id === prior.conversation_id).id });
    if (conv.message_count !== body.p_expected_count) return json(400, { code: 'P0001', message: 'The conversation has moved on since it was loaded (another window?). Reload to see the latest messages.' });
    const a = body.p_assistant;
    const m1 = { id: `m-${++seq}`, conversation_id: conv.id, seq: conv.message_count + 1, role: 'manager', text: body.p_manager_text, request_id: body.p_request_id, intent: null };
    const m2 = { id: `m-${++seq}`, conversation_id: conv.id, seq: conv.message_count + 2, role: 'assistant', text: a.text, intent: a.intent, intent_changes: a.intent_changes, clarification: a.clarification, unknown_names: a.unknown_names, model: a.model };
    world.messages.push(m1, m2);
    conv.message_count += 2;
    return json(200, { replayed: false, manager_message_id: m1.id, assistant_message_id: m2.id });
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
    return reply ? reply() : busy();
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

await import('../supabase/functions/routing-ai-plan/index.ts');

const call = async (body: Record<string, unknown>) => {
  const res = await handler(new Request('https://fn.test/routing-ai-plan', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' }, body: JSON.stringify(body) }));
  const text = await res.text();
  assert.doesNotMatch(text, new RegExp(KEY), 'the key never comes back');
  return { status: res.status, out: JSON.parse(text) };
};
const say = (message: string, opts: { conversationId?: string | null; expectedCount?: number; requestId?: string } = {}) =>
  call({ action: 'message', planId: PLAN, conversationId: opts.conversationId ?? null, expectedCount: opts.expectedCount ?? 0, requestId: opts.requestId ?? REQ(++seq), message });

test('PERMISSION and KILL SWITCH: not a manager -> 403; switch not exactly "true" -> 503; no Gemini call', async () => {
  world.role = 'technician';
  assert.equal((await say('group by nearest')).status, 403);
  world.role = 'manager';
  for (const v of [undefined, 'TRUE', '1']) {
    ENV.GEMINI_PLANNING_ENABLED = v;
    assert.equal((await say('group by nearest')).status, 503);
  }
  assert.equal(world.gemini.length + world.messages.length, 0);
});

test('TEST PLANS ONLY until approved: a non-ZZ client blocks the call; GEMINI_ALLOW_REAL_DATA=true allows it', async () => {
  world.stops[1].jobs.buildings.clients.company_name = 'Flair Estates';
  const r = await say('group by nearest');
  assert.deepEqual([r.status, r.out.code], [409, 'REAL_DATA_BLOCKED']);
  assert.equal(world.gemini.length, 0);
  ENV.GEMINI_ALLOW_REAL_DATA = 'true';
  assert.equal((await say('group by nearest')).status, 200);
});

test('DRAFT ONLY: an approved plan is refused before Gemini', async () => {
  world.plan.status = 'approved';
  const r = await say('group by nearest');
  assert.deepEqual([r.status, r.out.code], [409, 'NOT_DRAFT']);
  assert.equal(world.gemini.length, 0);
});

test('WHAT IS SENT: area and client names, period, instruction and scrubbed text only; key only in a header', async () => {
  const r = await say('Group by nearest. Key safe code 4821, ring 07700 900123 or luke@kc.co.uk');
  assert.equal(r.status, 200);
  const g = world.gemini[0];
  assert.equal(g.headers.get('x-goog-api-key'), KEY);
  assert.doesNotMatch(g.url, /key=/);
  const sent = JSON.stringify(g.body);
  for (const leak of ['Secret Street', 'Hidden Road', 'E1 6AN', 'EC2R 8AH', '999', '4821', '07700', 'luke@kc.co.uk', KEY]) assert.ok(!sent.includes(leak), `${leak} must not be sent`);
  for (const ok of ['ZZ Central', 'ZZ East', 'ZZ Client A', 'ZZ Client B', '2027-03-01', '2027-03-31', 'CURRENT INSTRUCTION']) assert.ok(sent.includes(ok), `${ok} is sent`);
  assert.match(world.messages[0].text, /Key safe \[removed\]/, 'the stored message is scrubbed too');
  assert.doesNotMatch(world.messages[0].text, /07700|luke@kc/);
});

test('INSTRUCTION: a valid answer is stored as the new instruction with what changed; the turn is returned', async () => {
  const r = await say('group by nearest location');
  assert.equal(r.status, 200);
  assert.equal(r.out.outcome, 'instruction');
  assert.equal(r.out.messageCount, 2);
  const [m, a] = r.out.messages;
  assert.deepEqual([m.role, a.role], ['manager', 'assistant']);
  assert.equal(a.intent.mode, 'proximity');
  assert.deepEqual(a.intent_changes, ['Grouping by nearest location (across areas) (was by area, then distance).']);
  assert.equal(a.clarification, null);
});

test('FOLLOW-UP: the next message is sent with the CURRENT instruction and the history; Gemini refines it', async () => {
  const first = await say('group by nearest location');
  const conv = first.out.conversationId;
  world.geminiReplies = [answer({ reply: 'Fridays are out.', clarification: '', unknownNames: [], intent: intent({ mode: 'proximity', excludeWeekdays: ['fri'] }) })];
  const r = await say('and avoid Fridays', { conversationId: conv, expectedCount: 2 });
  assert.equal(r.status, 200);
  const sent = world.gemini[1].body;
  assert.match(JSON.stringify(sent.systemInstruction), /CURRENT INSTRUCTION:\\n\{\\"mode\\":\\"proximity\\"/);
  assert.deepEqual(sent.contents.map((c: any) => c.role), ['user', 'model', 'user'], 'the earlier turn is part of the request');
  const a = r.out.messages[1];
  assert.deepEqual([a.intent.mode, a.intent.excludeWeekdays], ['proximity', ['fri']]);
  assert.deepEqual(a.intent_changes, ['Fridays excluded.']);
  assert.equal(r.out.messageCount, 4);
});

test('UNKNOWN NAMES / DATES: never guessed - a question, close matches, and the instruction unchanged', async () => {
  world.geminiReplies = [answer({ reply: 'Keeping Client C together.', clarification: '', unknownNames: [], intent: intent({ keepTogether: [{ clients: ['Client C'], areas: [] }], excludeDates: ['2027-04-02'] }) })];
  const r = await say('keep Client C together and skip 2 April');
  assert.equal(r.status, 200);
  assert.equal(r.out.outcome, 'question');
  const a = r.out.messages[1];
  assert.equal(a.intent, null, 'no new instruction stored');
  assert.match(a.clarification, /could not find a client called "Client C"/);
  assert.match(a.clarification, /02\/04 is outside this plan/);
  assert.match(a.clarification, /Nothing was changed/);
  assert.deepEqual([...a.unknown_names].sort(), ['2027-04-02', 'Client C']);
  world.geminiReplies = [answer({ reply: 'Which client?', clarification: 'Which client do you mean - ZZ Client A or ZZ Client B?', unknownNames: ['the big one'], intent: intent() })];
  const q = await say('keep the big one together', { conversationId: r.out.conversationId, expectedCount: 2 });
  assert.equal(q.out.messages[1].clarification, 'Which client do you mean - ZZ Client A or ZZ Client B?');
});

test('CONFLICT: the conversation moved on (another window) -> 409 before any Gemini call; the text is kept on screen', async () => {
  const first = await say('group by nearest location');
  const r = await say('avoid Fridays', { conversationId: first.out.conversationId, expectedCount: 0 });
  assert.deepEqual([r.status, r.out.code], [409, 'CONFLICT']);
  assert.match(r.out.error, /moved on/);
  assert.equal(world.gemini.length, 1, 'no second Gemini call');
  world.geminiReplies = [answer({ reply: 'ok', clarification: '', unknownNames: [], intent: intent({ excludeWeekdays: ['fri'] }) })];
  world.rpcRefuse = 'The conversation has moved on since it was loaded (another window?). Reload to see the latest messages.';
  const raced = await say('avoid Fridays', { conversationId: first.out.conversationId, expectedCount: 2 });
  assert.deepEqual([raced.status, raced.out.code], [409, 'CONFLICT'], 'a race lost at the database is reported the same way');
});

test('REPLAY: the same request id returns the recorded turn without a new Gemini call', async () => {
  const a = await say('group by nearest location', { requestId: REQ(900) });
  const b = await say('group by nearest location', { requestId: REQ(900) });
  assert.equal(b.out.outcome, 'replayed');
  assert.deepEqual(b.out.messages.map((m: any) => m.id), a.out.messages.map((m: any) => m.id));
  assert.equal(world.gemini.length, 1);
});

test('GEMINI BUSY: every model busy -> 503 retryable, nothing stored, no conversation started', async () => {
  world.geminiReplies = [busy, busy, busy, busy];
  const r = await say('group by nearest');
  assert.equal(r.status, 503);
  assert.equal(r.out.code, 'GEMINI_BUSY');
  assert.equal(r.out.retryable, true);
  assert.match(r.out.error, /nothing you entered is lost/);
  assert.equal(world.messages.length + world.conversations.length, 0);
});

test('BAD INPUT: empty or over-long message, bad ids -> 400 without calling Gemini', async () => {
  assert.equal((await say('   ')).status, 400);
  assert.equal((await say('x'.repeat(1001))).status, 400);
  assert.equal((await call({ action: 'message', planId: 'nope', expectedCount: 0, requestId: REQ(1), message: 'hi' })).status, 400);
  assert.equal(world.gemini.length, 0);
});

test('MODEL CHAIN: flash-lite first, then the planning fallbacks; at most four calls; nothing stored when all are busy', async () => {
  world.geminiReplies = [busy, busy, busy, busy, busy];
  await say('group by nearest');
  assert.deepEqual(world.gemini.map((g) => g.url.match(/models\/([^:]+):/)![1]), ['gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.1-flash-lite', 'gemini-3.8-flash']);
  assert.equal(world.messages.length, 0);
});
