import type { JobVisitSummary, Schedule, VisitStatus } from '../domain/types';
import { isMonthInCycle, suggestDateInMonth } from './scheduleFormat';

/**
 * Route-planner occurrences (Routing Planner phase 1). A recurring job is turned into its individual occurrences in a date
 * range - a weekly job gives four or five, a quarterly one at most one - each kept linked to its job and matched against
 * the job's existing visits, so the planner never asks for a visit that already exists.
 *
 * Pure: no database access. Month-based cadences reuse the Monthly Plan's own rules (isMonthInCycle / suggestDateInMonth),
 * so both screens agree on which months are due. Week-based cadences (weekly, fortnightly, six-weekly), which nothing else
 * in the app can date, are counted from the schedule's anchor date. All dates are 'YYYY-MM-DD' strings; no timezone math.
 */

/** How far an occurrence may move from its nominal date, in days. */
export interface Flexibility {
  before: number;
  after: number;
}

export type OccurrenceKind = 'date' | 'month';

export type OccurrenceStatus =
  /** No visit yet - the planner should place it. */
  | 'needed'
  /** An open visit (due/booked) already covers it - the planner may include it as an existing stop. */
  | 'booked'
  /** A completed or missed visit covers it - nothing to plan. */
  | 'done'
  /** The only visit in its window was cancelled - treated as a deliberate skip, not planned again. */
  | 'skipped';

export interface Occurrence {
  jobId: string;
  /** Stable identity within a job: the nominal date, or 'YYYY-MM' for a whole-month occurrence. */
  occurrenceKey: string;
  kind: OccurrenceKind;
  /** The schedule's own date for it; null for a whole-month occurrence (due month, or a day that does not exist that month). */
  nominalDate: string | null;
  /** Earliest and latest acceptable date to PLAN it on, inclusive. */
  windowFrom: string;
  windowTo: string;
  /**
   * Wider band in which an EXISTING visit already counts as this occurrence: the whole due month for month cadences
   * (the Monthly Plan's rule - a booking anywhere in the month covers it), half an interval either side for week
   * cadences. Wider than the plan window so a visit booked a little off the nominal date is never asked for twice.
   */
  matchFrom: string;
  matchTo: string;
  status: OccurrenceStatus;
  /** The visit that covers it (or the cancelled one that skips it). */
  visitId: string | null;
  visitStatus: VisitStatus | null;
  visitDate: string | null;
}

export type OccurrenceProblem =
  | 'no_schedule'
  | 'on_request'
  | 'week_cadence_needs_anchor'
  | 'not_determinable'
  | 'not_active'
  /** The job's frequency and its schedule's cadence disagree (e.g. a weekly job whose schedule repeats monthly). */
  | 'schedule_mismatch';

export interface JobOccurrences {
  jobId: string;
  occurrences: Occurrence[];
  /** Why no occurrences could be generated (null when the schedule was usable, even if nothing falls in the range). */
  problem: OccurrenceProblem | null;
  /** Visits in the range that no occurrence accounts for (e.g. a second booking in the same month). */
  unmatchedVisitIds: string[];
}

export interface OccurrenceJobInput {
  id: string;
  lifecycleStatus: string;
  serviceEndsOn: string | null;
  frequencyType: string | null;
  schedule: Schedule | null;
  visits: Pick<JobVisitSummary, 'id' | 'scheduledDate' | 'status'>[];
}

export interface OccurrenceOptions {
  /** Inclusive range, 'YYYY-MM-DD'. */
  from: string;
  to: string;
  /** Flexibility for this job (from its routing profile or the frequency default). Defaults to 0 / 0. */
  flex?: Flexibility;
  /** A cancelled visit in an occurrence's window skips it (default true). False = plan it again. */
  cancelledVisitSkips?: boolean;
}

const ON_REQUEST_FREQUENCIES = new Set(['ask_adhoc', 'one_off']);
const WEEK_FREQUENCIES = new Set(['weekly', 'fortnightly', 'six_weekly']);

// ---- date helpers (UTC-based so no local timezone or DST can shift a day) ----
function toUTC(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}
function fromUTC(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}
export function addDays(iso: string, days: number): string {
  return fromUTC(toUTC(iso) + days * 86_400_000);
}
function daysBetween(a: string, b: string): number {
  return Math.round((toUTC(b) - toUTC(a)) / 86_400_000);
}
function lastDayOfMonth(year: number, month: number): string {
  return fromUTC(Date.UTC(year, month, 0));
}
function monthStart(year: number, month: number): string {
  return `${year}-${String(month).padStart(2, '0')}-01`;
}
const maxISO = (a: string, b: string) => (a > b ? a : b);
const minISO = (a: string, b: string) => (a < b ? a : b);

/** Months (year, month 1-12) that overlap [from, to]. */
function monthsInRange(from: string, to: string): { year: number; month: number }[] {
  const out: { year: number; month: number }[] = [];
  let [y, m] = from.split('-').map(Number);
  const [ty, tm] = to.split('-').map(Number);
  while (y < ty || (y === ty && m <= tm)) {
    out.push({ year: y, month: m });
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return out;
}

function isWeekCadence(s: Schedule): boolean {
  return s.intervalUnit === 'week';
}

/**
 * The job is priced at a week-based frequency (weekly, fortnightly, six-weekly) but its schedule counts in months, or the other
 * way round. Planning from it would produce the wrong number of visits, so neither the route planner nor Monthly Plan treats such
 * a job as an ordinary due visit - it is flagged for the manager to fix the schedule or the frequency. The ONE rule both use.
 */
export function scheduleContradictsFrequency(frequencyType: string | null | undefined, schedule: Schedule | null | undefined): boolean {
  if (!schedule || !frequencyType || schedule.scheduleType === 'ad_hoc') return false;
  return WEEK_FREQUENCIES.has(frequencyType) !== isWeekCadence(schedule);
}

/**
 * The occurrences of one job in [from, to], before matching to visits (all 'needed'), or why there are none.
 * Windows never overlap the neighbouring occurrence: flexibility is capped below half the interval.
 */
export function generateOccurrences(job: OccurrenceJobInput, opts: OccurrenceOptions): { occurrences: Occurrence[]; problem: OccurrenceProblem | null } {
  const flex = opts.flex ?? { before: 0, after: 0 };
  if (job.lifecycleStatus !== 'active') return { occurrences: [], problem: 'not_active' };
  const s = job.schedule;
  if (!s) {
    return { occurrences: [], problem: job.frequencyType && ON_REQUEST_FREQUENCIES.has(job.frequencyType) ? 'on_request' : 'no_schedule' };
  }
  if (s.scheduleType === 'ad_hoc') return { occurrences: [], problem: 'on_request' };
  // Generating from a cadence that contradicts the job's frequency would plan the wrong number of visits.
  if (scheduleContradictsFrequency(job.frequencyType, s)) {
    return { occurrences: [], problem: 'schedule_mismatch' };
  }

  // Service ends on this date: nothing on or after it.
  const lastAllowed = job.serviceEndsOn ? addDays(job.serviceEndsOn, -1) : null;
  const rangeTo = lastAllowed ? minISO(opts.to, lastAllowed) : opts.to;
  if (rangeTo < opts.from) return { occurrences: [], problem: null };

  const occurrences: Occurrence[] = [];
  const make = (kind: OccurrenceKind, key: string, nominal: string | null, wFrom: string, wTo: string, mFrom: string, mTo: string): Occurrence => ({
    jobId: job.id, occurrenceKey: key, kind, nominalDate: nominal, windowFrom: wFrom, windowTo: wTo, matchFrom: mFrom, matchTo: mTo,
    status: 'needed', visitId: null, visitStatus: null, visitDate: null,
  });

  if (isWeekCadence(s)) {
    if (s.scheduleType === 'due_month') return { occurrences: [], problem: 'not_determinable' };
    const stepDays = 7 * (s.intervalCount ?? 0);
    if (stepDays < 7) return { occurrences: [], problem: 'not_determinable' };
    if (!s.anchorDate) return { occurrences: [], problem: 'week_cadence_needs_anchor' };
    const maxFlex = Math.floor((stepDays - 1) / 2);
    // Matching bands tile the timeline exactly: [d - maxFlex, d + (stepDays - 1 - maxFlex)].
    const before = Math.min(flex.before, maxFlex);
    const after = Math.min(flex.after, maxFlex);
    // First occurrence on or after `from` (the anchor is a phase: earlier dates count too).
    const offset = ((daysBetween(s.anchorDate, opts.from) % stepDays) + stepDays) % stepDays;
    let d = offset === 0 ? opts.from : addDays(opts.from, stepDays - offset);
    while (d <= rangeTo) {
      const wTo = lastAllowed ? minISO(addDays(d, after), lastAllowed) : addDays(d, after);
      occurrences.push(make('date', d, d, addDays(d, -before), wTo, addDays(d, -maxFlex), addDays(d, stepDays - 1 - maxFlex)));
      d = addDays(d, stepDays);
    }
    return { occurrences, problem: null };
  }

  for (const { year, month } of monthsInRange(opts.from, rangeTo)) {
    const inCycle = isMonthInCycle(s, year, month);
    if (inCycle === null) return { occurrences: [], problem: 'not_determinable' };
    if (!inCycle) continue;
    const mStart = monthStart(year, month);
    const mEnd = lastDayOfMonth(year, month);
    const date = s.scheduleType === 'due_month' ? null : suggestDateInMonth(s, year, month);
    if (date) {
      if (date < opts.from || date > rangeTo) continue;
      // Flexibility stays inside the due month - the Monthly Plan's "the due month always wins" rule.
      const wFrom = maxISO(addDays(date, -flex.before), mStart);
      const wTo = minISO(minISO(addDays(date, flex.after), mEnd), lastAllowed ?? mEnd);
      occurrences.push(make('date', date, date, wFrom, wTo, mStart, mEnd));
    } else {
      // Due some time this month (due_month, or e.g. the 31st in a 30-day month): the whole month is the window.
      const wFrom = mStart;
      const wTo = lastAllowed ? minISO(mEnd, lastAllowed) : mEnd;
      if (wTo < wFrom) continue;
      occurrences.push(make('month', `${year}-${String(month).padStart(2, '0')}`, null, wFrom, wTo, mStart, mEnd));
    }
  }
  return { occurrences, problem: null };
}

/**
 * Matches occurrences to the job's existing visits. Each visit covers at most one occurrence: the open/completed/missed
 * visit inside its matching band (matchFrom..matchTo) closest to the nominal date (earliest for whole-month ones). An
 * occurrence with no such visit but a cancelled one in its band is 'skipped' (unless cancelledVisitSkips is false).
 * Visits in the range that cover nothing are returned as unmatched.
 */
export function matchOccurrencesToVisits(
  occurrences: Occurrence[],
  visits: OccurrenceJobInput['visits'],
  opts: Pick<OccurrenceOptions, 'from' | 'to' | 'cancelledVisitSkips'>,
): { occurrences: Occurrence[]; unmatchedVisitIds: string[] } {
  const dated = visits.filter((v): v is typeof v & { scheduledDate: string } => !!v.scheduledDate);
  const live = dated.filter((v) => v.status !== 'cancelled');
  const cancelled = dated.filter((v) => v.status === 'cancelled');
  const used = new Set<string>();
  const distance = (o: Occurrence, date: string) => Math.abs(daysBetween(o.nominalDate ?? o.windowFrom, date));
  const pick = (o: Occurrence, pool: typeof dated) =>
    pool
      .filter((v) => !used.has(v.id) && v.scheduledDate >= o.matchFrom && v.scheduledDate <= o.matchTo)
      .sort((a, b) => distance(o, a.scheduledDate) - distance(o, b.scheduledDate) || a.scheduledDate.localeCompare(b.scheduledDate) || (a.id < b.id ? -1 : 1))[0];

  const result = occurrences.map((o) => ({ ...o }));
  // Pass 1: real (non-cancelled) visits, in date order so earlier occurrences claim earlier visits.
  for (const o of [...result].sort((a, b) => a.matchFrom.localeCompare(b.matchFrom))) {
    const v = pick(o, live);
    if (!v) continue;
    used.add(v.id);
    o.visitId = v.id;
    o.visitStatus = v.status;
    o.visitDate = v.scheduledDate;
    o.status = v.status === 'due' || v.status === 'booked' ? 'booked' : 'done';
  }
  // Pass 2: a cancelled visit in the window of a still-needed occurrence is a deliberate skip.
  if (opts.cancelledVisitSkips !== false) {
    for (const o of result.filter((x) => x.status === 'needed')) {
      const v = pick(o, cancelled);
      if (!v) continue;
      used.add(v.id);
      o.visitId = v.id;
      o.visitStatus = v.status;
      o.visitDate = v.scheduledDate;
      o.status = 'skipped';
    }
  }
  const unmatchedVisitIds = live
    .filter((v) => !used.has(v.id) && v.scheduledDate >= opts.from && v.scheduledDate <= opts.to)
    .map((v) => v.id);
  return { occurrences: result, unmatchedVisitIds };
}

/** Occurrences for one job in a range, generated and matched to its visits. */
export function jobOccurrences(job: OccurrenceJobInput, opts: OccurrenceOptions): JobOccurrences {
  const { occurrences, problem } = generateOccurrences(job, opts);
  const matched = matchOccurrencesToVisits(occurrences, job.visits, opts);
  return { jobId: job.id, occurrences: matched.occurrences, problem, unmatchedVisitIds: matched.unmatchedVisitIds };
}
