// Two display fixes in the Monthly Plan planning panel, found in the hosted DEV end-to-end test (Dec 2026):
//   1. The Crews section snapped shut as soon as the first lead was chosen (its open state was "no crews yet", and choosing a
//      lead creates a crew-day), so the manager had to reopen it to choose the second person.
//   2. After publishing, every booked visit card on the board was numbered "0." (the number came from the list of visits still
//      to place, which leaves booked ones out).
// Display only: the visits' saved order, placing, re-ordering and publishing are unchanged (pinned below).
import 'fake-indexeddb/auto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

import MonthlyPlanPage from '../src/pages/MonthlyPlanPage';
import { AuthContext } from '../src/auth/AuthProvider';
import { routingKeys } from '../src/components/routePlanning/routingQueries';
import { monthRange } from '../src/components/routePlanning/MonthPlanningWorkspace';
import { crewsSectionState, stopNumberOnCrew } from '../src/lib/planBoardDisplay';
import type { JobRow, Schedule } from '../src/domain/types';

Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });
const writes: string[] = [];
globalThis.fetch = (async (input: any, init?: any) => {
  const method = (init?.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') writes.push(`${method} ${typeof input === 'string' ? input : input.url}`);
  return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

// ---- 1. Crews section ---------------------------------------------------------------------------------------------------

test('CREWS SECTION: opens once loaded with nobody out, and STAYS open when the first lead creates a crew-day', () => {
  const start = { open: false, decided: false };
  assert.deepEqual(crewsSectionState(start, false, 0), start, 'still loading: nothing decided (no flash open/closed)');
  const opened = crewsSectionState(start, true, 0);
  assert.deepEqual(opened, { open: true, decided: true }, 'no crews this month: open');
  assert.equal(crewsSectionState(opened, true, 1), opened, 'the first lead was chosen (1 crew-day): it stays open - the regression');
  assert.equal(crewsSectionState(opened, true, 5).open, true);
  assert.deepEqual(crewsSectionState(start, true, 3), { open: false, decided: true }, 'crews already set: starts closed, as before');
  const closedByManager = { open: false, decided: true };
  assert.equal(crewsSectionState(closedByManager, true, 0), closedByManager, 'once decided, only the manager opens or closes it');
});

test('CREWS SECTION (code): the panel uses that state and follows the manager\'s own open/close; crews are saved as before', () => {
  const ws = readFileSync('src/components/routePlanning/MonthPlanningWorkspace.tsx', 'utf8');
  assert.match(ws, /open=\{nextCrewsSection\.open\}/);
  assert.match(ws, /onToggle=\{\(e\) => \{ const open = e\.currentTarget\.open;/);
  assert.doesNotMatch(ws, /open=\{crewCount === 0\}/, 'no longer tied to "no crews yet"');
  const crews = readFileSync('src/components/routePlanning/CrewsTab.tsx', 'utf8');
  assert.match(crews, /createCrewDay\(\{ workDate: date, vanId, leadTechnicianId: technicianId, secondTechnicianId: null/, 'crew saving unchanged');
});

// ---- 2. Card numbers ----------------------------------------------------------------------------------------------------

const stop = (id: string, crewDayId: string | null, sequence: number | null, publishedVisitId: string | null = null) => ({ id, crewDayId, sequence, publishedVisitId });

test('CARD NUMBERS: booked (published) visits are numbered by their saved order from 1 - never "0."', () => {
  const booked = [stop('a', 'c1', 2, 'v2'), stop('b', 'c1', 1, 'v1'), stop('c', 'c1', 3, 'v3'), stop('d', 'c2', 1, 'v4')];
  assert.deepEqual(booked.map((s) => stopNumberOnCrew(booked, s)), [2, 1, 3, 1]);
});

test('CARD NUMBERS: visits still to place are numbered exactly as before (hidden ones keep their place); not on a crew = none', () => {
  const plan = [stop('k', 'c1', 1), stop('hidden', 'c1', 2), stop('w', 'c1', 3), stop('u', null, null)];
  assert.deepEqual(plan.map((s) => stopNumberOnCrew(plan, s)), [1, 2, 3, null], 'the visible cards keep their real positions 1 and 3');
});

test('CARD NUMBERS (code): the card shows that number; placing, re-ordering and saving still use only the visits not yet booked', () => {
  const board = readFileSync('src/components/routePlanning/PlanTab.tsx', 'utf8');
  assert.match(board, /const number = crew \? stopNumberOnCrew\(stops, stop\) : null;/);
  assert.match(board, /data-testid="stop-number">\{number\}\.</);
  assert.doesNotMatch(board, /\{index \+ 1\}\./, 'the old number from the to-place list is gone');
  assert.match(board, /stops\.filter\(\(s\) => s\.crewDayId === crewDayId && !s\.publishedVisitId\)/, 'listFor (placing/re-ordering) unchanged');
  const sql = readFileSync('supabase/migrations/20261204100000_route_plans.sql', 'utf8');
  assert.match(sql, /insert into visits \(job_id, technician_id, scheduled_date, status, sort_order\)/, 'publishing unchanged');
});

// ---- the real panel, server-rendered from a seeded cache --------------------------------------------------------------

const auth: any = { status: 'authorized', role: 'manager', session: { user: { id: 'u1', email: 'luke@test.invalid' } }, signOut: async () => {}, recheck: () => {} };
const schedule = { jobId: '', scheduleType: 'fixed_date', intervalUnit: 'month', intervalCount: 1, weekday: null, weekOrdinal: null, dayOfMonth: 10, rollForwardOnWeekend: false, dueMonth: null, anchorDate: null, notes: null } as unknown as Schedule;
const job = (id: string, name: string) => ({
  id, buildingId: `b-${id}`, buildingName: name, clientId: 'c1', clientName: 'ZZ Client', clientInvoiceAddress: '1 Test Way', jobSummary: 'Communal cleaning',
  division: 'General', lifecycleStatus: 'active', frequency: 'Monthly', frequencyRaw: 'Monthly', frequencyType: 'monthly', pricePerVisit: 100, yearlyValue: 1200,
  monthlyValue: 100, postcode: 'CM15 9LB', technician: 'Unassigned', defaultTechnicianId: null, schedulePattern: '10th', schedule: { ...schedule, jobId: id },
  visits: [], serviceEndsOn: null, status: 'unscheduled',
}) as unknown as JobRow;
const JOBS = [job('j1', 'ZZ Alpha House'), job('j2', 'ZZ Beta House'), job('j3', 'ZZ Gamma House')];
const crewDay = { id: 'c1', workDate: '2027-05-10', vanId: 'v1', leadTechnicianId: 't1', secondTechnicianId: null, startsAt: null, endsAt: null, notes: null };
const van = { id: 'v1', name: 'ZZ Van A', registration: null, isActive: true, waterTankLitres: null, ulezCompliant: true, heightM: null, optimorouteDriverExternalId: null, notes: null, capabilityIds: [] };
const routeStop = (id: string, jobId: string, sequence: number, published: boolean) => ({
  id, planId: 'p1', jobId, occurrenceKey: '2027-05-10', nominalDate: '2027-05-10', windowFrom: '2027-05-10', windowTo: '2027-05-10', matchFrom: '2027-05-01',
  matchTo: '2027-05-31', crewDayId: 'c1', sequence, publishedVisitId: published ? `v-${id}` : null, locked: false, plannedArrival: null, plannedStart: null,
  plannedEnd: null, travelMinutes: null, travelKm: null, groupId: null,
});

function renderPanel(opts: { status: 'draft' | 'published'; crews: unknown[] }) {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  const { from, to } = monthRange('2027-05');
  qc.setQueryData(['jobRows'], JOBS);
  qc.setQueryData(['technicians'], [{ id: 't1', name: 'Tech 1', isActive: true }]);
  qc.setQueryData(['buildingRows'], []);
  qc.setQueryData(routingKeys.settings, null);
  qc.setQueryData(routingKeys.profiles, new Map());
  qc.setQueryData(routingKeys.buildingRouting, new Map());
  qc.setQueryData(routingKeys.vans, [van]);
  for (const k of [routingKeys.capabilities, routingKeys.technicianCapabilities, routingKeys.zones, routingKeys.areas]) qc.setQueryData(k, []);
  qc.setQueryData(routingKeys.crewDays(from, to), opts.crews);
  qc.setQueryData(routingKeys.plan(from, to), {
    id: 'p1', periodFrom: from, periodTo: to, status: opts.status, revision: 5, approvedRevision: opts.status === 'published' ? 5 : null, approvedAt: null,
    approvedBy: null, approvalNote: null, publishedAt: opts.status === 'published' ? '2026-12-23T09:00:00Z' : null, publishedBy: null, publishResult: null, createdAt: '2026-12-01T09:00:00Z',
  });
  const published = opts.status === 'published';
  // Saved order: Beta 1, Gamma 2, Alpha 3 (stored deliberately out of list order).
  qc.setQueryData(routingKeys.stops('p1'), opts.crews.length ? [routeStop('s1', 'j1', 3, published), routeStop('s2', 'j2', 1, published), routeStop('s3', 'j3', 2, published)] : []);
  qc.setQueryData(routingKeys.groups('p1'), []);
  qc.setQueryData(routingKeys.conversation('p1'), null);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <AuthContext.Provider value={auth}>
        <MemoryRouter initialEntries={['/monthly-plan?month=2027-05&plan=schedule']}>
          <MonthlyPlanPage />
        </MemoryRouter>
      </AuthContext.Provider>
    </QueryClientProvider>,
  ).replace(/<!-- -->/g, '');
}

const numbersOnBoard = (h: string) => [...h.matchAll(/data-testid="stop-number">(\d+)\.<\/span><div class="min-w-0 flex-1"><div class="truncate font-semibold text-ink">([^<]+)</g)].map((m) => `${m[1]}. ${m[2]}`);

test('PANEL: a published plan shows its booked visits numbered 1, 2, 3 in their saved order', () => {
  const h = renderPanel({ status: 'published', crews: [crewDay] });
  assert.deepEqual(numbersOnBoard(h), ['1. ZZ Beta House', '2. ZZ Gamma House', '3. ZZ Alpha House']);
  assert.doesNotMatch(h, /data-testid="stop-number">0\./);
});

test('PANEL: a draft plan numbers its placed visits exactly as before', () => {
  assert.deepEqual(numbersOnBoard(renderPanel({ status: 'draft', crews: [crewDay] })), ['1. ZZ Beta House', '2. ZZ Gamma House', '3. ZZ Alpha House']);
});

test('PANEL: Crews starts open when nobody is out yet and closed when crews are already set', () => {
  assert.match(renderPanel({ status: 'draft', crews: [] }), /<details[^>]*open=""[^>]*data-testid="planning-crews"/);
  assert.doesNotMatch(renderPanel({ status: 'draft', crews: [crewDay] }), /<details[^>]*open=""[^>]*data-testid="planning-crews"/);
  assert.deepEqual(writes, [], 'rendering writes nothing');
});
