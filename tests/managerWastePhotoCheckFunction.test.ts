// manager-waste-photo-check, through the REAL Edge Function code in Node: only an active manager may call it, only for an office photo
// path of an existing, not archived report; a file a report uses or another manager's checked upload is refused untouched; the stored
// file itself is checked (type, size, image structure); the result is recorded with the service key for the calling manager; a
// rejected file is removed. MOCKED, NOT LIVE: the Deno runtime, Auth, the database and Storage are fakes.
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ENV: Record<string, string> = { SUPABASE_URL: 'https://tests.invalid', SUPABASE_ANON_KEY: 'anon-test-key', SUPABASE_SERVICE_ROLE_KEY: 'service-test-key' };
let handler: (req: Request) => Promise<Response>;
(globalThis as any).Deno = { serve: (h: (req: Request) => Promise<Response>) => (handler = h), env: { get: (k: string) => ENV[k] } };

const ME = '11111111-1111-4111-8111-111111111111';
const OTHER = '99999999-9999-4999-8999-999999999999';
const REPORT = '22222222-2222-4222-8222-222222222222';
const FILE = '33333333-3333-4333-8333-333333333333';
const pathOf = (ext = 'jpg', report = REPORT) => `office/${report}/${FILE}.${ext}`;

const u16 = (n: number) => new Uint8Array([(n >>> 8) & 255, n & 255]);
const cat = (...p: Uint8Array[]) => {
  const out = new Uint8Array(p.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const x of p) {
    out.set(x, o);
    o += x.length;
  }
  return out;
};
const seg = (marker: number, payload: Uint8Array) => cat(new Uint8Array([0xff, marker]), u16(payload.length + 2), payload);
const GOOD_JPEG = cat(
  new Uint8Array([0xff, 0xd8]),
  seg(0xe0, new Uint8Array(14)),
  seg(0xc0, cat(new Uint8Array([8]), u16(1200), u16(1600), new Uint8Array([3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]))),
  seg(0xda, new Uint8Array([1, 1, 0, 0, 63, 0])),
  new Uint8Array(400),
  new Uint8Array([0xff, 0xd9]),
);
const FAKE_JPEG = cat(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), new Uint8Array(500)); // right first bytes, no image inside

const state = {
  role: 'manager',
  active: true,
  signedIn: true,
  files: new Map<string, Uint8Array>(),
  reports: new Map<string, { archived_at: string | null }>(),
  usedPaths: new Set<string>(),
  checkOwners: new Map<string, string>(),
  checks: [] as any[],
  removed: [] as string[],
  rangeReads: 0,
  serviceKeyUsedFor: [] as string[],
  upsertFails: false,
  lookupFails: false,
  mediaLookups: 0,
  onMediaLookup: null as null | ((n: number) => void),
};

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const eqParam = (url: URL, name: string) => (url.searchParams.get(name) ?? '').replace(/^eq\./, '');

globalThis.fetch = (async (input: any, init?: any) => {
  const url = new URL(typeof input === 'string' ? input : input.url);
  const method = (init?.method ?? 'GET').toUpperCase();
  const headers = new Headers(init?.headers);
  const path = decodeURIComponent(url.pathname);
  const body = init?.body && typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
  const isService = headers.get('authorization') === 'Bearer service-test-key';
  const single = (headers.get('accept') ?? '').includes('vnd.pgrst.object');
  if (isService) state.serviceKeyUsedFor.push(`${method} ${path}`);

  if (path === '/auth/v1/user') return state.signedIn ? json(200, { id: ME, aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z' }) : json(401, { message: 'bad jwt' });
  if (path === '/rest/v1/app_users') {
    const row = { role: state.role, is_active: state.active };
    return json(200, single ? row : [row]);
  }
  if (path === '/rest/v1/waste_reports' && method === 'GET') {
    if (!isService) return json(403, { message: 'service only' });
    if (state.lookupFails) return json(500, { message: 'db down' });
    const r = state.reports.get(eqParam(url, 'id'));
    if (single) return r ? json(200, { id: eqParam(url, 'id'), ...r }) : json(406, { code: 'PGRST116', message: 'no rows' });
    return json(200, r ? [{ id: eqParam(url, 'id'), ...r }] : []);
  }
  if (path === '/rest/v1/waste_report_media' && method === 'GET') {
    if (!isService) return json(403, { message: 'service only' });
    state.mediaLookups += 1;
    state.onMediaLookup?.(state.mediaLookups);
    const value = eqParam(url, url.searchParams.has('storage_path') ? 'storage_path' : 'thumbnail_path');
    return json(200, state.usedPaths.has(value) ? [{ id: 'm1' }] : []);
  }
  if (path === '/rest/v1/waste_media_checks' && method === 'GET') {
    if (!isService) return json(403, { message: 'service only' });
    const owner = state.checkOwners.get(eqParam(url, 'storage_path'));
    if (single) return owner ? json(200, { owner_user_id: owner }) : json(406, { code: 'PGRST116', message: 'no rows' });
    return json(200, owner ? [{ owner_user_id: owner }] : []);
  }
  if (path === '/rest/v1/waste_media_checks' && method === 'POST') {
    if (!isService) return json(403, { message: 'service only' });
    if (state.upsertFails) return json(500, { message: 'db down' });
    assert.equal(url.searchParams.get('on_conflict'), 'storage_path');
    state.checks.push(body);
    return new Response(null, { status: 201 });
  }
  if (path.startsWith('/storage/v1/object/sign/waste-report-media/') && method === 'POST') {
    if (!isService) return json(403, { message: 'service only' });
    const file = path.replace('/storage/v1/object/sign/waste-report-media/', '');
    if (!state.files.has(file)) return json(400, { error: 'not_found', message: 'Object not found' });
    return json(200, { signedURL: `/object/sign/waste-report-media/${file}?token=SIGNED` });
  }
  if (path.startsWith('/storage/v1/object/sign/waste-report-media/') && method === 'GET') {
    const bytes = state.files.get(path.replace('/storage/v1/object/sign/waste-report-media/', ''));
    if (!bytes) return json(400, { error: 'not_found' });
    const m = /bytes=(\d+)-(\d+)/.exec(headers.get('range') ?? '');
    assert.ok(m, 'every read is a Range read');
    const start = Number(m![1]);
    const end = Math.min(Number(m![2]), bytes.length - 1);
    state.rangeReads++;
    return new Response(bytes.subarray(start, end + 1), { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${bytes.length}` } });
  }
  if (path === '/storage/v1/object/waste-report-media' && method === 'DELETE') {
    assert.ok(isService);
    state.removed.push(...body.prefixes);
    return json(200, []);
  }
  return json(404, { message: `unexpected ${method} ${path}` });
}) as typeof fetch;

await import('../supabase/functions/manager-waste-photo-check/index.ts');

beforeEach(() => {
  Object.assign(state, {
    role: 'manager', active: true, signedIn: true, files: new Map(), reports: new Map([[REPORT, { archived_at: null }]]), usedPaths: new Set(), checkOwners: new Map(),
    checks: [], removed: [], rangeReads: 0, serviceKeyUsedFor: [], upsertFails: false, lookupFails: false, mediaLookups: 0, onMediaLookup: null,
  });
});

const call = (body: unknown, auth = true) =>
  handler(new Request('https://fn.test/manager-waste-photo-check', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: 'Bearer user-jwt' } : {}) }, body: JSON.stringify(body) }));

test('refused (403) for no session, a technician, the waste reporter, an unknown role and an inactive manager - before anything is looked up', async () => {
  state.files.set(pathOf(), GOOD_JPEG);
  assert.equal((await call({ path: pathOf() }, false)).status, 403);
  for (const role of ['technician', 'waste_reporter', 'viewer']) {
    state.role = role;
    assert.equal((await call({ path: pathOf() })).status, 403, role);
  }
  state.role = 'manager';
  state.active = false;
  assert.equal((await call({ path: pathOf() })).status, 403);
  assert.deepEqual(state.serviceKeyUsedFor, [], 'the service key is never used for a refused caller');
});

test('only an office PHOTO path can be named: reporter paths, videos, other shapes are a 400 before any lookup', async () => {
  for (const path of [
    `${ME}/${REPORT}/before/${FILE}.jpg`,
    pathOf('mp4'),
    pathOf('JPG'),
    `office/${REPORT}/${FILE}.thumb.jpg`,
    `office/${REPORT}/x.jpg`,
    `office/AAAAAAAA-0000-4000-8000-00000000000A/${FILE}.jpg`, // upper-case uuid
    `../office/${REPORT}/${FILE}.jpg`,
    `office/${REPORT}/${FILE}.jpg/../../x`,
    42,
    undefined,
  ]) {
    assert.equal((await call({ path })).status, 400, String(path));
  }
  assert.deepEqual(state.serviceKeyUsedFor, []);
});

test('a good photo: checked from the stored bytes, recorded as ok FOR THIS MANAGER with the service key, never removed', async () => {
  state.files.set(pathOf(), GOOD_JPEG);
  const res = await call({ path: pathOf() });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, sizeBytes: GOOD_JPEG.length, width: 1600, height: 1200 });
  assert.deepEqual(state.checks, [{ storage_path: pathOf(), owner_user_id: ME, kind: 'photo', detected_mime: 'image/jpeg', size_bytes: GOOD_JPEG.length, duration_seconds: null, ok: true, reason: null }]);
  assert.ok(state.rangeReads > 0);
  assert.deepEqual(state.removed, []);
});

test('a file that only starts like a JPEG is rejected, recorded as not ok, and removed', async () => {
  state.files.set(pathOf(), FAKE_JPEG);
  const body = await (await call({ path: pathOf() })).json();
  assert.equal(body.ok, false);
  assert.match(body.reason, /couldn’t be read as an image/);
  assert.equal(state.checks[0].ok, false);
  assert.equal(state.checks[0].owner_user_id, ME);
  assert.deepEqual(state.removed, [pathOf()]);
});

test('report missing -> 404; archived -> 423; nothing read, recorded or removed', async () => {
  state.files.set(pathOf(), FAKE_JPEG);
  state.reports.clear();
  assert.equal((await call({ path: pathOf() })).status, 404);
  state.reports.set(REPORT, { archived_at: '2026-12-01T00:00:00Z' });
  const res = await call({ path: pathOf() });
  assert.equal(res.status, 423);
  assert.match((await res.json()).error, /archived\. Restore it/);
  assert.deepEqual([state.rangeReads, state.checks.length, state.removed.length], [0, 0, 0]);
});

test('a photo a report already uses: 423, never read, re-checked or removed (even if it would now fail)', async () => {
  state.files.set(pathOf(), FAKE_JPEG);
  state.usedPaths.add(pathOf());
  const res = await call({ path: pathOf() });
  assert.equal(res.status, 423);
  assert.deepEqual([state.rangeReads, state.checks.length, state.removed.length], [0, 0, 0]);
});

test("another manager's checked upload: 403, untouched (no read, no new check, no removal)", async () => {
  state.files.set(pathOf(), FAKE_JPEG);
  state.checkOwners.set(pathOf(), OTHER);
  const res = await call({ path: pathOf() });
  assert.equal(res.status, 403);
  assert.match((await res.json()).error, /uploaded by someone else/);
  assert.deepEqual([state.rangeReads, state.checks.length, state.removed.length], [0, 0, 0]);
});

test('his own earlier check of the same file may be redone', async () => {
  state.files.set(pathOf(), GOOD_JPEG);
  state.checkOwners.set(pathOf(), ME);
  assert.equal((await (await call({ path: pathOf() })).json()).ok, true);
});

test('not in storage -> 409; a failed record -> 503; a failed lookup -> 503 with nothing read; none of them removes anything', async () => {
  assert.equal((await call({ path: pathOf() })).status, 409);
  state.files.set(pathOf(), FAKE_JPEG);
  state.upsertFails = true;
  assert.equal((await call({ path: pathOf() })).status, 503);
  state.upsertFails = false;
  state.lookupFails = true;
  assert.equal((await call({ path: pathOf() })).status, 503);
  assert.deepEqual([state.checks.length, state.removed.length], [0, 0]);
});

test('a rejected photo that a report starts using before the clean-up is NOT removed (asked again right before removing)', async () => {
  state.files.set(pathOf(), FAKE_JPEG);
  state.onMediaLookup = (n) => {
    if (n >= 3) state.usedPaths.add(pathOf()); // lookups 1-2 are before the check
  };
  const body = await (await call({ path: pathOf() })).json();
  assert.equal(body.ok, false);
  assert.deepEqual(state.removed, []);
});

test('the deployed rules: manager auth first; path shape before any lookup; report, use and ownership checked before signing', () => {
  const src = readFileSync(join(process.cwd(), 'supabase/functions/manager-waste-photo-check/index.ts'), 'utf8');
  const order = ['await assertManager(req)', 'OFFICE_PATH_RE.exec(path)', ".from('waste_reports')", 'isUsed(service, path)', "existing.data.owner_user_id !== userId", 'createSignedUrl(path, 60)', 'checkOfficePhoto(', 'removable = !(await isUsed(service, path))', '.remove([path])'];
  const at = order.map((s) => src.indexOf(s));
  assert.ok(at.every((i) => i > 0), JSON.stringify(at));
  assert.deepEqual([...at].sort((a, b) => a - b), at, 'in this order');
  assert.doesNotMatch(src, /assertWasteReporter\(/, 'the reporter is not served here');
  // The reporter's check function is untouched by this feature.
  const reporter = readFileSync(join(process.cwd(), 'supabase/functions/waste-media-check/index.ts'), 'utf8');
  assert.match(reporter, /assertWasteReporter\(req\)/);
  assert.doesNotMatch(reporter, /office/);
});
