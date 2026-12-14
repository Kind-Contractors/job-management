// Routing Planner phase 1: the Route planning "Occurrences" rows (src/lib/routePlanningRows.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRoutePlanningRows, readinessCounts } from '../src/lib/routePlanningRows';

const DEC = { from: '2026-12-01', to: '2026-12-31' };
const weekly = { jobId: 'x', scheduleType: 'fixed_weekday', intervalUnit: 'week', intervalCount: 1, weekday: null, weekOrdinal: null, dayOfMonth: null, rollForwardOnWeekend: true, dueMonth: null, anchorDate: '2026-12-02', notes: null };
const job = (id: string, over: Record<string, unknown> = {}): any => ({
  id, buildingId: `b-${id}`, buildingName: `Building ${id}`, clientName: 'ABC', lifecycleStatus: 'active', serviceEndsOn: null, frequencyType: 'weekly', schedule: weekly, visits: [], ...over,
});
const building = (id: string, address: string, postcode = ''): any => ({ id: `b-${id}`, address, postcode });
const profile = (jobId: string, over: Record<string, unknown> = {}): any => ({
  jobId, duration1pMin: 60, duration2pMin: null, minCrew: 1, flexDaysBefore: null, flexDaysAfter: null, status: 'approved', requiredCapabilityIds: [], ...over,
});

test('readiness: ready / needs review / missing data / cannot place; nothing-to-plan jobs are dropped when off-cycle', () => {
  const jobs = [
    job('ready'),
    job('review'),
    job('missing'),
    job('noanchor', { schedule: { ...weekly, anchorDate: null } }),
    job('offcycle', { schedule: { ...weekly, intervalUnit: 'quarter', scheduleType: 'fixed_date', dayOfMonth: 5, anchorDate: '2026-11-05' }, frequencyType: 'quarterly' }),
  ];
  const buildings = new Map(['ready', 'review', 'missing', 'noanchor', 'offcycle'].map((id) => [`b-${id}`, building(id, '1 High St, Brentwood CM14 4TT')]));
  const profiles = new Map([['ready', profile('ready')], ['review', profile('review', { status: 'draft' })]]);
  const routing = new Map([['b-ready', { lat: 51.6 }], ['b-review', { lat: 51.6 }]] as any);
  const rows = buildRoutePlanningRows(jobs, buildings, profiles, routing, null, DEC);
  assert.deepEqual(rows.map((r) => [r.job.id, r.readiness]), [
    ['noanchor', 'cannot_place'], ['missing', 'missing_data'], ['review', 'needs_review'], ['ready', 'ready'],
  ]);
  assert.deepEqual(rows.find((r) => r.job.id === 'missing')!.missing, ['location', 'duration', 'min_crew']);
  const c = readinessCounts(rows);
  assert.equal(c.occurrencesNeeded, 15, 'three placeable weekly jobs x five Wednesdays');
});

test('postcode: the building\'s own, else found in the address (flagged as a suggestion)', () => {
  const rows = buildRoutePlanningRows(
    [job('a'), job('b')],
    new Map([['b-a', building('a', '1 High St', 'cm14 4tt')], ['b-b', building('b', '2 Low Rd, Romford RM1 3AB')]]),
    new Map(), new Map(), null, DEC,
  );
  const a = rows.find((r) => r.job.id === 'a')!;
  const b = rows.find((r) => r.job.id === 'b')!;
  assert.deepEqual([a.postcode, a.postcodeFromAddress], ['CM14 4TT', false]);
  assert.deepEqual([b.postcode, b.postcodeFromAddress], ['RM1 3AB', true]);
});

test('a job whose occurrences are all already booked has nothing to plan', () => {
  const visits = ['2026-12-02', '2026-12-09', '2026-12-16', '2026-12-23', '2026-12-30'].map((d, i) => ({ id: `v${i}`, scheduledDate: d, status: 'booked' }));
  const rows = buildRoutePlanningRows([job('j', { visits })], new Map(), new Map(), new Map(), null, DEC);
  assert.deepEqual([rows[0].readiness, rows[0].neededCount], ['nothing_to_plan', 0]);
});
