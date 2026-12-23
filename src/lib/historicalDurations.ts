/**
 * Historical on-site durations per job and crew size (Routing Planner phase 1) - a deterministic SUGGESTION for a job's
 * one-person and two-person time on site, always shown with its sample size and confirmed by the manager.
 *
 * Source data (all existing): approved reports of completed visits.
 * - One-person visit: one technician assigned (visits.technician_id, no visit_technicians), a technician-written report
 *   (source 'technician', or null for reports older than the source column) with no contributions or just that person's
 *   own submitted one. Minutes come from the report's on_site_start/on_site_end.
 * - Two-person visit: two technicians assigned, both contributions submitted, none waived. Minutes are the elapsed span
 *   (earliest contribution start to latest end) - the time the crew occupied the site, which is what routing needs.
 * The two-person figure is NEVER derived from the one-person one.
 *
 * Caveats (why this is a suggestion, not a fact): arrival is recorded when the technician first opens the report page and
 * departure when they tap Complete, from the device clock - so travel or waiting can be included. Office-written reports,
 * visits with waived technicians and anything outside MIN..MAX minutes are left out.
 */

export const MIN_PLAUSIBLE_MINUTES = 5;
export const MAX_PLAUSIBLE_MINUTES = 12 * 60;

export interface DurationContribution {
  onSiteStart: string | null;
  onSiteEnd: string | null;
  submitted: boolean;
  waived: boolean;
}

export interface DurationRecord {
  jobId: string;
  visitId: string;
  /** Technicians assigned to the visit: primary (if any) + extra ones. */
  crewAssigned: number;
  reportApproved: boolean;
  /** reports.source: 'technician' | 'manager' | null (older reports). */
  reportSource: string | null;
  reportStart: string | null;
  reportEnd: string | null;
  contributions: DurationContribution[];
  /** The visit's date ('YYYY-MM-DD'), for the date range shown with each figure. */
  visitDate?: string | null;
}

export interface DurationStat {
  /** Median minutes (lower median for an even count, so it is always a real observed value). */
  medianMinutes: number;
  /** Number of visits behind it. */
  sampleSize: number;
  /** Lowest and highest of the visits used, after outliers were removed. */
  minMinutes: number;
  maxMinutes: number;
  /** Dates of the earliest and latest visit used (after outliers were removed). */
  firstDate?: string | null;
  lastDate?: string | null;
}

/**
 * How many people approved visits of this job actually had (assigned technicians). A PAST PATTERN for the manager to read -
 * never a requirement: a job done by two people may only have needed one.
 */
export interface CrewHistory {
  onePerson: number;
  twoPeople: number;
  threeOrMore: number;
  /** Approved visits with at least one technician recorded. */
  total: number;
  /** Approved visits with no technician recorded (e.g. office-written "work already done"). */
  noTechnician: number;
  firstDate: string | null;
  lastDate: string | null;
}

export interface JobDurationHistory {
  jobId: string;
  onePerson: DurationStat | null;
  twoPerson: DurationStat | null;
  /** Visits looked at but not used, and why - shown so the manager can judge the figure. */
  excluded: { visitId: string; reason: DurationExclusion }[];
  crew: CrewHistory;
}

export type DurationExclusion =
  | 'not_approved'
  | 'office_report'
  | 'missing_times'
  | 'implausible_length'
  | 'crew_unclear'
  | 'crew_not_1_or_2'
  | 'outlier';

function minutesBetween(start: string, end: string): number | null {
  const a = Date.parse(start);
  const b = Date.parse(end);
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.round((b - a) / 60_000);
}

/** Minutes for one visit and the crew size it counts as, or why it cannot be used. */
export function visitMinutes(r: DurationRecord): { crew: 1 | 2; minutes: number } | { excluded: DurationExclusion } {
  if (!r.reportApproved) return { excluded: 'not_approved' };
  if (r.reportSource === 'manager') return { excluded: 'office_report' };
  if (r.crewAssigned === 1) {
    // Some one-person reports carry that person's own contribution row; that is still one person. Anything else
    // (a waiver, an unsubmitted row, more than one row) means the crew is not clear.
    const c = r.contributions;
    if (c.length > 1 || (c.length === 1 && (!c[0].submitted || c[0].waived))) return { excluded: 'crew_unclear' };
    if (!r.reportStart || !r.reportEnd) return { excluded: 'missing_times' };
    const m = minutesBetween(r.reportStart, r.reportEnd);
    if (m == null) return { excluded: 'missing_times' };
    if (m < MIN_PLAUSIBLE_MINUTES || m > MAX_PLAUSIBLE_MINUTES) return { excluded: 'implausible_length' };
    return { crew: 1, minutes: m };
  }
  if (r.crewAssigned === 2) {
    const submitted = r.contributions.filter((c) => c.submitted);
    if (r.contributions.some((c) => c.waived) || submitted.length !== 2) return { excluded: 'crew_unclear' };
    if (submitted.some((c) => !c.onSiteStart || !c.onSiteEnd)) return { excluded: 'missing_times' };
    const start = submitted.map((c) => c.onSiteStart!).sort()[0];
    const end = submitted.map((c) => c.onSiteEnd!).sort().pop()!;
    const m = minutesBetween(start, end);
    if (m == null) return { excluded: 'missing_times' };
    if (m < MIN_PLAUSIBLE_MINUTES || m > MAX_PLAUSIBLE_MINUTES) return { excluded: 'implausible_length' };
    return { crew: 2, minutes: m };
  }
  return { excluded: 'crew_not_1_or_2' };
}

function quantile(sorted: number[], q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/**
 * Median with outliers removed by the usual 1.5 x IQR fence (only when there are at least 4 values - fewer cannot
 * support a fence). Returns the kept values too so callers can report what was dropped.
 */
export function robustStat(values: number[]): { stat: DurationStat | null; outliers: number[] } {
  if (values.length === 0) return { stat: null, outliers: [] };
  const sorted = [...values].sort((a, b) => a - b);
  let kept = sorted;
  let outliers: number[] = [];
  if (sorted.length >= 4) {
    const q1 = quantile(sorted, 0.25);
    const q3 = quantile(sorted, 0.75);
    const fence = 1.5 * (q3 - q1);
    kept = sorted.filter((v) => v >= q1 - fence && v <= q3 + fence);
    outliers = sorted.filter((v) => v < q1 - fence || v > q3 + fence);
  }
  const median = kept[Math.floor((kept.length - 1) / 2)];
  return { stat: { medianMinutes: median, sampleSize: kept.length, minMinutes: kept[0], maxMinutes: kept[kept.length - 1] }, outliers };
}

/** Crew sizes of the APPROVED visits in the records (any report source - who was assigned is the same either way). */
export function crewHistory(records: DurationRecord[]): CrewHistory {
  const approved = records.filter((r) => r.reportApproved);
  const withCrew = approved.filter((r) => r.crewAssigned >= 1);
  const dates = withCrew.map((r) => r.visitDate).filter((d): d is string => !!d).sort();
  return {
    onePerson: withCrew.filter((r) => r.crewAssigned === 1).length,
    twoPeople: withCrew.filter((r) => r.crewAssigned === 2).length,
    threeOrMore: withCrew.filter((r) => r.crewAssigned >= 3).length,
    total: withCrew.length,
    noTechnician: approved.length - withCrew.length,
    firstDate: dates[0] ?? null,
    lastDate: dates[dates.length - 1] ?? null,
  };
}

/** Per-job one-person and two-person duration history from the given records (any number of jobs). */
export function durationHistoryByJob(records: DurationRecord[]): Map<string, JobDurationHistory> {
  const byJob = new Map<string, DurationRecord[]>();
  for (const r of records) byJob.set(r.jobId, [...(byJob.get(r.jobId) ?? []), r]);
  const out = new Map<string, JobDurationHistory>();
  for (const [jobId, list] of byJob) {
    const excluded: JobDurationHistory['excluded'] = [];
    const by: Record<1 | 2, { visitId: string; minutes: number }[]> = { 1: [], 2: [] };
    for (const r of [...list].sort((a, b) => (a.visitId < b.visitId ? -1 : 1))) {
      const v = visitMinutes(r);
      if ('excluded' in v) excluded.push({ visitId: r.visitId, reason: v.excluded });
      else by[v.crew].push({ visitId: r.visitId, minutes: v.minutes });
    }
    const dateOf = new Map(list.map((r) => [r.visitId, r.visitDate ?? null]));
    const stats = ([1, 2] as const).map((crew) => {
      const { stat, outliers } = robustStat(by[crew].map((x) => x.minutes));
      const dropped = [...outliers];
      const kept: string[] = [];
      for (const x of by[crew]) {
        const i = dropped.indexOf(x.minutes);
        if (i !== -1) {
          dropped.splice(i, 1);
          excluded.push({ visitId: x.visitId, reason: 'outlier' });
        } else kept.push(x.visitId);
      }
      const dates = kept.map((id) => dateOf.get(id)).filter((d): d is string => !!d).sort();
      return stat ? { ...stat, firstDate: dates[0] ?? null, lastDate: dates[dates.length - 1] ?? null } : null;
    });
    out.set(jobId, { jobId, onePerson: stats[0], twoPerson: stats[1], excluded, crew: crewHistory(list) });
  }
  return out;
}
