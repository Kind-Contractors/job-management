import { supabase } from '../lib/supabaseClient';
import { durationHistoryByJob, type DurationRecord, type JobDurationHistory } from '../lib/historicalDurations';
import type { ReportText } from '../lib/reportHistory';

/**
 * Read-only source for the routing-details history suggestions: completed visits that have a report, with the crew
 * assigned, the on-site times, the visit date and the report's text. ONE query feeds the duration figures, the crew-size
 * history and the equipment mentions. Uses existing tables and the manager's own RLS access only; nothing leaves JMS.
 */

interface ContributionRow {
  on_site_start: string | null;
  on_site_end: string | null;
  submitted_at: string | null;
  waived_at: string | null;
  work_carried_out?: string | null;
  technician_notes?: string | null;
  issues?: string | null;
}
interface ReportRow {
  review_status: string | null;
  source: string | null;
  on_site_start: string | null;
  on_site_end: string | null;
  work_carried_out?: string | null;
  technician_notes?: string | null;
  issues?: string | null;
  report_contributions: ContributionRow[] | null;
}
interface VisitRow {
  id: string;
  job_id: string;
  scheduled_date?: string | null;
  technician_id: string | null;
  visit_technicians: { technician_id: string }[] | null;
  reports: ReportRow | ReportRow[] | null;
}

/** PostgREST returns a one-to-one embed as an object or a one-element array depending on the relationship metadata. */
function one<T>(x: T | T[] | null): T | null {
  if (Array.isArray(x)) return x[0] ?? null;
  return x ?? null;
}

export function toDurationRecord(row: VisitRow): DurationRecord | null {
  const report = one(row.reports);
  if (!report) return null;
  return {
    jobId: row.job_id,
    visitId: row.id,
    visitDate: row.scheduled_date ?? null,
    crewAssigned: (row.technician_id ? 1 : 0) + (row.visit_technicians ?? []).length,
    reportApproved: report.review_status === 'approved',
    reportSource: report.source,
    reportStart: report.on_site_start,
    reportEnd: report.on_site_end,
    contributions: (report.report_contributions ?? []).map((c) => ({
      onSiteStart: c.on_site_start,
      onSiteEnd: c.on_site_end,
      submitted: c.submitted_at != null,
      waived: c.waived_at != null,
    })),
  };
}

/** The text of an APPROVED report (and each technician's part of it), or null when the report is not approved. */
export function toReportText(row: VisitRow): ReportText | null {
  const report = one(row.reports);
  if (!report || report.review_status !== 'approved') return null;
  return {
    visitId: row.id,
    visitDate: row.scheduled_date ?? null,
    texts: [
      report.work_carried_out ?? null, report.technician_notes ?? null, report.issues ?? null,
      ...(report.report_contributions ?? []).flatMap((c) => [c.work_carried_out ?? null, c.technician_notes ?? null, c.issues ?? null]),
    ],
  };
}

const CHUNK = 100;
const SELECT =
  'id, job_id, scheduled_date, technician_id, visit_technicians ( technician_id ), reports!inner ( review_status, source, on_site_start, on_site_end, work_carried_out, technician_notes, issues, report_contributions ( on_site_start, on_site_end, submitted_at, waived_at, work_carried_out, technician_notes, issues ) )';

async function fetchVisitRows(jobIds: string[]): Promise<VisitRow[]> {
  const rows: VisitRow[] = [];
  for (let i = 0; i < jobIds.length; i += CHUNK) {
    const { data, error } = await supabase.from('visits').select(SELECT).eq('status', 'completed').in('job_id', jobIds.slice(i, i + CHUNK));
    if (error) throw new Error(`Failed to load visit history: ${error.message}`);
    rows.push(...((data ?? []) as unknown as VisitRow[]));
  }
  return rows;
}

/** Duration history for the given jobs (one-person and two-person medians with sample sizes, dates and exclusions; crew sizes). */
export async function listJobDurationHistory(jobIds: string[]): Promise<Map<string, JobDurationHistory>> {
  const rows = await fetchVisitRows(jobIds);
  return durationHistoryByJob(rows.map(toDurationRecord).filter((r): r is DurationRecord => !!r));
}

export interface JobHistory {
  /** Null when the job has no completed visit with a report yet. */
  durations: JobDurationHistory | null;
  /** Approved reports' text, for the equipment mentions. */
  reports: ReportText[];
}

/** Everything the routing-details editor shows under "From past visits", from one query. */
export async function listJobHistory(jobId: string): Promise<JobHistory> {
  const rows = await fetchVisitRows([jobId]);
  const durations = durationHistoryByJob(rows.map(toDurationRecord).filter((r): r is DurationRecord => !!r)).get(jobId) ?? null;
  return { durations, reports: rows.map(toReportText).filter((r): r is ReportText => !!r) };
}
