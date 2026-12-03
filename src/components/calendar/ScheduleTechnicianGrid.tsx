import { Fragment, useState } from 'react';
import type { JobRow, ScheduleActivity, Technician, VisitStatus, WeekVisit } from '../../domain/types';
import { isUnassignedVisit, isVisitParticipant, visitTechnicianNames } from '../../lib/visitTechnicians';
import { UNASSIGNED_ROW_ID, dayItemKey, mergeDayItems, type DayItem } from '../../lib/dayItems';
import { formatTimeRange } from '../../lib/timeRange';

const DAY_LABEL = new Intl.DateTimeFormat('en-GB', { weekday: 'long' });
const DAY_NUM = new Intl.DateTimeFormat('en-GB', { day: 'numeric' });

/** An activity chip is deliberately not a status colour: dashed + neutral reads as "not a job", and done is the one functional tone it uses. */
const ACTIVITY_CHIP = 'border-dashed border-neutral-400 bg-white text-ink';
const ACTIVITY_CHIP_DONE = 'border-dashed border-done bg-done/10 text-done-fg';

/**
 * The "By technician" arrangement — one row per technician, one column per
 * displayed day. Extracted verbatim (same props/behavior) from
 * ThisWeekPage.tsx's former inline JSX, restyled for the Schedule redesign
 * (today/selected-day treatment, clearer chip hierarchy). Presentational
 * only — every query/mutation stays in ThisWeekPage.tsx, per CLAUDE.md
 * section 12.
 *
 * Activities (non-job items) share each cell's running order with the jobs: one numbered sequence (every chip
 * shows its number, and its time when it has one - the time never orders it). A chip can be dragged up or down
 * within its own cell to change that order (onReorderInCell); dragged anywhere else it is a move, as before. Visits and activities with nobody
 * assigned are in the "Unassigned" row, which is always there: dropping a job on it books the visit with no
 * technician, and dragging a visit from it onto a technician's row assigns it (see ThisWeekPage's handleDrop).
 */
export default function ScheduleTechnicianGrid({
  days,
  technicians,
  visits,
  displayVisits,
  activities = [],
  jobById,
  visitStatusStyle,
  todayISO,
  selectedDateISO,
  onSelectDay,
  onSelectVisit,
  onSelectActivity,
  onDrop,
  onReorderInCell,
  reorderBlockedMessage = null,
  allActivities,
  onToggleTechnicianActive,
}: {
  days: Date[];
  technicians: Technician[];
  /** The technician's true, unfiltered visit set — used only for the workload count, never for which chips render. */
  visits: WeekVisit[];
  /** Search/Division-narrowed visits — what actually renders as chips. */
  displayVisits: WeekVisit[];
  /** Search-narrowed activities to render as chips (cancelled ones are never shown here). Optional: omitted = none. */
  activities?: ScheduleActivity[];
  jobById: Map<string, JobRow>;
  visitStatusStyle: Record<VisitStatus, string>;
  todayISO: string;
  selectedDateISO: string | null;
  /** technicianId is passed whenever the click originated from a specific technician's row/cell (or its "+" affordance) — omitted from the day-header click, which isn't tied to any one technician. */
  onSelectDay: (dateISO: string, technicianId?: string) => void;
  onSelectVisit: (jobId: string) => void;
  /** Opens an activity for editing (in the day drawer). */
  onSelectActivity?: (activity: ScheduleActivity) => void;
  /**
   * Handles a drop on this technician's cell for the given date — the
   * returned handler itself decides whether this is a new job booking or an
   * already-booked visit being rescheduled (by which mime type the drag
   * carries), so this component doesn't need to know the difference; see
   * ThisWeekPage.tsx's handleDrop. The "Unassigned" row passes UNASSIGNED_ROW_ID.
   */
  onDrop: (technicianId: string, dateISO: string) => (e: React.DragEvent) => void;
  /**
   * A chip dropped anywhere in its OWN cell: a change of order, not a move. `cellItems` are the cell's items as shown,
   * `newIndex` the dragged item's position among them afterwards. Called for every such drop - also when the position is
   * unchanged or reordering is off (reorderBlockedMessage) - so the page can always say what happened. Omitted = no
   * in-cell reordering.
   */
  onReorderInCell?: (dateISO: string, cellItems: DayItem[], draggedKey: string, newIndex: number) => void;
  /** When set (a search or Division filter is on), dragging up/down within a cell is off and this is shown above the grid. */
  reorderBlockedMessage?: string | null;
  /**
   * Every activity in the period, NOT narrowed by search - used only for the order numbers, so a chip always shows its
   * true place in that row's day even when the grid is filtered. Omitted = `activities`.
   */
  allActivities?: ScheduleActivity[];
  onToggleTechnicianActive: (id: string, isActive: boolean) => void;
}) {
  const technicianById = new Map(technicians.map((t) => [t.id, t]));
  // Drag-to-reorder state (display only): which chip is being dragged and from which cell, and where it would land.
  const [dragging, setDragging] = useState<{ key: string; cellKey: string } | null>(null);
  const [dropAt, setDropAt] = useState<{ cellKey: string; index: number } | null>(null);
  const endDrag = () => {
    setDragging(null);
    setDropAt(null);
  };
  const toISODate = (d: Date) => {
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${d.getFullYear()}-${month}-${day}`;
  };

  // `?? []`: activities restored from a cache written before they existed must not crash the grid.
  const liveActivities = (activities ?? []).filter((a) => (a.cancelledAt ?? null) == null);
  const allLiveActivities = (allActivities ?? activities ?? []).filter((a) => (a.cancelledAt ?? null) == null);
  const dayISOs = new Set(days.map(toISODate));
  // Rows: active technicians only. A deactivated technician (reactivated from the Users screen, not here) is shown only while they
  // still have a visit or an activity in the period on screen - otherwise that work would have no row to appear in. Their data is
  // never touched; this only decides which rows are drawn. (technicianById above keeps everyone, for names on shared visits.)
  // The "Unassigned" row is for work that still needs someone: a completed visit with nobody on it (work the office
  // recorded and reported itself) is left out here - it is unchanged, and still on Month view, the day list, the job
  // drawer and its report screens.
  const needsTechnician = (v: WeekVisit) => isUnassignedVisit(v) && v.status !== 'completed';
  const rowTechnicians = technicians.filter(
    (t) =>
      t.isActive ||
      visits.some((v) => isVisitParticipant(v, t.id)) ||
      displayVisits.some((v) => isVisitParticipant(v, t.id)) ||
      liveActivities.some((a) => a.technicianId === t.id && dayISOs.has(a.scheduledDate)),
  );

  /** The order number every chip shows, before its name. */
  const orderBadge = (orderIndex: number) => (
    <span title="Order for this row today" className="mr-1 font-bold tabular-nums">
      {orderIndex + 1}.
    </span>
  );
  /**
   * The time, when the item has one, on its own small line under the name - so a time never pushes the building name
   * out of a narrow Week-view chip. Compact: "09:30" or "09:30–10:00".
   */
  const timeLine = (start: string | null | undefined, end: string | null | undefined) =>
    start ? (
      <span data-testid="chip-time" className="block truncate text-[10px] tabular-nums opacity-80">
        {end ? `${start}\u2013${end}` : start}
      </span>
    ) : null;

  /**
   * Where a same-cell drag would land, from the pointer: before the first chip whose middle is below the pointer, or at the
   * end when the pointer is below every chip's middle (the upper half of a chip = before it, the lower half = after it). It
   * is worked out against the cell's chips as they are on screen - the marker never moves them (see markerStyle) - so the
   * slot the marker shows is exactly where the item lands, wherever in the cell it is dropped.
   */
  const slotAt = (cell: HTMLElement, clientY: number) => {
    const chips = [...cell.querySelectorAll<HTMLElement>('[data-testid="schedule-chip"]')];
    const i = chips.findIndex((c) => {
      const r = c.getBoundingClientRect();
      return clientY < r.top + r.height / 2;
    });
    return i === -1 ? chips.length : i;
  };
  /** The insertion marker: a bar drawn as a shadow on the chip's top or bottom edge, in the gap - it takes no space. */
  const markerStyle = (edge: 'top' | 'bottom' | null) =>
    edge ? { boxShadow: `0 ${edge === 'top' ? '-3px' : '3px'} 0 0 var(--color-teal)` } : undefined;

  const renderChip = (item: DayItem, cellKey: string, position: number, markerEdge: 'top' | 'bottom' | null) => {
    const key = dayItemKey(item);
    const startDrag = (e: React.DragEvent, mime: string) => {
      e.stopPropagation();
      e.dataTransfer.setData(mime, item.id);
      setDragging({ key, cellKey });
    };
    const beingDragged = dragging?.key === key && dragging.cellKey === cellKey;
    if (item.kind === 'activity') {
      const a = item.activity;
      const done = (a.doneAt ?? null) != null;
      const time = formatTimeRange(a.startTime ?? null, a.endTime ?? null);
      return (
        <div
          key={`a-${a.id}`}
          data-testid="schedule-chip"
          data-item-key={key}
          draggable
          onDragStart={(e) => startDrag(e, 'application/x-activity-id')}
          onDragEnd={endDrag}
          data-reorder-marker={markerEdge ?? undefined}
          style={markerStyle(markerEdge)}
          onClick={(e) => {
            e.stopPropagation();
            onSelectActivity?.(a);
          }}
          className={`cursor-grab truncate rounded-md border px-1.5 py-1 text-[11px] leading-tight active:cursor-grabbing ${done ? ACTIVITY_CHIP_DONE : ACTIVITY_CHIP} ${beingDragged ? 'opacity-50' : ''}`}
          title={`Activity: ${a.description}${a.location ? ` · ${a.location}` : ''}${time ? ` · ${time}` : ''}${done ? ' · Done' : ''}`}
        >
          {orderBadge(position - 1)}
          <span className="mr-1 border border-current px-0.5 font-heading text-[8px] font-semibold tracking-[0.08em] uppercase opacity-70">Act</span>
          {a.description}
          {done && <span className="ml-1">✓</span>}
          {timeLine(a.startTime, a.endTime)}
        </div>
      );
    }

    const v = item.visit;
    const job = jobById.get(v.jobId);
    // Only 'due'/'booked' visits can be dragged (to another day, another row, or up/down in their own cell) - see
    // MonthGrid.tsx's identical rule. A completed or missed visit keeps its place; others can still move around it.
    const draggableChip = v.status === 'due' || v.status === 'booked';
    const teamNames = visitTechnicianNames(v, technicianById);
    const isMulti = teamNames.length > 1;
    const time = formatTimeRange(v.startTime ?? null, v.endTime ?? null);
    return (
      <div
        key={`v-${v.id}`}
        data-testid="schedule-chip"
        data-item-key={key}
        draggable={draggableChip}
        onDragStart={draggableChip ? (e) => startDrag(e, 'application/x-visit-id') : undefined}
        onDragEnd={endDrag}
        data-reorder-marker={markerEdge ?? undefined}
        style={markerStyle(markerEdge)}
        onClick={(e) => {
          e.stopPropagation();
          onSelectVisit(v.jobId);
        }}
        className={`truncate rounded-md border px-1.5 py-1 text-[11px] leading-tight ${draggableChip ? 'cursor-grab active:cursor-grabbing' : 'cursor-pointer'} ${visitStatusStyle[v.status]} ${beingDragged ? 'opacity-50' : ''}`}
        title={`${job ? `${job.jobSummary} · ${job.buildingName}` : v.jobId}${time ? ` · ${time}` : ''}${isMulti ? ` · With: ${teamNames.join(', ')}` : ''}`}
      >
        {orderBadge(position - 1)}
        {job ? job.buildingName : 'Job'}
        {isMulti && (
          <span className="ml-1 rounded-sm border border-current px-1 text-[9.5px] font-semibold opacity-80">
            {teamNames.length} techs
          </span>
        )}
        {timeLine(v.startTime, v.endTime)}
      </div>
    );
  };

  /**
   * renderCell's `fullRow`: the row's whole day, unfiltered, in order - the source of each chip's number, so a filtered
   * cell still says "3." for the 3rd item of that technician's day (not "1." for the first one left after filtering).
   */
  const renderCell = (
    rowKey: string,
    rowId: string,
    rowName: string,
    cellDateISO: string,
    items: DayItem[],
    onCellSelectTechnician: string | undefined,
    fullRow: DayItem[],
  ) => {
    const positionOf = new Map(fullRow.map((it, i) => [dayItemKey(it), i + 1]));
    const isToday = cellDateISO === todayISO;
    const isSelected = cellDateISO === selectedDateISO;
    const cellKey = `${rowId}|${cellDateISO}`;
    // A chip of THIS cell is being dragged: dropping it anywhere in the cell is a change of order, not a move.
    const sameCellDrag = dragging != null && dragging.cellKey === cellKey && onReorderInCell != null;
    const slotHere = dropAt?.cellKey === cellKey ? dropAt.index : null;
    // The marker sits on the top edge of the chip the item would go before, or the bottom edge of the last chip (end).
    const markerEdgeFor = (index: number): 'top' | 'bottom' | null =>
      slotHere == null ? null : slotHere === index ? 'top' : slotHere === items.length && index === items.length - 1 ? 'bottom' : null;
    const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      // No marker while reordering is off (filters) or when the drag came from another cell (that drop is a move).
      if (!sameCellDrag || reorderBlockedMessage) {
        if (slotHere != null) setDropAt(null);
        return;
      }
      const slot = slotAt(e.currentTarget, e.clientY);
      if (slot !== slotHere) setDropAt({ cellKey, index: slot });
    };
    const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
      if (!sameCellDrag || !dragging) {
        onDrop(rowId, cellDateISO)(e); // a move to this row/day, or a new booking - exactly as before
        return;
      }
      e.preventDefault();
      const from = items.findIndex((it) => dayItemKey(it) === dragging.key);
      const slot = slotHere ?? slotAt(e.currentTarget, e.clientY);
      // A slot is a gap between chips; once the dragged chip is taken out, the gaps after it shift up by one.
      const newIndex = from !== -1 && slot > from ? slot - 1 : slot;
      const draggedKey = dragging.key;
      endDrag();
      // Always reported - also "nothing changed" and "reordering is off" - so a drop never silently does nothing.
      onReorderInCell!(cellDateISO, items, draggedKey, newIndex);
    };
    return (
      <div
        key={`${rowKey}-${cellDateISO}`}
        data-testid="schedule-cell"
        onDragOver={handleDragOver}
        onDrop={handleDrop}
        onClick={() => onSelectDay(cellDateISO, onCellSelectTechnician)}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') onSelectDay(cellDateISO, onCellSelectTechnician);
        }}
        className={`group relative cursor-pointer border-b border-l border-neutral-300 px-2 py-2 transition-colors hover:bg-neutral-100 ${
          isToday ? 'bg-teal-100/40' : ''
        } ${isSelected ? 'ring-1 ring-inset ring-teal' : ''}`}
      >
        {/* A reserved, always-present strip — never overlaps a chip below it, whether the
            cell is empty or already has bookings (see req. 7: the "+" must never sit on
            top of a booking card). Invisible until hover/focus reveals the button itself. */}
        <div className="flex h-4 items-center justify-end">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onSelectDay(cellDateISO, onCellSelectTechnician);
            }}
            aria-label={`Add booking for ${rowName} on ${cellDateISO}`}
            title="Add booking"
            className="flex h-4 w-4 cursor-pointer items-center justify-center border border-teal bg-white text-[11px] leading-none font-semibold text-teal-700 opacity-0 hover:bg-teal-100 focus:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100"
          >
            +
          </button>
        </div>
        {items.length === 0 ? (
          <span className="text-[11px] text-neutral-400">Free</span>
        ) : (
          <div className="flex flex-col gap-1">
            {items.map((item, orderIndex) => renderChip(item, cellKey, positionOf.get(dayItemKey(item)) ?? orderIndex + 1, markerEdgeFor(orderIndex)))}
          </div>
        )}
      </div>
    );
  };

  return (
    <>
      {reorderBlockedMessage && (
        <div role="note" data-testid="reorder-blocked-note" className="mb-2 border border-due bg-due/10 px-3 py-1.5 text-[12px] text-due-fg">
          {reorderBlockedMessage}
        </div>
      )}
      <div className="overflow-hidden rounded-lg border border-neutral-300 bg-white">
        <div
          className={`grid ${days.length === 1 ? 'grid-cols-[180px_minmax(0,1fr)]' : 'grid-cols-[180px_repeat(6,minmax(0,1fr))]'}`}
        >
          <div className="border-b border-neutral-300 bg-neutral-100 px-3 py-2.5 font-heading text-[10px] font-semibold tracking-[0.14em] text-neutral-500 uppercase">
            Technician
          </div>
          {days.map((d) => {
            const headerDateISO = toISODate(d);
            const isToday = headerDateISO === todayISO;
            return (
              <div
                key={d.toISOString()}
                onClick={() => onSelectDay(headerDateISO)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') onSelectDay(headerDateISO);
                }}
                title="Open this day"
                className={`cursor-pointer border-b border-l border-neutral-300 px-3 py-2.5 text-center font-heading text-[10px] font-semibold tracking-[0.1em] uppercase hover:bg-neutral-200 ${
                  isToday ? 'bg-teal-100 text-teal-700' : 'bg-neutral-100 text-neutral-500'
                }`}
              >
                {DAY_LABEL.format(d)} <span className="tabular-nums normal-case">{DAY_NUM.format(d)}</span>
              </div>
            );
          })}

          {rowTechnicians.map((technician) => {
            // A multi-technician visit appears in EVERY participant's row (primary and additional alike).
            const technicianVisits = visits.filter((v) => isVisitParticipant(v, technician.id));
            const technicianDisplayVisits = displayVisits.filter((v) => isVisitParticipant(v, technician.id));
            const technicianActivities = liveActivities.filter((a) => a.technicianId === technician.id);
            return (
              <Fragment key={technician.id}>
                <div
                  className={`flex items-center gap-2 border-b border-neutral-300 px-3 py-2.5 text-[13px] ${
                    technician.isActive ? '' : 'text-neutral-400'
                  }`}
                >
                  <span className="font-semibold text-ink">{technician.name}</span>
                  <span
                    title="Real visit count for this period — not a capacity estimate (activities are not counted)"
                    className="ml-auto border border-neutral-300 bg-neutral-100 px-1.5 py-0.5 text-[10.5px] text-neutral-600 tabular-nums"
                  >
                    {technicianVisits.length}
                  </span>
                  {technician.isActive ? (
                    <button
                      onClick={() => onToggleTechnicianActive(technician.id, false)}
                      className="cursor-pointer text-[10.5px] text-teal-700 hover:underline"
                    >
                      Deactivate
                    </button>
                  ) : (
                    // Only here because they still have work in this period; reactivating happens on the Users screen.
                    <span
                      data-testid="inactive-technician-tag"
                      title="Deactivated - shown only because they still have work in this period. Reactivate them from the Users screen."
                      className="border border-neutral-300 px-1.5 py-0.5 text-[10.5px] text-neutral-500"
                    >
                      Inactive
                    </span>
                  )}
                </div>
                {days.map((d) => {
                  const cellDateISO = toISODate(d);
                  // Running order within the day (manual order first, then creation time) - jobs and activities in one
                  // sequence, the same order the technician sees.
                  const items = mergeDayItems(
                    technicianDisplayVisits.filter((v) => v.scheduledDate === cellDateISO),
                    technicianActivities.filter((a) => a.scheduledDate === cellDateISO),
                  );
                  const fullRow = mergeDayItems(
                    technicianVisits.filter((v) => v.scheduledDate === cellDateISO),
                    allLiveActivities.filter((a) => a.technicianId === technician.id && a.scheduledDate === cellDateISO),
                  );
                  return renderCell(technician.id, technician.id, technician.name, cellDateISO, items, technician.id, fullRow);
                })}
              </Fragment>
            );
          })}

          <Fragment key={UNASSIGNED_ROW_ID}>
            <div
              data-testid="unassigned-row"
              title="Visits booked without a technician, and unassigned activities. Technicians can't see these until one is assigned - drag a visit onto a technician's row to assign it."
              className="flex items-center gap-2 border-b border-neutral-300 bg-neutral-100/60 px-3 py-2.5 text-[13px]"
            >
              <span className="font-semibold text-neutral-600 italic">Unassigned</span>
              <span
                title="Visits still needing a technician in this period (completed ones and activities are not counted)"
                className="ml-auto border border-neutral-300 bg-white px-1.5 py-0.5 text-[10.5px] text-neutral-600 tabular-nums"
              >
                {visits.filter(needsTechnician).length}
              </span>
            </div>
            {days.map((d) => {
              const cellDateISO = toISODate(d);
              const items = mergeDayItems(
                displayVisits.filter((v) => needsTechnician(v) && v.scheduledDate === cellDateISO),
                liveActivities.filter((a) => a.technicianId == null && a.scheduledDate === cellDateISO),
              );
              const fullRow = mergeDayItems(
                visits.filter((v) => needsTechnician(v) && v.scheduledDate === cellDateISO),
                allLiveActivities.filter((a) => a.technicianId == null && a.scheduledDate === cellDateISO),
              );
              return renderCell(UNASSIGNED_ROW_ID, UNASSIGNED_ROW_ID, 'Unassigned', cellDateISO, items, undefined, fullRow);
            })}
          </Fragment>
        </div>

        {technicians.length === 0 ? (
          <div className="border-t border-neutral-300 bg-white px-5 py-10 text-center">
            <div className="font-heading text-[11px] font-semibold tracking-[0.13em] text-neutral-500 uppercase">
              No technicians have been set up yet
            </div>
            <div className="mt-1.5 text-[13px] text-neutral-600">Add a technician to start booking visits.</div>
          </div>
        ) : (
          !technicians.some((t) => t.isActive) && (
            <div className="border-t border-due bg-due/10 px-5 py-3 text-center">
              <div className="font-heading text-[11px] font-semibold tracking-[0.13em] text-due-fg uppercase">
                No active technicians available
              </div>
              <div className="mt-1.5 text-[13px] text-neutral-700">
                Every technician is currently deactivated — reactivate one from the Users screen before assigning new visits.
                Existing bookings are still shown above.
              </div>
            </div>
          )
        )}
      </div>
    </>
  );
}
