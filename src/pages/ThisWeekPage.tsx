import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import {
  assignVisitTechnician,
  createTechnician,
  createVisit,
  listTechnicians,
  listVisitsForRange,
  moveVisit,
  rescheduleVisit,
  saveDayItemOrder,
  setTechnicianActive,
} from '../repository/techniciansRepository';
import { listJobRows } from '../repository/jobsRepository';
import { listActivitiesForRange, moveActivity } from '../repository/activitiesRepository';
import { setUserActive } from '../repository/usersRepository';
import type { JobRow, ScheduleActivity, WeekVisit } from '../domain/types';
import { isUnassignedVisit, isVisitParticipant, visitTechnicianNames } from '../lib/visitTechnicians';
import { UNASSIGNED_ROW_ID, dayItemKey, isLiveDayItem, mergeDayItems, moveWithinCell, type DayItem } from '../lib/dayItems';
import JobInspectorDrawer from '../components/jobs/JobInspectorDrawer';
import MonthGrid, { type MonthGridDay } from '../components/calendar/MonthGrid';
import ScheduleTechnicianGrid from '../components/calendar/ScheduleTechnicianGrid';
import ScheduleDayDrawer from '../components/calendar/ScheduleDayDrawer';
import ScheduleHeader from '../components/calendar/ScheduleHeader';
import ScheduleToolbar from '../components/calendar/ScheduleToolbar';
import { assertNoPlanBookingConflict } from '../components/routePlanning/usePlanBookingConflict';

const DAY_LABEL = new Intl.DateTimeFormat('en-GB', { weekday: 'long' });
const RANGE_FORMAT = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
const MONTH_LABEL_FORMAT = new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric' });

/**
 * The drag-source panel's two groups — deliberately distinct labels, never
 * "due", since 'unscheduled' carries no stored evidence of when (or whether)
 * a job is actually due, only that nothing has ever been booked for it. See
 * the Calendar plan's §3.3 for the full rationale.
 */
const VISIT_STATUS_STYLE: Record<WeekVisit['status'], string> = {
  due: 'border-neutral-400 bg-neutral-200 text-neutral-700',
  booked: 'border-teal bg-teal-100 text-teal-700',
  completed: 'border-teal-700 bg-teal-700 text-white',
  missed: 'border-missed bg-missed/10 text-missed-fg',
  cancelled: 'border-neutral-300 bg-neutral-100 text-neutral-400 line-through',
};

/** Formats a Date's own LOCAL calendar day — never `.toISOString()` here, which converts to UTC and would shift the date in any timezone ahead of UTC (see scheduleFormat.ts's toISODate for the same fix, applied twice already this project). */
function toISODate(d: Date): string {
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${month}-${day}`;
}

/**
 * Earliest overdue scheduled_date for this job, or '' if none — used only to
 * sort the "Overdue" drag panel (most-overdue-first). Distinct from
 * mapJobRow.ts's own overdue selection (which picks the most *recent*
 * overdue date to display as nextDueLabel) — this picks the oldest, because
 * sorting and labeling are different concerns.
 */
function earliestOverdueDate(job: JobRow, todayISO: string): string {
  const dates = job.visits
    .filter((v) => v.scheduledDate != null && v.scheduledDate < todayISO && (v.status === 'due' || v.status === 'booked'))
    .map((v) => v.scheduledDate!)
    .sort();
  return dates[0] ?? '';
}

/**
 * A real calendar month's days, Monday-start, padded to complete weeks —
 * pure calendar arithmetic against `monthOffset`, exactly analogous to
 * workWeek()'s `weekOffset`. Leading/trailing days from the adjacent month
 * are real, valid dates (rendered muted, still a valid drop target) —
 * never a claim that they belong to the displayed month.
 */
function monthGridDays(monthOffset: number): MonthGridDay[] {
  const today = new Date();
  const first = new Date(today.getFullYear(), today.getMonth() + monthOffset, 1);
  const year = first.getFullYear();
  const month = first.getMonth();
  const lastOfMonth = new Date(year, month + 1, 0);

  const leadingCount = (first.getDay() + 6) % 7; // days back to the preceding Monday
  const trailingCount = (7 - ((lastOfMonth.getDay() + 6) % 7) - 1 + 7) % 7; // days forward to the following Sunday

  const gridStart = new Date(year, month, 1 - leadingCount);
  const totalDays = leadingCount + lastOfMonth.getDate() + trailingCount;

  return Array.from({ length: totalDays }, (_, i) => {
    const date = new Date(gridStart);
    date.setDate(gridStart.getDate() + i);
    return { date, dateISO: toISODate(date), inMonth: date.getMonth() === month };
  });
}

/** Monday–Saturday of the week `weekOffset` weeks from the current real week — the design's "6 working days". Never derived from job frequency. */
function workWeek(weekOffset: number): Date[] {
  const today = new Date();
  const day = today.getDay(); // 0=Sun..6=Sat
  const mondayOffset = day === 0 ? -6 : 1 - day;
  const monday = new Date(today);
  monday.setDate(today.getDate() + mondayOffset + weekOffset * 7);
  monday.setHours(0, 0, 0, 0);
  return Array.from({ length: 6 }, (_, i) => {
    const d = new Date(monday);
    d.setDate(monday.getDate() + i);
    return d;
  });
}

/** A drop that changes nothing (back where it was) - said, so a drop never silently does nothing. */
const NOTHING_CHANGED = 'Dropped where it already was - nothing changed.';
/** The dragged item is no longer in what Schedule has loaded (removed or changed meanwhile). */
const STALE_DROP = 'That item is no longer on the schedule as shown. Refresh and try again.';

/** Shown while a search or Division filter is on: reordering within a day needs the whole day on screen. */
const REORDER_BLOCKED_BY_FILTERS =
  'Reordering within a day is off while a search or Division filter is on - clear the filters to reorder. Moving a visit to another day or technician still works.';

export default function ThisWeekPage() {
  const [mode, setMode] = useState<'day' | 'week' | 'month'>('week');
  const [weekOffset, setWeekOffset] = useState(0);
  const [monthOffset, setMonthOffset] = useState(0);
  const [dayOffset, setDayOffset] = useState(0);
  const [manageTechniciansOpen, setManageTechniciansOpen] = useState(false);
  const [newTechnicianName, setNewTechnicianName] = useState('');
  const [bookingError, setBookingError] = useState<string | null>(null);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [prefilledTechnicianId, setPrefilledTechnicianId] = useState<string | null>(null);
  // Set when an activity chip was clicked: the day drawer opens straight into editing that activity.
  const [selectedActivityId, setSelectedActivityId] = useState<string | null>(null);
  const [pendingDrop, setPendingDrop] = useState<{ jobId: string; date: string } | null>(null);
  const [pendingTechnicianId, setPendingTechnicianId] = useState('');
  const [searchParams, setSearchParams] = useSearchParams();
  const [bookedToast, setBookedToast] = useState<string | null>(null);
  const bookedToastTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const queryClient = useQueryClient();
  const days = useMemo(() => workWeek(weekOffset), [weekOffset]);
  const startDate = toISODate(days[0]);
  const endDate = toISODate(days[days.length - 1]);
  const monthDays = useMemo(() => monthGridDays(monthOffset), [monthOffset]);
  const monthStartDate = monthDays[0].dateISO;
  const monthEndDate = monthDays[monthDays.length - 1].dateISO;
  const monthAnchorDate = useMemo(() => {
    const today = new Date();
    return new Date(today.getFullYear(), today.getMonth() + monthOffset, 1);
  }, [monthOffset]);
  const dayViewDate = useMemo(() => {
    const d = new Date();
    d.setDate(d.getDate() + dayOffset);
    d.setHours(0, 0, 0, 0);
    return d;
  }, [dayOffset]);
  const dayISO = toISODate(dayViewDate);
  const technicianDisplayDays = mode === 'day' ? [dayViewDate] : days;
  const rangeStartDate = mode === 'month' ? monthStartDate : mode === 'day' ? dayISO : startDate;
  const rangeEndDate = mode === 'month' ? monthEndDate : mode === 'day' ? dayISO : endDate;
  const todayISO = toISODate(new Date());
  /** Division has one home — the left rail's control (NavRail.tsx). This page only ever reads the shared URL param, never renders its own toggle for it (tried and removed per feedback). */
  const division = searchParams.get('division') ?? 'Both';
  const q = (searchParams.get('q') ?? '').trim().toLowerCase();
  // While a search or Division filter narrows the grid, a cell shows only part of a technician's day, so dragging up/down
  // in it is turned off (moving to another day or technician still works) - see REORDER_BLOCKED_BY_FILTERS.
  const filtersActive = q !== '' || division !== 'Both';

  const dateRangeLabel =
    mode === 'month'
      ? MONTH_LABEL_FORMAT.format(monthAnchorDate)
      : mode === 'day'
        ? `${DAY_LABEL.format(dayViewDate)} ${RANGE_FORMAT.format(dayViewDate)}`
        : `${RANGE_FORMAT.format(days[0])} – ${RANGE_FORMAT.format(days[days.length - 1])}`;
  const isAtToday = mode === 'month' ? monthOffset === 0 : mode === 'day' ? dayOffset === 0 : weekOffset === 0;
  const datePickerValue = mode === 'month' ? toISODate(monthAnchorDate) : mode === 'day' ? dayISO : startDate;

  const setQuery = (value: string) => {
    const next = new URLSearchParams(searchParams);
    if (value) next.set('q', value);
    else next.delete('q');
    setSearchParams(next, { replace: true });
  };

  const handlePrev = () => {
    if (mode === 'month') setMonthOffset((m) => m - 1);
    else if (mode === 'day') setDayOffset((d) => d - 1);
    else setWeekOffset((w) => w - 1);
  };
  const handleNext = () => {
    if (mode === 'month') setMonthOffset((m) => m + 1);
    else if (mode === 'day') setDayOffset((d) => d + 1);
    else setWeekOffset((w) => w + 1);
  };
  const handleToday = () => {
    if (mode === 'month') setMonthOffset(0);
    else if (mode === 'day') setDayOffset(0);
    else setWeekOffset(0);
  };

  /** Jumps the current mode's own offset to an arbitrary picked date — never mixes offsets across modes (picking a date in Month mode only ever changes monthOffset, etc.). */
  const handleDatePick = (value: string) => {
    if (!value) return;
    const picked = new Date(`${value}T00:00:00`);
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    if (mode === 'day') {
      setDayOffset(Math.round((picked.getTime() - today.getTime()) / 86400000));
      return;
    }

    const mondayOf = (d: Date) => {
      const monday = new Date(d);
      const dow = d.getDay();
      monday.setDate(d.getDate() + (dow === 0 ? -6 : 1 - dow));
      return monday;
    };

    if (mode === 'week') {
      setWeekOffset(Math.round((mondayOf(picked).getTime() - mondayOf(today).getTime()) / (7 * 86400000)));
    } else {
      setMonthOffset((picked.getFullYear() - today.getFullYear()) * 12 + (picked.getMonth() - today.getMonth()));
    }
  };

  const {
    data: technicians = [],
    isLoading: techniciansLoading,
    isError: techniciansError,
    error: techniciansErrorObj,
  } = useQuery({ queryKey: ['technicians'], queryFn: listTechnicians });
  const {
    data: visits = [],
    isLoading: visitsLoading,
    isError: visitsError,
    error: visitsErrorObj,
  } = useQuery({
    queryKey: ['visits', rangeStartDate, rangeEndDate],
    queryFn: () => listVisitsForRange(rangeStartDate, rangeEndDate),
  });
  // Activities (non-job items) for the same range. Deliberately NOT part of the loading/error gating below:
  // if this query fails the schedule still shows every job exactly as before, just without activities.
  const { data: activities = [] } = useQuery({
    queryKey: ['activities', rangeStartDate, rangeEndDate],
    queryFn: () => listActivitiesForRange(rangeStartDate, rangeEndDate),
  });
  const {
    data: jobRows = [],
    isLoading: jobRowsLoading,
    isError: jobRowsError,
    error: jobRowsErrorObj,
  } = useQuery({ queryKey: ['jobRows'], queryFn: listJobRows });

  const createTechnicianMutation = useMutation({
    mutationFn: (name: string) => createTechnician(name),
    onSuccess: () => {
      setNewTechnicianName('');
      queryClient.invalidateQueries({ queryKey: ['technicians'] });
    },
  });

  const toggleActiveMutation = useMutation({
    mutationFn: ({ id, isActive }: { id: string; isActive: boolean }) => setTechnicianActive(id, isActive),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['technicians'] }),
  });

  /**
   * A technician linked to a real login (technician.appUserId set — created
   * via the Users screen) must be activated/deactivated through the same
   * admin-users Edge Function the Users screen itself uses, which keeps
   * BOTH technicians.is_active and that login's own app_users.is_active in
   * sync. Reusing plain setTechnicianActive for a linked technician would
   * silently desync them: a manager's client-side session has no write
   * access to another user's app_users row at all (only self_select RLS),
   * so the login side would never actually change, and the person would
   * become invisible/stuck on the Users screen despite Schedule showing
   * them as active — exactly the bug this fixes.
   */
  const setLinkedUserActiveMutation = useMutation({
    mutationFn: ({ appUserId, isActive }: { appUserId: string; isActive: boolean }) => setUserActive(appUserId, isActive),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['technicians'] });
      queryClient.invalidateQueries({ queryKey: ['users'] });
    },
  });

  /**
   * Transient confirmation that a drag actually booked the visit — same
   * pattern as JobsGrid.tsx's "Saved" toast. Exists specifically because a
   * job dragged off "Jobs to book" just disappears from that list the
   * instant it's booked (its derived status is no longer unbooked/overdue),
   * which with no other feedback can read as "did that work, or did I lose
   * it?" — see the read-only audit that confirmed nothing is ever deleted.
   */
  const showBookedToast = (message: string) => {
    if (bookedToastTimeoutRef.current) clearTimeout(bookedToastTimeoutRef.current);
    setBookedToast(message);
    bookedToastTimeoutRef.current = setTimeout(() => setBookedToast(null), 2500);
  };

  useEffect(() => {
    return () => {
      if (bookedToastTimeoutRef.current) clearTimeout(bookedToastTimeoutRef.current);
    };
  }, []);

  const bookMutation = useMutation({
    // technicianId null = booked unassigned (dropped on the "Unassigned" row); a technician is assigned later.
    // A job waiting in that month's active route plan is booked by publishing the plan - refused here with the reason.
    mutationFn: async ({ jobId, technicianId, date }: { jobId: string; technicianId: string | null; date: string }) => {
      await assertNoPlanBookingConflict(jobId, date);
      return createVisit(jobId, technicianId, date);
    },
    onSuccess: (_data, variables) => {
      setBookingError(null);
      setPendingDrop(null);
      setPendingTechnicianId('');
      queryClient.invalidateQueries({ queryKey: ['jobRows'] });
      queryClient.invalidateQueries({ queryKey: ['visits'] });
      const jobSummary = jobById.get(variables.jobId)?.jobSummary;
      const unassigned = variables.technicianId == null ? ' (unassigned)' : '';
      showBookedToast(jobSummary ? `Booked — ${jobSummary}${unassigned}` : `Booked${unassigned}`);
    },
    onError: (err) => setBookingError(err instanceof Error ? err.message : 'Failed to book visit.'),
  });

  /**
   * Reschedules an already-booked visit to a new date (dragged from one
   * calendar day to another) — updates the same visit row by id via
   * rescheduleVisit(), never createVisit(), so this can never create a
   * duplicate. Reuses the exact same ['jobRows']/['visits'] invalidation as
   * every other booking mutation, so Month Matrix, All Live Jobs, and the
   * technician app's Today/Upcoming all pick up the new date the same way
   * they already pick up a brand-new booking.
   */
  const rescheduleMutation = useMutation({
    mutationFn: ({ visitId, date }: { visitId: string; date: string }) => rescheduleVisit(visitId, date),
    onSuccess: () => {
      setBookingError(null);
      queryClient.invalidateQueries({ queryKey: ['jobRows'] });
      queryClient.invalidateQueries({ queryKey: ['visits'] });
    },
    onError: (err) => setBookingError(err instanceof Error ? err.message : 'Failed to reschedule visit.'),
  });

  /**
   * Reassigns an existing visit's technician (drag-and-drop onto a
   * different technician's row) — the exact same assignVisitTechnician()
   * VisitRow.tsx already uses for its own dropdown, just wired to a
   * useMutation instance here since hooks are component-scoped. Never
   * creates a visit; never touches job_id/status/price_charged. The
   * server-side prevent_technician_reassignment_after_report and
   * prevent_visit_assignment_to_inactive_technician triggers are the final
   * backstop regardless of what this component checks beforehand.
   */
  const assignTechnicianMutation = useMutation({
    mutationFn: ({ visitId, technicianId }: { visitId: string; technicianId: string | null }) =>
      assignVisitTechnician(visitId, technicianId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['jobRows'] });
      queryClient.invalidateQueries({ queryKey: ['visits'] });
    },
  });

  /**
   * Drag-and-drop of an activity: its date and/or assignee change in ONE update, so a drop can never
   * half-apply (unlike a job, an activity has no report that could block a reassignment). Its time is kept;
   * the database clears its order when the date changes and its "done" when the assignee changes.
   */
  const moveActivityMutation = useMutation({
    mutationFn: ({ activityId, change }: { activityId: string; change: { scheduledDate?: string; technicianId?: string | null } }) =>
      moveActivity(activityId, change),
    onSuccess: () => {
      setBookingError(null);
      queryClient.invalidateQueries({ queryKey: ['activities'] });
    },
    onError: (err) => setBookingError(err instanceof Error ? err.message : 'Failed to move activity.'),
  });

  const activeTechnicians = useMemo(() => technicians.filter((t) => t.isActive), [technicians]);

  /**
   * A visit dropped on a different technician's row (or the "Unassigned" row) AND a different day: technician and
   * date change in ONE database update (moveVisit), so the visit can never end up half-moved - new technician on
   * the old day. If it is refused (a report exists, an inactive technician...), nothing changed and the message says
   * so. The grid is refreshed whether it saved or not, so it always shows what the database actually holds.
   */
  const moveVisitMutation = useMutation({
    mutationFn: ({ visitId, technicianId, date }: { visitId: string; technicianId: string | null; date: string }) =>
      moveVisit(visitId, technicianId, date),
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['jobRows'] });
      queryClient.invalidateQueries({ queryKey: ['visits'] });
    },
  });

  /**
   * Reassigns a visit to a different technician (or to nobody) - and, when the day changed too, moves it in the
   * same single update (see moveVisitMutation above). A same-day drop is the plain technician change, as before.
   */
  const handleReassignVisit = async (visitId: string, technicianId: string | null, newDateISO: string | null) => {
    setBookingError(null);
    try {
      if (newDateISO) await moveVisitMutation.mutateAsync({ visitId, technicianId, date: newDateISO });
      else await assignTechnicianMutation.mutateAsync({ visitId, technicianId });
    } catch (err) {
      if (newDateISO) {
        setBookingError(`The visit was not moved - its technician and date are unchanged. ${err instanceof Error ? err.message : ''}`.trim());
      } else {
        setBookingError(err instanceof Error ? err.message : 'Failed to reassign technician.');
      }
    }
  };

  /**
   * Saves a day's new running order after a chip was dragged up or down in its own cell - the same save the day
   * drawer's up/down buttons use (the whole day in one call, all or nothing). Only sort_order changes: never a
   * date, technician, time, report or invoice. Refreshed whether it saved or not, so the grid shows the real order.
   */
  const reorderMutation = useMutation({
    mutationFn: ({ date, seen, items }: { date: string; seen: DayItem[]; items: DayItem[] }) => saveDayItemOrder(date, seen, items),
    onSuccess: () => setBookingError(null),
    onError: (err) => setBookingError(err instanceof Error ? err.message : 'Failed to save the order.'),
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['visits'] });
      queryClient.invalidateQueries({ queryKey: ['activities'] });
    },
  });

  /**
   * A chip dropped on another chip of its own cell. The day has ONE sequence shared by every technician, so only the
   * dragged item is moved within it (moveWithinCell) - every other technician's sequence stays exactly as it was. A
   * visit shared by several technicians has one place for all of them, so moving it here would silently reorder the
   * others' days too: that is refused, with the day drawer (which shows everyone's order) offered instead.
   */
  const handleReorderInCell = (dateISO: string, cellItems: DayItem[], draggedKey: string, newIndex: number) => {
    // The grid does not offer this while filtered; checked here too.
    if (filtersActive) {
      setBookingError(REORDER_BLOCKED_BY_FILTERS);
      return;
    }
    setBookingError(null);
    const dragged = cellItems.find((i) => dayItemKey(i) === draggedKey);
    if (!dragged) return;
    if (dragged.kind === 'visit') {
      const people = (dragged.visit.technicianId ? 1 : 0) + (dragged.visit.additionalTechnicianIds ?? []).length;
      if (people > 1) {
        setBookingError(
          `This visit is shared by ${people} technicians and has one place in the day for all of them, so moving it here would change their order too. Reorder it from the day drawer (click the day), where everyone's order is shown.`,
        );
        return;
      }
    }
    // The day as Schedule shows it (every row, not narrowed by search or division) - what the day drawer saves too.
    // saveDayItemOrder reads the whole day fresh and keeps anything Schedule does not show in its place.
    const dayItems = mergeDayItems(
      visits.filter((v) => v.scheduledDate === dateISO),
      activities.filter((a) => a.scheduledDate === dateISO),
    ).filter(isLiveDayItem);
    const next = moveWithinCell(dayItems, cellItems.map(dayItemKey), draggedKey, newIndex);
    if (next) reorderMutation.mutate({ date: dateISO, seen: dayItems, items: next });
    else showBookedToast('Already in that place - the order is unchanged.');
  };

  const handleDropJob = (jobId: string, date: string) => {
    setBookingError(null);
    setPendingTechnicianId('');
    setPendingDrop({ jobId, date });
  };

  /** Immediate — unlike a brand-new booking, a reschedule never needs a technician picked (it keeps its existing one), so there's no pending-confirmation step here. */
  const handleRescheduleVisit = (visitId: string, date: string) => {
    setBookingError(null);
    rescheduleMutation.mutate({ visitId, date });
  };

  const handleConfirmBooking = () => {
    if (!pendingDrop || !pendingTechnicianId) return;
    bookMutation.mutate({ jobId: pendingDrop.jobId, technicianId: pendingTechnicianId, date: pendingDrop.date });
  };

  const handleCancelBooking = () => {
    setPendingDrop(null);
    setPendingTechnicianId('');
  };

  const jobById = useMemo(() => new Map(jobRows.map((j) => [j.id, j])), [jobRows]);
  const technicianById = useMemo(() => new Map(technicians.map((t) => [t.id, t])), [technicians]);

  /** Search and Division narrow what's rendered on the calendar itself only — the day drawer always shows a day's complete, unfiltered bookings, since these are viewing aids for the grid, not a claim that other bookings don't exist. */
  const displayVisits = useMemo(() => {
    return visits.filter((v) => {
      const job = jobById.get(v.jobId);
      if (division !== 'Both' && job?.division !== division) return false;
      if (!q) return true;
      const names = visitTechnicianNames(v, technicianById);
      // "unassigned" finds visits with nobody on them, the same as it does for activities.
      const haystack = `${job?.buildingName ?? ''} ${job?.jobSummary ?? ''} ${names.length > 0 ? names.join(' ') : 'unassigned'}`.toLowerCase();
      return haystack.includes(q);
    });
  }, [visits, q, division, jobById, technicianById]);

  /** Search narrows the activity chips on the calendar like it does visits (description, location, notes, assignee). Division does not apply: an activity has no General/Specialist division, so it stays visible. */
  const displayActivities = useMemo(() => {
    if (!q) return activities;
    return activities.filter((a) => {
      const who = a.technicianId ? (technicianById.get(a.technicianId)?.name ?? '') : 'unassigned';
      return `${a.description} ${a.location ?? ''} ${a.notes ?? ''} ${who}`.toLowerCase().includes(q);
    });
  }, [activities, q, technicianById]);

  const divisionFilteredJobs = useMemo(
    () => jobRows.filter((j) => division === 'Both' || j.division === division),
    [jobRows, division],
  );
  const overdueJobs = useMemo(
    () =>
      divisionFilteredJobs
        .filter((j) => j.status === 'overdue')
        .sort((a, b) => earliestOverdueDate(a, todayISO).localeCompare(earliestOverdueDate(b, todayISO))),
    [divisionFilteredJobs, todayISO],
  );
  // 'unscheduled' (no visit history at all) and 'needs_booking' (a schedule
  // says due this month, no visit yet — see mapJobRow.ts's deriveVisitState)
  // both mean "this job needs a booking" — matching NavRail's and All Live
  // Jobs' own "Needs booking" surfaces, so this panel never disagrees with
  // them about which jobs belong here.
  const needsBookingJobs = useMemo(
    () =>
      divisionFilteredJobs
        .filter((j) => j.status === 'unscheduled' || j.status === 'needs_booking')
        .sort((a, b) => a.buildingName.localeCompare(b.buildingName)),
    [divisionFilteredJobs],
  );

  /**
   * The day drawer and JobInspectorDrawer are mutually exclusive — opening one always closes the other, mirroring the existing selectedJobId/creatingJob split in BuildingFilePage.tsx.
   * technicianId is optional — passed only by ScheduleTechnicianGrid's per-technician cells/"+" (Week/Day mode); Month mode and the day header call this with just a date, since neither has a technician to offer.
   */
  const openDay = (dateISO: string, technicianId?: string) => {
    setSelectedJobId(null);
    setSelectedActivityId(null);
    setSelectedDate(dateISO);
    setPrefilledTechnicianId(technicianId ?? null);
  };
  const openJob = (jobId: string) => {
    setSelectedDate(null);
    setSelectedActivityId(null);
    setSelectedJobId(jobId);
  };
  /** Opens the day drawer on the activity's own date, straight into editing it. */
  const openActivity = (activity: ScheduleActivity) => {
    setSelectedJobId(null);
    setPrefilledTechnicianId(null);
    setSelectedDate(activity.scheduledDate);
    setSelectedActivityId(activity.id);
  };

  const handleDrop = (technicianId: string, dateISO: string) => (e: DragEvent) => {
    e.preventDefault();
    // An activity chip carries its own id under a dedicated mime type. Dropping it on a technician's cell
    // moves it to that day and person; on the "Unassigned" row it becomes unassigned.
    const activityId = e.dataTransfer.getData('application/x-activity-id');
    if (activityId) {
      const activity = activities.find((a) => a.id === activityId);
      if (!activity) {
        setBookingError(STALE_DROP);
        return;
      }
      const toUnassigned = technicianId === UNASSIGNED_ROW_ID;
      if (!toUnassigned && !technicianById.get(technicianId)?.isActive) {
        setBookingError(`${technicianById.get(technicianId)?.name ?? 'This technician'} is deactivated and can't be assigned new activities.`);
        return;
      }
      const newTechnicianId = toUnassigned ? null : technicianId;
      const change: { scheduledDate?: string; technicianId?: string | null } = {};
      if (activity.scheduledDate !== dateISO) change.scheduledDate = dateISO;
      if (activity.technicianId !== newTechnicianId) change.technicianId = newTechnicianId;
      if (Object.keys(change).length > 0) {
        setBookingError(null);
        moveActivityMutation.mutate({ activityId, change });
      } else {
        showBookedToast(NOTHING_CHANGED);
      }
      return;
    }
    // The "Unassigned" row: a job dropped here is booked with no technician; a visit dropped here keeps its date
    // change (if any) and loses its technician - unless that would remove more than one person or the visit has a report.
    if (technicianId === UNASSIGNED_ROW_ID) {
      const droppedVisitId = e.dataTransfer.getData('application/x-visit-id');
      if (droppedVisitId) {
        const visit = visits.find((v) => v.id === droppedVisitId);
        if (!visit) {
          setBookingError(STALE_DROP);
          return;
        }
        const dateChanged = visit.scheduledDate !== dateISO;
        if (isUnassignedVisit(visit)) {
          if (dateChanged) handleRescheduleVisit(droppedVisitId, dateISO);
          else showBookedToast(NOTHING_CHANGED);
          return;
        }
        if ((visit.additionalTechnicianIds ?? []).length > 0) {
          setBookingError('This visit has more than one technician. Remove the extra technicians from the visit (in the job drawer) before leaving it unassigned.');
          return;
        }
        const reportId = jobById.get(visit.jobId)?.visits.find((v) => v.id === droppedVisitId)?.reportId ?? null;
        if (reportId) {
          setBookingError('This visit already has a submitted report, so it keeps its technician.');
          return;
        }
        void handleReassignVisit(droppedVisitId, null, dateChanged ? dateISO : null);
        return;
      }
      const droppedJobId = e.dataTransfer.getData('text/plain');
      if (droppedJobId) bookMutation.mutate({ jobId: droppedJobId, technicianId: null, date: dateISO });
      return;
    }
    // An already-booked chip carries its visit id under this dedicated mime
    // type (set by the chip's own onDragStart in ScheduleTechnicianGrid).
    const visitId = e.dataTransfer.getData('application/x-visit-id');
    if (visitId) {
      const visit = visits.find((v) => v.id === visitId);
      if (!visit) {
        setBookingError(STALE_DROP); // stale drag payload (e.g. visit removed mid-drag)
        return;
      }
      const dateChanged = visit.scheduledDate !== dateISO;
      // Dropping onto any technician already on the visit (primary OR additional) is only ever a date change.
      const technicianChanged = !isVisitParticipant(visit, technicianId);

      if (!technicianChanged) {
        // Dropped back onto its own current technician's row — same as
        // before: only ever a date change, and only if the date actually
        // changed (dropping onto the exact same cell is a no-op).
        if (dateChanged) handleRescheduleVisit(visitId, dateISO);
        else showBookedToast(NOTHING_CHANGED);
        return;
      }

      // Dropped onto a DIFFERENT technician's row — a reassignment request.
      // ScheduleTechnicianGrid renders every technician's row as a drop
      // target, not just active ones, so reject an inactive target here
      // (same check/message already used for new bookings below) rather
      // than relying solely on the server-side guard to surface a bare
      // error after the fact.
      const targetTechnician = technicianById.get(technicianId);
      if (!targetTechnician?.isActive) {
        setBookingError(`${targetTechnician?.name ?? 'This technician'} is deactivated and can't be assigned new visits.`);
        return;
      }

      // A submitted report blocks reassignment (server-enforced by the
      // prevent_technician_reassignment_after_report trigger) — checked
      // here too so the whole drop is rejected up front with a clear
      // reason, rather than silently doing nothing or partially applying a
      // date change the manager didn't ask for via this gesture. Read from
      // the already-loaded jobRows (JobVisitSummary.reportId), not a new
      // query — WeekVisit itself doesn't carry report state.
      const job = jobById.get(visit.jobId);
      const reportId = job?.visits.find((v) => v.id === visitId)?.reportId ?? null;
      if (reportId) {
        setBookingError("This visit already has a submitted report and can't be reassigned to a different technician.");
        return;
      }

      void handleReassignVisit(visitId, technicianId, dateChanged ? dateISO : null);
      return;
    }
    const jobId = e.dataTransfer.getData('text/plain');
    if (!jobId) return;
    // ScheduleTechnicianGrid renders every technician's row as a drop
    // target, not just active ones (unlike every <select>-based assignment
    // path, which already lists active technicians only) — reject here
    // before even attempting the mutation, rather than relying solely on
    // the server-side guard (prevent_visit_assignment_to_inactive_technician
    // trigger on visits) to surface a bare error after the fact.
    const technician = technicianById.get(technicianId);
    if (!technician?.isActive) {
      setBookingError(`${technician?.name ?? 'This technician'} is deactivated and can't be assigned new visits.`);
      return;
    }
    bookMutation.mutate({ jobId, technicianId, date: dateISO });
  };

  const isLoading = techniciansLoading || visitsLoading || jobRowsLoading;
  const isError = techniciansError || visitsError || jobRowsError;
  const errorObj = techniciansError ? techniciansErrorObj : visitsError ? visitsErrorObj : jobRowsErrorObj;

  const selectedJob: JobRow | undefined = jobRows.find((j) => j.id === selectedJobId);

  return (
    <div className="relative flex min-h-0 flex-1">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <ScheduleHeader onAddBooking={() => openDay(todayISO)} />

        <ScheduleToolbar
          mode={mode}
          onModeChange={setMode}
          dateRangeLabel={dateRangeLabel}
          onPrev={handlePrev}
          onNext={handleNext}
          onToday={handleToday}
          isAtToday={isAtToday}
          datePickerValue={datePickerValue}
          onDatePick={handleDatePick}
          q={q}
          onQueryChange={setQuery}
          overdueJobs={overdueJobs}
          needsBookingJobs={needsBookingJobs}
        />

        {isLoading ? (
          <div className="p-5">
            <div className="font-heading text-[11px] font-semibold tracking-[0.16em] text-neutral-500 uppercase">
              Loading schedule…
            </div>
          </div>
        ) : isError ? (
          <div className="p-5">
            <div className="border border-missed bg-missed/10 p-4">
              <div className="font-heading text-[11px] font-semibold tracking-[0.13em] text-missed-fg uppercase">
                Couldn't load schedule
              </div>
              <div className="mt-1.5 text-[13px] text-ink">
                {errorObj instanceof Error ? errorObj.message : 'Something went wrong.'}
              </div>
            </div>
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-auto p-5">
            {bookingError && (
              <div className="mb-3 border border-missed bg-missed/10 px-3 py-1.5 text-[12px] text-missed-fg">{bookingError}</div>
            )}

            {/*
              A genuinely empty date range (no visits at all — common today,
              since live visit data is still sparse) previously looked
              identical to "everything's fine, nothing's due" — Day/Week
              show a grid of "Free" cells and Month shows bare date numbers,
              neither explains itself. One shared message here, driven by
              `mode`, covers all three rather than three bespoke designs.
              Deliberately separate from the "Needs booking" panel (an
              existing, different concept — jobs due regardless of what's
              currently on screen) — this is only about the visible range.
            */}
            {visits.length === 0 && activities.length === 0 && (
              <div className="mb-3 border border-neutral-300 bg-neutral-100 px-3 py-2 text-[12px] text-neutral-600">
                No visits scheduled for {mode === 'day' ? 'this day' : mode === 'week' ? 'this week' : 'this month'} —
                use "+ Add booking" above, or drag a job onto a day, to schedule one.
              </div>
            )}

            {mode === 'month' && activeTechnicians.length === 0 && (
              <div className="mb-3 border border-due bg-due/10 px-3 py-2 text-[12px] text-due-fg">
                No active technicians available for assignment.{' '}
                {technicians.length === 0
                  ? 'Add a technician using "Manage technicians" in Day or Week view'
                  : 'Reactivate a technician from the Users screen'}{' '}
                before booking new visits — existing bookings are still shown below.
              </div>
            )}

            {mode === 'month' ? (
              <MonthGrid
                days={monthDays}
                visits={displayVisits}
                activities={displayActivities}
                onSelectActivity={openActivity}
                onRescheduleActivity={(activityId, date) => {
                  setBookingError(null);
                  moveActivityMutation.mutate({ activityId, change: { scheduledDate: date } });
                }}
                jobById={jobById}
                technicianById={technicianById}
                visitStatusStyle={VISIT_STATUS_STYLE}
                activeTechnicians={activeTechnicians}
                pendingDrop={pendingDrop}
                pendingTechnicianId={pendingTechnicianId}
                onPendingTechnicianChange={setPendingTechnicianId}
                onDropJob={handleDropJob}
                onRescheduleVisit={handleRescheduleVisit}
                onConfirmBooking={handleConfirmBooking}
                onCancelBooking={handleCancelBooking}
                bookingPending={bookMutation.isPending}
                onSelectVisit={openJob}
                onSelectDay={openDay}
                todayISO={todayISO}
                selectedDateISO={selectedDate}
              />
            ) : (
              <>
                <div className="mb-2.5 flex items-center gap-3">
                  <span className="text-[12px] text-neutral-600">
                    {/* Deactivated technicians are not counted: they are managed (and reactivated) on the Users screen. */}
                    {activeTechnicians.length} technician{activeTechnicians.length === 1 ? '' : 's'}
                  </span>
                  <button
                    onClick={() => setManageTechniciansOpen((o) => !o)}
                    className="cursor-pointer text-[12px] text-teal-700 hover:underline"
                  >
                    {manageTechniciansOpen ? 'Close' : 'Manage technicians'}
                  </button>
                </div>

                {manageTechniciansOpen && (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (newTechnicianName.trim()) createTechnicianMutation.mutate(newTechnicianName.trim());
                    }}
                    className="mb-2.5 flex items-center gap-1.5"
                  >
                    <input
                      value={newTechnicianName}
                      onChange={(e) => setNewTechnicianName(e.target.value)}
                      placeholder="New technician name"
                      className="border border-neutral-300 px-2 py-1.5 text-xs text-ink outline-none focus:border-teal"
                    />
                    <button
                      type="submit"
                      disabled={!newTechnicianName.trim() || createTechnicianMutation.isPending}
                      className="cursor-pointer bg-teal px-3 py-1.5 text-xs font-semibold text-white disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      + Add technician
                    </button>
                  </form>
                )}

                <ScheduleTechnicianGrid
                  days={technicianDisplayDays}
                  technicians={technicians}
                  visits={visits}
                  displayVisits={displayVisits}
                  activities={displayActivities}
                  jobById={jobById}
                  visitStatusStyle={VISIT_STATUS_STYLE}
                  todayISO={todayISO}
                  selectedDateISO={selectedDate}
                  onSelectDay={openDay}
                  onSelectVisit={openJob}
                  onSelectActivity={openActivity}
                  onDrop={handleDrop}
                  onReorderInCell={handleReorderInCell}
                  reorderBlockedMessage={filtersActive ? REORDER_BLOCKED_BY_FILTERS : null}
                  allActivities={activities}
                  onToggleTechnicianActive={(id, isActive) => {
                    const technician = technicians.find((t) => t.id === id);
                    if (technician?.appUserId) {
                      setLinkedUserActiveMutation.mutate({ appUserId: technician.appUserId, isActive });
                    } else {
                      toggleActiveMutation.mutate({ id, isActive });
                    }
                  }}
                />
              </>
            )}
          </div>
        )}
      </div>

      {selectedJob && (
        <JobInspectorDrawer
          key={selectedJob.id}
          job={selectedJob}
          onClose={() => setSelectedJobId(null)}
          allowOfficeReport
          layout="tabbed"
        />
      )}
      {selectedDate && (
        <ScheduleDayDrawer
          // Includes the prefill in the key — a reopen for the same date but a
          // different (or no) technician must remount with fresh initial state,
          // not silently keep whatever the drawer's own <select> was left showing.
          key={`${selectedDate}::${prefilledTechnicianId ?? ''}::${selectedActivityId ?? ''}`}
          dateISO={selectedDate}
          visits={visits}
          activities={activities}
          jobRows={jobRows}
          technicians={technicians}
          visitStatusStyle={VISIT_STATUS_STYLE}
          initialTechnicianId={prefilledTechnicianId}
          initialActivityId={selectedActivityId}
          onClose={() => {
            setSelectedDate(null);
            setSelectedActivityId(null);
          }}
          onSelectVisit={openJob}
        />
      )}
      {/* Transient, non-blocking confirmation — floats over the calendar rather
          than shifting layout; pointer-events-none so it never intercepts a
          click meant for the grid beneath it. Same pattern as JobsGrid.tsx's
          "Saved" toast. */}
      {bookedToast && (
        <div className="pointer-events-none absolute right-3 bottom-3 z-10 border border-teal-700 bg-teal-100 px-3 py-1.5 text-[12px] font-semibold text-teal-700 shadow-md">
          {bookedToast}
        </div>
      )}
    </div>
  );
}
