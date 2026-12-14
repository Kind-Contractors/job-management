#!/usr/bin/env node
// Secret scan - run before every commit and push (see CLAUDE.md, "Secrets and credentials").
//   npm run scan:secrets           every tracked file plus every new file Git would add (not ignored)
//   npm run scan:secrets:staged    exactly what is staged for the next commit (read from the index, new AND modified files)
// Prints file:line and the rule name only - NEVER the matched value. Exits 1 when anything is found. Do not bypass it to force a
// deployment: replace the value with an environment variable or an obviously fake placeholder.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { SKIP_PATH, looksBinary, scanText } from './secretPatterns.mjs';

const staged = process.argv.includes('--staged');
const git = (args, opts = {}) => execFileSync('git', args, { maxBuffer: 1 << 30, ...opts });
const list = (args) => git(args, { encoding: 'utf8' }).split('\0').filter(Boolean);

const files = staged
  ? list(['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'])
  : [...new Set([...list(['ls-files', '-z']), ...list(['ls-files', '--others', '--exclude-standard', '-z'])])];

let findings = 0;
let scanned = 0;
for (const f of files) {
  if (SKIP_PATH.test(f)) continue;
  let buf;
  try {
    buf = staged ? git(['show', `:${f}`]) : readFileSync(f);
  } catch {
    continue; // deleted in the working tree, or unreadable
  }
  if (looksBinary(buf)) continue;
  scanned++;
  for (const hit of scanText(buf.toString('utf8'))) {
    findings++;
    console.error(`${f}:${hit.line}  possible ${hit.rule} (value not shown)`);
  }
}
if (findings) {
  console.error(`\nSecret scan FAILED: ${findings} possible credential(s) in ${staged ? 'staged' : 'repository'} files. Remove them (use an environment variable or a fake placeholder such as test-google-maps-key) - do not bypass this check.`);
  process.exit(1);
}
console.log(`Secret scan passed: ${scanned} ${staged ? 'staged' : 'repository'} file(s), no credential-shaped values.`);
