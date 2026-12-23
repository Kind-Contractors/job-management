// Routing details "From past visits": crew sizes and date ranges (src/lib/historicalDurations.ts) and equipment mentioned in
// approved reports (src/lib/reportHistory.ts). Past observations only - nothing here becomes a requirement by itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crewHistory, durationHistoryByJob, type DurationRecord } from '../src/lib/historicalDurations';
import { equipmentMentions, namePattern, type ReportText } from '../src/lib/reportHistory';
import type { Capability } from '../src/domain/routing';

const rec = (visitId: string, date: string, crew: number, over: Partial<DurationRecord> = {}): DurationRecord => ({
  jobId: 'j1', visitId, visitDate: date, crewAssigned: crew, reportApproved: true, reportSource: 'technician',
  reportStart: `${date}T09:00:00Z`, reportEnd: `${date}T10:00:00Z`, contributions: [], ...over,
});

test('duration figures carry the dates of the visits they used (outliers not counted)', () => {
  const h = durationHistoryByJob([
    rec('a', '2026-03-01', 1), rec('b', '2026-05-01', 1), rec('c', '2026-07-01', 1),
    rec('d', '2026-09-01', 1, { reportEnd: '2026-09-01T17:00:00Z' }), // 8 h: an outlier against 60/60/60/... -> left out
    rec('e', '2026-11-12', 1),
  ]).get('j1')!;
  assert.equal(h.onePerson!.sampleSize, 4);
  assert.deepEqual([h.onePerson!.firstDate, h.onePerson!.lastDate], ['2026-03-01', '2026-11-12']);
  assert.ok(h.excluded.some((e) => e.visitId === 'd' && e.reason === 'outlier'));
});

test('crew history: people sent on approved visits; unapproved ignored; office visits without a technician counted apart', () => {
  const c = crewHistory([
    rec('a', '2026-01-10', 1), rec('b', '2026-02-10', 2), rec('c', '2026-03-10', 2), rec('d', '2026-04-10', 3),
    rec('e', '2026-05-10', 0, { reportSource: 'manager' }), rec('f', '2026-06-10', 2, { reportApproved: false }),
  ]);
  assert.deepEqual(c, { onePerson: 1, twoPeople: 2, threeOrMore: 1, total: 4, noTechnician: 1, firstDate: '2026-01-10', lastDate: '2026-04-10' });
});

const caps: Capability[] = [
  { id: 'c1', code: 'water_fed_pole', label: 'Water-fed pole', kind: 'equipment', isActive: true },
  { id: 'c2', code: 'ladders', label: 'Ladder', kind: 'equipment', isActive: true },
  { id: 'c3', code: 'ipaf', label: 'IPAF', kind: 'ticket', isActive: true },
  { id: 'c4', code: 'old', label: 'Old kit', kind: 'equipment', isActive: false },
];
const report = (visitId: string, visitDate: string, ...texts: (string | null)[]): ReportText => ({ visitId, visitDate, texts });

test('names match as whole words, hyphen or space, plural allowed - nothing fuzzy', () => {
  const re = namePattern('Water-fed pole')!;
  for (const ok of ['used the water fed pole', 'Water-Fed  Pole on the back', 'two water-fed poles']) assert.ok(re.test(ok), ok);
  assert.equal(namePattern('Ladder')!.test('used the ladders'), true);
  assert.equal(namePattern('Ladder')!.test('a stepladderish thing'), false, 'not inside another word');
  assert.equal(namePattern('ZZ'), null);
});

test('equipment mentions: frequency out of reports with text, latest date, newest evidence first, inactive items ignored', () => {
  const m = equipmentMentions([
    report('v1', '2026-03-01', 'Cleaned all windows with the water-fed pole.', null),
    report('v2', '2026-06-01', null, 'Ladder needed for the porch. Water fed pole too.'),
    report('v3', '2026-09-01', 'Routine clean.'),
    report('v4', '2026-10-01', null, null), // no text: not counted in "out of"
    report('v5', '2026-11-01', 'Old kit used'),
  ], caps);
  assert.deepEqual(m.map((x) => [x.label, x.reports, x.outOf, x.latestDate]), [['Water-fed pole', 2, 4, '2026-06-01'], ['Ladder', 1, 4, '2026-06-01']]);
  assert.deepEqual(m[0].evidence.map((e) => [e.date, e.snippet]), [['2026-06-01', 'Water fed pole too.'], ['2026-03-01', 'Cleaned all windows with the water-fed pole.']]);
});

test('evidence snippets are scrubbed of codes and phone numbers (the AI extraction’s scrub)', () => {
  const m = equipmentMentions([report('v1', '2026-03-01', 'Ladder in the shed, key safe code 4821, call 07700 900123.')], caps);
  assert.doesNotMatch(m[0].evidence[0].snippet, /4821|07700/);
});
