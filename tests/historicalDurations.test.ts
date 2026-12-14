// Routing Planner phase 1: deterministic on-site duration history per job and crew size (src/lib/historicalDurations.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { durationHistoryByJob, robustStat, visitMinutes, type DurationRecord } from '../src/lib/historicalDurations';

const at = (hhmm: string) => `2026-11-10T${hhmm}:00Z`;
const one = (visitId: string, start: string, end: string, over: Partial<DurationRecord> = {}): DurationRecord => ({
  jobId: 'j1', visitId, crewAssigned: 1, reportApproved: true, reportSource: 'technician', reportStart: at(start), reportEnd: at(end), contributions: [], ...over,
});
const pair = (visitId: string, a: [string, string], b: [string, string], over: Partial<DurationRecord> = {}): DurationRecord => ({
  jobId: 'j1', visitId, crewAssigned: 2, reportApproved: true, reportSource: 'technician', reportStart: null, reportEnd: null,
  contributions: [
    { onSiteStart: at(a[0]), onSiteEnd: at(a[1]), submitted: true, waived: false },
    { onSiteStart: at(b[0]), onSiteEnd: at(b[1]), submitted: true, waived: false },
  ],
  ...over,
});

test('one-person minutes come from the report; two-person minutes are the elapsed span of both contributions', () => {
  assert.deepEqual(visitMinutes(one('v', '09:00', '10:30')), { crew: 1, minutes: 90 });
  assert.deepEqual(visitMinutes(pair('p', ['09:00', '09:50'], ['09:05', '10:00'])), { crew: 2, minutes: 60 });
});

test('the two-person figure is never derived from the one-person one: no pair history = no two-person figure', () => {
  const h = durationHistoryByJob([one('a', '09:00', '10:00'), one('b', '09:00', '10:10')]).get('j1')!;
  assert.ok(h.onePerson);
  assert.equal(h.twoPerson, null);
});

test('left out, with the reason: unapproved, office-written, missing times, implausible, unclear crews', () => {
  const cases: [DurationRecord, string][] = [
    [one('a', '09:00', '10:00', { reportApproved: false }), 'not_approved'],
    [one('b', '09:00', '10:00', { reportSource: 'manager' }), 'office_report'],
    [one('c', '09:00', '10:00', { reportEnd: null }), 'missing_times'],
    [one('d', '09:00', '09:03'), 'implausible_length'],
    [one('e', '09:00', '10:00', { reportEnd: '2026-11-11T09:00:00Z' }), 'implausible_length'],
    [one('f', '09:00', '10:00', { crewAssigned: 0 }), 'crew_not_1_or_2'],
    [one('g', '09:00', '10:00', { crewAssigned: 3 }), 'crew_not_1_or_2'],
    [pair('h', ['09:00', '10:00'], ['09:00', '10:00'], { contributions: [{ onSiteStart: at('09:00'), onSiteEnd: at('10:00'), submitted: true, waived: false }, { onSiteStart: null, onSiteEnd: null, submitted: false, waived: true }] }), 'crew_unclear'],
    [one('i', '09:00', '10:00', { contributions: [{ onSiteStart: at('09:00'), onSiteEnd: at('10:00'), submitted: true, waived: true }] }), 'crew_unclear'],
    [one('k', '09:00', '10:00', { contributions: [{ onSiteStart: null, onSiteEnd: null, submitted: false, waived: false }] }), 'crew_unclear'],
  ];
  for (const [r, reason] of cases) assert.deepEqual(visitMinutes(r), { excluded: reason }, r.visitId);
  // A one-person report carrying that person's own submitted contribution is still one person (seen on DEV).
  assert.deepEqual(visitMinutes(one('l', '09:00', '10:00', { contributions: [{ onSiteStart: at('09:00'), onSiteEnd: at('10:00'), submitted: true, waived: false }] })), { crew: 1, minutes: 60 });
  // Older reports with no source still count as technician reports.
  assert.deepEqual(visitMinutes(one('j', '09:00', '10:00', { reportSource: null })), { crew: 1, minutes: 60 });
});

test('median is a real observed value; outliers beyond 1.5 x IQR are dropped (only with 4+ values) and reported', () => {
  assert.deepEqual(robustStat([60, 70]).stat, { medianMinutes: 60, sampleSize: 2, minMinutes: 60, maxMinutes: 70 });
  const r = robustStat([60, 62, 65, 63, 300]);
  assert.deepEqual(r.outliers, [300]);
  assert.equal(r.stat!.medianMinutes, 62);
  assert.equal(r.stat!.sampleSize, 4);
  assert.equal(robustStat([]).stat, null);
});

test('per job and crew size, with sample size and exclusions', () => {
  const recs = [
    one('a', '09:00', '10:00'), one('b', '09:00', '10:05'), one('c', '09:00', '09:55'), one('d', '09:00', '14:00'),
    pair('p1', ['09:00', '09:40'], ['09:00', '09:45']), pair('p2', ['10:00', '10:30'], ['10:05', '10:50']),
    { ...one('x', '09:00', '10:00'), jobId: 'j2' },
  ];
  const h = durationHistoryByJob(recs);
  const j1 = h.get('j1')!;
  assert.deepEqual(j1.onePerson, { medianMinutes: 60, sampleSize: 3, minMinutes: 55, maxMinutes: 65, firstDate: null, lastDate: null });
  assert.deepEqual(j1.twoPerson, { medianMinutes: 45, sampleSize: 2, minMinutes: 45, maxMinutes: 50, firstDate: null, lastDate: null });
  assert.deepEqual(j1.excluded, [{ visitId: 'd', reason: 'outlier' }]);
  assert.equal(h.get('j2')!.onePerson!.medianMinutes, 60);
});
