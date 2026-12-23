// The month's planning workload (Dec 2026): one shared set (src/lib/monthPlanningSet.ts) behind the readiness line, Organise and
// the Plan board, so every planning step counts the SAME visits - the selected month's real occurrences. Jobs with no trusted
// occurrence (recurring with no schedule, schedule/frequency mismatch, month not workable) are kept apart as "Needs attention";
// booked visits are counted, not organised; a visit whose building has no location stays in the workload as "Needs a location";
// overdue months are shown for review, never added to the plan. Monthly Plan and the planner share the mismatch rule.
import 'fake-indexeddb/auto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

import { monthPlanningSet, neededOccurrencesOf, hasUsableLocation } from '../src/lib/monthPlanningSet';
import { buildRoutePlanningRows } from '../src/lib/routePlanningRows';
import { scheduleContradictsFrequency } from '../src/lib/occurrences';
import { buildMonthlyPlan } from '../src/lib/monthlyPlan';
import MonthPlanningWorkspace, { monthRange } from '../src/components/routePlanning/MonthPlanningWorkspace';
import MonthlyPlanRow from '../src/components/monthlyPlan/MonthlyPlanRow';
import { AuthContext } from '../src/auth/AuthProvider';
import { routingKeys } from '../src/components/routePlanning/routingQueries';
import type { BuildingRouting, JobRoutingProfile } from '../src/domain/routing';
import type { JobRow, JobVisitSummary, Schedule } from '../src/domain/types';

Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });
const writes: string[] = [];
globalThis.fetch = (async (input: any, init?: any) => {
  const method = (init?.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') writes.push(`${method} ${typeof input === 'string' ? input : input.url}`);
  return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

// ---- a fictional January 2027 ----------------------------------------------------------------------------------------------
const monthly = (jobId: string, dayOfMonth = 10): Schedule => ({
  jobId, scheduleType: 'fixed_date', intervalUnit: 'month', intervalCount: 1, weekday: null, weekOrdinal: null, dayOfMonth,
  rollForwardOnWeekend: false, dueMonth: null, anchorDate: null, notes: null,
} as Schedule);
const visit = (id: string, date: string): JobVisitSummary => ({ id, scheduledDate: date, status: 'booked', technicianName: null, additionalTechnicians: [], reportReviewStatus: null } as unknown as JobVisitSummary);
const job = (id: string, building: string, over: Partial<JobRow>): JobRow => ({
  id, buildingId: `b-${id}`, buildingName: building, clientId: 'c1', clientName: 'ZZ Client', clientInvoiceAddress: '1 ZZ Way', jobSummary: 'Communal clean',
  jobSummaryText: 'Communal clean', jobNotes: null, division: 'General', lifecycleStatus: 'active', frequency: 'Monthly', frequencyRaw: 'Monthly',
  frequencyType: 'monthly', pricePerVisit: 100, yearlyValue: 1200, monthlyValue: 100, postcode: 'CM15 9LB', technician: 'Unassigned', defaultTechnicianId: null,
  schedulePattern: '10th', schedule: monthly(id), visits: [], serviceEndsOn: null, status: 'unscheduled', ...over,
} as unknown as JobRow);

const JOBS: JobRow[] = [
  job('due', 'ZZ Due House', {}), // due 10 Jan, located
  job('noloc', 'ZZ No Location House', {}), // due 10 Jan, building has no coordinates
  job('booked', 'ZZ Booked House', { visits: [visit('v-b', '2027-01-12')] }), // due and booked
  job('nosched', 'ZZ No Schedule House', { schedule: null, schedulePattern: 'Monthly' }), // recurring, no schedule
  job('mismatch', 'ZZ Mismatch House', { frequency: 'Weekly', frequencyRaw: 'Weekly', frequencyType: 'weekly', schedulePattern: '1st', schedule: monthly('mismatch', 1) }),
  job('nofreq', 'ZZ No Frequency House', { schedule: null, frequencyType: null as any, frequencyRaw: '—', schedulePattern: '—' }), // ignored
  // Booked in October, nothing in November or December: overdue from November when planning January (today 16 Dec 2026).
  job('overdue', 'ZZ Overdue House', { visits: [visit('v-o', '2026-10-10')] }),
];
const located = (id: string): BuildingRouting => ({ buildingId: `b-${id}`, lat: 51.63, lng: 0.29, geocodeSource: 'manual', vehicleHeightLimitM: null, accessFrom: null, accessTo: null, fieldSources: {}, notes: null });
const ROUTING = new Map(['due', 'booked', 'nosched', 'mismatch', 'overdue'].map((id) => [`b-${id}`, located(id)]));
const approved = (jobId: string): JobRoutingProfile => ({
  jobId, duration1pMin: 60, duration2pMin: null, minCrew: 1, windowFrom: null, windowTo: null, flexDaysBefore: null, flexDaysAfter: null, preferredTechnicianId: null,
  preferenceStrength: null, planningValue: null, fieldSources: {}, notes: null, status: 'approved', approvedAt: '2026-12-01', approvedBy: 'x', requiredCapabilityIds: [],
});
const PROFILES = new Map(['due', 'noloc', 'overdue'].map((id) => [id, approved(id)]));
const RANGE = monthRange('2027-01');
const rows = () => buildRoutePlanningRows(JOBS, new Map(), PROFILES, ROUTING, null, RANGE);

test('SHARED SET: only the month’s real occurrences are the workload; booked counted; no-schedule / mismatch apart; no-frequency ignored', () => {
  const set = monthPlanningSet(rows());
  assert.deepEqual(set.toPlan.map((r) => r.job.id).sort(), ['due', 'noloc', 'overdue'], 'due 10 Jan (the overdue job is also due this month)');
  assert.deepEqual(set.booked.map((r) => r.job.id), ['booked']);
  assert.deepEqual(set.attention.map((a) => [a.row.job.id, a.reason]).sort(), [['mismatch', 'schedule_mismatch'], ['nosched', 'no_schedule']]);
  assert.ok(!set.attention.some((a) => a.row.job.id === 'nofreq'), 'no frequency and no schedule: ignored, as Monthly Plan does');
  assert.deepEqual(set.counts, { visitsToPlan: 3, jobsToPlan: 3, ready: 2, needDetails: 0, needLocation: 1, bookedVisits: 1, attention: 2 });
});

test('MISSING LOCATION: a due visit whose building has no coordinates stays in the month’s visits and is flagged, not dropped', () => {
  const set = monthPlanningSet(rows());
  const noloc = set.toPlan.find((r) => r.job.id === 'noloc')!;
  assert.equal(hasUsableLocation(noloc), false);
  assert.equal(set.counts.needLocation, 1);
  assert.ok(neededOccurrencesOf(set).some((o) => o.jobId === 'noloc'), 'it goes into the plan like any due visit');
  assert.equal(hasUsableLocation({ ...noloc, buildingRouting: { ...located('x'), lat: 10, lng: 10 } }), false, 'coordinates outside the UK are not usable either');
});

test('BOOKED: a booked occurrence is counted and never planned again', () => {
  const set = monthPlanningSet(rows());
  assert.equal(set.counts.bookedVisits, 1);
  assert.ok(!neededOccurrencesOf(set).some((o) => o.jobId === 'booked'));
});

test('ONE PLAN RULE: Start the plan / Add new due visits, Organise and readiness all take the month’s occurrences from the shared set', () => {
  assert.deepEqual(neededOccurrencesOf(monthPlanningSet(rows())).map((o) => o.jobId).sort(), ['due', 'noloc', 'overdue']);
  for (const f of ['src/components/routePlanning/PlanTab.tsx', 'src/components/routePlanning/OrganiseTab.tsx']) {
    assert.match(readFileSync(f, 'utf8'), /neededOccurrencesOf\(monthPlanningSet\((rows|inScopeRows)\)\)/, f);
  }
  assert.match(readFileSync('src/components/routePlanning/MonthPlanningWorkspace.tsx', 'utf8'), /const set = useMemo\(\(\) => monthPlanningSet\(scopedRows\), \[scopedRows\]\);/);
});

test('MISMATCH (shared rule): priced weekly + scheduled monthly is flagged by BOTH Monthly Plan and the planner - never an ordinary bookable visit', () => {
  const m = JOBS.find((j) => j.id === 'mismatch')!;
  assert.equal(scheduleContradictsFrequency('weekly', m.schedule), true);
  assert.equal(scheduleContradictsFrequency('monthly', m.schedule), false);
  assert.equal(scheduleContradictsFrequency(null, m.schedule), false);
  assert.equal(scheduleContradictsFrequency('weekly', null), false);
  assert.equal(rows().find((r) => r.job.id === 'mismatch')?.problem, 'schedule_mismatch', 'planner');
  const entry = buildMonthlyPlan([m], '2027-01', '2026-12-16')[0];
  assert.equal(entry.kind, 'not_determinable', 'Monthly Plan: Can’t tell, not To book');
  assert.equal(entry.scheduleMismatch, true);
  assert.equal(entry.dueFromMonth, null, 'no invented overdue months from a schedule that cannot be trusted');
  const html = renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}><MemoryRouter>
      <MonthlyPlanRow entry={entry} technicians={[]} onOpenJob={() => {}} onSetSchedule={() => {}} />
    </MemoryRouter></QueryClientProvider>,
  ).replace(/<!-- -->/g, '');
  assert.match(html, /data-testid="schedule-mismatch"/);
  assert.match(html, /The schedule \(1st\) doesn’t match how often the job is priced \(Weekly\), so it can’t tell when it is due\. Fix one before booking\./);
  assert.match(html, />Fix the schedule</);
  assert.doesNotMatch(html, />Book</);
  // A real visit already in the month is still shown as booked.
  assert.equal(buildMonthlyPlan([{ ...m, visits: [visit('v1', '2027-01-05')] }], '2027-01', '2026-12-16')[0].kind, 'booked');
});

test('OVERDUE: an earlier unbooked month is reviewed apart (Monthly Plan’s rule) and never added to the plan by itself', () => {
  const entry = buildMonthlyPlan([JOBS.find((j) => j.id === 'overdue')!], '2027-01', '2026-12-16')[0];
  assert.equal(entry.dueFromMonth, '2026-11');
  const keys = neededOccurrencesOf(monthPlanningSet(rows())).filter((o) => o.jobId === 'overdue').map((o) => o.occurrenceKey);
  assert.deepEqual(keys, ['2027-01-10'], 'only January’s own occurrence - nothing for November');
});

function renderWorkspace() {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  qc.setQueryData(['jobRows'], JOBS);
  qc.setQueryData(['buildingRows'], []);
  qc.setQueryData(['technicians'], []);
  qc.setQueryData(routingKeys.settings, null);
  qc.setQueryData(routingKeys.profiles, PROFILES);
  qc.setQueryData(routingKeys.buildingRouting, ROUTING);
  qc.setQueryData(routingKeys.plan(RANGE.from, RANGE.to), null);
  qc.setQueryData(routingKeys.crewDays(RANGE.from, RANGE.to), []);
  for (const k of [routingKeys.vans, routingKeys.capabilities, routingKeys.technicianCapabilities, routingKeys.zones, routingKeys.areas]) qc.setQueryData(k, []);
  const auth: any = { status: 'authorized', role: 'manager', session: { user: { email: 'luke@test.invalid' } }, signOut: async () => {}, recheck: () => {} };
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}><AuthContext.Provider value={auth}><MemoryRouter>
      <MonthPlanningWorkspace monthPrefix="2027-01" monthLabel="January 2027" step="organise" onStepChange={() => {}} onClose={() => {}} onOpenJob={() => {}} todayISO="2026-12-16" />
    </MemoryRouter></AuthContext.Provider></QueryClientProvider>,
  ).replace(/<!-- -->/g, '');
}

test('WORKSPACE: readiness counts the month only; Needs attention and Overdue are separate, collapsed and outside the counts', () => {
  const h = renderWorkspace();
  const ready = h.slice(h.indexOf('data-testid="planning-readiness"'), h.indexOf('data-testid="planning-readiness-toggle"'));
  assert.match(ready, /<strong[^>]*>3<\/strong> visits to plan/);
  assert.match(ready, /2 jobs ready/);
  assert.match(ready, /data-testid="readiness-need-location"[^>]*>1 needs a location/);
  assert.match(ready, /data-testid="readiness-booked"[^>]*>1 already booked/);
  assert.doesNotMatch(ready, /need routing details or a schedule/, 'the old mixed count is gone');
  // Needs attention: collapsed (no open attribute), the two jobs with their reasons, not counted.
  assert.match(h, /<details class="[^"]*" data-testid="planning-attention"><summary[^>]*>Needs attention \(2\) - not counted in January 2027’s visits|<details class="[^"]*" data-testid="planning-attention"><summary[^>]*>Needs attention \(2\) - not counted in January 2027&#x27;s visits/);
  assert.match(h, /data-reason="no_schedule"[\s\S]*?ZZ No Schedule House[\s\S]*?Recurring, but no schedule - it never comes due/);
  assert.match(h, /data-reason="schedule_mismatch"[\s\S]*?ZZ Mismatch House[\s\S]*?Schedule doesn’t match the job’s frequency/);
  assert.doesNotMatch(h, /ZZ No Frequency House/);
  // Overdue: separate, review only.
  assert.match(h, /data-testid="planning-overdue"><summary[^>]*>Overdue from earlier months \(1\) - review, not added to the plan/);
  assert.match(h, /data-testid="overdue-item"[\s\S]*?ZZ Overdue House[\s\S]*?Overdue from November — never booked[\s\S]*?also due in January 2027 \(in the visits to plan\)/);
  assert.deepEqual(writes, []);
});
