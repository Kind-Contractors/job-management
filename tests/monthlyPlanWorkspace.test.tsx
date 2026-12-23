// Route planning simplified (Dec 2026): Monthly Plan is the planning workspace. The separate Route planning page and its five
// tabs (Occurrences, Organise, Crews, Plan, Setup) are gone; a planning panel opens ABOVE the month's job list with two steps -
// 1 Organise with AI, 2 Schedule, optimise & publish - a readiness line, one progress line, and the settings behind a button.
// While it is open the month's job list (filters and rows) is hidden - the panel's readiness list covers the same jobs - and
// Close planning brings it back. The existing parts are reused unchanged; these tests pin the arrangement, the URL (old links
// still land correctly), and that nothing is written by opening it. Real components, server-rendered from a seeded cache.
import 'fake-indexeddb/auto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

import MonthlyPlanPage, { planningStepFromParams } from '../src/pages/MonthlyPlanPage';
import { AuthContext } from '../src/auth/AuthProvider';
import { routingKeys } from '../src/components/routePlanning/routingQueries';
import { monthRange } from '../src/components/routePlanning/MonthPlanningWorkspace';
import { planningProgress } from '../src/lib/planningProgress';
import type { JobRow, Schedule } from '../src/domain/types';

Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });
const writes: string[] = [];
globalThis.fetch = (async (input: any, init?: any) => {
  const method = (init?.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') writes.push(`${method} ${typeof input === 'string' ? input : input.url}`);
  return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

const auth: any = { status: 'authorized', role: 'manager', session: { user: { email: 'luke@test.invalid' } }, signOut: async () => {}, recheck: () => {} };
const schedule: Schedule = {
  jobId: 'j1', scheduleType: 'fixed_date', intervalUnit: 'month', intervalCount: 1, weekday: null, weekOrdinal: null, dayOfMonth: 10,
  rollForwardOnWeekend: false, dueMonth: null, anchorDate: null, notes: null,
} as Schedule;
const JOB = {
  id: 'j1', buildingId: 'b1', buildingName: 'ZZ Flair House', clientId: 'c1', clientName: 'ZZ Client', clientInvoiceAddress: '1 Test Way',
  jobSummary: 'Communal cleaning', division: 'General', lifecycleStatus: 'active', frequency: 'Monthly', frequencyRaw: 'Monthly', frequencyType: 'monthly',
  pricePerVisit: 100, yearlyValue: 1200, monthlyValue: 100, postcode: 'CM15 9LB', technician: 'Unassigned', defaultTechnicianId: null,
  schedulePattern: '10th', schedule, visits: [], serviceEndsOn: null, status: 'unscheduled',
} as unknown as JobRow;

function render(search: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  const { from, to } = monthRange('2027-05');
  qc.setQueryData(['jobRows'], [JOB]);
  qc.setQueryData(['technicians'], []);
  qc.setQueryData(['buildingRows'], []);
  qc.setQueryData(routingKeys.settings, null);
  qc.setQueryData(routingKeys.profiles, new Map());
  qc.setQueryData(routingKeys.buildingRouting, new Map());
  qc.setQueryData(routingKeys.plan(from, to), null);
  qc.setQueryData(routingKeys.crewDays(from, to), []);
  for (const k of [routingKeys.vans, routingKeys.capabilities, routingKeys.technicianCapabilities, routingKeys.zones, routingKeys.areas]) qc.setQueryData(k, []);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <AuthContext.Provider value={auth}>
        <MemoryRouter initialEntries={[`/monthly-plan?month=2027-05${search}`]}>
          <MonthlyPlanPage />
        </MemoryRouter>
      </AuthContext.Provider>
    </QueryClientProvider>,
  ).replace(/<!-- -->/g, '');
}

test('MONTHLY PLAN (no planning open): the month and its job list as before, with one "Plan this month" button - no panel, no separate page', () => {
  const h = render('');
  assert.match(h, /data-testid="plan-this-month"[^>]*>Plan this month</);
  assert.doesNotMatch(h, /data-testid="planning-workspace"/);
  assert.match(h, /data-testid="monthly-plan"/, 'the job list');
  assert.match(h, /ZZ Flair House/);
  assert.doesNotMatch(h, />Route planning</, 'the old separate-page button is gone');
});

test('PLANNING OPEN (step 1): the panel replaces the job list and its filters (Close planning brings them back); two steps, progress, readiness, settings', () => {
  const h = render('&plan=organise');
  assert.match(h, /data-testid="planning-workspace"/);
  assert.doesNotMatch(h, /data-testid="monthly-plan"/, 'no job list under the panel');
  assert.doesNotMatch(h, /This month \(\d+\)|To book \(\d+\)|Needs a schedule \(\d+\)/, 'no filter chips');
  assert.doesNotMatch(h, /data-testid="needs-schedule-banner"/);
  assert.match(h, /data-testid="monthly-plan-summary"/, 'the month header and tiles stay');
  assert.match(h, /Plan May 2027/);
  assert.doesNotMatch(h, /data-testid="plan-this-month"/, 'the open button is replaced by Close planning');
  assert.match(h, /data-testid="planning-close"/);
  assert.match(h, /data-testid="planning-settings-open"[^>]*>Planning settings</);
  // Progress: the five facts of the month's planning, derived - not five places to go.
  const progress = h.slice(h.indexOf('data-testid="planning-progress"'), h.indexOf('</ol>'));
  for (const s of ['organise', 'crews', 'placed', 'approved', 'published']) assert.match(progress, new RegExp(`data-step="${s}"`), s);
  assert.match(progress, /data-state="current" data-step="organise"/, 'nothing started yet: organising is the next thing');
  // Two steps, not five tabs; the old tablist is gone.
  assert.match(h, /data-testid="planning-step-organise"[^>]*aria-current="step"|aria-current="step"[^>]*data-testid="planning-step-organise"/);
  assert.match(h, /Organise with AI/);
  assert.match(h, /Schedule, optimise &amp; publish/);
  assert.doesNotMatch(h, /role="tablist" aria-label="Route planning"/);
  for (const old of ['>Occurrences<', '>Setup<']) assert.doesNotMatch(h, new RegExp(old), old);
  // Step 1 is the existing Organise part (groups, map, assistant), unchanged.
  assert.match(h, /data-testid="planning-organise"/);
  assert.match(h, /data-testid="planning-next"[^>]*>Next: schedule, optimise &amp; publish/);
  // Readiness instead of the Occurrences tab: counts, with the full list on demand.
  assert.match(h, /data-testid="planning-readiness"/);
  assert.match(h, /data-testid="planning-readiness-toggle"[^>]*>Check readiness</);
  assert.match(h, /Planning only - nothing here books a visit or is shown to technicians until the plan is approved and published/);
  assert.deepEqual(writes, [], 'opening the panel writes nothing');
});

test('STEP 2: crews (open while none) above the existing plan board, which still starts, places, optimises, approves and publishes', () => {
  const h = render('&plan=schedule');
  assert.match(h, /data-testid="planning-schedule"/);
  assert.match(h, /<details[^>]*open=""[^>]*data-testid="planning-crews"/, 'no crews yet, so the crews section is open');
  assert.match(h, /nobody is out yet this month/);
  assert.match(h, /data-testid="route-plan"/, 'the existing plan board');
  assert.match(h, /Start the plan for May 2027/);
  assert.doesNotMatch(h, /data-testid="monthly-plan"/, 'no job list under the panel');
  assert.deepEqual(writes, []);
});

test('OLD LINKS still land in the right place: ?view=routes&rtab=… opens the panel at the matching step (Setup opens the settings)', () => {
  const p = (q: string) => planningStepFromParams(new URLSearchParams(q));
  assert.equal(p(''), null);
  assert.equal(p('month=2027-05'), null);
  assert.deepEqual(p('plan=organise'), { step: 'organise', settings: false });
  assert.deepEqual(p('plan=schedule'), { step: 'schedule', settings: false });
  assert.equal(p('plan=anything-else'), null);
  assert.deepEqual(p('view=routes'), { step: 'organise', settings: false }, 'old Occurrences tab -> step 1 (readiness is in the panel)');
  assert.deepEqual(p('view=routes&rtab=organise'), { step: 'organise', settings: false });
  assert.deepEqual(p('view=routes&rtab=crews'), { step: 'schedule', settings: false });
  assert.deepEqual(p('view=routes&rtab=plan'), { step: 'schedule', settings: false });
  assert.deepEqual(p('view=routes&rtab=setup'), { step: 'organise', settings: true });
  const h = render('&view=routes&rtab=setup');
  assert.match(h, /data-testid="planning-settings"/);
  assert.match(h, /role="dialog" aria-modal="true" aria-label="Planning settings"/);
  assert.match(render('&view=routes&rtab=plan'), /data-testid="planning-schedule"/);
});

test('PROGRESS is derived only: organise -> crews -> placed -> approved -> published; organising never holds the later steps back', () => {
  const states = (input: Parameters<typeof planningProgress>[0]) => planningProgress(input).map((s) => `${s.key}:${s.state}`);
  assert.deepEqual(states({ plan: null, stops: [], crewDayCount: 0, groupCount: 0 }), ['organise:current', 'crews:todo', 'placed:todo', 'approved:todo', 'published:todo']);
  const stop = (over: Partial<{ crewDayId: string | null; publishedVisitId: string | null; groupId: string | null }>) => ({ crewDayId: null, publishedVisitId: null, groupId: null, ...over });
  // Grouped, crews set, half placed.
  assert.deepEqual(
    states({ plan: { status: 'draft' }, stops: [stop({ groupId: 'g', crewDayId: 'c' }), stop({ groupId: 'g' })], crewDayCount: 3, groupCount: 1 }),
    ['organise:done', 'crews:done', 'placed:current', 'approved:todo', 'published:todo'],
  );
  // No groups but everything placed: organising counts as done (it is optional).
  assert.deepEqual(
    states({ plan: { status: 'draft' }, stops: [stop({ crewDayId: 'c' })], crewDayCount: 1, groupCount: 0 }),
    ['organise:done', 'crews:done', 'placed:done', 'approved:current', 'published:todo'],
  );
  assert.deepEqual(
    states({ plan: { status: 'published' }, stops: [stop({ crewDayId: 'c', publishedVisitId: 'v' })], crewDayCount: 1, groupCount: 0 }).slice(3),
    ['approved:done', 'published:done'],
  );
  assert.equal(planningProgress({ plan: { status: 'draft' }, stops: [stop({ crewDayId: 'c' }), stop({})], crewDayCount: 1, groupCount: 0 })[2].detail, '1 of 2');
});

test('ONE IMPLEMENTATION: the workspace reuses the existing parts (no copies of planning logic); the separate page is gone', () => {
  assert.equal(existsSync('src/components/routePlanning/RoutePlanningView.tsx'), false, 'the five-tab page is removed');
  const ws = readFileSync('src/components/routePlanning/MonthPlanningWorkspace.tsx', 'utf8');
  for (const part of ['<OrganiseTab', '<CrewsTab', '<PlanTab', '<SetupTab', '<OccurrencesTab', '<RoutingProfileEditor']) assert.ok(ws.includes(part), part);
  for (const write of ['placeRouteStops', 'approveRoutePlan', 'publishRoutePlan', 'applyOptimisation', 'saveRouteGroups', 'createRoutePlan', 'supabase']) {
    assert.ok(!ws.includes(write), `the workspace itself writes nothing (${write} stays in its own part)`);
  }
  const page = readFileSync('src/pages/MonthlyPlanPage.tsx', 'utf8');
  assert.doesNotMatch(page, /RoutePlanningView/);
  assert.match(page, /<MonthPlanningWorkspace[\s\S]*?key=\{monthPrefix\}/, 'a different month starts the panel fresh');
  assert.match(page, /\{planning && \(\s*<MonthPlanningWorkspace/);
});

// ---- Book vs "In planning" (a job waiting in the month's active plan is booked by publishing it, not by hand) ----------------
import MonthlyPlanRow from '../src/components/monthlyPlan/MonthlyPlanRow';
import { jobsInActivePlan } from '../src/lib/planningMembership';
import type { MonthlyPlanEntry } from '../src/lib/monthlyPlan';

const st = (jobId: string, crewDayId: string | null, publishedVisitId: string | null = null) => ({ jobId, crewDayId, publishedVisitId });
const crews = [{ id: 'c10', workDate: '2027-05-10' }, { id: 'c12', workDate: '2027-05-12' }];

test('IN PLANNING (rule): unpublished stops of a DRAFT or APPROVED plan; earliest placed day; published/cancelled plans and published stops do not count', () => {
  const m = jobsInActivePlan({ status: 'draft' }, [st('j1', 'c12'), st('j1', 'c10'), st('j2', null), st('j3', 'c10', 'v9')], crews);
  assert.deepEqual([...m.entries()], [['j1', { planStatus: 'draft', placedOn: '2027-05-10' }], ['j2', { planStatus: 'draft', placedOn: null }]]);
  assert.equal(jobsInActivePlan({ status: 'approved' }, [st('j1', null)], crews).get('j1')?.planStatus, 'approved');
  assert.equal(jobsInActivePlan({ status: 'published' }, [st('j1', null)], crews).size, 0, 'leftovers of a published plan are booked by hand');
  assert.equal(jobsInActivePlan({ status: 'cancelled' }, [st('j1', 'c10')], crews).size, 0);
  assert.equal(jobsInActivePlan(null, [], crews).size, 0);
});

const rowHtml = (props: Partial<Parameters<typeof MonthlyPlanRow>[0]>, kind: MonthlyPlanEntry['kind'] = 'due_no_date') => {
  const entry = { job: JOB, kind, suggestedDate: '2027-05-10', visitsInMonth: [], needsSchedule: false, carriedFrom: null } as unknown as MonthlyPlanEntry;
  const qc = new QueryClient();
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <MonthlyPlanRow entry={entry} technicians={[]} onOpenJob={() => {}} onSetSchedule={() => {}} {...props} />
      </MemoryRouter>
    </QueryClientProvider>,
  ).replace(/<!-- -->/g, '');
};

test('ROW: a job in the plan shows "In planning", where it stands and "Open plan" - no date, technician or Book', () => {
  const placed = rowHtml({ inPlanning: { planStatus: 'draft', placedOn: '2027-05-10' }, onOpenPlanning: () => {} });
  assert.match(placed, />In planning</);
  assert.doesNotMatch(placed, />To book</);
  assert.match(placed, /data-testid="in-planning"[^>]*>In the draft route plan - placed on Mon 10 May\. Booked when the plan is published\./);
  assert.match(placed, /data-testid="open-planning"[^>]*>Open plan</);
  assert.doesNotMatch(placed, />Book</);
  assert.doesNotMatch(placed, /type="date"/);
  assert.match(rowHtml({ inPlanning: { planStatus: 'approved', placedOn: null }, onOpenPlanning: () => {} }), /In the approved route plan - not placed on a day yet/);
  // An overdue job in the plan keeps its overdue note but still is not bookable here.
  const overdue = rowHtml({ inPlanning: { planStatus: 'draft', placedOn: null } }, 'carried_over');
  assert.match(overdue, />In planning</);
  assert.doesNotMatch(overdue, />Book</);
});

test('ROW: not in the plan books exactly as before; while the plan is still loading, Book waits', () => {
  const free = rowHtml({});
  assert.match(free, />To book</);
  assert.match(free, /<button[^>]*>Book<\/button>/);
  assert.doesNotMatch(free, /disabled=""[^>]*>Book</);
  assert.match(rowHtml({ planningPending: true }), /<button[^>]*disabled=""[^>]*title="Checking whether this job is in the month’s route plan…"[^>]*>Book</);
  // Booked rows are unaffected by planning.
  assert.doesNotMatch(rowHtml({ inPlanning: { planStatus: 'draft', placedOn: null } }, 'booked'), /In planning/);
});

function renderWithPlan(status: 'draft' | 'published', withStop = true) {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  const { from, to } = monthRange('2027-05');
  qc.setQueryData(['jobRows'], [JOB]);
  qc.setQueryData(['technicians'], []);
  qc.setQueryData(routingKeys.profiles, new Map());
  qc.setQueryData(routingKeys.buildingRouting, new Map());
  qc.setQueryData(routingKeys.plan(from, to), { id: 'p1', status, revision: 2 });
  qc.setQueryData(routingKeys.stops('p1'), withStop ? [{ id: 's1', jobId: 'j1', crewDayId: 'c10', publishedVisitId: status === 'published' ? 'v1' : null }] : []);
  qc.setQueryData(routingKeys.crewDays(from, to), crews);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <AuthContext.Provider value={auth}>
        <MemoryRouter initialEntries={['/monthly-plan?month=2027-05']}>
          <MonthlyPlanPage />
        </MemoryRouter>
      </AuthContext.Provider>
    </QueryClientProvider>,
  ).replace(/<!-- -->/g, '');
}

test('PAGE: with a draft plan holding the job, its row is "In planning" (and counted); a published plan or a job not in it books as before', () => {
  const draft = renderWithPlan('draft');
  assert.match(draft, /1 job to book · 0 booked · 1 of them in planning/);
  assert.match(draft, /data-testid="in-planning"[^>]*>In the draft route plan - placed on Mon 10 May/);
  assert.doesNotMatch(draft, /<button[^>]*>Book<\/button>/);
  const published = renderWithPlan('published');
  assert.doesNotMatch(published, /In planning|in planning/);
  assert.match(published, /<button[^>]*>Book<\/button>/);
  const notInIt = renderWithPlan('draft', false);
  assert.doesNotMatch(notInIt, /In planning/);
  assert.match(notInIt, /<button[^>]*>Book<\/button>/, 'a newly due job not yet in the draft stays bookable - or can be added to the plan');
  assert.deepEqual(writes, []);
});

test('SAFEGUARDS UNCHANGED: the plan board still adds newly due visits; approval and publishing still refuse a visit booked elsewhere', () => {
  const board = readFileSync('src/components/routePlanning/PlanTab.tsx', 'utf8');
  assert.match(board, /const notYetInPlan = neededOccurrences\.filter\(\(o\) => !inPlan\.has/);
  assert.match(board, /Add \{notYetInPlan\.length\} new due visit/);
  assert.match(readFileSync('src/lib/routePlanValidation.ts', 'utf8'), /already_booked/);
  const sql = readFileSync('supabase/migrations/20261204100000_route_plans.sql', 'utf8');
  assert.match(sql, /already_booked/);
  assert.match(sql, /Cannot publish: /);
  // Only the Monthly Plan list changed: the row's own booking still goes through createVisit with its clash check.
  const row = readFileSync('src/components/monthlyPlan/MonthlyPlanRow.tsx', 'utf8');
  assert.match(row, /const canBook = bookable && !planned;/);
  assert.match(row, /return createVisit\(job\.id, primaryId, date, additionalIds\);/);
});
