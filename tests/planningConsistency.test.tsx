// One set of occurrence rules across Monthly Plan, Month Matrix, Organise and the Plan board (Dec 2026):
//  1. Week-based schedules (weekly, fortnightly, six-weekly) with a start date are placed by the route planner's own occurrence
//     calculation everywhere - no longer "Can't tell" on Monthly Plan / Month Matrix. Valid schedules are never flagged.
//  2. The planning panel works on Monthly Plan's working set (Division + search) without touching other stops or their groups.
//  3. A job already waiting in a month's active route plan cannot be booked by hand from the job drawer or Schedule.
//  4. Month Matrix uses the shared schedule/frequency check, so a mismatch is not a valid due month there either.
import 'fake-indexeddb/auto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

import { deriveMonthCellStates, weeklyOccurrencesInMonth } from '../src/lib/monthMatrix';
import { buildMonthlyPlan } from '../src/lib/monthlyPlan';
import { buildRoutePlanningRows } from '../src/lib/routePlanningRows';
import { scheduleContradictsFrequency } from '../src/lib/occurrences';
import { withPreservedStops, type GroupingDraft } from '../src/lib/planningClusters';
import MonthlyPlanRow from '../src/components/monthlyPlan/MonthlyPlanRow';
import { usePlanBookingConflict, PlanConflictNote } from '../src/components/routePlanning/usePlanBookingConflict';
import { routingKeys } from '../src/components/routePlanning/routingQueries';
import type { JobRow, JobVisitSummary, Schedule } from '../src/domain/types';

Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });
const writes: string[] = [];
globalThis.fetch = (async (input: any, init?: any) => {
  const method = (init?.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') writes.push(`${method} ${typeof input === 'string' ? input : input.url}`);
  return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

const weekly = (jobId: string, weeks: number, anchorDate: string | null): Schedule => ({
  jobId, scheduleType: 'fixed_weekday', intervalUnit: 'week', intervalCount: weeks, weekday: 'wed', weekOrdinal: null, dayOfMonth: null,
  rollForwardOnWeekend: false, dueMonth: null, anchorDate, notes: null,
} as Schedule);
const monthly = (jobId: string): Schedule => ({
  jobId, scheduleType: 'fixed_date', intervalUnit: 'month', intervalCount: 1, weekday: null, weekOrdinal: null, dayOfMonth: 10,
  rollForwardOnWeekend: false, dueMonth: null, anchorDate: null, notes: null,
} as Schedule);
const visit = (id: string, date: string, status = 'booked'): JobVisitSummary => ({ id, scheduledDate: date, status, technicianName: null, additionalTechnicians: [], reportReviewStatus: null } as unknown as JobVisitSummary);
const job = (id: string, over: Partial<JobRow>): JobRow => ({
  id, buildingId: `b-${id}`, buildingName: `ZZ ${id}`, clientId: 'c1', clientName: 'ZZ Client', clientInvoiceAddress: '', jobSummary: 'Window clean', jobSummaryText: 'Window clean',
  jobNotes: null, division: 'General', lifecycleStatus: 'active', frequency: 'Weekly', frequencyRaw: 'Weekly', frequencyType: 'weekly', pricePerVisit: 40, yearlyValue: 2080,
  monthlyValue: 173, postcode: 'CM15 9LB', technician: 'Unassigned', defaultTechnicianId: null, schedulePattern: 'Every Wed', schedule: null, visits: [], serviceEndsOn: null,
  status: 'unscheduled', ...over,
} as unknown as JobRow);

// Wednesday 6 Jan 2027 anchors a weekly job: January 2027 has Wednesdays 6, 13, 20, 27.
const WEEKLY = job('wk', { schedule: weekly('wk', 1, '2027-01-06') });
const FORTNIGHTLY = job('fn', { frequency: 'Fortnightly', frequencyRaw: 'Fortnightly', frequencyType: 'fortnightly', schedule: weekly('fn', 2, '2027-01-06') });
const NO_ANCHOR = job('na', { schedule: weekly('na', 1, null) });
const MISMATCH = job('mm', { schedule: monthly('mm') }); // priced weekly, scheduled monthly
const RANGE = { from: '2027-01-01', to: '2027-01-31' };

test('1. WEEKLY: the planner’s occurrence calculation is used by Month Matrix, Monthly Plan and the planner alike', () => {
  const occ = weeklyOccurrencesInMonth(WEEKLY, 2027, 1)!;
  assert.deepEqual(occ.occurrences.map((o) => o.nominalDate), ['2027-01-06', '2027-01-13', '2027-01-20', '2027-01-27']);
  const plannerRow = buildRoutePlanningRows([WEEKLY], new Map(), new Map(), new Map(), null, RANGE)[0];
  assert.deepEqual(plannerRow.occurrences.map((o) => o.nominalDate), occ.occurrences.map((o) => o.nominalDate), 'same dates as the planner');
  // Month Matrix: due, with how many visits.
  const jan = deriveMonthCellStates(WEEKLY, 2027, '2026-12-16')[0];
  assert.equal(jan.kind, 'due_no_date');
  assert.equal(jan.label, 'Due this month — 4 visits, no dates set yet');
  // Monthly Plan: To book (no longer Can't tell), next date suggested, progress shown.
  const entry = buildMonthlyPlan([WEEKLY], '2027-01', '2026-12-16')[0];
  assert.equal(entry.kind, 'due_no_date');
  assert.equal(entry.suggestedDate, '2027-01-06');
  assert.deepEqual(entry.weekly, { due: 4, booked: 0 });
});

test('1. WEEKLY: booking one visit keeps the job "To book" with the next date until every visit of the month is booked', () => {
  const one = { ...WEEKLY, visits: [visit('v1', '2027-01-06')] };
  const e1 = buildMonthlyPlan([one], '2027-01', '2026-12-16')[0];
  assert.equal(e1.kind, 'due_no_date');
  assert.equal(e1.suggestedDate, '2027-01-13');
  assert.deepEqual(e1.weekly, { due: 4, booked: 1 });
  assert.equal(deriveMonthCellStates(one, 2027, '2026-12-16')[0].label, 'Booked (1 of 4 visits)');
  const row = renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}><MemoryRouter>
      <MonthlyPlanRow entry={e1} technicians={[]} onOpenJob={() => {}} onSetSchedule={() => {}} />
    </MemoryRouter></QueryClientProvider>,
  ).replace(/<!-- -->/g, '');
  assert.match(row, /data-testid="weekly-progress"[^>]*>1 job · 4 visits this month · 1 booked/);
  assert.match(row, /value="2027-01-13"/, 'the next unbooked date is pre-filled');
  const all = { ...WEEKLY, visits: ['06', '13', '20', '27'].map((d) => visit(`v${d}`, `2027-01-${d}`)) };
  assert.equal(buildMonthlyPlan([all], '2027-01', '2026-12-16')[0].kind, 'booked');
  // Fortnightly: 6 and 20 January.
  assert.deepEqual(buildMonthlyPlan([FORTNIGHTLY], '2027-01', '2026-12-16')[0].weekly, { due: 2, booked: 0 });
});

test('1. WEEKLY without a start date stays "Can’t tell" everywhere, with the real reason (the planner lists it under Needs attention)', () => {
  assert.equal(deriveMonthCellStates(NO_ANCHOR, 2027, '2026-12-16')[0].label, 'Repeats every few weeks, but has no start date to count from');
  assert.equal(buildMonthlyPlan([NO_ANCHOR], '2027-01', '2026-12-16')[0].kind, 'not_determinable');
  assert.equal(buildRoutePlanningRows([NO_ANCHOR], new Map(), new Map(), new Map(), null, RANGE)[0].problem, 'week_cadence_needs_anchor');
});

test('1. VALID SCHEDULES ARE NOT FLAGGED: week frequencies with week schedules, month frequencies with month schedules', () => {
  for (const f of ['weekly', 'fortnightly', 'six_weekly']) assert.equal(scheduleContradictsFrequency(f, weekly('x', 1, '2027-01-06')), false, f);
  for (const f of ['monthly', 'bimonthly', 'four_monthly', 'quarterly', 'biannual', 'annual']) assert.equal(scheduleContradictsFrequency(f, monthly('x')), false, f);
  assert.equal(scheduleContradictsFrequency('monthly', weekly('x', 1, '2027-01-06')), true);
  assert.equal(scheduleContradictsFrequency('weekly', monthly('x')), true);
});

test('4. MONTH MATRIX uses the shared check: a mismatch is never a valid due month (a real visit still shows)', () => {
  const cells = deriveMonthCellStates(MISMATCH, 2027, '2026-12-16');
  assert.ok(cells.every((c) => c.kind === 'schedule_not_determinable'), 'no month claims it is due');
  assert.equal(cells[0].label, 'Schedule doesn’t match the job’s frequency');
  assert.equal(deriveMonthCellStates({ ...MISMATCH, visits: [visit('v', '2027-01-05')] }, 2027, '2026-12-16')[0].kind, 'booked');
  assert.equal(buildMonthlyPlan([MISMATCH], '2027-01', '2026-12-16')[0].kind, 'not_determinable', 'Monthly Plan agrees');
});

test('2. GROUPS KEPT: a suggestion built from the visits in view keeps every other stop in its current group', () => {
  const before: GroupingDraft = { groups: [
    { id: 'g1', name: 'North', colour: '#111111', areaId: null, source: 'manual', basis: null, stopIds: ['in-1', 'out-1'] },
    { id: 'g2', name: 'South', colour: '#222222', areaId: null, source: 'manual', basis: null, stopIds: ['out-2'] },
  ] };
  const suggestion: GroupingDraft = { groups: [{ id: 'n1', name: 'Group 1', colour: '#333333', areaId: null, source: 'suggested', basis: null, stopIds: ['in-1', 'in-2'] }] };
  const inView = new Set(['in-1', 'in-2']);
  const merged = withPreservedStops(suggestion, before, (s) => !inView.has(s));
  assert.deepEqual(merged.groups.map((g) => [g.id, g.stopIds]), [['n1', ['in-1', 'in-2']], ['g1', ['out-1']], ['g2', ['out-2']]]);
  assert.equal(merged.groups.find((g) => g.id === 'g1')?.name, 'North', 'the kept group keeps its name and colour');
});

test('2. SCOPE (code): Organise and the Plan board show the working set only; moving a visible stop never shifts a hidden one; approval stays whole-plan', () => {
  const org = readFileSync('src/components/routePlanning/OrganiseTab.tsx', 'utf8');
  assert.match(org, /const shown = useMemo\(\(\) => organiseVisits\(inScopeRows,/);
  assert.match(org, /const all = useMemo\(\(\) => organiseVisits\(rows,/, 'drafts still built from the whole plan');
  assert.match(org, /withPreservedStops\(suggestGroups\(\[\.\.\.scopedPoints\.values\(\)\], suggest, newId\), d, notRegrouped\)/);
  assert.match(org, /draft: withPreservedStops\(draft, current, notRegrouped\)/);
  const plan = readFileSync('src/components/routePlanning/PlanTab.tsx', 'utf8');
  assert.match(plan, /const visible = list\.filter\(inScope\);\n\s+const j = visible\.findIndex/);
  assert.match(plan, /move\(stop\.id, stop\.crewDayId, delta === -1 \? visible\[j\]\.id : list\[neighbour \+ 1\]\?\.id \?\? null\)/);
  assert.match(plan, /disabled=\{run\.isPending \|\| blocking\.length > 0 \|\| placedCount === 0\}/, 'Approve still blocked by ANY must-fix in the plan');
  const ws = readFileSync('src/components/routePlanning/MonthPlanningWorkspace.tsx', 'utf8');
  assert.match(ws, /const scopedRows = useMemo\(\(\) => \(scopeJobIds \? rows\.filter/);
  const page = readFileSync('src/pages/MonthlyPlanPage.tsx', 'utf8');
  assert.match(page, /const planningScope = useMemo\(\(\) => \(division !== 'Both' \|\| q \? new Set\(rows\.map\(\(j\) => j\.id\)\) : null\)/);
});

function Probe({ jobId, date }: { jobId: string; date: string }) {
  const { conflict, pending } = usePlanBookingConflict(jobId, date);
  return <div data-pending={String(pending)}>{conflict ? <PlanConflictNote conflict={conflict} /> : 'free'}</div>;
}
function probe(jobId: string, date: string, plan: { status: string } | null) {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  qc.setQueryData(routingKeys.plan('2027-01-01', '2027-01-31'), plan ? { id: 'p1', ...plan } : null);
  qc.setQueryData(routingKeys.stops('p1'), [{ id: 's1', jobId: 'j1', crewDayId: null, publishedVisitId: null }]);
  return renderToStaticMarkup(<QueryClientProvider client={qc}><MemoryRouter><Probe jobId={jobId} date={date} /></MemoryRouter></QueryClientProvider>).replace(/<!-- -->/g, '');
}

test('3. BOOKING CONFLICT: a job waiting in the month’s active plan cannot be booked by hand - explained, with a link to the plan', () => {
  const blocked = probe('j1', '2027-01-20', { status: 'draft' });
  assert.match(blocked, /data-testid="plan-booking-conflict"/);
  assert.match(blocked, /This job already has a visit in the January 2027 route plan \(draft\)\. It is booked when\s+that plan is published/);
  assert.match(blocked, /href="\/monthly-plan\?month=2027-01&amp;plan=schedule"[^>]*>Open the plan</);
  assert.match(probe('j1', '2027-01-20', { status: 'approved' }), /route plan \(approved\)/);
  assert.match(probe('j2', '2027-01-20', { status: 'draft' }), />free</, 'a job not in the plan books as before');
  assert.match(probe('j1', '2027-01-20', { status: 'published' }), />free</, 'a published plan is not active');
  assert.match(probe('j1', '2027-01-20', null), />free</);
  for (const f of ['src/components/jobs/JobInspectorDrawer.tsx', 'src/components/calendar/ScheduleDayDrawer.tsx']) {
    const code = readFileSync(f, 'utf8');
    assert.match(code, /usePlanBookingConflict\(/, f);
    assert.match(code, /\{planConflict\.conflict && <PlanConflictNote conflict=\{planConflict\.conflict\} \/>\}/, f);
    assert.match(code, /planConflict\.conflict != null \|\| planConflict\.pending\}/, `${f}: the button is disabled while it clashes or is being checked`);
  }
  assert.deepEqual(writes, []);
});

test('3. SCHEDULE DRAG-TO-BOOK: the same check runs before the visit is created (refused with the reason); not set up = allowed', async () => {
  const page = readFileSync('src/pages/ThisWeekPage.tsx', 'utf8');
  assert.match(page, /await assertNoPlanBookingConflict\(jobId, date\);\n\s+return createVisit\(jobId, technicianId, date\);/);
  // The live check against a fake server: the job is in the May draft plan.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    const url = typeof input === 'string' ? input : input.url;
    const body = url.includes('/route_plans') ? [{ id: 'p1', period_from: '2027-05-01', period_to: '2027-05-31', status: 'draft', revision: 1, created_at: '2026-12-16' }]
      : url.includes('/route_plan_stops') ? [{ id: 's1', plan_id: 'p1', job_id: 'j1', occurrence_key: '2027-05-10', window_from: '2027-05-10', window_to: '2027-05-10', match_from: '2027-05-01', match_to: '2027-05-31', crew_day_id: null, sequence: null, published_visit_id: null, locked: false }]
        : [];
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try {
    const { assertNoPlanBookingConflict } = await import('../src/components/routePlanning/usePlanBookingConflict');
    await assert.rejects(assertNoPlanBookingConflict('j1', '2027-05-20'), /already has a visit in the May 2027 route plan \(draft\)/);
    await assertNoPlanBookingConflict('j2', '2027-05-20'); // not in the plan: allowed
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('JOBS vs VISITS: Monthly Plan says how many visits its jobs to book mean (a weekly job is one job with several visits)', async () => {
  const { visitsToBook } = await import('../src/lib/monthlyPlan');
  const entries = buildMonthlyPlan([WEEKLY, FORTNIGHTLY, job('m1', { frequency: 'Monthly', frequencyRaw: 'Monthly', frequencyType: 'monthly', schedule: monthly('m1') })], '2027-01', '2026-12-16');
  assert.equal(entries.filter((e) => e.kind === 'due_no_date').length, 3, '3 jobs to book');
  assert.equal(visitsToBook(entries), 4 + 2 + 1, '7 visits: 4 weekly + 2 fortnightly + 1 monthly');
  const page = readFileSync('src/pages/MonthlyPlanPage.tsx', 'utf8');
  assert.match(page, /\{toBookJobs\} job\{toBookJobs === 1 \? '' : 's'\} to book\{visitsNote\}/);
  assert.match(page, /note=\{toBookVisits !== toBookJobs \? `jobs this month · \$\{toBookVisits\} visits` : 'jobs this month'\}/);
  assert.match(readFileSync('src/components/routePlanning/MonthPlanningWorkspace.tsx', 'utf8'), /\(\{counts\.jobsToPlan\} job\{counts\.jobsToPlan === 1 \? '' : 's'\}\)/);
});

test('OPTIMISE + FILTER: the dialog says plainly that optimising covers the whole plan, hidden visits included (scope itself unchanged)', () => {
  const panel = readFileSync('src/components/routePlanning/OptimisePanel.tsx', 'utf8');
  assert.match(panel, /\{hiddenByFilter > 0 && \(/);
  assert.match(panel, /The Division\/search filter does not limit optimising\./);
  const plan = readFileSync('src/components/routePlanning/PlanTab.tsx', 'utf8');
  assert.match(plan, /hiddenByFilter=\{outOfView\}/);
  assert.match(plan, /Optimise…\{outOfView > 0 \? ' \(whole plan\)' : ''\}/);
  // The request the optimiser gets is built exactly as before - from the whole plan, never the filtered view.
  assert.doesNotMatch(panel, /scopeJobIds|inScope/);
});
