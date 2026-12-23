// No credential-shaped value anywhere in the repository (tracked files and new files Git would add), checked on every `npm test`
// with the same rules as `npm run scan:secrets`. Findings name the file, line and rule - never the value. The rules themselves are
// proved on values ASSEMBLED AT RUN TIME, so this file contains no key-shaped literal of its own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { SKIP_PATH, looksBinary, scanText } from '../scripts/secretPatterns.mjs';

const fake = (prefix: string, n: number, alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789') =>
  prefix + Array.from({ length: n }, (_, i) => alphabet[(i * 7 + 3) % alphabet.length]).join('');

test('RULES: real credential shapes are caught; the report names the rule and line, never the value', () => {
  const key = fake('AI' + 'za', 35);
  const found = scanText(`const ok = 1;\nconst k = '${key}';\n`);
  assert.deepEqual(found, [{ line: 2, rule: 'google-api-key' }]);
  assert.doesNotMatch(JSON.stringify(found), new RegExp(key), 'the value is never part of a finding');
  const jwt = `${fake('ey' + 'J', 20)}.${fake('ey' + 'J', 30)}.${fake('', 30)}`;
  assert.deepEqual(scanText(jwt).map((f) => f.rule), ['json-web-token']);
  assert.deepEqual(scanText(fake('sb_' + 'secret_', 30)).map((f) => f.rule), ['supabase-secret-key']);
  assert.deepEqual(scanText(`-----BEGIN ${'PRIVATE'} KEY-----`).map((f) => f.rule), ['private-key-block']);
  assert.deepEqual(scanText(fake('re_', 8) + '_' + fake('', 24)).map((f) => f.rule), ['resend-api-key']);
});

test('RULES: obvious placeholders and ordinary code are NOT flagged', () => {
  assert.deepEqual(scanText("const KEY = 'test-google-maps-key';"), []);
  assert.deepEqual(scanText('VITE_GOOGLE_MAPS_API_KEY=\nVITE_SUPABASE_ANON_KEY='), []);
  assert.deepEqual(scanText('var x = require_regeneratorRuntime(); var y = require_decorateComponent();'), [], 'bundled identifiers starting re_ are not keys');
  assert.deepEqual(scanText("headers: { apikey: 'anon', Authorization: 'Bearer test-token' }"), []);
});

test('REPOSITORY: no tracked file, and no new file Git would add, contains a credential-shaped value', () => {
  const list = (args: string[]) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 30 }).split('\0').filter(Boolean);
  const files = [...new Set([...list(['ls-files', '-z']), ...list(['ls-files', '--others', '--exclude-standard', '-z'])])].filter((f) => !SKIP_PATH.test(f));
  const findings: string[] = [];
  for (const f of files) {
    let buf: Buffer;
    try { buf = readFileSync(f); } catch { continue; }
    if (looksBinary(buf)) continue;
    for (const hit of scanText(buf.toString('utf8'))) findings.push(`${f}:${hit.line} ${hit.rule}`);
  }
  assert.deepEqual(findings, [], 'run `npm run scan:secrets` for the list; replace each value with an environment variable or a fake placeholder');
});
