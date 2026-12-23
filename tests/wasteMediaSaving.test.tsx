// While picked files are still being SAVED on the phone (a big video kept as plain data parts can take a few seconds - see
// src/waste/offline/wasteDb.ts), the section says so and "Send report" waits: a report can't be sent without a file that is still
// being saved. (src/waste/WasteMediaSection.tsx, src/waste/NewWasteReportPage.tsx)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import WasteMediaSection from '../src/waste/WasteMediaSection';

const props = { phase: 'before' as const, media: [], progressOf: () => null, previewUrl: () => 'blob:x', addError: null, onAdd: () => {}, onRemove: () => {}, onRetry: () => {}, locked: false };

test('SECTION: files still being saved are shown as such (role=status); nothing shown otherwise', () => {
  assert.match(renderToStaticMarkup(<WasteMediaSection {...props} saving={2} />), /<p role="status"[^>]*>Saving 2 files on this phone…<\/p>/);
  assert.match(renderToStaticMarkup(<WasteMediaSection {...props} saving={1} />), />Saving 1 file on this phone…</);
  assert.doesNotMatch(renderToStaticMarkup(<WasteMediaSection {...props} />), /Saving/);
});

test('PAGE: Send waits while any file is being saved (disabled, says why, and the handler refuses too)', () => {
  const page = readFileSync(join(process.cwd(), 'src', 'waste', 'NewWasteReportPage.tsx'), 'utf8').replace(/\r\n/g, '\n');
  const handler = page.slice(page.indexOf('const handleAdd = async'), page.indexOf('const send = async'));
  assert.match(handler, /setSaving\(\(s\) => \(\{ \.\.\.s, \[phase\]: \(s\[phase\] \?\? 0\) \+ files\.length \}\)\);\n.*\n\s+const problem = await addWasteFiles/);
  assert.match(handler, /const problem = await addWasteFiles\(draft\.reportId, phase, kind, files\);\n\s+setSaving\(\(s\) => \(\{ \.\.\.s, \[phase\]: Math\.max\(0, \(s\[phase\] \?\? 0\) - files\.length\) \}\)\);/);
  assert.match(page, /const handleSend = \(\) => \{\n\s+if \(savingAny\) return;/);
  assert.match(page, /disabled=\{savingAny\}/);
  assert.match(page, /\{savingAny \? 'Saving photos and videos on this phone…' : 'Send report'\}/);
  assert.match(page, /saving=\{saving\[phase\] \?\? 0\}/);
});

test('KEPT IN BROWSER: while files kept as plain data wait to upload, a neutral note says to keep the tab open - naming no cause', async () => {
  const { KeptInBrowserNotice } = await import('../src/waste/WasteShell');
  const html = renderToStaticMarkup(<KeptInBrowserNotice />);
  assert.match(html, /Some photos or videos are saved only in this browser until they’ve uploaded\. Some browsers clear saved data when a tab is closed, so\s+keep this tab open until they’ve uploaded\./);
  assert.doesNotMatch(html, /private/i);
  const shell = readFileSync(join(process.cwd(), 'src', 'waste', 'WasteShell.tsx'), 'utf8');
  assert.match(shell, /\{sync\.keptAsData > 0 && <KeptInBrowserNotice \/>\}/);
  const engine = readFileSync(join(process.cwd(), 'src', 'waste', 'offline', 'wasteSyncEngine.ts'), 'utf8');
  assert.match(engine, /keptAsData: media\.filter\(\(m\) => m\.storage === 'bytes' && m\.status !== 'ready'\)\.length,/);
});
