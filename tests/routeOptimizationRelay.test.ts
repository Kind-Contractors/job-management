// The DEV route-optimization-relay (services/route-optimization-relay), through its REAL handler code in Node. Faked: Supabase
// (public keys + app_users), the Cloud Run metadata server and Google. Tokens are real ES256 JWTs signed here.
//
// Proved: DEV-only configuration; every token check (signature, algorithm, key, issuer, audience, expiry, role); the caller's
// CURRENT active-manager status read on every request; only the two operations exist; size, type and shape limits; idempotency;
// rate limits; Google called with the service identity (never the user's token) and X-Goog-User-Project; Google errors mapped;
// nothing sensitive logged.
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigError, loadConfig } from '../services/route-optimization-relay/src/config';
import { createJwtVerifier } from '../services/route-optimization-relay/src/jwt';
import { createMetadataTokenSource, METADATA_TOKEN_URL } from '../services/route-optimization-relay/src/googleAuth';
import { createDailyBudget, createIdempotencyStore, createRateLimiter } from '../services/route-optimization-relay/src/limits';
import { createRelay, type StartResult } from '../services/route-optimization-relay/src/relay';

const REF = 'abcdefghijklmnopqrst';
const SB = `https://${REF}.supabase.co`;
const ENV = { SUPABASE_URL: SB, EXPECTED_SUPABASE_REF: REF, SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test', GOOGLE_PROJECT_ID: 'kc-route-optimization-dev' };
const cfg = loadConfig(ENV);
const MANAGER = '25032db8-017d-4165-beb7-8549e3c10c63';
const OTHER = 'd39f91a3-6895-48de-bd79-b7a431a27860';
const KEY1 = '11111111-1111-4111-8111-111111111111';
// Google's documented parent: projects/{project}/locations/- (regional locations are not supported).
const GOOGLE_OP = 'https://routeoptimization.googleapis.com/v1/projects/kc-route-optimization-dev/locations/-';

// ---- keys and tokens ---------------------------------------------------------------------------------------------------
const b64u = (b: Uint8Array | string) => Buffer.from(b).toString('base64url');
const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const stranger = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const pub = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as Record<string, string>;
let jwks: Record<string, unknown>[] = [{ kty: 'EC', crv: 'P-256', alg: 'ES256', use: 'sig', kid: 'kid-1', x: pub.x, y: pub.y }];
let clock = Date.parse('2026-12-10T12:00:00Z');
async function token(over: Record<string, unknown> = {}, header: Record<string, unknown> = {}, key: CryptoKey = pair.privateKey) {
  const h = b64u(JSON.stringify({ alg: 'ES256', kid: 'kid-1', typ: 'JWT', ...header }));
  const p = b64u(JSON.stringify({ iss: `${SB}/auth/v1`, aud: 'authenticated', role: 'authenticated', sub: MANAGER, exp: Math.floor(clock / 1000) + 3600, iat: Math.floor(clock / 1000), ...over }));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(`${h}.${p}`)));
  return `${h}.${p}.${b64u(sig)}`;
}

// ---- fakes ----------------------------------------------------------------------------------------------------------------
type Call = { url: string; method: string; headers: Headers; body: any };
let calls: Call[] = [];
let users: Record<string, { role: string; is_active: boolean } | 'unauthorized' | 'error'> = {};
let jwksDown = false;
let google: (c: Call) => Response | Promise<Response> = () => okOp();
let metadataDown = false;
let logs: Record<string, unknown>[] = [];
let opSeq = 0;

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const okOp = () => json(200, { name: `projects/123456789/locations/-/operations/op-${++opSeq}`, done: false });

const fakeFetch = (async (input: any, init?: any) => {
  const url = typeof input === 'string' ? input : input.url;
  const c: Call = { url, method: (init?.method ?? 'GET').toUpperCase(), headers: new Headers(init?.headers), body: init?.body ? JSON.parse(init.body) : undefined };
  calls.push(c);
  if (url === `${SB}/auth/v1/.well-known/jwks.json`) return jwksDown ? json(503, {}) : json(200, { keys: jwks });
  if (url.startsWith(`${SB}/rest/v1/app_users`)) {
    const sub = new URL(url).searchParams.get('id')!.replace('eq.', '');
    const u = users[sub];
    if (u === 'unauthorized') return json(401, { message: 'JWT expired' });
    if (u === 'error') return json(500, {});
    return json(200, u ? [u] : []);
  }
  if (url === METADATA_TOKEN_URL) return metadataDown ? json(500, {}) : json(200, { access_token: 'google-access-token', expires_in: 3599 });
  if (url.startsWith('https://routeoptimization.googleapis.com/')) return google(c);
  return json(599, { unexpected: url });
}) as typeof fetch;

let handle: (req: Request) => Promise<Response>;
/** For tests about other things: no per-minute start limit in the way. */
const loose = { ...cfg, startsPerMinutePerUser: 100 };
function build(c = cfg) {
  handle = createRelay(c, {
    fetchImpl: fakeFetch,
    verify: createJwtVerifier({ issuer: cfg.supabaseIssuer, jwksUrl: cfg.supabaseJwksUrl, fetchImpl: fakeFetch, now: () => clock }),
    googleToken: createMetadataTokenSource({ fetchImpl: fakeFetch, now: () => clock }),
    allow: createRateLimiter(() => clock),
    budget: createDailyBudget(() => clock),
    idempotency: createIdempotencyStore<StartResult>({ now: () => clock }),
    log: (e) => logs.push(e),
  });
}
beforeEach(() => {
  calls = [];
  users = { [MANAGER]: { role: 'manager', is_active: true }, [OTHER]: { role: 'manager', is_active: true } };
  jwksDown = false;
  metadataDown = false;
  google = () => okOp();
  logs = [];
  opSeq = 0;
  jwks = [{ kty: 'EC', crv: 'P-256', alg: 'ES256', use: 'sig', kid: 'kid-1', x: pub.x, y: pub.y }];
  build();
});

const model = (over: Record<string, unknown> = {}) => ({
  globalStartTime: '2031-03-17T00:00:00Z',
  globalEndTime: '2031-03-19T00:00:00Z',
  vehicles: [{ label: 'V001', startLocation: { latitude: 51.63, longitude: 0.29 }, endLocation: { latitude: 51.63, longitude: 0.29 }, startTimeWindows: [{ startTime: '2031-03-17T06:00:00Z', endTime: '2031-03-17T16:00:00Z' }], costPerTraveledHour: 30, costPerKilometer: 0.3 }],
  shipments: [{ label: 'S001', allowedVehicleIndices: [0], penaltyCost: 10000, deliveries: [{ arrivalLocation: { latitude: 51.5, longitude: -0.1 }, duration: '3600s' }] }],
  ...over,
});
const startReq = async (body: unknown = { model: model() }, o: { token?: string | null; key?: string | null; headers?: Record<string, string>; raw?: string } = {}) => {
  const t = o.token === undefined ? await token() : o.token;
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(t ? { Authorization: `Bearer ${t}` } : {}), ...(o.key === null ? {} : { 'Idempotency-Key': o.key ?? KEY1 }), ...o.headers };
  return handle(new Request('http://relay/v1/optimize', { method: 'POST', headers, body: o.raw ?? JSON.stringify(body) }));
};
const pollReq = async (id: string, t?: string) => handle(new Request(`http://relay/v1/operations/${id}`, { headers: { Authorization: `Bearer ${t ?? (await token())}` } }));
const out = async (res: Response) => ({ status: res.status, body: (await res.json()) as any, headers: res.headers });
const googleCalls = () => calls.filter((c) => c.url.startsWith('https://routeoptimization.googleapis.com/'));

// ---- configuration --------------------------------------------------------------------------------------------------------
test('CONFIG: DEV only - refuses the production Supabase project, a non -dev Google project, a mismatched ref, a bad URL', () => {
  assert.throws(() => loadConfig({ ...ENV, SUPABASE_URL: 'https://rgcxybsnoqjnbywzycfx.supabase.co', EXPECTED_SUPABASE_REF: 'rgcxybsnoqjnbywzycfx' }), ConfigError);
  assert.throws(() => loadConfig({ ...ENV, GOOGLE_PROJECT_ID: 'kc-route-optimization' }), /DEV-only/);
  assert.throws(() => loadConfig({ ...ENV, GOOGLE_PROJECT_ID: 'someone-elses-project-dev' }), /DEV-only/, 'only the one DEV project');
  assert.throws(() => loadConfig({ ...ENV, EXPECTED_SUPABASE_REF: 'zzzzzzzzzzzzzzzzzzzz' }), ConfigError);
  assert.throws(() => loadConfig({ ...ENV, SUPABASE_URL: 'http://abcdefghijklmnopqrst.supabase.co' }), ConfigError);
  assert.throws(() => loadConfig({ ...ENV, SUPABASE_PUBLISHABLE_KEY: '' }), ConfigError);
  assert.equal(cfg.maxShipments, 250);
  assert.throws(() => loadConfig({ ...ENV, MAX_SHIPMENTS: '251' }), ConfigError, 'the JMS cap cannot be raised');
});

// ---- invalid tokens ----------------------------------------------------------------------------------------------------------
test('TOKENS: missing, malformed, HS256 / none, wrong key, unknown key id, wrong issuer, audience or role, expired, future - all refused before any permission check or Google call', async () => {
  const cases: [string | null, string][] = [
    [null, 'NO_SESSION'],
    ['not-a-jwt', 'BAD_SESSION'],
    [await token({}, { alg: 'HS256' }), 'BAD_SESSION'],
    [await token({}, { alg: 'none' }), 'BAD_SESSION'],
    [await token({}, {}, stranger.privateKey), 'BAD_SESSION'],
    [await token({}, { kid: 'kid-unknown' }), 'BAD_SESSION'],
    [await token({ iss: 'https://evil.supabase.co/auth/v1' }), 'BAD_SESSION'],
    [await token({ iss: 'https://rgcxybsnoqjnbywzycfx.supabase.co/auth/v1' }), 'BAD_SESSION'],
    [await token({ aud: 'something-else' }), 'BAD_SESSION'],
    [await token({ role: 'anon' }), 'BAD_SESSION'],
    [await token({ role: 'service_role' }), 'BAD_SESSION'],
    [await token({ sub: 'not-a-uuid' }), 'BAD_SESSION'],
    [await token({ exp: Math.floor(clock / 1000) - 120 }), 'SESSION_EXPIRED'],
    [await token({ iat: Math.floor(clock / 1000) + 3600 }), 'BAD_SESSION'],
  ];
  for (const [t, code] of cases) {
    const r = await out(await startReq(undefined, { token: t }));
    assert.equal(r.status, 401, `${code}: ${t?.slice(0, 30)}`);
    assert.equal(r.body.code, code);
  }
  // A tampered payload with the original signature.
  const good = await token();
  const [h, , s] = good.split('.');
  const forged = `${h}.${b64u(JSON.stringify({ iss: `${SB}/auth/v1`, aud: 'authenticated', role: 'authenticated', sub: OTHER, exp: Math.floor(clock / 1000) + 3600 }))}.${s}`;
  assert.equal((await out(await startReq(undefined, { token: forged }))).status, 401);
  assert.equal(calls.filter((c) => c.url.includes('/rest/v1/')).length, 0, 'no permission check for a bad token');
  assert.equal(googleCalls().length, 0);
});

test('TOKENS: the signing keys are fetched once and cached; an unknown key id refetches at most once a minute; a key outage is 503', async () => {
  for (let i = 0; i < 3; i++) await pollReq('-~op-1');
  assert.equal(calls.filter((c) => c.url.endsWith('jwks.json')).length, 1);
  clock += 2 * 60_000;
  await startReq(undefined, { token: await token({}, { kid: 'kid-new' }) });
  await startReq(undefined, { token: await token({}, { kid: 'kid-new' }) });
  assert.equal(calls.filter((c) => c.url.endsWith('jwks.json')).length, 2, 'one refetch for the unknown key, not one per request');
  build();
  jwksDown = true;
  assert.equal((await out(await pollReq('-~op-1'))).status, 503);
});

// ---- the caller's current manager status --------------------------------------------------------------------------------
test('PERMISSION: read on EVERY request with the caller’s own token; technician, inactive manager, unknown user refused; a manager deactivated between two calls is refused at once', async () => {
  const t = await token();
  assert.equal((await pollReq('-~op-1', t)).status, 200);
  const check = calls.find((c) => c.url.includes('/rest/v1/app_users'))!;
  assert.equal(check.headers.get('authorization'), `Bearer ${t}`);
  assert.equal(check.headers.get('apikey'), 'sb_publishable_test');
  users[MANAGER] = { role: 'manager', is_active: false };
  assert.equal((await out(await pollReq('-~op-1', t))).body.code, 'NOT_AUTHORIZED');
  users[MANAGER] = { role: 'technician', is_active: true };
  assert.equal((await pollReq('-~op-1', t)).status, 403);
  users[MANAGER] = { role: 'waste_reporter', is_active: true };
  assert.equal((await pollReq('-~op-1', t)).status, 403);
  delete users[MANAGER];
  assert.equal((await pollReq('-~op-1', t)).status, 403);
  users[MANAGER] = 'unauthorized';
  assert.equal((await out(await pollReq('-~op-1', t))).body.code, 'SESSION_REJECTED');
  users[MANAGER] = 'error';
  assert.equal((await pollReq('-~op-1', t)).status, 503);
  assert.equal(calls.filter((c) => c.url.includes('/rest/v1/app_users')).length, 7, 'checked every time - never cached');
  assert.equal(googleCalls().length, 1, 'only the first, permitted, poll reached Google');
});

// ---- only the two operations ------------------------------------------------------------------------------------------------
test('OPERATIONS: only POST /v1/optimize and GET /v1/operations/{id}; anything else is refused before Google (unknown paths even before the token)', async () => {
  const t = await token();
  const req = (path: string, method = 'GET', body?: string) => handle(new Request(`http://relay${path}`, { method, headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' }, body }));
  assert.equal((await handle(new Request('http://relay/v1/projects/x:optimizeTours', { method: 'POST' }))).status, 404);
  assert.equal((await req('/')).status, 404);
  assert.equal((await req('/v1/optimize', 'GET')).status, 405);
  assert.equal((await req('/v1/optimize', 'PUT', '{}')).status, 405);
  assert.equal((await req('/v1/operations/-~op-1', 'POST', '{}')).status, 405);
  assert.equal((await req('/v1/operations/-~op-1', 'DELETE')).status, 405);
  assert.equal((await req('/v1/operations/-~op-1:cancel', 'GET')).status, 400);
  assert.equal((await req('/v1/operations/op-1', 'GET')).status, 400, 'an id without its location');
  assert.equal((await req('/v1/operations/projects~op-1%2F..', 'GET')).status, 400);
  assert.equal((await req('/v1/operations/EU~op-1', 'GET')).status, 400, 'upper-case location');
  assert.equal((await req('/v1/operations/..%2F..%2Fprojects%2Fother', 'GET')).status, 400);
  assert.equal((await req('/v1/operations/-~op-1?alt=media', 'GET')).status, 400);
  assert.equal((await req('/v1/optimizeTours', 'POST', '{}')).status, 404);
  assert.equal(googleCalls().length, 0);
});

// ---- request size and shape -------------------------------------------------------------------------------------------------
test('LIMITS: oversized (declared or streamed), wrong type, bad JSON, missing or bad Idempotency-Key - refused before Google', async () => {
  build(loose);
  const big = JSON.stringify({ model: model(), pad: 'x'.repeat(cfg.maxBodyBytes) });
  assert.equal((await out(await startReq(undefined, { raw: big }))).body.code, 'TOO_LARGE');
  const stream = new ReadableStream({ start(c) { for (let i = 0; i < 30; i++) c.enqueue(new Uint8Array(100_000)); c.close(); } });
  const t = await token();
  const streamed = await handle(new Request('http://relay/v1/optimize', { method: 'POST', headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json', 'Idempotency-Key': KEY1 }, body: stream, duplex: 'half' } as RequestInit));
  assert.equal(streamed.status, 413);
  assert.equal((await startReq(undefined, { headers: { 'Content-Type': 'text/plain' } })).status, 415);
  assert.equal((await out(await startReq(undefined, { raw: '{not json' }))).body.code, 'BAD_REQUEST');
  assert.equal((await startReq(undefined, { key: null })).status, 400);
  assert.equal((await startReq(undefined, { key: 'ABC' })).status, 400);
  assert.equal(googleCalls().length, 0);
});

test('VALIDATION: only the fields JMS sends - no project, parent, other Google options, pickups or matrices; counts, ranges and the 250 cap enforced', async () => {
  const bad = async (body: unknown, why: string) => {
    clock += 61_000; // a fresh rate-limit minute: invalid requests count towards the limit too
    const r = await out(await startReq(body, { token: await token() }));
    assert.equal(r.status, 400, why);
    assert.equal(r.body.code === 'INVALID_MODEL' || r.body.code === 'BAD_REQUEST', true, why);
  };
  await bad({ model: model(), parent: 'projects/other' }, 'parent');
  await bad({ model: model(), project: 'other' }, 'project');
  await bad({ model: model(), options: { searchMode: 'CONSUME_ALL_AVAILABLE_TIME' } }, 'unknown option');
  await bad({ model: model(), options: { populatePolylines: true } }, 'road paths cannot be asked for');
  await bad({ model: model({ durationDistanceMatrices: [] }) }, 'matrix');
  await bad({ model: { ...model(), shipments: [{ ...model().shipments[0], pickups: [] }] } }, 'pickups');
  await bad({ model: model({ shipments: Array.from({ length: 251 }, (_, i) => ({ label: `S${i}`, allowedVehicleIndices: [0], deliveries: [{ arrivalLocation: { latitude: 51, longitude: 0 }, duration: '60s' }] })) }) }, '251 shipments');
  await bad({ model: model({ shipments: [{ ...model().shipments[0], allowedVehicleIndices: [1] }] }) }, 'vehicle index out of range');
  await bad({ model: model({ shipments: [{ ...model().shipments[0], allowedVehicleIndices: [] }] }) }, 'no vehicles allowed');
  await bad({ model: model({ shipments: [{ ...model().shipments[0], deliveries: [{ arrivalLocation: { latitude: 95, longitude: 0 }, duration: '60s' }] }] }) }, 'latitude');
  await bad({ model: model({ shipments: [{ ...model().shipments[0], deliveries: [{ arrivalLocation: { latitude: 51, longitude: 0 }, duration: '1 hour' }] }] }) }, 'duration');
  await bad({ model: model({ globalEndTime: '2031-04-30T00:00:00Z' }) }, 'horizon too long');
  await bad({ model: model({ vehicles: [{ ...model().vehicles[0], label: 'bad label!' }] }) }, 'label');
  await bad({ model: { ...model(), __proto__x: 1 } }, 'unknown key');
  await bad(JSON.parse('{"model":' + JSON.stringify(model()) + ',"__proto__":{"polluted":true}}'), 'prototype key');
  await bad([model()], 'array body');
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal(googleCalls().length, 0);
});

// ---- the Google call -------------------------------------------------------------------------------------------------------
test('GOOGLE: one long-running optimisation in the fixed DEV project, with the SERVICE identity (never the user’s token) and X-Goog-User-Project', async () => {
  const t = await token();
  const r = await out(await startReq(undefined, { token: t }));
  assert.equal(r.status, 202, JSON.stringify(r.body));
  assert.deepEqual([r.body.ok, r.body.operationId, r.body.replayed], [true, '-~op-1', false]);
  const g = googleCalls()[0];
  assert.equal(g.url, `${GOOGLE_OP}:optimizeToursLongRunning`);
  assert.equal(g.method, 'POST');
  assert.equal(g.headers.get('authorization'), 'Bearer google-access-token');
  assert.equal(g.headers.get('x-goog-user-project'), 'kc-route-optimization-dev');
  assert.deepEqual(Object.keys(g.body).sort(), ['considerRoadTraffic', 'label', 'model', 'populatePolylines', 'searchMode', 'timeout']);
  assert.deepEqual([g.body.timeout, g.body.searchMode, g.body.label, g.body.populatePolylines], ['60s', 'RETURN_FAST', `jms-${KEY1}`, false], 'never Google road paths');
  assert.ok(!JSON.stringify(calls.filter((c) => !c.url.startsWith(SB)).map((c) => [...c.headers])).includes(t), 'the user token never leaves for Google or the metadata server');
  const meta = calls.find((c) => c.url === METADATA_TOKEN_URL)!;
  assert.equal(meta.headers.get('metadata-flavor'), 'Google');
  // Poll: the same project, a GET of that operation only.
  google = () => json(200, { name: 'projects/123456789/locations/-/operations/op-1', done: true, response: { routes: [{ vehicleLabel: 'V001' }] } });
  const p = await out(await pollReq('-~op-1'));
  assert.deepEqual([p.body.done, p.body.response.routes[0].vehicleLabel, p.body.error], [true, 'V001', null]);
  assert.equal(googleCalls().at(-1)!.url, `${GOOGLE_OP}/operations/op-1`);
  assert.equal(googleCalls().at(-1)!.method, 'GET');
  assert.equal(calls.filter((c) => c.url === METADATA_TOKEN_URL).length, 1, 'the service token is reused until shortly before it expires');
});

test('DUPLICATES: same key and body -> the same optimisation (one Google call, also when concurrent); a reused key for another body or another manager -> 409; a failed start may be retried', async () => {
  build(loose);
  const first = await out(await startReq());
  const again = await out(await startReq());
  assert.deepEqual([again.status, again.body.replayed, again.body.operationId], [200, true, first.body.operationId]);
  assert.equal(googleCalls().length, 1);
  const different = await out(await startReq({ model: model({ globalEndTime: '2031-03-20T00:00:00Z' }) }));
  assert.deepEqual([different.status, different.body.code], [409, 'IDEMPOTENCY_KEY_REUSED']);
  const otherUser = await out(await startReq(undefined, { token: await token({ sub: OTHER }) }));
  assert.deepEqual([otherUser.status, otherUser.body.code], [409, 'IDEMPOTENCY_KEY_REUSED']);

  build(loose);
  calls = [];
  let release!: () => void;
  google = () => new Promise<Response>((r) => { release = () => r(okOp()); });
  const a = startReq();
  const b = startReq();
  await new Promise((r) => setTimeout(r, 50));
  release();
  const [ra, rb] = await Promise.all([a, b].map(async (x) => out(await x)));
  assert.equal(ra.body.operationId, rb.body.operationId);
  assert.equal(googleCalls().length, 1, 'concurrent duplicates make one optimisation');

  build(loose);
  google = () => json(500, { error: { status: 'INTERNAL' } });
  assert.equal((await startReq()).status, 502);
  google = () => okOp();
  assert.equal((await startReq()).status, 202, 'after a failure the same key starts it');
});

test('GOOGLE ERRORS: rejected, quota-project permission, permission, rate limited, unavailable, timeout, unreachable, odd answer, no identity - mapped and never retried silently', async () => {
  const cases: [() => Response | Promise<Response>, number, string][] = [
    [() => json(400, { error: { status: 'INVALID_ARGUMENT', message: 'Shipment 3 has an invalid time window.' } }), 502, 'GOOGLE_REJECTED'],
    [() => json(403, { error: { status: 'PERMISSION_DENIED', message: 'Caller does not have required permission to use project kc-route-optimization-dev. Grant the caller the roles/serviceusage.serviceUsageConsumer role' } }), 502, 'QUOTA_PROJECT_PERMISSION'],
    [() => json(403, { error: { status: 'PERMISSION_DENIED', message: 'routeoptimization.operations.create denied' } }), 502, 'GOOGLE_PERMISSION'],
    [() => json(429, { error: { status: 'RESOURCE_EXHAUSTED' } }, { 'retry-after': '20' }), 503, 'GOOGLE_RATE_LIMITED'],
    [() => json(503, { error: { status: 'UNAVAILABLE' } }), 502, 'GOOGLE_UNAVAILABLE'],
    [() => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); }, 504, 'GOOGLE_TIMEOUT'],
    [() => { throw new TypeError('fetch failed'); }, 502, 'GOOGLE_UNREACHABLE'],
    [() => json(200, { name: 'projects/x/operations/op-9' }), 502, 'GOOGLE_BAD_ANSWER'],
    [() => json(200, { name: 'projects/x/locations/-/operations/op 9' }), 502, 'GOOGLE_BAD_ANSWER'],
  ];
  for (const [g, status, code] of cases) {
    build();
    google = g;
    const r = await out(await startReq());
    assert.deepEqual([r.status, r.body.code], [status, code], code);
    assert.doesNotMatch(JSON.stringify(r.body), /google-access-token/);
  }
  build();
  google = () => json(429, { error: { status: 'RESOURCE_EXHAUSTED' } }, { 'retry-after': '20' });
  assert.equal((await startReq()).headers.get('retry-after'), '20');
  build();
  google = () => json(404, { error: { status: 'NOT_FOUND' } });
  assert.equal((await pollReq('-~op-gone')).status, 404);
  build();
  metadataDown = true;
  assert.equal((await out(await startReq())).body.code, 'GOOGLE_IDENTITY_UNAVAILABLE');
  build();
  metadataDown = false;
  google = () => json(200, { name: 'projects/123/locations/-/operations/op-1', done: true, error: { code: 3, message: 'The model is infeasible.' } });
  const failed = await out(await pollReq('-~op-1'));
  assert.deepEqual([failed.body.done, failed.body.error, failed.body.response], [true, { code: 3, message: 'The model is infeasible.' }, null]);
});

test('RATE LIMITS: at most 3 starts and 120 polls a minute per manager (429 with Retry-After), counted separately; a new minute resets', async () => {
  for (let i = 0; i < 3; i++) assert.notEqual((await startReq(undefined, { key: `11111111-1111-4111-8111-11111111111${i}` })).status, 429);
  const limited = await startReq(undefined, { key: '11111111-1111-4111-8111-111111111119' });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  assert.equal((await pollReq('-~op-1')).status, 200, 'polls have their own allowance');
  assert.notEqual((await startReq(undefined, { token: await token({ sub: OTHER }), key: '22222222-2222-4222-8222-222222222222' })).status, 429, 'per manager');
  clock += 61_000;
  assert.notEqual((await startReq(undefined, { key: '33333333-3333-4333-8333-333333333333', token: await token() })).status, 429);
});

test('LOGS: one line per request with route, status and user - never a token, the model or Google’s answer', async () => {
  const t = await token();
  await startReq(undefined, { token: t });
  await startReq(undefined, { token: 'bad.token.here' });
  const text = JSON.stringify(logs);
  assert.equal(logs.length, 2);
  assert.doesNotMatch(text, new RegExp(t.slice(0, 40)));
  assert.doesNotMatch(text, /arrivalLocation|google-access-token|bad\.token/);
  assert.deepEqual(logs.map((l) => [l.route, l.status]), [['start', 202], ['start', 401]]);
});

test('PATHS: start uses parent projects/{project}/locations/-; polling follows the exact location and id Google returned, always in the relay’s own project', async () => {
  google = () => json(200, { name: 'projects/987654321/locations/europe-west2/operations/abc_123', done: false });
  const r = await out(await startReq());
  assert.equal(googleCalls()[0].url, 'https://routeoptimization.googleapis.com/v1/projects/kc-route-optimization-dev/locations/-:optimizeToursLongRunning');
  assert.equal(r.body.operationId, 'europe-west2~abc_123');
  google = () => json(200, { name: 'projects/987654321/locations/europe-west2/operations/abc_123', done: false });
  await pollReq(encodeURIComponent(r.body.operationId));
  assert.equal(googleCalls().at(-1)!.url, 'https://routeoptimization.googleapis.com/v1/projects/kc-route-optimization-dev/locations/europe-west2/operations/abc_123');
  assert.equal(googleCalls().at(-1)!.method, 'GET');
});

test('DAILY ALLOWANCE: at most 2,000 visits a day go to Google (all managers); a start Google refused is given back; it resets the next day', async () => {
  const shipments = (n: number) => Array.from({ length: n }, (_, i) => ({ label: `S${i}`, allowedVehicleIndices: [0], deliveries: [{ arrivalLocation: { latitude: 51, longitude: 0 }, duration: '60s' }] }));
  let n = 0;
  const go = async (count: number, sub = MANAGER) => {
    clock += 61_000; // stay inside the per-minute limits
    return out(await startReq({ model: model({ shipments: shipments(count) }) }, { token: await token({ sub }), key: `55555555-5555-4555-8555-${String(++n).padStart(12, '0')}` }));
  };
  clock = Date.parse('2026-12-10T08:00:00Z');
  build();
  for (let i = 0; i < 8; i++) assert.equal((await go(250, i % 2 ? OTHER : MANAGER)).status, 202, `start ${i}`);
  const over = await go(1);
  assert.deepEqual([over.status, over.body.code], [429, 'DAILY_LIMIT']);
  assert.equal(googleCalls().length, 8, 'the ninth never reached Google');
  clock = Date.parse('2026-12-11T00:30:00Z');
  google = () => json(500, { error: { status: 'INTERNAL' } });
  assert.equal((await go(250)).status, 502);
  google = () => okOp();
  for (let i = 0; i < 8; i++) assert.equal((await go(250)).status, 202, 'a refused start did not use the allowance, and a new day resets it');
  clock = Date.parse('2026-12-10T12:00:00Z');
});
