// Job creation without a technician (Dec 2026): technicians are chosen per visit, when it is booked. Create Job has no technician
// picker and saves default_technician_id = null; booking from the job drawer or the Monthly plan starts unassigned (the job's old
// default no longer pre-fills it), so recurring visits never silently repeat one technician; booking from a technician's Schedule row
// still pre-fills that technician. Existing jobs' default_technician_id values are left untouched - nothing writes the column any more.
import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import type { ReactElement } from 'react';
import JobCreator from '../src/components/jobs/JobCreator';
import JobInspectorDrawer from '../src/components/jobs/JobInspectorDrawer';
import MonthlyPlanRow from '../src/components/monthlyPlan/MonthlyPlanRow';
import { COLUMN_IDS, COLUMN_LABELS } from '../src/components/jobs/JobsGrid';
import { AuthContext } from '../src/auth/AuthProvider';
import type { MonthlyPlanEntry } from '../src/lib/monthlyPlan';
import type { JobRow, Technician } from '../src/domain/types';

Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });
const noop = () => {};
const src = (...p: string[]) => readFileSync(join(process.cwd(), ...p), 'utf8').replace(/\r\n/g, '\n');
const noComments = (code: string) => code.replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

const technicians: Technician[] = [
  { id: 't1', name: 'Bayley', isActive: true, notes: null, appUserId: null },
  { id: 't2', name: 'Louis', isActive: true, notes: null, appUserId: null },
];
const auth: any = { status: 'authorized', role: 'manager', session: { user: { id: 'user-luke', email: 'luke@kindcontractors.co.uk' } }, signOut: async () => {}, recheck: noop };
function wrap(el: ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  qc.setQueryData(['technicians'], technicians);
  qc.setQueryData(['buildingRows'], []);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <AuthContext.Provider value={auth}>
        <MemoryRouter>{el}</MemoryRouter>
      </AuthContext.Provider>
    </QueryClientProvider>,
  );
}
// An EXISTING job that still has a legacy default technician (Bayley) - the case where the old pre-fill would have repeated him.
function job(over: Record<string, unknown> = {}): any {
  return {
    id: 'j1', buildingId: 'b-1', buildingName: 'Acme House', clientId: 'c1', clientName: 'Acme Ltd', jobSummary: 'Window cleaning', division: 'General',
    lifecycleStatus: 'active', serviceEndsOn: null, frequency: 'Monthly', frequencyRaw: 'Monthly', frequencyType: 'monthly', pricePerVisit: 10, yearlyValue: 120, monthlyValue: 10,
    nextDueLabel: 'Dec 2026 · no date', status: 'needs_booking', technician: 'Bayley', defaultTechnicianId: 't1', schedulePattern: 'Monthly', schedule: null, visits: [],
    lostReason: null, recontactDueAt: null, recontactNotes: null, recontactIntervalMonths: null, street: '1 High St', postcode: 'AB1 2CD', buildingInternalAccessNote: null,
    clientInvoiceAddress: '2 Low Rd', jobNotes: null, clientContacts: [], ...over,
  };
}

test('CREATE JOB: no technician picker; the job is saved with no default technician', () => {
  const html = wrap(<JobCreator onCreated={noop} onCancel={noop} />);
  assert.doesNotMatch(html, /Technician/i, 'nothing about technicians on the form');
  assert.doesNotMatch(html, /Bayley|Louis/);
  const repo = src('src', 'repository', 'jobsRepository.ts');
  assert.match(repo, /default_technician_id: null,\n\s+source_file: 'manager_created'/, 'createJob always saves null');
  assert.doesNotMatch(repo.slice(repo.indexOf('export interface JobCreateInput'), repo.indexOf('export async function createJob')), /defaultTechnicianId/);
  // Creating a job still creates no visits (only the job, then its schedule).
  assert.doesNotMatch(noComments(src('src', 'components', 'jobs', 'JobCreator.tsx')), /createVisit/);
});

test('JOB DRAWER booking: starts unassigned even when the job has an old default technician; any technician can be picked', () => {
  const html = wrap(<JobInspectorDrawer job={job()} onClose={noop} />);
  assert.match(html, /Book this visit/);
  assert.match(html, /Unassigned - select technicians/, 'nothing pre-selected');
  assert.doesNotMatch(html, /aria-label="Remove Bayley"/);
  const code = noComments(src('src', 'components', 'jobs', 'JobInspectorDrawer.tsx'));
  assert.doesNotMatch(code, /defaultTechnicianId/, 'the job-level technician is not read by the drawer');
  assert.match(code, /useState<string\[\]>\(\[\]\)/);
  assert.match(code, /setVisitTechnicianIds\(\[\]\);/, 'after a booking the form resets to unassigned too');
  // The picker is still there and the visit is still created with whatever is chosen (first = primary).
  assert.match(code, /<VisitTechnicianPicker technicians=\{technicians\} selectedIds=\{visitTechnicianIds\} onChange=\{setVisitTechnicianIds\} \/>/);
  assert.match(code, /return createVisit\(job\.id, primaryId, visitDate, additionalIds\);/);
});

test('JOB DRAWER: no job-level "Assigned to" on either layout', () => {
  for (const layout of ['tabbed', 'classic'] as const) {
    const html = wrap(<JobInspectorDrawer job={job({ status: 'booked' })} onClose={noop} layout={layout} />);
    assert.doesNotMatch(html, /Assigned technician|>Assigned to<|>Assigned</, layout);
  }
});

test('MONTHLY PLAN booking: starts unassigned even when the job has an old default technician', () => {
  const entry: MonthlyPlanEntry = {
    job: job() as JobRow, kind: 'due_no_date', visitsInMonth: [], dueFromMonth: null, suggestedDate: '2026-12-16',
    label: 'Due this month — no date set yet', needsSchedule: false,
  };
  const html = wrap(<MonthlyPlanRow entry={entry} technicians={technicians} onOpenJob={noop} onSetSchedule={noop} />);
  assert.match(html, /Unassigned - select technicians/);
  assert.doesNotMatch(html, /aria-label="Remove Bayley"/);
  assert.doesNotMatch(noComments(src('src', 'components', 'monthlyPlan', 'MonthlyPlanRow.tsx')), /defaultTechnicianId/);
});

test('UNASSIGNED booking stays possible: createVisit accepts no technician (plain insert with technician_id null)', () => {
  const repo = src('src', 'repository', 'techniciansRepository.ts');
  assert.match(repo, /technicianId: string \| null,\n\s+scheduledDate: string,/);
  assert.match(repo, /job_id: jobId,\n\s+technician_id: technicianId,/);
  // The Monthly plan and drawer only require a date to book (the Monthly plan row also waits while the month's route plan loads -
  // never for a technician).
  assert.match(src('src', 'components', 'monthlyPlan', 'MonthlyPlanRow.tsx'), /disabled=\{!date \|\| bookMutation\.isPending \|\| planningPending\}/);
  assert.match(src('src', 'components', 'jobs', 'JobInspectorDrawer.tsx'), /disabled=\{!visitDate \|\| bookVisitMutation\.isPending \|\| planConflict\.conflict != null \|\| planConflict\.pending\}/); // + no booking over an active route plan
});

test('SCHEDULE ROW: booking from a technician\'s row still pre-fills that technician', () => {
  const drawer = src('src', 'components', 'calendar', 'ScheduleDayDrawer.tsx');
  assert.match(drawer, /useState<string\[\]>\(initialTechnicianId \? \[initialTechnicianId\] : \[\]\)/);
  assert.doesNotMatch(noComments(drawer), /defaultTechnicianId/);
  assert.match(src('src', 'pages', 'ThisWeekPage.tsx'), /initialTechnicianId=\{prefilledTechnicianId\}/);
});

test('ALL LIVE JOBS: no "Default technician" column, not in the CSV, not searched', () => {
  assert.ok(!(COLUMN_IDS as readonly string[]).includes('technician'));
  assert.ok(!Object.values(COLUMN_LABELS).some((l) => /technician/i.test(l)));
  const page = src('src', 'pages', 'AllLiveJobsPage.tsx');
  assert.doesNotMatch(page, /'Technician'/);
  assert.doesNotMatch(page, /job\.technician\b/);
  assert.doesNotMatch(src('src', 'lib', 'jobSearch.ts'), /job\.technician\b/);
});

test('EXISTING DATA untouched: nothing in the app writes jobs.default_technician_id except createJob\'s null', () => {
  const repo = src('src', 'repository', 'jobsRepository.ts');
  assert.doesNotMatch(repo, /assignJobTechnician/, 'the job-level assign function is gone');
  assert.equal((noComments(repo).match(/default_technician_id:/g) ?? []).length, 1, 'only written by the createJob insert (the select list still reads it)');
  // Editing a job (JobEditor -> updateJob, grid inline edits -> patchJob) never sends the column.
  const update = repo.slice(repo.indexOf('export async function updateJob'), repo.indexOf('export type JobPatchInput'));
  assert.doesNotMatch(update, /default_technician_id/);
  const patch = repo.slice(repo.indexOf('export async function patchJob'));
  assert.doesNotMatch(noComments(patch.slice(0, patch.indexOf('\n}\n'))), /default_technician_id/);
  // Reading it is unchanged, so old values are still loaded as they are.
  assert.match(src('src', 'repository', 'mapJobRow.ts'), /defaultTechnicianId: row\.default_technician_id,/);
  // Visit assignment still changes only one visit.
  assert.match(src('src', 'repository', 'techniciansRepository.ts'), /export async function assignVisitTechnician\(visitId: string, technicianId: string \| null\)/);
});
