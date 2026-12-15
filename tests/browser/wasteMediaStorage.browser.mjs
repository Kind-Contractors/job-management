// Real-browser regression test for Waste Reports media storage (src/waste/offline/wasteDb.ts): WebKit and Chromium, not fake-indexeddb.
//
//   npm run test:browser
//
// What it proves, per browser session, with picked (disk-backed) synthetic files - a 3 MB "photo" and a 20 MB "video":
//   * WebKit, EPHEMERAL session (no saved profile): WebKit itself refuses Blobs here with the production iPhone's exact error
//     ("UnknownError: Error preparing Blob/File data to be stored in object store") - no emulation. The app must fall back to plain
//     data parts on its own; after a reload both files read back byte for byte through the upload's own chunk reader.
//   * WebKit and Chromium, PERSISTENT profile: files are kept as files (unchanged); and with the refusal emulated, kept as parts.
//   * every case: the poster is kept, a video kept as parts is never held in memory whole, removing leaves nothing behind, and the
//     device compatibility check gives the right verdict.
// Limits: desktop WebKit is not iOS Safari. A pass here does not prove the iPhone behaves the same.
//
// No network and no Supabase: the page is served by Playwright from memory (https://media-test.invalid). Nothing is written anywhere
// but the throwaway browser profiles and a temp folder.
//
// Playwright is NOT a dependency of this repo. This script loads it from (first found):
//   1. PLAYWRIGHT_MODULE (path to an installed `playwright` or `playwright-core` package folder)
//   2. the repo's node_modules
// and its browsers as Playwright installs them (`npx playwright install webkit chromium`), or PW_WEBKIT_PATH / PW_CHROMIUM_CHANNEL
// (e.g. "chrome") to use ones already on this computer. Missing -> it says how to get it and exits 2 (never a silent pass).
import { createRequire } from 'node:module';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(join(root, 'package.json'));

function loadPlaywright() {
  const tries = [process.env.PLAYWRIGHT_MODULE, 'playwright', 'playwright-core'].filter(Boolean);
  for (const id of tries) {
    try {
      return require(id);
    } catch {
      /* next */
    }
  }
  console.error(
    'Playwright was not found. It is not a dependency of this repo. Either:\n' +
      '  npx -y playwright@1.63.0 install webkit chromium   (browsers, once)\n' +
      '  then set PLAYWRIGHT_MODULE to an installed playwright package folder, or install playwright-core as a devDependency.',
  );
  process.exit(2);
}
const { webkit, chromium } = loadPlaywright();

// ---- the page and its script (the app's own modules, bundled) -------------------------------------------------------------------
const { build } = require('esbuild');
const bundle = await build({
  entryPoints: [join(root, 'tests', 'browser', 'wasteMediaHarness.ts')],
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  target: 'safari16',
  logLevel: 'warning',
  define: { 'import.meta.env.VITE_SUPABASE_URL': '"https://tests.invalid"', 'import.meta.env.VITE_SUPABASE_ANON_KEY': '"x"', 'import.meta.env.DEV': 'false' },
});
const js = bundle.outputFiles[0].text;
const ORIGIN = 'https://media-test.invalid';
const html = '<!doctype html><meta charset="utf-8"><title>media test</title><input type="file" id="f" multiple><script src="/h.js"></script>';

// ---- synthetic files (random bytes; never real photos or videos) ----------------------------------------------------------------
const dir = mkdtempSync(join(tmpdir(), 'kc-media-test-'));
const files = { photo: join(dir, 'synthetic-photo.jpg'), video: join(dir, 'synthetic-video.mp4') };
writeFileSync(files.photo, randomBytes(3 * 1024 * 1024 + 123));
writeFileSync(files.video, randomBytes(20 * 1024 * 1024 + 4567)); // > 3 upload chunks, 21 storage parts
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
const expected = { photo: sha(files.photo), video: sha(files.video) };

let passed = 0;
const failures = [];
const check = (label, name, ok, detail = '') => {
  if (ok) passed++;
  else failures.push(`[${label}] ${name}`);
  console.log(`${ok ? 'PASS' : 'FAIL'}  [${label}] ${name}${detail ? ` - ${detail}` : ''}`);
};

/** modes: 'native' (the session itself refuses Blobs), 'normal' (kept as files), 'emulated' (refusal emulated). */
async function session(label, open, modes) {
  const { context, close } = await open();
  await context.route(`${ORIGIN}/**`, (route) =>
    route.fulfill(route.request().url().endsWith('/h.js') ? { body: js, contentType: 'text/javascript' } : { body: html, contentType: 'text/html' }),
  );
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  try {
    await page.goto(`${ORIGIN}/`);
    const refusal = await page.evaluate(() => H.nativeBlobRefusal());
    const nativeRefuses = modes.includes('native');
    check(label, nativeRefuses ? 'this session refuses Blobs natively (the iPhone`s error)' : 'this session keeps Blobs', nativeRefuses ? /Error preparing Blob\/File data/.test(refusal ?? '') : refusal === null, refusal ?? 'kept');
    const dc = await page.evaluate(() => H.deviceCheck());
    check(label, 'device check: plain-data test passes, verdict ok, test records removed', dc.dataOk && dc.verdict.ok && dc.cleanup, dc.verdict.text);
    check(label, `device check: file test ${nativeRefuses ? 'fails' : 'passes'} as the browser behaves`, dc.blobOk === !nativeRefuses);

    for (const mode of modes) {
      await page.goto(`${ORIGIN}/`);
      if (mode === 'emulated') await page.evaluate(() => H.emulateBlobRefusal());
      await page.setInputFiles('#f', [files.photo, files.video]);
      const p = await page.evaluate(() => H.save(0, 'photo'));
      const v = await page.evaluate(() => H.save(1, 'video'));
      const want = mode === 'normal' ? 'blob' : 'bytes';
      check(label, `${mode}: photo saved as ${want}`, p.storage === want, p.storage);
      check(label, `${mode}: video saved as ${want}`, v.storage === want, v.storage);
      if (mode !== 'normal') check(label, `${mode}: the browser's reason is kept`, /Error preparing Blob\/File data/.test(JSON.stringify(await page.evaluate(() => H.refusal()))));

      await page.reload(); // a new page load: nothing held in memory, no emulation
      const pb = await page.evaluate((id) => H.readBack(id), p.id);
      const vb = await page.evaluate((id) => H.readBack(id), v.id);
      check(label, `${mode}: after reload, photo identical (upload reader and preview)`, pb?.sha === expected.photo && pb?.previewSha === expected.photo && pb?.storage === (mode === 'normal' ? 'blob' : 'bytes'));
      check(label, `${mode}: after reload, video identical (upload reader)`, vb?.sha === expected.video);
      check(label, `${mode}: poster kept`, vb?.posterBytes === 500);
      if (mode !== 'normal') check(label, `${mode}: video not held in memory whole`, vb?.heldInMemory === false);

      await page.evaluate(([a, b]) => Promise.all([H.remove(a), H.remove(b)]), [p.id, v.id]);
      const left = await page.evaluate(() => H.rawKeys());
      check(label, `${mode}: removing both leaves nothing (records, progress, parts)`, left.length === 0, left.slice(0, 3).join(', '));
    }
    check(label, 'no page errors', errors.length === 0, errors.join(' | '));
  } finally {
    await close();
  }
}

const webkitOpts = process.env.PW_WEBKIT_PATH ? { executablePath: process.env.PW_WEBKIT_PATH } : {};
const chromiumOpts = process.env.PW_CHROMIUM_CHANNEL ? { channel: process.env.PW_CHROMIUM_CHANNEL } : {};
const profiles = [];
const ephemeral = (type, opts) => async () => {
  const browser = await type.launch(opts);
  return { context: await browser.newContext({ serviceWorkers: 'block' }), close: () => browser.close() };
};
const persistent = (type, opts) => async () => {
  const profile = mkdtempSync(join(tmpdir(), 'kc-media-profile-'));
  profiles.push(profile);
  const context = await type.launchPersistentContext(profile, { ...opts, serviceWorkers: 'block' });
  return { context, close: () => context.close() };
};

try {
  await session('WebKit ephemeral', ephemeral(webkit, webkitOpts), ['native']);
  await session('WebKit persistent', persistent(webkit, webkitOpts), ['normal', 'emulated']);
  await session('Chromium persistent', persistent(chromium, chromiumOpts), ['normal', 'emulated']);
} finally {
  for (const p of [dir, ...profiles]) rmSync(p, { recursive: true, force: true, maxRetries: 3 });
}
console.log(`\n${passed}/${passed + failures.length} browser checks passed`);
if (failures.length) {
  console.log(failures.map((f) => `  FAILED ${f}`).join('\n'));
  process.exit(1);
}
