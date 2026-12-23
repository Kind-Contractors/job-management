// Schedule (Dec 2026, phase 2): unassigned visits live in the "Unassigned" row. The row is always there; a visit with nobody on it
// (no primary, no additional technicians) shows in it and in no technician's row. Dropping a job on the row books it with no
// technician; dragging an unassigned visit onto a technician's row assigns it (the existing per-visit assign); dragging a visit with
// one technician and no report onto the row clears its technician. A visit with several technicians, or with a report, is refused.
// Follow-up (Dec 2026): completed visits with nobody on them (office-recorded work) are left out of the row - it is for work that
// still needs a technician - and a move to another technician AND another day is one database update (moveVisit), never two.
import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ScheduleActivity, Technician, WeekVisit } from '../src/domain/types';
import ScheduleTechnicianGrid from '../src/components/calendar/ScheduleTechnicianGrid';
import { isUnassignedVisit } from '../src/lib/visitTechnicians';

Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });
const noop = () => {};
const src = (...p: string[]) => readFileSync(join(process.cwd(), ...p), 'utf8').replace(/\r\n/g, '\n');

const bayley: Technician = { id: 'bay', name: 'Bayley', isActive: true, notes: null, appUserId: null };
const louis: Technician = { id: 'lou', name: 'Louis', isActive: true, notes: null, appUserId: null };
const DAY = '2026-12-07';
const jobById = new Map<string, any>([
  ['j1', { id: 'j1', buildingName: 'Flair House', jobSummary: 'Windows', division: 'General', visits: [] }],
  ['j2', { id: 'j2', buildingName: 'Oak Court', jobSummary: 'Communal', division: 'General', visits: [] }],
]);
const wv = (id: string, over: Partial<WeekVisit> = {}): WeekVisit => ({
  id, jobId: 'j1', technicianId: null, additionalTechnicianIds: [], sortOrder: null, createdAt: '2026-12-01T08:00:00Z', scheduledDate: DAY, status: 'booked', startTime: null, endTime: null, ...over,
});
const sa = (id: string, over: Partial<ScheduleActivity> = {}): ScheduleActivity => ({
  id, description: 'Pick up keys', scheduledDate: DAY, technicianId: null, location: null, notes: null, startTime: null, endTime: null, sortOrder: null, createdAt: '2026-12-01T08:00:00Z', doneAt: null, cancelledAt: null, ...over,
});
const grid = (visits: WeekVisit[] = [], activities: ScheduleActivity[] = []) =>
  renderToStaticMarkup(
    <ScheduleTechnicianGrid
      days={[new Date(2026, 11, 7)]}
      technicians={[bayley, louis]}
      visits={visits}
      displayVisits={visits}
      activities={activities}
      jobById={jobById}
      visitStatusStyle={{ due: 'a', booked: 'b', completed: 'c', missed: 'd', cancelled: 'e' } as any}
      todayISO={DAY}
      selectedDateISO={null}
      onSelectDay={noop}
      onSelectVisit={noop}
      onDrop={() => () => {}}
      onToggleTechnicianActive={noop}
    />,
  );
/** The grid split into the technician rows and the Unassigned row (always the last row). */
const split = (html: string) => {
  const at = html.indexOf('data-testid="unassigned-row"');
  return { technicianRows: html.slice(0, at), unassignedRow: html.slice(at) };
};

test('isUnassignedVisit: nobody on it - no primary and no additional technicians', () => {
  assert.equal(isUnassignedVisit(wv('v')), true);
  assert.equal(isUnassignedVisit(wv('v', { technicianId: 'bay' })), false);
  assert.equal(isUnassignedVisit(wv('v', { additionalTechnicianIds: ['lou'] })), false);
  assert.equal(isUnassignedVisit({ ...wv('v'), additionalTechnicianIds: undefined } as unknown as WeekVisit), true, 'old cached visits without the field');
});

test('ROW: the Unassigned row is always there (a drop target), with a count of unassigned visits', () => {
  const empty = grid();
  assert.match(empty, /data-testid="unassigned-row"/);
  assert.match(empty, />Unassigned</);
  assert.match(empty, /Visits still needing a technician in this period[^>]*>0</);
  assert.doesNotMatch(empty, /activities only/);
  assert.match(empty, /aria-label="Add booking for Unassigned on 2026-12-07"/, 'its "+" opens the day with no technician pre-filled');
});

test('VISITS: an unassigned visit is in the Unassigned row only - not in any technician row - and can be dragged', () => {
  const html = grid([wv('v1'), wv('v2', { jobId: 'j2', technicianId: 'bay' })]);
  const { technicianRows, unassignedRow } = split(html);
  assert.match(unassignedRow, /Flair House/);
  assert.doesNotMatch(technicianRows, /Flair House/);
  assert.match(technicianRows, /Oak Court/, 'an assigned visit stays in its technician row');
  assert.doesNotMatch(unassignedRow, /Oak Court/);
  assert.match(unassignedRow, /Visits still needing a technician in this period[^>]*>1</);
  assert.match(unassignedRow, /data-item-key="visit:v1" draggable="true"/);
});

test('VISITS: one with only additional technicians is not "unassigned" - it stays in those technicians\' rows', () => {
  const { technicianRows, unassignedRow } = split(grid([wv('v1', { additionalTechnicianIds: ['lou'] })]));
  assert.match(technicianRows, /Flair House/);
  assert.doesNotMatch(unassignedRow, /Flair House/);
});

test('ORDER: unassigned visits and unassigned activities share the row\'s running order', () => {
  const { unassignedRow } = split(grid([wv('v1', { sortOrder: 2 })], [sa('a1', { sortOrder: 1 })]));
  assert.ok(unassignedRow.indexOf('Pick up keys') < unassignedRow.indexOf('Flair House'));
  assert.match(unassignedRow, />1\.<\/span>/);
  assert.match(unassignedRow, />2\.<\/span>/);
});

test('DROP on Unassigned: a job is booked with no technician; the old "needs a technician" refusal is gone', () => {
  const page = src('src', 'pages', 'ThisWeekPage.tsx');
  assert.doesNotMatch(page, /Only activities can be left unassigned/);
  const branch = page.slice(page.indexOf('if (technicianId === UNASSIGNED_ROW_ID) {', page.indexOf('const handleDrop')));
  const unassignedBranch = branch.slice(0, branch.indexOf('\n    }\n'));
  assert.match(unassignedBranch, /bookMutation\.mutate\(\{ jobId: droppedJobId, technicianId: null, date: dateISO \}\)/);
  assert.match(page, /technicianId: string \| null; date: string \}\) => \{\n\s+await assertNoPlanBookingConflict\(jobId, date\);\n\s+return createVisit\(jobId, technicianId, date\);/); // (refused only if the job is waiting in the month's route plan)
});

test('DROP on Unassigned: a visit loses its technician only when it has one technician and no report', () => {
  const page = src('src', 'pages', 'ThisWeekPage.tsx');
  const start = page.indexOf('if (technicianId === UNASSIGNED_ROW_ID) {', page.indexOf('const handleDrop'));
  const branch = page.slice(start, page.indexOf("const droppedJobId = e.dataTransfer.getData('text/plain');", start));
  // Already unassigned: only ever a date change.
  assert.match(branch, /if \(isUnassignedVisit\(visit\)\) \{\n\s+if \(dateChanged\) handleRescheduleVisit\(droppedVisitId, dateISO\);\n\s+else showBookedToast\(NOTHING_CHANGED\);\n\s+return;/);
  // Several technicians: refused, nobody is silently removed.
  assert.match(branch, /if \(\(visit\.additionalTechnicianIds \?\? \[\]\)\.length > 0\) \{\n\s+setBookingError\('This visit has more than one technician/);
  // A report keeps its technician (the database trigger enforces it too).
  assert.match(branch, /if \(reportId\) \{\n\s+setBookingError\('This visit already has a submitted report, so it keeps its technician\.'\);/);
  // Otherwise: the existing per-visit assign, with null, then the date if it changed.
  assert.match(branch, /void handleReassignVisit\(droppedVisitId, null, dateChanged \? dateISO : null\);/);
  assert.match(page, /const handleReassignVisit = async \(visitId: string, technicianId: string \| null, newDateISO: string \| null\)/);
  assert.match(page, /assignVisitTechnician\(visitId, technicianId\)/);
});

test('DROP an unassigned visit on a technician row: the existing reassign path assigns it (active technicians only, no report)', () => {
  const page = src('src', 'pages', 'ThisWeekPage.tsx');
  const rest = page.slice(page.indexOf("const visitId = e.dataTransfer.getData('application/x-visit-id');"));
  // An unassigned visit is never a participant of the target row, so it is a technician change...
  assert.match(rest, /const technicianChanged = !isVisitParticipant\(visit, technicianId\);/);
  // ...which keeps the existing guards and then assigns it.
  assert.match(rest, /if \(!targetTechnician\?\.isActive\)/);
  assert.match(rest, /can't be reassigned to a different technician/);
  assert.match(rest, /void handleReassignVisit\(visitId, technicianId, dateChanged \? dateISO : null\);/);
});

test('SEARCH: "unassigned" finds visits with nobody on them (as it already does for activities)', () => {
  const page = src('src', 'pages', 'ThisWeekPage.tsx');
  assert.match(page, /\$\{names\.length > 0 \? names\.join\(' '\) : 'unassigned'\}/);
});

test('COMPLETED visits are not in the Unassigned row (or its count); booked, due and missed ones are', () => {
  const visits = [
    wv('done', { status: 'completed' }),
    wv('booked', { jobId: 'j2', status: 'booked' }),
  ];
  const { unassignedRow, technicianRows } = split(grid(visits));
  assert.doesNotMatch(unassignedRow, /Flair House/, 'the completed, office-recorded visit is left out');
  assert.doesNotMatch(technicianRows, /Flair House/, '...and is not moved into any technician row');
  assert.match(unassignedRow, /Oak Court/);
  assert.match(unassignedRow, /Visits still needing a technician in this period[^>]*>1</);
  for (const status of ['due', 'missed'] as const) {
    assert.match(split(grid([wv('v', { status })])).unassignedRow, /Flair House/, status);
  }
  // Display only: the grid gets the same visits as before; nothing is filtered out of the data.
  const code = src('src', 'components', 'calendar', 'ScheduleTechnicianGrid.tsx');
  assert.match(code, /const needsTechnician = \(v: WeekVisit\) => isUnassignedVisit\(v\) && v\.status !== 'completed';/);
});

test('ATOMIC MOVE: technician and date are saved in ONE update - all or nothing', () => {
  const repo = src('src', 'repository', 'techniciansRepository.ts');
  const fn = repo.slice(repo.indexOf('export async function moveVisit'), repo.indexOf('history entry for a technician change'));
  assert.match(fn, /\.update\(\{ technician_id: technicianId, scheduled_date: scheduledDate \}\)\.eq\('id', visitId\)/);
  assert.equal((fn.match(/\.update\(/g) ?? []).length, 1, 'exactly one write');
  // History is written only after the update succeeded - same entries as the separate functions.
  assert.ok(fn.indexOf('throw new Error') < fn.indexOf('logVisitTechnicianChange'));
  assert.match(fn, /await logVisitTechnicianChange\(visitId, before\.technician_id \?\? null, technicianId\);\n\s+await logVisitDateChange\(visitId, before\.scheduled_date, scheduledDate\);/);
  assert.match(repo, /export async function assignVisitTechnician[\s\S]*?await logVisitTechnicianChange\(visitId, before\?\.technician_id \?\? null, technicianId\);/);
  assert.match(repo, /export async function rescheduleVisit[\s\S]*?if \(before\) await logVisitDateChange\(visitId, before\.scheduled_date, scheduledDate\);/);
});

test('ATOMIC MOVE on Schedule: a different day uses moveVisit; a same-day drop is the plain technician change; the grid refreshes either way', () => {
  const page = src('src', 'pages', 'ThisWeekPage.tsx');
  const handler = page.slice(page.indexOf('const handleReassignVisit = async'), page.indexOf('const handleDropJob'));
  assert.match(handler, /if \(newDateISO\) await moveVisitMutation\.mutateAsync\(\{ visitId, technicianId, date: newDateISO \}\);\n\s+else await assignTechnicianMutation\.mutateAsync\(\{ visitId, technicianId \}\);/);
  assert.doesNotMatch(handler, /rescheduleMutation/, 'never two separate writes');
  assert.doesNotMatch(page, /Technician reassigned, but moving it to the new date failed/, 'no half-moved state to explain any more');
  assert.match(handler, /The visit was not moved - its technician and date are unchanged\./);
  const mutation = page.slice(page.indexOf('const moveVisitMutation = useMutation({'), page.indexOf('const handleReassignVisit'));
  assert.match(mutation, /moveVisit\(visitId, technicianId, date\)/);
  assert.match(mutation, /onSettled: \(\) => \{\n\s+queryClient\.invalidateQueries\(\{ queryKey: \['jobRows'\] \}\);\n\s+queryClient\.invalidateQueries\(\{ queryKey: \['visits'\] \}\);/, 'refreshed after success AND failure');
  // Unchanged: a drop on the same technician's row on another day is still only a reschedule.
  assert.match(page, /if \(dateChanged\) handleRescheduleVisit\(visitId, dateISO\);/);
});
