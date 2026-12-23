// Tests for the planning assistant's AI providers in the REAL routing-ai-plan Edge Function code, run in Node. Faked: the
// Deno runtime, the database (a small fake PostgREST + auth server), Gemini (generativelanguage.googleapis.com) and Claude
// (api.anthropic.com, answered here in the Messages API's own shape so the real Anthropic SDK is exercised). No real request
// is made; any other host fails the test.
//
// Proved: Claude mode (what is sent, key only in a header, the answer validated and stored like Gemini's), both providers
// give the same validated instruction for the same answer, Automatic mode falls back to Claude ONLY on a transient Gemini
// failure (never on a bad request, auth error or malformed answer, nor for real data Claude is not approved for), both
// failing -> one clear retryable error with nothing stored, permanent and malformed Claude answers, configuration checks,
// and the provider/model/fallback status returned with the turn.
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_INTENT } from '../supabase/functions/_shared/planningIntent';

const ENV: Record<string, string | undefined> = {};
let handler: (req: Request) => Promise<Response> = async () => new Response('no handler', { status: 500 });
(globalThis as any).Deno = { serve: (h: typeof handler) => { handler = h; }, env: { get: (k: string) => ENV[k] } };

// Fake, non-secret placeholders (never credential-shaped).
const GEMINI_KEY = 'test-gemini-key-NEVER-LEAK';
const CLAUDE_KEY = 'test-anthropic-key-NEVER-LEAK';
const PLAN = '11111111-1111-4111-8111-111111111111';
const REQ = (n: number) => `22222222-2222-4222-8222-${String(n).padStart(12, '0')}`;

type Reply = () => Response;
const world = {
  plan: null as any,
  areas: [] as any[],
  stops: [] as any[],
  conversations: [] as any[],
  messages: [] as any[],
  gemini: [] as { url: string; body: any }[],
  geminiReplies: [] as Reply[],
  claude: [] as { url: string; headers: Headers; body: any }[],
  claudeReplies: [] as Reply[],
  unexpected: [] as string[],
};
let seq = 0;
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const intent = (over: Record<string, unknown> = {}) => ({ ...DEFAULT_INTENT, ...over });
const proximity = { reply: 'Grouping by nearest location now.', clarification: '', unknownNames: [], intent: intent({ mode: 'proximity' }) };

const geminiAnswer = (obj: unknown): Reply => () => json(200, { candidates: [{ content: { parts: [{ text: JSON.stringify(obj) }] } }] });
const geminiText = (text: string): Reply => () => json(200, { candidates: [{ content: { parts: [{ text }] } }] });
const geminiBusy: Reply = () => json(503, { error: { status: 'UNAVAILABLE', message: 'high demand' } });
const geminiStatus = (status: number): Reply => () => json(status, { error: { status: 'X', message: 'refused' } });

const claudeMessage = (content: unknown[], over: Record<string, unknown> = {}): Reply => () => json(200, {
  id: 'msg_test', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content, stop_reason: 'end_turn', stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 }, ...over,
});
const claudeAnswer = (obj: unknown, over: Record<string, unknown> = {}) =>
  claudeMessage([{ type: 'thinking', thinking: '', signature: 'sig' }, { type: 'text', text: JSON.stringify(obj) }], over);
// retry-after-ms keeps the SDK's one retry of a transient failure instant in tests.
const claudeError = (status: number, type: string): Reply => () =>
  json(status, { type: 'error', error: { type, message: 'fake' } }, { 'retry-after-ms': '1', 'request-id': 'req_test' });
const claudeOverloaded = claudeError(529, 'overloaded_error');

function reset() {
  for (const k of Object.keys(ENV)) delete ENV[k];
  Object.assign(ENV, {
    SUPABASE_URL: 'https://tests.invalid', SUPABASE_ANON_KEY: 'anon', GEMINI_PLANNING_ENABLED: 'true',
    GEMINI_API_KEY: GEMINI_KEY, ANTHROPIC_API_KEY: CLAUDE_KEY,
  });
  world.plan = { id: PLAN, status: 'draft', period_from: '2027-03-01', period_to: '2027-03-31' };
  world.areas = [{ name: 'ZZ Central' }, { name: 'ZZ East' }];
  world.stops = [
    { jobs: { buildings: { address: '1 Secret Street', postcode: 'E1 6AN', clients: { company_name: 'ZZ Client A' } }, price_per_visit: 999 } },
    { jobs: { buildings: { address: '2 Hidden Road', postcode: 'EC2R 8AH', clients: { company_name: 'ZZ Client B' } }, price_per_visit: 999 } },
  ];
  world.conversations = []; world.messages = []; world.gemini = []; world.claude = []; world.unexpected = [];
  world.geminiReplies = [geminiAnswer(proximity)];
  world.claudeReplies = [claudeAnswer(proximity)];
}

function table(name: string, method: string, url: URL, body: any, wantsObject: boolean): Response {
  const p = url.searchParams;
  const eq = (k: string) => p.get(k)?.replace(/^eq\./, '');
  const maybe = (rows: any[]) => (wantsObject ? json(200, rows[0] ?? null) : json(200, rows));
  if (name === 'app_users') return json(200, { role: 'manager', is_active: true });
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
    const conv = world.conversations.find((c) => c.id === body.p_conversation_id);
    const prior = world.messages.find((m) => m.request_id === body.p_request_id);
    if (prior) return json(200, { replayed: true, manager_message_id: prior.id, assistant_message_id: world.messages.find((m) => m.seq === prior.seq + 1 && m.conversation_id === prior.conversation_id).id });
    const a = body.p_assistant;
    const m1 = { id: `m-${++seq}`, conversation_id: conv.id, seq: conv.message_count + 1, role: 'manager', text: body.p_manager_text, request_id: body.p_request_id, intent: null, model: null };
    const m2 = {
      id: `m-${++seq}`, conversation_id: conv.id, seq: conv.message_count + 2, role: 'assistant', text: a.text, intent: a.intent, intent_changes: a.intent_changes,
      clarification: a.clarification, unknown_names: a.unknown_names, model: a.model, attempts: a.attempts,
    };
    world.messages.push(m1, m2);
    conv.message_count += 2;
    return json(200, { replayed: false, manager_message_id: m1.id, assistant_message_id: m2.id });
  }
  world.unexpected.push(`${method} ${name}`);
  return json(404, { message: 'unexpected' });
}

globalThis.fetch = (async (input: any, init?: any) => {
  const req = input instanceof Request ? input : null;
  const url = new URL(typeof input === 'string' ? input : input.url);
  const method = (init?.method ?? req?.method ?? 'GET').toUpperCase();
  const headers = new Headers(init?.headers ?? req?.headers);
  const raw = typeof init?.body === 'string' ? init.body : req ? await req.text() : init?.body;
  const body = typeof raw === 'string' && /^[[{]/.test(raw) ? JSON.parse(raw) : raw;
  if (url.host === 'generativelanguage.googleapis.com') {
    world.gemini.push({ url: url.toString(), body });
    const reply = world.geminiReplies.shift();
    return reply ? reply() : geminiBusy();
  }
  if (url.host === 'api.anthropic.com') {
    world.claude.push({ url: url.toString(), headers, body });
    const reply = world.claudeReplies.shift();
    return reply ? reply() : claudeOverloaded();
  }
  if (url.host === 'tests.invalid') {
    if (url.pathname === '/auth/v1/user') return json(200, { id: 'u1', aud: 'authenticated', email: 'luke@kindcontractors.co.uk' });
    return table(url.pathname.replace('/rest/v1/', ''), method, url, body, (headers.get('accept') ?? '').includes('vnd.pgrst.object'));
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
  assert.doesNotMatch(text, /NEVER-LEAK/, 'no key ever comes back');
  return { status: res.status, out: JSON.parse(text) };
};
const say = (message: string, opts: { conversationId?: string | null; expectedCount?: number; requestId?: string; provider?: unknown } = {}) =>
  call({
    action: 'message', planId: PLAN, conversationId: opts.conversationId ?? null, expectedCount: opts.expectedCount ?? 0, requestId: opts.requestId ?? REQ(++seq), message,
    ...(opts.provider === undefined ? {} : { provider: opts.provider }),
  });
const nothingStored = () => assert.equal(world.messages.length + world.conversations.length, 0, 'nothing stored');

// ---- Claude mode ----------------------------------------------------------------------------------------------------------

test('CLAUDE MODE: the same prompt and vocabulary only; key only in a header; structured JSON schema; no Gemini call', async () => {
  ENV.PLANNING_AI_PROVIDER = 'claude';
  const r = await say('Group by nearest. Key safe code 4821, ring 07700 900123 or luke@kc.co.uk');
  assert.equal(r.status, 200);
  assert.equal(world.gemini.length, 0);
  assert.equal(world.claude.length, 1);
  const c = world.claude[0];
  assert.equal(c.url, 'https://api.anthropic.com/v1/messages');
  // The SDK sends the key in a request header (Authorization), never in the URL or body.
  assert.equal(c.headers.get('x-api-key') ?? c.headers.get('authorization')?.replace(/^Bearer /, ''), CLAUDE_KEY);
  assert.equal(c.headers.get('anthropic-beta'), null, 'no beta features');
  assert.doesNotMatch(c.url, /NEVER-LEAK/);
  const b = c.body;
  assert.equal(b.model, 'claude-opus-5-5');
  assert.equal(b.fallbacks, undefined, 'no server-side model fallback');
  assert.equal(b.output_config.effort, 'low');
  assert.equal(b.output_config.format.type, 'json_schema');
  assert.equal(b.output_config.format.schema.additionalProperties, false);
  assert.doesNotMatch(JSON.stringify(b.output_config.format.schema), /minimum|maximum/);
  assert.deepEqual(b.messages.map((m: any) => m.role), ['user']);
  const sent = JSON.stringify(b);
  for (const leak of ['Secret Street', 'Hidden Road', 'E1 6AN', 'EC2R 8AH', '999', '4821', '07700', 'luke@kc.co.uk', CLAUDE_KEY, GEMINI_KEY]) assert.ok(!sent.includes(leak), `${leak} must not be sent`);
  for (const ok of ['ZZ Central', 'ZZ East', 'ZZ Client A', 'ZZ Client B', '2027-03-01', '2027-03-31', 'CURRENT INSTRUCTION']) assert.ok(sent.includes(ok), `${ok} is sent`);
});

test('CLAUDE MODE: the answer is validated and stored like Gemini’s; the turn names the provider and model', async () => {
  ENV.PLANNING_AI_PROVIDER = 'claude';
  const r = await say('group by nearest location');
  assert.equal(r.out.outcome, 'instruction');
  const a = r.out.messages[1];
  assert.equal(a.intent.mode, 'proximity');
  assert.deepEqual(a.intent_changes, ['Grouping by nearest location (across areas) (was by area, then distance).']);
  assert.equal(a.model, 'claude-opus-5-5', 'the model that answered is stored');
  assert.deepEqual(r.out.provider, { name: 'claude', model: 'claude-opus-5-5', mode: 'claude', fellBack: false, fallbackReason: null });
});

test('CLAUDE MODE: a follow-up sends the history as alternating user/assistant turns with the CURRENT instruction', async () => {
  ENV.PLANNING_AI_PROVIDER = 'claude';
  const first = await say('group by nearest location');
  world.claudeReplies = [claudeAnswer({ reply: 'Fridays are out.', clarification: '', unknownNames: [], intent: intent({ mode: 'proximity', excludeWeekdays: ['fri'] }) })];
  const r = await say('and avoid Fridays', { conversationId: first.out.conversationId, expectedCount: 2 });
  const b = world.claude[1].body;
  assert.deepEqual(b.messages.map((m: any) => m.role), ['user', 'assistant', 'user']);
  assert.match(b.system, /CURRENT INSTRUCTION:\n\{"mode":"proximity"/);
  assert.deepEqual(r.out.messages[1].intent_changes, ['Fridays excluded.']);
});

test('SAME INSTRUCTION: Gemini and Claude giving the same answer produce the same validated instruction and changes', async () => {
  const answerObj = { reply: 'ok', clarification: '', unknownNames: [], intent: intent({ mode: 'proximity', radiusKm: 2, keepTogether: [{ clients: ['zz client a'], areas: [] }], excludeDates: ['2027-03-12'] }) };
  const out: Record<string, any> = {};
  for (const mode of ['gemini', 'claude'] as const) {
    reset();
    ENV.PLANNING_AI_PROVIDER = mode;
    world.geminiReplies = [geminiAnswer(answerObj)];
    world.claudeReplies = [claudeAnswer(answerObj)];
    out[mode] = (await say('nearest within 2 km, keep ZZ Client A together, not the 12th')).out.messages[1];
  }
  assert.deepEqual(out.claude.intent, out.gemini.intent);
  assert.deepEqual(out.claude.intent_changes, out.gemini.intent_changes);
  assert.deepEqual(out.claude.intent.keepTogether, [{ clients: ['ZZ Client A'], areas: [] }], 'names are canonicalised by the shared check');
});

test('CLAUDE VALIDATION: unknown names and out-of-range numbers from Claude become a question; the instruction is unchanged', async () => {
  ENV.PLANNING_AI_PROVIDER = 'claude';
  world.claudeReplies = [claudeAnswer({ reply: 'Done.', clarification: '', unknownNames: [], intent: intent({ keepTogether: [{ clients: ['Client C'], areas: [] }], radiusKm: 500 }) })];
  const r = await say('keep Client C together');
  assert.equal(r.out.outcome, 'question');
  const a = r.out.messages[1];
  assert.equal(a.intent, null, 'no new instruction stored');
  assert.match(a.clarification, /could not find a client called "Client C"/);
});

test('CLAUDE PERMANENT ERRORS: auth, bad request, unknown model, refusal -> 502, one call each, nothing stored, not retryable', async () => {
  ENV.PLANNING_AI_PROVIDER = 'claude';
  const cases: [Reply, string][] = [
    [claudeError(401, 'authentication_error'), 'CLAUDE_AUTH'],
    [claudeError(403, 'permission_error'), 'CLAUDE_AUTH'],
    [claudeError(400, 'invalid_request_error'), 'CLAUDE_BAD_REQUEST'],
    [claudeError(404, 'not_found_error'), 'CLAUDE_MODEL_NOT_FOUND'],
    [claudeAnswer(proximity, { stop_reason: 'refusal' }), 'CLAUDE_REFUSED'],
  ];
  for (const [reply, code] of cases) {
    world.claude = [];
    world.claudeReplies = [reply];
    const r = await say('group by nearest');
    assert.deepEqual([r.status, r.out.code, r.out.retryable], [502, code, undefined], code);
    assert.equal(world.claude.length, 1, `${code}: no retry`);
    assert.match(r.out.error, /your message is kept/);
    if (code !== 'CLAUDE_REFUSED') assert.match(r.out.error, /: fake. Nothing was changed/, `Anthropic’s own reason is included: ${r.out.error}`);
  }
  nothingStored();
});

test('CLAUDE MALFORMED: cut off, not JSON or empty -> 502 "try again", nothing stored', async () => {
  ENV.PLANNING_AI_PROVIDER = 'claude';
  const cases: [Reply, string][] = [
    [claudeAnswer(proximity, { stop_reason: 'max_tokens' }), 'CLAUDE_BAD_RESPONSE'],
    [claudeMessage([{ type: 'text', text: 'Sure! I grouped them.' }]), 'CLAUDE_BAD_RESPONSE'],
    [claudeMessage([{ type: 'thinking', thinking: '', signature: 'sig' }]), 'CLAUDE_EMPTY'],
  ];
  for (const [reply, code] of cases) {
    world.claudeReplies = [reply];
    const r = await say('group by nearest');
    assert.deepEqual([r.status, r.out.code], [502, code]);
    assert.match(r.out.error, /try again/);
  }
  nothingStored();
});

test('CLAUDE BUSY: rate limited / overloaded -> one SDK retry, then 503 CLAUDE_BUSY retryable; nothing stored', async () => {
  ENV.PLANNING_AI_PROVIDER = 'claude';
  world.claudeReplies = [claudeError(429, 'rate_limit_error'), claudeOverloaded];
  const r = await say('group by nearest');
  assert.deepEqual([r.status, r.out.code, r.out.retryable], [503, 'CLAUDE_BUSY', true]);
  assert.equal(world.claude.length, 2);
  assert.match(r.out.error, /nothing you entered is lost/);
  nothingStored();
  world.claudeReplies = [claudeOverloaded, claudeAnswer(proximity)];
  assert.equal((await say('group by nearest')).status, 200, 'a retry that succeeds is an ordinary answer');
});

// ---- Automatic mode -------------------------------------------------------------------------------------------------------

test('AUTO: Gemini answers -> no Claude call; the turn says Gemini, no fallback', async () => {
  ENV.PLANNING_AI_PROVIDER = 'auto';
  const r = await say('group by nearest');
  assert.equal(r.status, 200);
  assert.equal(world.claude.length, 0);
  assert.equal(r.out.provider.name, 'gemini');
  assert.equal(r.out.provider.mode, 'auto');
  assert.equal(r.out.provider.fellBack, false);
  assert.match(r.out.messages[1].model, /^gemini-/);
});

test('AUTO FALLBACK: every Gemini model busy -> Claude answers; stored with Claude’s model; the turn says why', async () => {
  ENV.PLANNING_AI_PROVIDER = 'auto';
  world.geminiReplies = [geminiBusy, geminiBusy, geminiBusy, geminiBusy];
  const r = await say('group by nearest location');
  assert.equal(r.status, 200);
  assert.equal(world.gemini.length, 4);
  assert.equal(world.claude.length, 1);
  assert.equal(r.out.messages[1].intent.mode, 'proximity');
  assert.equal(r.out.messages[1].model, 'claude-opus-5-5');
  assert.equal(r.out.provider.name, 'claude');
  assert.equal(r.out.provider.fellBack, true);
  assert.match(r.out.provider.fallbackReason, /Gemini.*busy/);
});

test('AUTO FALLBACK: Gemini rate limited (429 on every model) also falls back', async () => {
  ENV.PLANNING_AI_PROVIDER = 'auto';
  const limited: Reply = () => json(429, { error: { status: 'RESOURCE_EXHAUSTED', message: 'quota' } });
  world.geminiReplies = [limited, limited, limited, limited];
  const r = await say('group by nearest');
  assert.equal(r.status, 200);
  assert.equal(r.out.provider.fellBack, true);
});

test('AUTO NO FALLBACK: Gemini bad request / auth error -> reported as is, Claude never called', async () => {
  ENV.PLANNING_AI_PROVIDER = 'auto';
  for (const [status, code] of [[400, 'GEMINI_BAD_REQUEST'], [401, 'GEMINI_AUTH'], [403, 'GEMINI_AUTH']] as const) {
    world.geminiReplies = [geminiStatus(status)];
    const r = await say('group by nearest');
    assert.deepEqual([r.status, r.out.code], [502, code]);
    assert.equal(r.out.error, 'Gemini refused the request: refused. Nothing was changed - your message is kept, try again.');
  }
  assert.equal(world.claude.length, 0);
  nothingStored();
});

test('AUTO NO FALLBACK: a malformed Gemini answer is reported, Claude never called', async () => {
  ENV.PLANNING_AI_PROVIDER = 'auto';
  world.geminiReplies = [geminiText('not json at all')];
  const r = await say('group by nearest');
  assert.deepEqual([r.status, r.out.code], [502, 'GEMINI_BAD_RESPONSE']);
  world.geminiReplies = [geminiText('')];
  const e = await say('group by nearest');
  assert.deepEqual([e.status, e.out.code], [502, 'GEMINI_EMPTY']);
  assert.equal(world.claude.length, 0);
  nothingStored();
});

test('AUTO NO FALLBACK: an answer that fails validation is a question to the manager, not a reason to ask Claude', async () => {
  ENV.PLANNING_AI_PROVIDER = 'auto';
  world.geminiReplies = [geminiAnswer({ reply: 'ok', clarification: '', unknownNames: [], intent: intent({ includeAreas: ['Narnia'] }) })];
  const r = await say('only Narnia');
  assert.equal(r.out.outcome, 'question');
  assert.equal(world.claude.length, 0);
});

test('BOTH FAIL: Gemini busy and Claude overloaded -> 503 PLANNING_AI_BUSY retryable naming both; nothing stored', async () => {
  ENV.PLANNING_AI_PROVIDER = 'auto';
  world.geminiReplies = [geminiBusy, geminiBusy, geminiBusy, geminiBusy];
  world.claudeReplies = [claudeOverloaded, claudeOverloaded];
  const r = await say('group by nearest');
  assert.deepEqual([r.status, r.out.code, r.out.retryable], [503, 'PLANNING_AI_BUSY', true]);
  assert.match(r.out.error, /Neither AI provider could answer\. Gemini: .*busy.* Claude: Claude is overloaded/);
  assert.match(r.out.error, /nothing you entered is lost/);
  nothingStored();
});

test('BOTH FAIL: Gemini busy and Claude refuses the key -> 502 CLAUDE_AUTH (not retryable); nothing stored', async () => {
  ENV.PLANNING_AI_PROVIDER = 'auto';
  world.geminiReplies = [geminiBusy, geminiBusy, geminiBusy, geminiBusy];
  world.claudeReplies = [claudeError(401, 'authentication_error')];
  const r = await say('group by nearest');
  assert.deepEqual([r.status, r.out.code, r.out.retryable], [502, 'CLAUDE_AUTH', undefined]);
  assert.match(r.out.error, /Neither AI provider could answer/);
  nothingStored();
});

test('REPLAY after a fallback: the same request id returns the turn, no provider call, provider read from the stored model', async () => {
  ENV.PLANNING_AI_PROVIDER = 'auto';
  world.geminiReplies = [geminiBusy, geminiBusy, geminiBusy, geminiBusy];
  await say('group by nearest', { requestId: REQ(900) });
  const calls = world.gemini.length + world.claude.length;
  const b = await say('group by nearest', { requestId: REQ(900) });
  assert.equal(b.out.outcome, 'replayed');
  assert.equal(world.gemini.length + world.claude.length, calls);
  assert.deepEqual(b.out.provider, { name: 'claude', model: 'claude-opus-5-5', mode: null, fellBack: false, fallbackReason: null });
});

test('GEMINI WORDING UNCHANGED: every Gemini failure keeps its previous code, status and exact message', async () => {
  // Gemini mode is the default (no PLANNING_AI_PROVIDER). These are the messages the function gave before Claude was added.
  const cases: [Reply[], number, string, string][] = [
    [[geminiStatus(400)], 502, 'GEMINI_BAD_REQUEST', 'Gemini refused the request: refused. Nothing was changed - your message is kept, try again.'],
    [[geminiStatus(401)], 502, 'GEMINI_AUTH', 'Gemini refused the request: refused. Nothing was changed - your message is kept, try again.'],
    [[geminiText('not json')], 502, 'GEMINI_BAD_RESPONSE', 'Gemini’s answer was not valid JSON. Nothing was changed - your message is kept, try again.'],
    [[geminiText('')], 502, 'GEMINI_EMPTY', 'Gemini returned no answer. Nothing was changed - your message is kept, try again.'],
  ];
  for (const [replies, status, code, error] of cases) {
    world.geminiReplies = replies;
    const r = await say('group by nearest');
    assert.deepEqual([r.status, r.out.code, r.out.error, r.out.retryable], [status, code, error, undefined], code);
  }
  world.geminiReplies = [geminiBusy, geminiBusy, geminiBusy, geminiBusy];
  const busy = await say('group by nearest');
  assert.deepEqual([busy.status, busy.out.code, busy.out.retryable], [503, 'GEMINI_BUSY', true]);
  assert.match(busy.out.error, /^Gemini's free service is busy right now \(tried [^)]+\)\. Nothing was changed and nothing you entered is lost - try again in a minute or two\.$/);
  assert.equal(world.claude.length, 0);
  nothingStored();
});

// ---- the manager's choice in the panel (request `provider`) ------------------------------------------------------------

test('CHOICE GEMINI: only Gemini is called, whatever PLANNING_AI_PROVIDER says', async () => {
  ENV.PLANNING_AI_PROVIDER = 'claude';
  const r = await say('group by nearest', { provider: 'gemini' });
  assert.equal(r.status, 200);
  assert.deepEqual([world.gemini.length, world.claude.length], [1, 0]);
  assert.deepEqual([r.out.provider.name, r.out.provider.mode, r.out.provider.fellBack], ['gemini', 'gemini', false]);
});

test('CHOICE CLAUDE: only Claude is called, whatever PLANNING_AI_PROVIDER says', async () => {
  ENV.PLANNING_AI_PROVIDER = 'gemini';
  const r = await say('group by nearest location', { provider: 'claude' });
  assert.equal(r.status, 200);
  assert.deepEqual([world.gemini.length, world.claude.length], [0, 1]);
  assert.deepEqual([r.out.provider.name, r.out.provider.mode], ['claude', 'claude']);
  assert.equal(r.out.messages[1].model, 'claude-opus-5-5');
  assert.equal(r.out.messages[1].intent.mode, 'proximity', 'the same validated instruction');
});

test('CHOICE AUTOMATIC: Gemini first, Claude only when Gemini is temporarily unavailable (the existing fallback)', async () => {
  ENV.PLANNING_AI_PROVIDER = 'gemini';
  const plain = await say('group by nearest', { provider: 'auto' });
  assert.deepEqual([plain.out.provider.name, plain.out.provider.mode, plain.out.provider.fellBack, world.claude.length], ['gemini', 'auto', false, 0]);
  world.geminiReplies = [geminiBusy, geminiBusy, geminiBusy, geminiBusy];
  const fell = await say('group by nearest', { provider: 'auto' });
  assert.equal(fell.status, 200);
  assert.deepEqual([fell.out.provider.name, fell.out.provider.mode, fell.out.provider.fellBack], ['claude', 'auto', true]);
  world.geminiReplies = [geminiStatus(400)];
  const bad = await say('group by nearest', { provider: 'auto' });
  assert.deepEqual([bad.status, bad.out.code], [502, 'GEMINI_BAD_REQUEST'], 'a permanent Gemini error still never falls back');
  assert.equal(world.claude.length, 1);
});

test('CHOSEN PROVIDER FAILS: its own error, never a silent switch to the other provider', async () => {
  ENV.PLANNING_AI_PROVIDER = 'auto';
  world.geminiReplies = [geminiBusy, geminiBusy, geminiBusy, geminiBusy];
  const g = await say('group by nearest', { provider: 'gemini' });
  assert.deepEqual([g.status, g.out.code, g.out.retryable], [503, 'GEMINI_BUSY', true]);
  assert.equal(world.claude.length, 0, 'Gemini chosen and busy: Claude is not called');
  world.claudeReplies = [claudeOverloaded, claudeOverloaded];
  const c = await say('group by nearest', { provider: 'claude' });
  assert.deepEqual([c.status, c.out.code, c.out.retryable], [503, 'CLAUDE_BUSY', true]);
  world.claudeReplies = [claudeError(401, 'authentication_error')];
  const a = await say('group by nearest', { provider: 'claude' });
  assert.deepEqual([a.status, a.out.code], [502, 'CLAUDE_AUTH']);
  assert.equal(world.gemini.length, 4, 'Claude chosen and failing: Gemini is not called');
  nothingStored();
});

test('CHOICE CHECKS: an unknown provider is refused before anything is sent; approvals and keys still apply to the choice', async () => {
  for (const provider of ['openai', 'CLAUDE', 1, true]) {
    const r = await say('group by nearest', { provider });
    assert.deepEqual([r.status, r.out.code], [400, 'BAD_REQUEST'], String(provider));
  }
  assert.equal(world.gemini.length + world.claude.length, 0);
  // Real clients: choosing Claude does not bypass CLAUDE_ALLOW_REAL_DATA.
  world.stops[1].jobs.buildings.clients.company_name = 'Flair Estates';
  ENV.GEMINI_ALLOW_REAL_DATA = 'true';
  const real = await say('group by nearest', { provider: 'claude' });
  assert.deepEqual([real.status, real.out.code], [409, 'REAL_DATA_BLOCKED']);
  const realAuto = await say('group by nearest', { provider: 'auto' });
  assert.equal(realAuto.status, 200, 'Automatic on a real plan runs Gemini (approved) and keeps Claude out of it');
  // No Anthropic key: choosing Claude is "not set up", nothing sent.
  world.stops[1].jobs.buildings.clients.company_name = 'ZZ Client B';
  ENV.ANTHROPIC_API_KEY = undefined;
  const nokey = await say('group by nearest', { provider: 'claude' });
  assert.deepEqual([nokey.status, nokey.out.code], [500, 'NOT_CONFIGURED']);
  assert.equal(world.claude.length, 0);
});

test('KILL SWITCH: GEMINI_PLANNING_ENABLED off stops every choice', async () => {
  ENV.GEMINI_PLANNING_ENABLED = 'false';
  for (const provider of ['gemini', 'claude', 'auto']) assert.equal((await say('group by nearest', { provider })).status, 503);
  assert.equal(world.gemini.length + world.claude.length, 0);
});

// ---- configuration and data approval --------------------------------------------------------------------------------------

test('CONFIG: no setting = Gemini only (the previous behaviour); Claude is never called', async () => {
  const r = await say('group by nearest');
  assert.equal(r.status, 200);
  assert.equal(world.claude.length, 0);
  assert.equal(r.out.provider.mode, 'gemini');
});

test('CONFIG: missing keys, a bad mode or a bad Claude model -> 500 NOT_CONFIGURED before any provider call', async () => {
  const cases: Record<string, string | undefined>[] = [
    { PLANNING_AI_PROVIDER: 'auto', ANTHROPIC_API_KEY: undefined },
    { PLANNING_AI_PROVIDER: 'auto', GEMINI_API_KEY: undefined },
    { PLANNING_AI_PROVIDER: 'claude', ANTHROPIC_API_KEY: '  ' },
    { PLANNING_AI_PROVIDER: 'openai' },
    { PLANNING_AI_PROVIDER: 'claude', CLAUDE_PLANNING_MODEL: 'gpt-5' },
  ];
  for (const c of cases) {
    reset();
    Object.assign(ENV, c);
    const r = await say('group by nearest');
    assert.deepEqual([r.status, r.out.code], [500, 'NOT_CONFIGURED'], JSON.stringify(c));
    assert.equal(world.gemini.length + world.claude.length, 0);
  }
});

test('CONFIG: ANTHROPIC_WORKSPACE_ID is sent as the anthropic-workspace-id header; without it no such header is sent', async () => {
  ENV.PLANNING_AI_PROVIDER = 'claude';
  assert.equal((await say('group by nearest')).status, 200);
  assert.equal(world.claude[0].headers.get('anthropic-workspace-id'), null);
  ENV.ANTHROPIC_WORKSPACE_ID = '  test-workspace-id  ';
  world.claudeReplies = [claudeAnswer(proximity)];
  assert.equal((await say('group by nearest')).status, 200);
  assert.equal(world.claude[1].headers.get('anthropic-workspace-id'), 'test-workspace-id');
  assert.ok(!JSON.stringify(world.claude[1].body).includes('test-workspace-id'), 'a header only, not in the body');
});

test('CONFIG: CLAUDE_PLANNING_MODEL chooses the Claude model', async () => {
  ENV.PLANNING_AI_PROVIDER = 'claude';
  ENV.CLAUDE_PLANNING_MODEL = 'claude-haiku-5-5';
  world.claudeReplies = [claudeAnswer(proximity, { model: 'claude-haiku-5-5' })];
  const r = await say('group by nearest');
  assert.equal(world.claude[0].body.model, 'claude-haiku-5-5');
  assert.equal(r.out.provider.model, 'claude-haiku-5-5');
});

test('REAL DATA: Claude needs its own approval (CLAUDE_ALLOW_REAL_DATA); Gemini’s approval does not cover it', async () => {
  world.stops[1].jobs.buildings.clients.company_name = 'Flair Estates';
  ENV.PLANNING_AI_PROVIDER = 'claude';
  ENV.GEMINI_ALLOW_REAL_DATA = 'true';
  const r = await say('group by nearest');
  assert.deepEqual([r.status, r.out.code], [409, 'REAL_DATA_BLOCKED']);
  assert.match(r.out.error, /to Claude has been approved/);
  assert.equal(world.claude.length, 0);
  ENV.CLAUDE_ALLOW_REAL_DATA = 'true';
  assert.equal((await say('group by nearest')).status, 200);
});

test('REAL DATA in AUTO: Gemini approved but Claude not -> Gemini only; when Gemini is busy, no fallback and the error says why', async () => {
  world.stops[1].jobs.buildings.clients.company_name = 'Flair Estates';
  ENV.PLANNING_AI_PROVIDER = 'auto';
  ENV.GEMINI_ALLOW_REAL_DATA = 'true';
  world.geminiReplies = [geminiBusy, geminiBusy, geminiBusy, geminiBusy];
  const r = await say('group by nearest');
  assert.deepEqual([r.status, r.out.code, r.out.retryable], [503, 'GEMINI_BUSY', true]);
  assert.match(r.out.error, /Claude is not used as the fallback for real client names/);
  assert.equal(world.claude.length, 0);
  nothingStored();
});
