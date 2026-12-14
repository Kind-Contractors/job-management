// getOptimiserProvider (which optimiser the server is set up for) is STRICT: only a well-formed answer naming exactly Google or
// OptimoRoute counts. A failure, an error answer or anything malformed is an error - never quietly "OptimoRoute".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getOptimiserProvider } from '../src/repository/routeOptimisationRepository';

async function ask(status: number, body: unknown): Promise<{ result?: unknown; error?: string; bodies: string[] }> {
  const realFetch = globalThis.fetch;
  const bodies: string[] = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input.url;
    assert.match(url, /\/functions\/v1\/optimoroute$/, 'it only ever calls the planner function');
    bodies.push(typeof init?.body === 'string' ? init.body : '');
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try {
    return { result: await getOptimiserProvider(), bodies };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e), bodies };
  } finally {
    globalThis.fetch = realFetch;
  }
}

test('a well-formed answer is accepted exactly: Google, OptimoRoute, enabled or not', async () => {
  const g = await ask(200, { ok: true, provider: 'google', enabled: true });
  assert.deepEqual(g.result, { provider: 'google', enabled: true });
  assert.deepEqual(JSON.parse(g.bodies[0]), { action: 'provider' }, 'it asks nothing else');
  assert.deepEqual((await ask(200, { ok: true, provider: 'optimoroute', enabled: false })).result, { provider: 'optimoroute', enabled: false });
});

test('anything else is an error, never a guess', async () => {
  const bad: [string, number, unknown][] = [
    ['an unknown optimiser', 200, { ok: true, provider: 'acme', enabled: true }],
    ['wrong case', 200, { ok: true, provider: 'Google', enabled: true }],
    ['no provider', 200, { ok: true, enabled: true }],
    ['a missing enabled flag', 200, { ok: true, provider: 'google' }],
    ['a non-boolean enabled flag', 200, { ok: true, provider: 'google', enabled: 'true' }],
    ['ok false', 200, { ok: false, error: 'No.' }],
    ['ok missing', 200, { provider: 'google', enabled: true }],
    ['an empty object', 200, {}],
    ['a server error', 500, { ok: false, error: 'boom' }],
    ['an unknown-action answer from an older server', 400, { ok: false, code: 'BAD_REQUEST', error: 'Unknown action.' }],
    ['not allowed', 403, { ok: false, error: 'Not a manager.' }],
  ];
  for (const [name, status, body] of bad) {
    const r = await ask(status, body);
    assert.equal(r.result, undefined, `${name} must not give an answer`);
    assert.ok(r.error && r.error.length > 0, `${name} must be an error`);
  }
});

test('a body that is not JSON at all is an error', async () => {
  const r = await ask(200, 'not json');
  assert.equal(r.result, undefined);
  assert.ok(r.error);
});
