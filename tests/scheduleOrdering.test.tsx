// Schedule ordering (Dec 2026, phase 3). A day has ONE running order (sort_order on visits and activities), shared by every
// technician; each row's cell shows its own items in that order. Two ways to set it, which never overwrite each other's field:
// - "Order by time" (day drawer, confirmed): timed items first, earliest first; untimed after, in their current order. Only the
//   order is saved - no time is created or changed.
// - Drag a chip up/down within its own cell (Week/Day grid): only the dragged item moves in the day's order, so every other
//   technician's sequence is untouched. A visit shared by several technicians is refused there (it has one place for all).
// Every chip shows its number, and its time beside it when it has one.
import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ScheduleActivity, Technician, WeekVisit } from '../src/domain/types';
import ScheduleTechnicianGrid from '../src/components/calendar/ScheduleTechnicianGrid';
import DayBookingsList from '../src/components/calendar/DayBookingsList';
import { dayItemKey, mergeDayItems, moveWithinCell, orderByTime, sameDayOrder, type DayItem } from '../src/lib/dayItems';
import { isVisitParticipant } from '../src/lib/visitTechnicians';

Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });
const noop = () => undefined;
const src = (...p: string[]) => readFileSync(join(process.cwd(), ...p), 'utf8').replace(/\r\n/g, '\n');

const DAY = '2026-12-07';
const mo: Technician = { id: 'mo', name: 'Mo', isActive: true, notes: null, appUserId: null };
const t1: Technician = { id: 't1', name: 'Tech 1', isActive: true, notes: null, appUserId: null };
const wv = (id: string, over: Partial<WeekVisit> = {}): WeekVisit => ({
  id, jobId: 'j1', technicianId: 'mo', additionalTechnicianIds: [], sortOrder: null, createdAt: `2026-12-01T08:00:${id.padStart(2, '0').slice(-2)}Z`, scheduledDate: DAY, status: 'booked', startTime: null, endTime: null, ...over,
});
const sa = (id: string, over: Partial<ScheduleActivity> = {}): ScheduleActivity => ({
  id, description: `Activity ${id}`, scheduledDate: DAY, technicianId: 'mo', location: null, notes: null, startTime: null, endTime: null, sortOrder: null, createdAt: '2026-12-01T09:00:00Z', doneAt: null, cancelledAt: null, ...over,
});
const keys = (items: DayItem[]) => items.map(dayItemKey);
/** One row's cell: its items, in the day's order (what ScheduleTechnicianGrid shows). */
const cellOf = (day: DayItem[], technicianId: string) =>
  day.filter((i) => (i.kind === 'visit' ? isVisitParticipant(i.visit, technicianId) : i.activity.technicianId === technicianId));

// ---- Order by time ---------------------------------------------------------------------------------------------
test('ORDER BY TIME: timed items first, earliest first; untimed after, keeping their current order', () => {
  const day = mergeDayItems(
    [wv('a', { sortOrder: 1 }), wv('b', { sortOrder: 2, startTime: '14:00' }), wv('c', { sortOrder: 3 }), wv('d', { sortOrder: 4, startTime: '09:00' }), wv('e', { sortOrder: 5 })],
    [sa('x', { sortOrder: 6, startTime: '11:30', technicianId: 't1' })],
  );
  assert.deepEqual(keys(orderByTime(day)), ['visit:d', 'activity:x', 'visit:b', 'visit:a', 'visit:c', 'visit:e']);
});

test('ORDER BY TIME: equal times keep their current order; an all-untimed day is unchanged; no time is altered', () => {
  const day = mergeDayItems([wv('a', { sortOrder: 1, startTime: '10:00' }), wv('b', { sortOrder: 2, startTime: '10:00' }), wv('c', { sortOrder: 3, startTime: '08:00' })], []);
  const ordered = orderByTime(day);
  assert.deepEqual(keys(ordered), ['visit:c', 'visit:a', 'visit:b']);
  assert.deepEqual(ordered.map((i) => (i.kind === 'visit' ? i.visit.startTime : null)), ['08:00', '10:00', '10:00'], 'times untouched');
  const untimed = mergeDayItems([wv('a', { sortOrder: 1 }), wv('b', { sortOrder: 2 })], []);
  assert.ok(sameDayOrder(orderByTime(untimed), untimed));
});

test('ORDER BY TIME per technician: each row ends up timed-first by time, then untimed in its previous order', () => {
  const day = mergeDayItems(
    [wv('m1', { sortOrder: 1 }), wv('t1a', { sortOrder: 2, technicianId: 't1', startTime: '15:00' }), wv('m2', { sortOrder: 3, startTime: '13:00' }), wv('t1b', { sortOrder: 4, technicianId: 't1' }), wv('m3', { sortOrder: 5, startTime: '08:00' })],
    [],
  );
  const ordered = orderByTime(day);
  assert.deepEqual(keys(cellOf(ordered, 'mo')), ['visit:m3', 'visit:m2', 'visit:m1']);
  assert.deepEqual(keys(cellOf(ordered, 't1')), ['visit:t1a', 'visit:t1b']);
});

// ---- Drag within a cell ----------------------------------------------------------------------------------------
test('DRAG IN CELL: the dragged item lands where it was dropped in its cell; other technicians keep their order', () => {
  // The day interleaves Mo (A, B, C) and Tech 1 (X, Y).
  const day = mergeDayItems(
    [wv('A', { sortOrder: 1 }), wv('X', { sortOrder: 2, technicianId: 't1' }), wv('B', { sortOrder: 3 }), wv('Y', { sortOrder: 4, technicianId: 't1' }), wv('C', { sortOrder: 5 })],
    [],
  );
  const moCell = keys(cellOf(day, 'mo'));
  const toFirst = moveWithinCell(day, moCell, 'visit:C', 0)!;
  assert.deepEqual(keys(cellOf(toFirst, 'mo')), ['visit:C', 'visit:A', 'visit:B']);
  assert.deepEqual(keys(cellOf(toFirst, 't1')), ['visit:X', 'visit:Y']);
  const toLast = moveWithinCell(day, moCell, 'visit:A', 2)!;
  assert.deepEqual(keys(cellOf(toLast, 'mo')), ['visit:B', 'visit:C', 'visit:A']);
  assert.deepEqual(keys(cellOf(toLast, 't1')), ['visit:X', 'visit:Y']);
  assert.equal(toLast.length, day.length, 'every item of the day is still in the order exactly once');
  assert.equal(moveWithinCell(day, moCell, 'visit:B', 1), null, 'dropped where it already is: nothing to save');
});

test('DRAG IN CELL (many random days): no other row ever changes; the dragged row gets exactly the requested order', () => {
  let seed = 7;
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  const rows = ['mo', 't1', 't2', null] as const; // null = the Unassigned row
  for (let round = 0; round < 400; round++) {
    const n = 2 + rand(8);
    const visits: WeekVisit[] = [];
    const acts: ScheduleActivity[] = [];
    for (let k = 0; k < n; k++) {
      const row = rows[rand(rows.length)];
      if (rand(4) === 0) acts.push(sa(`a${k}`, { technicianId: row, sortOrder: rand(3) === 0 ? null : rand(20) }));
      else visits.push(wv(`v${k}`, { technicianId: row, sortOrder: rand(3) === 0 ? null : rand(20) }));
    }
    const day = mergeDayItems(visits, acts);
    const rowOf = (i: DayItem) => (i.kind === 'visit' ? i.visit.technicianId : i.activity.technicianId);
    const cellFor = (items: DayItem[], row: string | null) => keys(items.filter((i) => rowOf(i) === row));
    const row = rows[rand(rows.length)];
    const cell = cellFor(day, row);
    if (cell.length < 2) continue;
    const dragged = cell[rand(cell.length)];
    const to = rand(cell.length);
    const next = moveWithinCell(day, cell, dragged, to);
    const expected = cell.filter((k) => k !== dragged);
    expected.splice(to, 0, dragged);
    if (next == null) {
      assert.deepEqual(expected, cell);
      continue;
    }
    assert.deepEqual(cellFor(next, row), expected, `round ${round}: the dragged row`);
    for (const other of rows) if (other !== row) assert.deepEqual(cellFor(next, other), cellFor(day, other), `round ${round}: row ${other} untouched`);
    assert.deepEqual([...keys(next)].sort(), [...keys(day)].sort(), `round ${round}: same items`);
  }
});

test('PAGE: in-cell drag saves with the day drawer\'s save, from the whole day; a shared visit is refused; only the order changes', () => {
  const page = src('src', 'pages', 'ThisWeekPage.tsx');
  const handler = page.slice(page.indexOf('const handleReorderInCell = '), page.indexOf('const handleDropJob'));
  assert.match(handler, /const people = \(dragged\.visit\.technicianId \? 1 : 0\) \+ \(dragged\.visit\.additionalTechnicianIds \?\? \[\]\)\.length;\n\s+if \(people > 1\) \{\n\s+setBookingError\(/);
  // The WHOLE day (not the cell, not the search/division-narrowed list) - what set_day_order expects.
  assert.match(handler, /visits\.filter\(\(v\) => v\.scheduledDate === dateISO\),\n\s+activities\.filter\(\(a\) => a\.scheduledDate === dateISO\),\n\s+\)\.filter\(isLiveDayItem\);/);
  assert.match(handler, /const next = moveWithinCell\(dayItems, cellItems\.map\(dayItemKey\), draggedKey, newIndex\);/);
  assert.doesNotMatch(handler, /moveVisit|assignVisitTechnician|rescheduleVisit|setVisitTimeRange/, 'never a move, assignment, date or time');
  const mutation = page.slice(page.indexOf('const reorderMutation = useMutation({'), page.indexOf('const handleReorderInCell'));
  assert.match(mutation, /saveDayItemOrder\(date, seen, items\)/);
  assert.match(mutation, /onSettled: \(\) => \{\n\s+queryClient\.invalidateQueries\(\{ queryKey: \['visits'\] \}\);\n\s+queryClient\.invalidateQueries\(\{ queryKey: \['activities'\] \}\);/, 'refreshed after success or failure');
  assert.match(page, /onReorderInCell=\{handleReorderInCell\}/);
  // Moving to another row/day is unchanged: still the single-update moveVisit.
  assert.match(page, /if \(newDateISO\) await moveVisitMutation\.mutateAsync\(\{ visitId, technicianId, date: newDateISO \}\);/);
  // The saves only ever write sort_order.
  const repo = src('src', 'repository', 'techniciansRepository.ts');
  assert.match(repo, /supabase\.rpc\('set_visit_order', \{ p_visit_ids: orderedVisitIds \}\)/);
  assert.match(repo, /supabase\.rpc\('set_day_order', \{ p_date: dateISO, p_items: toDayOrderPayload\(items\) \}\)/);
});

// ---- The grid --------------------------------------------------------------------------------------------------
const grid = (visits: WeekVisit[], activities: ScheduleActivity[] = []) =>
  renderToStaticMarkup(
    <ScheduleTechnicianGrid
      days={[new Date(2026, 11, 7)]}
      technicians={[mo, t1]}
      visits={visits}
      displayVisits={visits}
      activities={activities}
      jobById={new Map<string, any>([['j1', { id: 'j1', buildingName: 'Flair House', jobSummary: 'Windows' }], ['j2', { id: 'j2', buildingName: 'Oak Court', jobSummary: 'Communal' }]])}
      visitStatusStyle={{ due: 'a', booked: 'b', completed: 'c', missed: 'd', cancelled: 'e' } as any}
      todayISO={DAY}
      selectedDateISO={null}
      onSelectDay={noop}
      onSelectVisit={noop}
      onDrop={() => noop}
      onReorderInCell={noop}
      onToggleTechnicianActive={noop}
    />,
  );

test('GRID: every chip shows its number - also when alone in its cell - and its time on a line under the name', () => {
  const alone = grid([wv('1')]);
  assert.match(alone, /title="Order for this row today"[^>]*>1\.<\/span>Flair House/);
  assert.doesNotMatch(alone, /data-testid="chip-time"/, 'no time line when there is no time');
  const html = grid([wv('1', { sortOrder: 2, startTime: '09:30', endTime: '10:00' }), wv('2', { sortOrder: 1, jobId: 'j2' }), wv('3', { technicianId: 't1' })]);
  // Mo: Oak Court first (order 1), then Flair House with its time; Tech 1 restarts at 1.
  assert.ok(html.indexOf('Oak Court') < html.indexOf('Flair House'));
  assert.match(html, />1\.<\/span>Oak Court/);
  assert.match(html, />2\.<\/span>Flair House<span data-testid="chip-time"[^>]*>09:30–10:00<\/span>/);
  assert.match(grid([wv('1', { startTime: '14:00' })]), /data-testid="chip-time"[^>]*>14:00</, 'a start time alone: just the time');
  assert.equal((html.match(/>1\.<\/span>/g) ?? []).length, 2, 'each row numbers its own items');
  assert.doesNotMatch(html, /data-testid="reorder-marker"/, 'no drop marker until something is dragged');
});

test('GRID: unassigned items have their own numbered sequence too', () => {
  const html = grid([wv('1', { technicianId: null, sortOrder: 2 })], [sa('9', { technicianId: null, sortOrder: 1 })]);
  const row = html.slice(html.indexOf('data-testid="unassigned-row"'));
  assert.match(row, />1\.<\/span><span[^>]*>Act<\/span>Activity 9/);
  assert.match(row, />2\.<\/span>Flair House/);
});

test('GRID: a drag from the SAME cell is a reorder wherever it is dropped in the cell; anything else is the cell\'s move/booking drop', () => {
  const code = src('src', 'components', 'calendar', 'ScheduleTechnicianGrid.tsx');
  // The cell (not the chips) handles it, so a drop on a chip, in a gap or below the chips all count.
  assert.match(code, /const sameCellDrag = dragging != null && dragging\.cellKey === cellKey && onReorderInCell != null;/);
  assert.match(code, /onDragOver=\{handleDragOver\}\n\s+onDrop=\{handleDrop\}/);
  assert.match(code, /if \(!sameCellDrag \|\| !dragging\) \{\n\s+onDrop\(rowId, cellDateISO\)\(e\); \/\/ a move to this row\/day, or a new booking - exactly as before/);
  // The slot comes from the chips' midpoints; the drop uses the slot the marker shows.
  assert.match(code, /return clientY < r\.top \+ r\.height \/ 2;/);
  assert.match(code, /const slot = slotHere \?\? slotAt\(e\.currentTarget, e\.clientY\);/);
  assert.match(code, /const newIndex = from !== -1 && slot > from \? slot - 1 : slot;/);
  // Every same-cell drop is reported (also "nothing changed").
  assert.match(code, /endDrag\(\);\n\s+\/\/ Always reported[^\n]*\n\s+onReorderInCell!\(cellDateISO, items, draggedKey, newIndex\);/);
  // The marker is a shadow on the chip edge - no element that takes space (it used to push chips 6px down mid-drag).
  assert.match(code, /edge \? \{ boxShadow: `0 \$\{edge === 'top' \? '-3px' : '3px'\} 0 0 var\(--color-teal\)` \} : undefined;/);
  assert.doesNotMatch(code, /data-testid="reorder-marker"/);
  // Completed/missed visits are still not draggable (they keep their place; others can move around them).
  assert.match(code, /const draggableChip = v\.status === 'due' \|\| v\.status === 'booked';/);
  // The page says what happened when nothing changed.
  const page = src('src', 'pages', 'ThisWeekPage.tsx');
  assert.match(page, /if \(next\) reorderMutation\.mutate\(\{ date: dateISO, seen: dayItems, items: next \}\);\n\s+else showBookedToast\('Already in that place - the order is unchanged\.'\);/);
});

// ---- The day drawer --------------------------------------------------------------------------------------------
const list = (visits: WeekVisit[], activities: ScheduleActivity[] = []) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <DayBookingsList
        dayVisits={visits}
        dayActivities={activities}
        dateISO={DAY}
        jobById={new Map<string, any>([['j1', { id: 'j1', buildingName: 'Flair House', jobSummary: 'Windows' }]])}
        technicianById={new Map([[mo.id, mo], [t1.id, t1]])}
        visitStatusStyle={{ due: 'a', booked: 'b', completed: 'c', missed: 'd', cancelled: 'e' } as any}
        onSelectVisit={noop}
      />
    </QueryClientProvider>,
  );

test('DAY DRAWER: "Order by time" appears when an item has a time, and is disabled when the order already follows the times', () => {
  assert.doesNotMatch(list([wv('1'), wv('2')]), /Order by time/, 'nothing timed: no button');
  const outOfOrder = list([wv('1', { sortOrder: 1, startTime: '14:00' }), wv('2', { sortOrder: 2, startTime: '09:00' }), wv('3', { sortOrder: 3 })]);
  assert.match(outOfOrder, /<button type="button" title="Rearrange the day so timed items come first, earliest first"[^>]*>Order by time<\/button>/);
  assert.match(outOfOrder, /2 of 3 items have a time\./);
  const inOrder = list([wv('1', { sortOrder: 1, startTime: '09:00' }), wv('2', { sortOrder: 2, startTime: '14:00' }), wv('3', { sortOrder: 3 })]);
  assert.match(inOrder, /<button type="button" disabled=""[^>]*>Order by time<\/button>/);
  assert.match(inOrder, /Already in time order\./);
  // The existing up/down controls are still there.
  assert.match(outOfOrder, /aria-label="Move Flair House down"|title="Move down"|▼/);
});

test('DAY DRAWER: "Order by time" asks first, says it rearranges the whole day, and saves only the order', () => {
  const code = src('src', 'components', 'calendar', 'DayBookingsList.tsx');
  assert.match(code, /This rearranges the whole day's order, for every technician: items with a time go first, earliest first; items\s+without a time follow in their current order\. Items Schedule does not show \(from jobs that have ended or are on\s+hold\) keep their place\. No times, dates or technicians are changed\./);
  assert.match(code, /setConfirmingTimeOrder\(false\);\n\s+moveMutation\.mutate\(\{ seen: live, ordered: byTime \}\);/);
  assert.match(code, /const byTime = orderByTime\(live\);/);
  assert.match(code, /mutationFn: \(\{ seen, ordered \}: \{ seen: DayItem\[\]; ordered: DayItem\[\] \}\) => saveDayItemOrder\(day, seen, ordered\)/, 'the same save as the up/down buttons');
});

// ---- While a search or Division filter is on (Dec 2026) ----------------------------------------------------------
const filteredGrid = (all: WeekVisit[], shown: WeekVisit[], allActs: ScheduleActivity[], shownActs: ScheduleActivity[], blocked: string | null) =>
  renderToStaticMarkup(
    <ScheduleTechnicianGrid
      days={[new Date(2026, 11, 7)]}
      technicians={[mo, t1]}
      visits={all}
      displayVisits={shown}
      activities={shownActs}
      allActivities={allActs}
      jobById={new Map<string, any>([['j1', { id: 'j1', buildingName: 'Flair House', jobSummary: 'Windows' }], ['j2', { id: 'j2', buildingName: 'Oak Court', jobSummary: 'Communal' }]])}
      visitStatusStyle={{ due: 'a', booked: 'b', completed: 'c', missed: 'd', cancelled: 'e' } as any}
      todayISO={DAY}
      selectedDateISO={null}
      onSelectDay={noop}
      onSelectVisit={noop}
      onDrop={() => noop}
      onReorderInCell={noop}
      reorderBlockedMessage={blocked}
      onToggleTechnicianActive={noop}
    />,
  );

test('FILTERED: chips keep their TRUE place in the row\'s whole day (not 1, 2, 3 of what is left after filtering)', () => {
  const all = [wv('1', { sortOrder: 1 }), wv('2', { sortOrder: 2 }), wv('3', { sortOrder: 4, jobId: 'j2' })];
  const acts = [sa('9', { sortOrder: 3 })];
  // Only Oak Court (3rd visit) and the activity are left after a search.
  const html = filteredGrid(all, [all[2]], acts, acts, 'blocked');
  assert.match(html, />3\.<\/span><span[^>]*>Act<\/span>Activity 9/, 'the activity is 3rd in Mo\'s day');
  assert.match(html, />4\.<\/span>Oak Court/, 'Oak Court is 4th in Mo\'s day, not 2nd');
  assert.doesNotMatch(html, />1\.<\/span>/);
  // An activity hidden by the search still counts for the numbers (allActivities).
  const searchHidesActivity = filteredGrid(all, [all[2]], acts, [], 'blocked');
  assert.match(searchHidesActivity, />4\.<\/span>Oak Court/);
  // Unassigned row too.
  const un = [wv('5', { technicianId: null, sortOrder: 1 }), wv('6', { technicianId: null, sortOrder: 2, jobId: 'j2' })];
  const unRow = filteredGrid(un, [un[1]], [], [], 'blocked');
  assert.match(unRow.slice(unRow.indexOf('data-testid="unassigned-row"')), />2\.<\/span>Oak Court/);
});

test('FILTERED: in-cell reordering is off, with a message; chips can still be dragged to another day or technician', () => {
  const all = [wv('1', { sortOrder: 1 }), wv('2', { sortOrder: 2 })];
  const msg = 'Reordering within a day is off while a search or Division filter is on';
  const blocked = filteredGrid(all, all, [], [], msg);
  assert.match(blocked, /role="note" data-testid="reorder-blocked-note"[^>]*>Reordering within a day is off/);
  assert.match(blocked, /data-item-key="visit:1" draggable="true"/, 'still draggable: moves to another day or technician keep working');
  assert.doesNotMatch(filteredGrid(all, all, [], [], null), /reorder-blocked-note/, 'no note when nothing is filtered');
  const code = src('src', 'components', 'calendar', 'ScheduleTechnicianGrid.tsx');
  assert.match(code, /if \(!sameCellDrag \|\| reorderBlockedMessage\) \{\n\s+if \(slotHere != null\) setDropAt\(null\);\n\s+return;/, 'no marker while blocked');
  // A same-cell drop while blocked still reaches the page, which refuses it with the message (never silent).
  const page = src('src', 'pages', 'ThisWeekPage.tsx');
  assert.match(page, /const filtersActive = q !== '' \|\| division !== 'Both';/);
  assert.match(page, /reorderBlockedMessage=\{filtersActive \? REORDER_BLOCKED_BY_FILTERS : null\}/);
  assert.match(page, /allActivities=\{activities\}/);
  assert.match(page, /if \(filtersActive\) \{\n\s+setBookingError\(REORDER_BLOCKED_BY_FILTERS\);\n\s+return;/, 'checked again in the handler');
  assert.match(page, /clear the filters to reorder\. Moving a visit to another day or technician still works\./);
});
