// Routing Planner phase 1: recurring jobs -> individual dated occurrences, matched to existing visits (src/lib/occurrences.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Schedule } from '../src/domain/types';
import { addDays, generateOccurrences, jobOccurrences, type OccurrenceJobInput } from '../src/lib/occurrences';

const DEC = { from: '2026-12-01', to: '2026-12-31' }; // 1 Dec 2026 is a Tuesday; Wednesdays: 2, 9, 16, 23, 30

const sched = (over: Partial<Schedule>): Schedule => ({
  jobId: 'j1', scheduleType: 'fixed_weekday', intervalUnit: 'month', intervalCount: 1, weekday: null, weekOrdinal: null,
  dayOfMonth: null, rollForwardOnWeekend: true, dueMonth: null, anchorDate: null, notes: null, ...over,
});
// The job's frequency follows its schedule's cadence unless a test says otherwise (a mismatch is its own problem).
const job = (schedule: Schedule | null, over: Partial<OccurrenceJobInput> = {}): OccurrenceJobInput => ({
  id: 'j1', lifecycleStatus: 'active', serviceEndsOn: null, frequencyType: schedule?.intervalUnit === 'week' ? 'weekly' : 'monthly',
  schedule, visits: [], ...over,
});
const dates = (r: ReturnType<typeof generateOccurrences>) => r.occurrences.map((o) => o.nominalDate);

test('addDays crosses months and years without timezone drift', () => {
  assert.equal(addDays('2026-12-30', 3), '2027-01-02');
  assert.equal(addDays('2026-03-29', 1), '2026-03-30', 'across the UK clock change');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
});

// ---- week cadences --------------------------------------------------------------------------------------------
test('WEEKLY (anchored on a Wednesday): every Wednesday of the month - five in December 2026', () => {
  const r = generateOccurrences(job(sched({ intervalUnit: 'week', intervalCount: 1, weekday: 'wed', weekOrdinal: '1st', anchorDate: '2026-09-02' })), DEC);
  assert.equal(r.problem, null);
  assert.deepEqual(dates(r), ['2026-12-02', '2026-12-09', '2026-12-16', '2026-12-23', '2026-12-30']);
  assert.ok(r.occurrences.every((o) => o.kind === 'date' && o.occurrenceKey === o.nominalDate && o.status === 'needed'));
});

test('FORTNIGHTLY keeps its phase from the anchor (even when the anchor is after the range)', () => {
  const a = generateOccurrences(job(sched({ intervalUnit: 'week', intervalCount: 2, anchorDate: '2026-12-09' })), DEC);
  assert.deepEqual(dates(a), ['2026-12-09', '2026-12-23']);
  const b = generateOccurrences(job(sched({ intervalUnit: 'week', intervalCount: 2, anchorDate: '2027-03-03' })), DEC);
  assert.deepEqual(dates(b), ['2026-12-09', '2026-12-23'], '2027-03-03 is 12 weeks after 2026-12-09');
});

test('SIX-WEEKLY: at most one in a month, sometimes none', () => {
  const r = generateOccurrences(job(sched({ intervalUnit: 'week', intervalCount: 6, anchorDate: '2026-11-04' })), DEC);
  assert.deepEqual(dates(r), ['2026-12-16']);
  const none = generateOccurrences(job(sched({ intervalUnit: 'week', intervalCount: 6, anchorDate: '2026-11-25' })), DEC);
  assert.deepEqual(dates(none), [], 'next one is 6 Jan 2027');
});

test('a week cadence without an anchor cannot be dated - reported, not guessed', () => {
  const r = generateOccurrences(job(sched({ intervalUnit: 'week', intervalCount: 1, weekday: 'wed', weekOrdinal: '1st' })), DEC);
  assert.equal(r.problem, 'week_cadence_needs_anchor');
  assert.equal(r.occurrences.length, 0);
});

test('week-cadence windows never overlap the next occurrence (flexibility is capped below half the interval)', () => {
  const r = generateOccurrences(job(sched({ intervalUnit: 'week', intervalCount: 1, anchorDate: '2026-12-02' })), { ...DEC, flex: { before: 5, after: 5 } });
  assert.deepEqual(r.occurrences.map((o) => [o.windowFrom, o.windowTo]).slice(0, 2), [['2026-11-29', '2026-12-05'], ['2026-12-06', '2026-12-12']]);
});

// ---- month cadences -------------------------------------------------------------------------------------------
test('MONTHLY on the 3rd Wednesday: one occurrence, the same date the Monthly Plan suggests', () => {
  const r = generateOccurrences(job(sched({ weekday: 'wed', weekOrdinal: '3rd' })), DEC);
  assert.deepEqual(dates(r), ['2026-12-16']);
});

test('QUARTERLY (anchored): only in cycle months', () => {
  const s = sched({ scheduleType: 'fixed_date', intervalUnit: 'quarter', dayOfMonth: 10, anchorDate: '2026-09-10' });
  assert.deepEqual(dates(generateOccurrences(job(s), DEC)), ['2026-12-10']);
  assert.deepEqual(dates(generateOccurrences(job(s), { from: '2027-01-01', to: '2027-02-28' })), []);
  assert.deepEqual(dates(generateOccurrences(job(s), { from: '2026-10-01', to: '2027-03-31' })), ['2026-12-10', '2027-03-10']);
});

test('FIXED DATE on a weekend rolls to a working day within the month', () => {
  // 5 Dec 2026 is a Saturday -> Monday 7th
  assert.deepEqual(dates(generateOccurrences(job(sched({ scheduleType: 'fixed_date', dayOfMonth: 5 })), DEC)), ['2026-12-07']);
});

test('DUE MONTH: a whole-month occurrence with no date (the planner picks the day)', () => {
  const r = generateOccurrences(job(sched({ scheduleType: 'due_month', intervalUnit: 'year', dueMonth: 12 })), DEC);
  assert.equal(r.occurrences.length, 1);
  assert.deepEqual([r.occurrences[0].kind, r.occurrences[0].occurrenceKey, r.occurrences[0].nominalDate, r.occurrences[0].windowFrom, r.occurrences[0].windowTo],
    ['month', '2026-12', null, '2026-12-01', '2026-12-31']);
});

test('a fixed date that does not exist that month (31st in February) becomes a whole-month occurrence', () => {
  const r = generateOccurrences(job(sched({ scheduleType: 'fixed_date', dayOfMonth: 31 })), { from: '2027-02-01', to: '2027-02-28' });
  assert.deepEqual(r.occurrences.map((o) => [o.kind, o.occurrenceKey]), [['month', '2027-02']]);
});

test('month-cadence flexibility stays inside the due month', () => {
  const r = generateOccurrences(job(sched({ scheduleType: 'fixed_date', dayOfMonth: 2 })), { ...DEC, flex: { before: 5, after: 5 } });
  assert.deepEqual([r.occurrences[0].windowFrom, r.occurrences[0].windowTo], ['2026-12-01', '2026-12-07']);
});

test('a schedule the app cannot place in months is reported as not determinable', () => {
  // fixed_date every 5 months with no anchor: no phase
  const r = generateOccurrences(job(sched({ scheduleType: 'fixed_date', intervalCount: 5, dayOfMonth: 3 })), DEC);
  assert.equal(r.problem, 'not_determinable');
});

// ---- job state --------------------------------------------------------------------------------------------------
test('only ACTIVE jobs; no schedule / ad hoc / on request are reported, not generated', () => {
  assert.equal(generateOccurrences(job(sched({ weekday: 'wed', weekOrdinal: '3rd' }), { lifecycleStatus: 'on_hold' }), DEC).problem, 'not_active');
  assert.equal(generateOccurrences(job(null), DEC).problem, 'no_schedule');
  assert.equal(generateOccurrences(job(null, { frequencyType: 'one_off' }), DEC).problem, 'on_request');
  assert.equal(generateOccurrences(job(sched({ scheduleType: 'ad_hoc', intervalUnit: null, intervalCount: null })), DEC).problem, 'on_request');
});

test('SERVICE END: nothing on or after service_ends_on; windows are cut before it', () => {
  const weekly = sched({ intervalUnit: 'week', intervalCount: 1, anchorDate: '2026-12-02' });
  assert.deepEqual(dates(generateOccurrences(job(weekly, { serviceEndsOn: '2026-12-16' }), DEC)), ['2026-12-02', '2026-12-09']);
  const dueMonth = generateOccurrences(job(sched({ scheduleType: 'due_month', intervalUnit: 'month', dueMonth: 12 }), { serviceEndsOn: '2026-12-20' }), DEC);
  assert.equal(dueMonth.occurrences[0].windowTo, '2026-12-19');
  assert.equal(generateOccurrences(job(weekly, { serviceEndsOn: '2026-12-01' }), DEC).occurrences.length, 0);
});

// ---- matching to existing visits ----------------------------------------------------------------------------------
const weekly = sched({ intervalUnit: 'week', intervalCount: 1, anchorDate: '2026-12-02' });

test('an existing booked visit covers its occurrence (no duplicate needed); a completed one marks it done', () => {
  const r = jobOccurrences(job(weekly, { visits: [
    { id: 'b', scheduledDate: '2026-12-09', status: 'booked' },
    { id: 'c', scheduledDate: '2026-12-02', status: 'completed' },
  ] }), DEC);
  assert.deepEqual(r.occurrences.map((o) => [o.occurrenceKey, o.status, o.visitId]), [
    ['2026-12-02', 'done', 'c'], ['2026-12-09', 'booked', 'b'], ['2026-12-16', 'needed', null], ['2026-12-23', 'needed', null], ['2026-12-30', 'needed', null],
  ]);
});

test('a booked visit moved off its date still covers its occurrence; a second visit in the same band is reported', () => {
  // Weekly on Wednesdays: Saturday 12th is 3 days after the 9th, so it covers the 9th even with flex 2/2 (matching uses
  // the half-interval band, planning uses the flex window) - the planner must never ask for that week again.
  const moved = jobOccurrences(job(weekly, { visits: [{ id: 'v', scheduledDate: '2026-12-12', status: 'booked' }] }), { ...DEC, flex: { before: 2, after: 2 } });
  const o = moved.occurrences.find((x) => x.occurrenceKey === '2026-12-09')!;
  assert.equal(o.visitId, 'v');
  assert.equal(o.windowTo, '2026-12-11', 'the plan window still honours the flexibility');
  const twice = jobOccurrences(
    job(weekly, { visits: [{ id: 'v', scheduledDate: '2026-12-09', status: 'booked' }, { id: 'w', scheduledDate: '2026-12-10', status: 'booked' }] }),
    DEC,
  );
  assert.equal(twice.occurrences.find((x) => x.occurrenceKey === '2026-12-09')!.visitId, 'v');
  assert.deepEqual(twice.unmatchedVisitIds, ['w'], 'reported, not silently ignored');
});

test('a CANCELLED visit in the window skips the occurrence (deliberate) - unless told to plan it again', () => {
  const visits = [{ id: 'x', scheduledDate: '2026-12-16', status: 'cancelled' as const }];
  const skip = jobOccurrences(job(weekly, { visits }), DEC);
  assert.deepEqual([skip.occurrences[2].status, skip.occurrences[2].visitId], ['skipped', 'x']);
  const again = jobOccurrences(job(weekly, { visits }), { ...DEC, cancelledVisitSkips: false });
  assert.equal(again.occurrences[2].status, 'needed');
  // A live visit wins over a cancelled one in the same window.
  const both = jobOccurrences(job(weekly, { visits: [...visits, { id: 'y', scheduledDate: '2026-12-16', status: 'booked' }] }), DEC);
  assert.deepEqual([both.occurrences[2].status, both.occurrences[2].visitId], ['booked', 'y']);
});

test('each visit covers at most one occurrence; a second visit in a month is reported as unmatched', () => {
  const monthly = sched({ weekday: 'wed', weekOrdinal: '3rd' });
  const r = jobOccurrences(job(monthly, { visits: [
    { id: 'a', scheduledDate: '2026-12-16', status: 'booked' },
    { id: 'b', scheduledDate: '2026-12-17', status: 'booked' },
  ] }), { ...DEC, flex: { before: 3, after: 3 } });
  assert.deepEqual([r.occurrences.length, r.occurrences[0].visitId], [1, 'a'], 'the closest to the nominal date');
  assert.deepEqual(r.unmatchedVisitIds, ['b']);
});

test('a whole-month occurrence is covered by any visit in the month; undated visits never count', () => {
  const dueMonth = sched({ scheduleType: 'due_month', intervalUnit: 'year', dueMonth: 12 });
  const r = jobOccurrences(job(dueMonth, { visits: [{ id: 'u', scheduledDate: null, status: 'booked' }, { id: 'd', scheduledDate: '2026-12-21', status: 'booked' }] }), DEC);
  assert.deepEqual([r.occurrences[0].status, r.occurrences[0].visitId], ['booked', 'd']);
});

test('occurrence keys are unique per job (regenerating a plan can upsert by them, never duplicate)', () => {
  const r = generateOccurrences(job(weekly), { from: '2026-01-01', to: '2026-12-31' });
  assert.equal(new Set(r.occurrences.map((o) => o.occurrenceKey)).size, r.occurrences.length);
  assert.equal(r.occurrences.length, 52, '2026 has 52 Wednesdays (7 Jan to 30 Dec); the anchor is only the phase');
});

// ---- matching bands and cadence checks (review fixes) -----------------------------------------------------------
test('MONTH cadence: a visit anywhere in the due month covers it, even outside the flexibility window', () => {
  // 3rd Wednesday of December 2026 = the 16th; flex 3/3 gives a plan window of 13-19 Dec, but a booking on the 2nd
  // already covers December (the Monthly Plan rule) - it must not be asked for again.
  const r = jobOccurrences(
    job(sched({ weekday: 'wed', weekOrdinal: '3rd', anchorDate: '2026-01-21' }), { visits: [{ id: 'v1', scheduledDate: '2026-12-02', status: 'booked' }] }),
    { ...DEC, flex: { before: 3, after: 3 } },
  );
  assert.equal(r.occurrences.length, 1);
  assert.equal(r.occurrences[0].windowFrom, '2026-12-13');
  assert.equal(r.occurrences[0].status, 'booked');
  assert.equal(r.occurrences[0].visitId, 'v1');
  assert.deepEqual(r.unmatchedVisitIds, []);
});

test('WEEK cadence: a visit a few days off the nominal date covers it; the bands tile without overlap', () => {
  const s = sched({ intervalUnit: 'week', intervalCount: 1, anchorDate: '2026-12-02' });
  const r = jobOccurrences(job(s, { visits: [{ id: 'v1', scheduledDate: '2026-12-11', status: 'booked' }] }), DEC);
  const covered = r.occurrences.find((o) => o.visitId === 'v1');
  assert.equal(covered?.nominalDate, '2026-12-09', 'Friday 11th is within 3 days of Wednesday 9th');
  assert.equal(r.occurrences.filter((o) => o.status === 'needed').length, 4);
  const sorted = r.occurrences.map((o) => [o.matchFrom, o.matchTo]);
  for (let i = 1; i < sorted.length; i += 1) assert.equal(addDays(sorted[i - 1][1], 1), sorted[i][0], 'consecutive bands meet exactly');
});

test('a weekly job whose schedule repeats monthly (or the reverse) is flagged, not planned at the wrong rate', () => {
  const monthly = sched({ scheduleType: 'fixed_date', dayOfMonth: 15, anchorDate: '2026-01-15' });
  assert.equal(generateOccurrences(job(monthly, { frequencyType: 'weekly' }), DEC).problem, 'schedule_mismatch');
  const weekly = sched({ intervalUnit: 'week', intervalCount: 1, anchorDate: '2026-12-02' });
  assert.equal(generateOccurrences(job(weekly, { frequencyType: 'monthly' }), DEC).problem, 'schedule_mismatch');
  assert.equal(generateOccurrences(job(weekly, { frequencyType: null }), DEC).problem, null, 'no frequency recorded: the schedule decides');
});
