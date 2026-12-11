// The Xero connection cache and rate-limit handling (supabase/functions/_shared/xeroClient.ts and xeroSafeguards.ts), run in
// Node against fakes: the Deno runtime (serve / env), Xero's identity server and Accounting API, and the database the
// xero-link-contact function reads. NO real request is ever made.
//
// What is proved:
//   - a token is reused until a minute before it expires, a token with no lifetime is never kept, a failed request is never kept
//   - requests at the same moment share ONE token request and ONE organisation check
//   - a verified organisation is reused for the same credentials and token only, for at most ORGANISATION_VERIFICATION_TTL_MS
//   - changed credentials (client id or secret) never reuse a token or a verification
//   - a failed or refused verification is forgotten; a changed XERO_EXPECTED_ORG_ID is refused even from the cache
//   - a 401 drops the cached token
//   - a 429 is never retried, is logged with Retry-After and X-Rate-Limit-Problem only (no token, secret, body or search term),
//     and reaches the manager as "Xero is temporarily refusing requests", not "sending is blocked"
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

// ---- fake Deno runtime ------------------------------------------------------------------------------------------------------------
const ENV: Record<string, string | undefined> = {};
let handler: (req: Request) => Promise<Response> = async () => new Response('handler not registered', { status: 500 });
(globalThis as any).Deno = { serve: (h: typeof handler) => { handler = h; }, env: { get: (k: string) => ENV[k] } };

// ---- ids and credentials (all fictional) -----------------------------------------------------------------------------------------
const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_ORG = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SECRET = 'test-client-secret-NEVER-LEAK';
const OTHER_SECRET = 'other-client-secret-NEVER-LEAK';
const TOKEN_PREFIX = 'xero-access-token-NEVER-LEAK-';

// ---- fake Xero ------------------------------------------------------------------------------------------------------------------------
type Answer = { status: number; body?: unknown; headers?: Record<string, string> };
const world = {
  tokenCount: 0,
  /** What the identity server answers (a token numbered by request is added on 200). */
  token: { status: 200, expiresIn: 1800 as number | undefined } as { status: number; expiresIn?: number; headers?: Record<string, string> },
  /** When set, the token request waits for this before answering (to hold requests in flight). */
  tokenGate: null as Promise<void> | null,
  orgCount: 0,
  org: { status: 200, body: { Organisations: [{ OrganisationID: ORG }] } } as Answer,
  orgGate: null as Promise<void> | null,
  /** Any other Accounting API request: method + path (with query) and its answer. */
  api: { status: 200, body: {} } as Answer,
  apiLog: [] as string[],
  tokensSeen: [] as string[],
};

function reply(a: Answer): Response {
  return new Response(a.body === undefined ? '' : JSON.stringify(a.body), { status: a.status, headers: { 'Content-Type': 'application/json', ...(a.headers ?? {}) } });
}

globalThis.fetch = (async (input: any, init?: any) => {
  const url = new URL(typeof input === 'string' ? input : input.url);
  const method = (init?.method ?? 'GET').toUpperCase();
  const headers = new Headers(init?.headers);
  if (url.host === 'identity.xero.com') {
    world.tokenCount++;
    const n = world.tokenCount;
    if (world.tokenGate) await world.tokenGate;
    if (world.token.status !== 200) return reply({ status: world.token.status, body: { error: 'temporarily_unavailable' }, headers: world.token.headers });
    return reply({ status: 200, body: { access_token: `${TOKEN_PREFIX}${n}`, token_type: 'Bearer', ...(world.token.expiresIn === undefined ? {} : { expires_in: world.token.expiresIn }) } });
  }
  if (url.host === 'api.xero.com') {
    world.tokensSeen.push(headers.get('authorization') ?? '');
    if (url.pathname.endsWith('/Organisation')) {
      world.orgCount++;
      if (world.orgGate) await world.orgGate;
      return reply(world.org);
    }
    world.apiLog.push(`${method} ${url.pathname}${url.search}`);
    return reply(world.api);
  }
  if (url.host === 'tests.invalid') {
    const path = decodeURIComponent(url.pathname);
    if (path === '/auth/v1/user') return reply({ status: 200, body: { id: 'user-1', aud: 'authenticated', email: 'luke@kindcontractors.co.uk', app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z' } });
    if (path === '/rest/v1/app_users') {
      const obj = (headers.get('accept') ?? '').includes('vnd.pgrst.object');
      const row = { role: 'manager', is_active: true };
      return reply({ status: 200, body: obj ? row : [row] });
    }
  }
  throw new Error(`unexpected request ${method} ${url.host}${url.pathname}`);
}) as typeof fetch;

// ---- capture console output (to prove what is, and is not, logged) ----------------------------------------------------------------------
const consoleLines: string[] = [];
for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
  (console as any)[level] = (...args: unknown[]) => { consoleLines.push(args.map(String).join(' ')); };
}
const noSecretsLogged = () => {
  for (const line of consoleLines) assert.doesNotMatch(line, new RegExp(`${SECRET}|${OTHER_SECRET}|${TOKEN_PREFIX}|test-client-id|Bearer|Basic `), line);
};

await import('../supabase/functions/xero-link-contact/index.ts'); // registers the real handler through the fake Deno.serve
const client = await import('../supabase/functions/_shared/xeroClient.ts');
const safeguards = await import('../supabase/functions/_shared/xeroSafeguards.ts');

let now = 1_000_000;
beforeEach(() => {
  ENV.SUPABASE_URL = 'https://tests.invalid';
  ENV.SUPABASE_ANON_KEY = 'anon-test-key';
  ENV.XERO_CLIENT_ID = 'test-client-id';
  ENV.XERO_CLIENT_SECRET = SECRET;
  ENV.XERO_EXPECTED_ORG_ID = ORG;
  Object.assign(world, {
    tokenCount: 0, token: { status: 200, expiresIn: 1800 }, tokenGate: null, orgCount: 0,
    org: { status: 200, body: { Organisations: [{ OrganisationID: ORG }] } }, orgGate: null, api: { status: 200, body: {} }, apiLog: [], tokensSeen: [],
  });
  consoleLines.length = 0;
  now = 1_000_000;
  client.resetXeroConnectionCache(() => now);
});

/** A promise to hold fake Xero answers, and the function that releases them. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open = () => {};
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}
const verify = async () => safeguards.assertConnectedToExpectedOrganisation(await client.getXeroAccessToken());

// ---- token cache --------------------------------------------------------------------------------------------------------------------------
test('TOKEN: reused until one minute before it expires, then refreshed', async () => {
  const first = await client.getXeroAccessToken();
  assert.equal(await client.getXeroAccessToken(), first);
  now += 1800_000 - client.TOKEN_REFRESH_MARGIN_MS - 1;
  assert.equal(await client.getXeroAccessToken(), first, 'still inside its lifetime less the margin');
  assert.equal(world.tokenCount, 1);
  now += 1;
  const second = await client.getXeroAccessToken();
  assert.notEqual(second, first, 'refreshed at the margin, not at expiry');
  assert.equal(world.tokenCount, 2);
});

test('TOKEN: one Xero gave no lifetime for, or one shorter than the margin, is used once and never kept', async () => {
  world.token.expiresIn = undefined;
  await client.getXeroAccessToken();
  await client.getXeroAccessToken();
  assert.equal(world.tokenCount, 2);
  world.token.expiresIn = 30;
  await client.getXeroAccessToken();
  await client.getXeroAccessToken();
  assert.equal(world.tokenCount, 4);
});

test('TOKEN: requests at the same moment share ONE token request', async () => {
  const g = gate();
  world.tokenGate = g.wait;
  const pending = Promise.all(Array.from({ length: 5 }, () => client.getXeroAccessToken()));
  await new Promise((r) => setTimeout(r, 10));
  g.open();
  const tokens = await pending;
  assert.equal(world.tokenCount, 1);
  assert.equal(new Set(tokens).size, 1);
});

test('TOKEN: a failed request is not kept - concurrent callers all see the failure, the next call asks again', async () => {
  world.token.status = 500;
  const g = gate();
  world.tokenGate = g.wait;
  const pending = Promise.allSettled([client.getXeroAccessToken(), client.getXeroAccessToken()]);
  await new Promise((r) => setTimeout(r, 10));
  g.open();
  world.tokenGate = null;
  const results = await pending;
  assert.deepEqual(results.map((r) => r.status), ['rejected', 'rejected']);
  assert.equal(world.tokenCount, 1, 'shared, not retried');
  world.token.status = 200;
  assert.match(await client.getXeroAccessToken(), new RegExp(`^${TOKEN_PREFIX}`));
  assert.equal(world.tokenCount, 2);
});

test('TOKEN: a 401 from the Accounting API drops the cached token and its verification', async () => {
  await verify();
  world.api = { status: 401, body: { Title: 'Unauthorized' } };
  const token = await client.getXeroAccessToken();
  await assert.rejects(() => client.xeroGet(token, '/Contacts/cccccccc-cccc-4ccc-8ccc-cccccccccccc'), /HTTP 401/);
  await verify();
  assert.equal(world.tokenCount, 2, 'a new token after the 401');
  assert.equal(world.orgCount, 2, 'and the organisation verified again');
});

// ---- credentials -----------------------------------------------------------------------------------------------------------------------
test('CREDENTIALS: a changed secret or client id gets its own token and its own organisation check', async () => {
  await verify();
  await verify();
  assert.deepEqual([world.tokenCount, world.orgCount], [1, 1]);
  ENV.XERO_CLIENT_SECRET = OTHER_SECRET;
  await verify();
  assert.deepEqual([world.tokenCount, world.orgCount], [2, 2], 'a swapped secret never reuses the old token or verification');
  ENV.XERO_CLIENT_ID = 'other-client-id';
  await verify();
  assert.deepEqual([world.tokenCount, world.orgCount], [3, 3]);
  ENV.XERO_CLIENT_ID = 'test-client-id';
  ENV.XERO_CLIENT_SECRET = SECRET;
  await verify();
  assert.deepEqual([world.tokenCount, world.orgCount], [4, 4], 'going back is a change too');
});

test('CREDENTIALS: a swapped secret bound to ANOTHER organisation is refused, even straight after a good check', async () => {
  await verify();
  ENV.XERO_CLIENT_SECRET = OTHER_SECRET;
  world.org = { status: 200, body: { Organisations: [{ OrganisationID: OTHER_ORG }] } };
  await assert.rejects(verify, (e: any) => e.code === 'ORG_MISMATCH');
});

test('CREDENTIALS: the secret itself is never kept in the cache key (only its hash)', async () => {
  const source = (await import('node:fs')).readFileSync('supabase/functions/_shared/xeroClient.ts', 'utf8');
  assert.match(source, /crypto\.subtle\.digest\('SHA-256', new TextEncoder\(\)\.encode\(clientSecret\)\)/);
  assert.match(source, /return `\$\{clientId\}:\$\{hash\}`/);
});

// ---- organisation verification --------------------------------------------------------------------------------------------------------
test('ORGANISATION: verified once and reused for the same credentials and token, then checked again after the TTL', async () => {
  assert.equal(await verify(), ORG);
  assert.equal(await verify(), ORG);
  assert.equal(world.orgCount, 1);
  now += client.ORGANISATION_VERIFICATION_TTL_MS;
  await verify();
  assert.equal(world.orgCount, 2);
  assert.equal(world.tokenCount, 1, 'the token is still good');
});

test('ORGANISATION: never trusted longer than its token - a new token is verified again', async () => {
  world.token.expiresIn = 300; // shorter than the verification TTL
  await verify();
  now += 300_000 - client.TOKEN_REFRESH_MARGIN_MS;
  await verify();
  assert.deepEqual([world.tokenCount, world.orgCount], [2, 2]);
});

test('ORGANISATION: concurrent checks share ONE GET /Organisation', async () => {
  const token = await client.getXeroAccessToken();
  const g = gate();
  world.orgGate = g.wait;
  const pending = Promise.all(Array.from({ length: 4 }, () => safeguards.assertConnectedToExpectedOrganisation(token)));
  await new Promise((r) => setTimeout(r, 10));
  g.open();
  assert.deepEqual(await pending, [ORG, ORG, ORG, ORG]);
  assert.equal(world.orgCount, 1);
});

test('ORGANISATION: a token that is not the cached one is always checked live', async () => {
  world.token.expiresIn = undefined; // never cached
  await verify();
  await verify();
  assert.equal(world.orgCount, 2);
});

test('SAFEGUARD: a wrong organisation is refused, the refusal is not cached, and the next call asks Xero again', async () => {
  world.org = { status: 200, body: { Organisations: [{ OrganisationID: OTHER_ORG }] } };
  await assert.rejects(verify, (e: any) => e.code === 'ORG_MISMATCH');
  await assert.rejects(verify, (e: any) => e.code === 'ORG_MISMATCH');
  assert.equal(world.orgCount, 2);
  world.org = { status: 200, body: { Organisations: [{ OrganisationID: ORG }] } };
  assert.equal(await verify(), ORG);
});

test('SAFEGUARD: a changed XERO_EXPECTED_ORG_ID is refused even when the connected organisation is cached', async () => {
  await verify();
  ENV.XERO_EXPECTED_ORG_ID = OTHER_ORG;
  await assert.rejects(verify, (e: any) => e.code === 'ORG_MISMATCH');
  delete ENV.XERO_EXPECTED_ORG_ID;
  await assert.rejects(verify, (e: any) => e.code === 'ORG_NOT_CONFIGURED');
  ENV.XERO_EXPECTED_ORG_ID = ORG;
  await verify();
  assert.equal(world.orgCount, 2, 'the refused verification was forgotten and asked again');
});

test('SAFEGUARD: a failed or unusable lookup is ORG_LOOKUP_FAILED, never cached', async () => {
  world.org = { status: 500, body: { Message: 'boom' } };
  await assert.rejects(verify, (e: any) => e.code === 'ORG_LOOKUP_FAILED' && /\(Xero returned HTTP 500\)\.$/.test(e.message) && !/boom/.test(e.message));
  world.org = { status: 200, body: { Organisations: [] } };
  await assert.rejects(verify, (e: any) => e.code === 'ORG_LOOKUP_FAILED');
  world.org = { status: 200, body: { Organisations: [{ OrganisationID: ORG }] } };
  assert.equal(await verify(), ORG);
  assert.equal(world.orgCount, 3);
});

// ---- 429 ------------------------------------------------------------------------------------------------------------------------------
test('429 on GET /Organisation: XERO_RATE_LIMITED with Xero\'s wait and limit, logged, NOT retried, not "sending is blocked"', async () => {
  world.org = { status: 429, body: { Detail: 'rate limit body' }, headers: { 'Retry-After': '30', 'X-Rate-Limit-Problem': 'minute' } };
  const err: any = await verify().then(() => null, (e) => e);
  assert.equal(err?.code, 'XERO_RATE_LIMITED');
  assert.match(err.message, /Xero is temporarily refusing requests from this app because it reached its per-minute limit \(HTTP 429\)\. Try again in about 30 seconds\. Nothing was changed\./);
  assert.doesNotMatch(err.message, /sending is blocked|could not confirm|rate limit body/);
  assert.equal(world.orgCount, 1, 'never retried automatically');
  const logged = consoleLines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((l) => l?.event === 'xero_rate_limited');
  assert.deepEqual(logged, [{ event: 'xero_rate_limited', endpoint: '/Organisation', status: 429, retryAfterSeconds: 30, rateLimitProblem: 'minute' }]);
  noSecretsLogged();
  world.org = { status: 200, body: { Organisations: [{ OrganisationID: ORG }] } };
  assert.equal(await verify(), ORG, 'the 429 was not cached');
});

test('429 wording: daily limit in hours, an HTTP-date Retry-After, and unknown or missing headers', () => {
  assert.match(client.describeXeroRateLimit({ retryAfterSeconds: 7200, problem: 'day' }), /its daily limit .* in about 2 hours\./);
  assert.match(client.describeXeroRateLimit({ retryAfterSeconds: 300, problem: 'concurrent' }), /its limit on requests at the same time .* in about 5 minutes\./);
  assert.match(client.describeXeroRateLimit(null), /its request limit \(HTTP 429\)\. Try again in a minute or two\./);
  const at = new Date(now + 45_000).toUTCString();
  assert.deepEqual(client.readRateLimit(new Headers({ 'Retry-After': at, 'X-Rate-Limit-Problem': 'AppMinute' })), { retryAfterSeconds: 45, problem: 'appminute' });
  assert.deepEqual(client.readRateLimit(new Headers({ 'Retry-After': 'soon', 'X-Rate-Limit-Problem': '<script>alert(1)</script>' })), { retryAfterSeconds: null, problem: null });
});

test('429 on a search: the log names the endpoint only - never the search term (it can be an email address) or a contact id', async () => {
  const token = await client.getXeroAccessToken();
  world.api = { status: 429, headers: { 'Retry-After': '5', 'X-Rate-Limit-Problem': 'minute' } };
  await assert.rejects(() => client.searchContacts(token, 'jane@client.test'), (e: any) => client.isXeroRateLimited(e) && !/jane/.test(e.message));
  await assert.rejects(() => client.getContactById(token, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'), (e: any) => client.isXeroRateLimited(e) && !/cccccccc/.test(e.message));
  assert.equal(world.apiLog.length, 2, 'one request each, never retried');
  const endpoints = consoleLines.map((l) => JSON.parse(l).endpoint);
  assert.deepEqual(endpoints, ['/Contacts', '/Contacts/:id']);
  assert.doesNotMatch(consoleLines.join('\n'), /jane|client\.test|cccccccc/);
  noSecretsLogged();
});

test('429 on a WRITE (invoice create, email): thrown once, never retried', async () => {
  const token = await client.getXeroAccessToken();
  world.api = { status: 429, headers: { 'Retry-After': '10', 'X-Rate-Limit-Problem': 'minute' } };
  await assert.rejects(
    () => client.createOrUpdateAuthorisedInvoice(token, { localInvoiceId: 'inv-1', contactId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', reference: null, dueDate: '2026-12-31', lineItems: [] }),
    (e: any) => client.isXeroRateLimited(e) && e.rateLimit.retryAfterSeconds === 10,
  );
  await assert.rejects(() => client.emailInvoice(token, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'), (e: any) => client.isXeroRateLimited(e));
  assert.deepEqual(world.apiLog, ['POST /api.xro/2.0/Invoices', 'POST /api.xro/2.0/Invoices/dddddddd-dddd-4ddd-8ddd-dddddddddddd/Email']);
});

test('429 on the TOKEN request: a rate-limit error (not a failed login), logged, not retried, nothing cached', async () => {
  world.token = { status: 429, headers: { 'Retry-After': '20', 'X-Rate-Limit-Problem': 'minute' } };
  await assert.rejects(client.getXeroAccessToken, (e: any) => client.isXeroRateLimited(e) && e.rateLimit.retryAfterSeconds === 20 && !/temporarily_unavailable/.test(e.message));
  assert.equal(world.tokenCount, 1);
  assert.equal(JSON.parse(consoleLines[0]).endpoint, 'identity/connect/token');
  noSecretsLogged();
});

// ---- the xero-link-contact function, end to end -------------------------------------------------------------------------------------
async function post(body: Record<string, unknown>) {
  const res = await handler(new Request('https://fn.test/xero-link-contact', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' },
    body: JSON.stringify(body),
  }));
  return { status: res.status, out: (await res.json()) as any };
}

test('LINK FUNCTION: a 429 on the organisation check answers HTTP 429 with the rate-limit message, and nothing else is asked', async () => {
  world.org = { status: 429, headers: { 'Retry-After': '30', 'X-Rate-Limit-Problem': 'minute' } };
  const { status, out } = await post({ action: 'searchRecipients', term: 'Oak' });
  assert.equal(status, 429);
  assert.equal(out.code, 'XERO_RATE_LIMITED');
  assert.match(out.error, /^Xero is temporarily refusing requests from this app because it reached its per-minute limit \(HTTP 429\)\. Try again in about 30 seconds\. Nothing was changed\.$/);
  assert.equal(world.orgCount, 1);
  assert.deepEqual(world.apiLog, [], 'no search after the refused check');
  noSecretsLogged();
});

test('LINK FUNCTION: a 429 on the token request is reported as a rate limit, not XERO_AUTH_FAILED', async () => {
  world.token = { status: 429, headers: { 'Retry-After': '20', 'X-Rate-Limit-Problem': 'concurrent' } };
  const { status, out } = await post({ action: 'searchRecipients', term: 'Oak' });
  assert.equal(status, 429);
  assert.equal(out.code, 'XERO_RATE_LIMITED');
  assert.match(out.error, /its limit on requests at the same time .* in about 20 seconds/);
});

test('LINK FUNCTION: a 429 on the search itself answers 429 with the message', async () => {
  world.api = { status: 429, headers: { 'Retry-After': '8', 'X-Rate-Limit-Problem': 'minute' } };
  const { status, out } = await post({ action: 'searchRecipients', term: 'Oak' });
  assert.equal(status, 429);
  assert.equal(out.code, 'XERO_RATE_LIMITED');
  assert.match(out.error, /in about 8 seconds\. Nothing was changed\.$/);
  assert.equal(world.apiLog.length, 1, 'not retried');
});

test('LINK FUNCTION: consecutive actions reuse the token and the organisation check (one each)', async () => {
  world.api = { status: 200, body: { Contacts: [] } };
  for (let i = 0; i < 3; i++) assert.equal((await post({ action: 'searchRecipients', term: `Oak ${i}` })).status, 200);
  assert.deepEqual([world.tokenCount, world.orgCount, world.apiLog.length], [1, 1, 3]);
});
