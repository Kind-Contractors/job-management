// Data-access layer for the technician app — calls ONLY the Phase 1-3
// SECURITY DEFINER RPCs (technician_today_visits, technician_visit_detail,
// technician_submit_report). Never queries jobs/visits/buildings/
// building_access/technicians/reports/photos directly — those tables have no
// technician-facing RLS policy at all; the RPC boundary is the only access
// path a technician session has. These types are local to the technician app
// on purpose — not added to src/domain/types.ts, which is the Manager app's
// own shared shape.
//
// MULTI-TECHNICIAN VISITS: a visit can have several assigned technicians. The
// RPCs below return PER-TECHNICIAN views (the report_* fields of a visit
// detail are the signed-in technician's own contribution), and
// technician_shared_visits() adds the assigned-technician count. The note
// below predates that and describes the original single-technician model.
//
// KNOWN GAP (Phase 1-3 audit, 2026-09-07 — see matching DB comments on
// technician_visit_detail()/technician_submit_report()/the two technician
// storage.objects policies): every ownership check here is CURRENT
// visits.technician_id only, no reassignment history. If an existing-visit
// reassignment feature is ever built, report/photo ownership across
// reassignment must be explicitly redesigned first — otherwise a newly
// assigned technician would read the previous technician's already-submitted
// report and photos for the same visit. Not an issue today: no Manager UI
// reassigns an already-created visit's technician.

import { supabase } from '../lib/supabaseClient';
import { normalizeTime } from '../lib/timeRange';
import type { ServerReportForDraft } from './offline/draftReconciliation';
import type { PhotoPhase } from '../lib/photoPhases';

/**
 * Thrown by submitReport()/resubmitReport() only — preserves the
 * PostgREST/Postgres error `code` (the SQLSTATE, e.g. 'P0001' for a plain
 * `raise exception` inside technician_submit_report/technician_resubmit_report)
 * alongside the message, which a plain `Error` would otherwise discard. The
 * offline sync engine uses `code` to tell a genuine server-side rejection
 * (the RPC executed and explicitly refused the request) apart from a
 * network-level failure (which never produces a coded PostgREST response at
 * all) — see offline/syncEngine.ts's isPermanentSubmitError(). No database
 * change: this only stops the client from throwing away information the
 * server was already sending.
 */
export class RpcError extends Error {
  code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
  }
}

export type TechnicianVisitStatus = 'due' | 'booked' | 'completed' | 'missed' | 'cancelled';
export type TechnicianReportReviewStatus = 'awaiting_review' | 'approved' | 'returned_for_correction';

/** 'jobs.job_type' as stored ('general' | 'specialist') — displayed verbatim, never mapped to a derived "division" label. Shared by Day View and Job File so both show the same value the same way. */
export function jobTypeLabel(jobType: string): string {
  return jobType.toUpperCase();
}

export interface TechnicianVisitSummary {
  visitId: string;
  scheduledDate: string;
  status: TechnicianVisitStatus;
  jobId: string;
  jobSummary: string;
  /** Raw `jobs.job_type` value ('general' | 'specialist') — displayed as-is, never mapped to a derived label. */
  jobType: string;
  buildingName: string | null;
  buildingAddress: string;
  buildingPostcode: string | null;
  /**
   * True once a report exists for this visit — a technician-facing
   * presentation flag only (Day View's done/next-stop logic). Independent
   * of `status`: a variable-price visit stays 'booked' even after
   * submission (the office completes it later), so Day View treats
   * `status === 'completed' || reportSubmitted` as "done" from the
   * technician's own point of view. Never implies anything about the
   * underlying visit-completion/pricing state.
   */
  reportSubmitted: boolean;
  /**
   * How many technicians are assigned to this visit (primary + additional).
   * 1 for an ordinary single-technician visit. From technician_shared_visits()
   * - a count only, never colleague names or their submission state.
   */
  assignedCount: number;
}

/** True when a visit is shared with at least one other technician. */
export function isSharedVisit(visit: { assignedCount: number }): boolean {
  return visit.assignedCount > 1;
}

/** "Shared report · 3 technicians" - shown wherever a shared visit appears. */
export function sharedVisitLabel(assignedCount: number): string {
  return `Shared report · ${assignedCount} technicians`;
}

/**
 * Done FROM THIS TECHNICIAN'S POINT OF VIEW. `reportSubmitted` is already
 * per-technician (their own contribution exists). A visit whose status is
 * 'completed' counts as done only when it is NOT shared: on a shared visit a
 * colleague's submission completes the visit for everyone, but this
 * technician still owes their own part.
 */
export function isVisitDoneForMe(visit: { status: TechnicianVisitStatus; reportSubmitted: boolean; assignedCount: number }): boolean {
  return visit.reportSubmitted || (visit.status === 'completed' && !isSharedVisit(visit));
}

interface RpcSharedVisitRow {
  visit_id: string;
  assigned_count: number;
}

/**
 * The signed-in technician's own visits that are shared with other
 * technicians, keyed by visit id - see technician_shared_visits(). Best
 * effort by design: if this call fails the lists still load (every visit
 * is then treated as unshared, exactly the pre-existing behaviour) rather
 * than a missing indicator breaking the technician's whole day.
 */
export async function listSharedVisitCounts(): Promise<Map<string, number>> {
  const { data, error } = await supabase.rpc('technician_shared_visits');
  if (error) return new Map();
  return new Map(((data ?? []) as RpcSharedVisitRow[]).map((row) => [row.visit_id, row.assigned_count]));
}

interface RpcTodayVisitRow {
  visit_id: string;
  scheduled_date: string;
  visit_status: TechnicianVisitStatus;
  job_id: string;
  job_summary: string;
  job_type: string;
  building_name: string | null;
  building_address: string;
  building_postcode: string | null;
  report_submitted: boolean;
}

/** Today's assigned visits, office-set order, technician-safe columns only — see technician_today_visits(). */
export async function listTodayVisits(): Promise<TechnicianVisitSummary[]> {
  const [{ data, error }, shared] = await Promise.all([supabase.rpc('technician_today_visits'), listSharedVisitCounts()]);
  if (error) throw new Error(`Failed to load today's visits: ${error.message}`);

  return ((data ?? []) as RpcTodayVisitRow[]).map((row) => ({
    visitId: row.visit_id,
    scheduledDate: row.scheduled_date,
    status: row.visit_status,
    jobId: row.job_id,
    jobSummary: row.job_summary,
    jobType: row.job_type,
    buildingName: row.building_name,
    buildingAddress: row.building_address,
    buildingPostcode: row.building_postcode,
    reportSubmitted: row.report_submitted,
    assignedCount: shared.get(row.visit_id) ?? 1,
  }));
}

/** A job in today's merged list: the existing visit summary plus its optional time of day (display only). */
export interface TechnicianVisitItem extends TechnicianVisitSummary {
  kind: 'visit';
  startTime: string | null;
  endTime: string | null;
}

/**
 * An Activity in today's merged list - a non-job item (a quote visit, picking up keys, a meeting) assigned
 * to THIS technician. It has no job, report or visit status; `done` is set by the technician themselves.
 */
export interface TechnicianActivityItem {
  kind: 'activity';
  activityId: string;
  scheduledDate: string;
  startTime: string | null;
  endTime: string | null;
  description: string;
  location: string | null;
  notes: string | null;
  done: boolean;
}

export type TechnicianDayItem = TechnicianVisitItem | TechnicianActivityItem;

interface RpcDayItemRow extends Partial<RpcTodayVisitRow> {
  item_kind: 'visit' | 'activity';
  item_id: string;
  day_position: number;
  scheduled_date: string;
  start_time: string | null;
  end_time: string | null;
  description: string | null;
  location: string | null;
  notes: string | null;
  done: boolean | null;
}

/** PostgREST / Postgres answers for "this function does not exist" (e.g. the app is newer than the database). */
function isMissingFunctionError(error: { code?: string }): boolean {
  return error.code === 'PGRST202' || error.code === '42883';
}

/**
 * Today's items for the signed-in technician - their jobs AND their activities - already in the office's
 * running order (see technician_day_items(): the database does the ordering, so this screen just renders
 * what it is given). Only their own: an unassigned activity or a colleague's never comes back. If the
 * function is not there yet (the app deployed ahead of the database), it falls back to the job-only list so
 * the technician's day still works.
 */
export async function listTodayItems(): Promise<TechnicianDayItem[]> {
  const [{ data, error }, shared] = await Promise.all([supabase.rpc('technician_day_items'), listSharedVisitCounts()]);
  if (error) {
    if (isMissingFunctionError(error)) {
      return (await listTodayVisits()).map((v) => ({ ...v, kind: 'visit' as const, startTime: null, endTime: null }));
    }
    throw new Error(`Failed to load today's items: ${error.message}`);
  }

  return ((data ?? []) as RpcDayItemRow[])
    .slice()
    .sort((a, b) => a.day_position - b.day_position)
    .map((row): TechnicianDayItem => {
      const startTime = normalizeTime(row.start_time);
      const endTime = normalizeTime(row.end_time);
      if (row.item_kind === 'activity') {
        return {
          kind: 'activity',
          activityId: row.item_id,
          scheduledDate: row.scheduled_date,
          startTime,
          endTime,
          description: row.description ?? '',
          location: row.location,
          notes: row.notes,
          done: row.done === true,
        };
      }
      return {
        kind: 'visit',
        visitId: row.item_id,
        scheduledDate: row.scheduled_date,
        status: row.visit_status as TechnicianVisitStatus,
        jobId: row.job_id as string,
        jobSummary: row.job_summary as string,
        jobType: row.job_type as string,
        buildingName: row.building_name ?? null,
        buildingAddress: row.building_address as string,
        buildingPostcode: row.building_postcode ?? null,
        reportSubmitted: row.report_submitted === true,
        assignedCount: shared.get(row.item_id) ?? 1,
        startTime,
        endTime,
      };
    });
}

/** Done from this technician's point of view: a job by the existing rule (isVisitDoneForMe), an activity by its own done flag. */
export function isDayItemDone(item: TechnicianDayItem): boolean {
  return item.kind === 'activity' ? item.done : isVisitDoneForMe(item);
}

/** The "Next stop": the first item that is not done - a completed activity is skipped, an incomplete one can be next. -1 when everything is done. */
export function nextStopIndex(items: TechnicianDayItem[]): number {
  return items.findIndex((item) => !isDayItemDone(item));
}

/** A stable React key / lookup key for a day item (a job id and an activity id are different kinds of id). */
export function dayItemKey(item: TechnicianDayItem): string {
  return item.kind === 'activity' ? `activity:${item.activityId}` : `visit:${item.visitId}`;
}

/**
 * Marks the technician's OWN activity done (or undoes it) through technician_set_activity_done(). The
 * database refuses someone else's, an unassigned one, a cancelled one, or one that is not due yet.
 */
export async function setActivityDone(activityId: string, done: boolean): Promise<void> {
  const { error } = await supabase.rpc('technician_set_activity_done', { p_activity_id: activityId, p_done: done });
  if (error) {
    throw new Error(error.message || 'The activity could not be updated.');
  }
}

/**
 * This technician's own earlier visits (scheduled_date strictly before
 * today), newest first, capped at the 200 most recent — see
 * technician_past_visits(). Same technician-safe column set and ownership
 * check as listTodayVisits(); only the date condition, sort and cap differ.
 * Lets a technician open an earlier job to add photos/a report late (e.g.
 * the following day) through the exact same Job File -> Report flow, whose
 * server-side rules (ownership, no double-submit, photo checks) are the
 * same regardless of the visit's date.
 */
export async function listPastVisits(): Promise<TechnicianVisitSummary[]> {
  const [{ data, error }, shared] = await Promise.all([supabase.rpc('technician_past_visits'), listSharedVisitCounts()]);
  if (error) throw new Error(`Failed to load past visits: ${error.message}`);

  return ((data ?? []) as RpcTodayVisitRow[]).map((row) => ({
    visitId: row.visit_id,
    scheduledDate: row.scheduled_date,
    status: row.visit_status,
    jobId: row.job_id,
    jobSummary: row.job_summary,
    jobType: row.job_type,
    buildingName: row.building_name,
    buildingAddress: row.building_address,
    buildingPostcode: row.building_postcode,
    reportSubmitted: row.report_submitted,
    assignedCount: shared.get(row.visit_id) ?? 1,
  }));
}

export interface TechnicianVisitDetail {
  visitId: string;
  scheduledDate: string;
  status: TechnicianVisitStatus;
  jobId: string;
  jobSummary: string;
  /** Raw `jobs.job_type` value ('general' | 'specialist') — displayed as-is, never mapped to a derived label. */
  jobType: string;
  jobNotes: string | null;
  buildingName: string | null;
  buildingAddress: string;
  buildingPostcode: string | null;
  siteInstructions: string | null;
  keySafeCode: string | null;
  keyholderName: string | null;
  keyholderPhone: string | null;
  parkingNotes: string | null;
  accessNotes: string | null;
  reportId: string | null;
  reportReviewStatus: TechnicianReportReviewStatus | null;
  reportReturnReason: string | null;
  reportWorkCarriedOut: string | null;
  reportTechnicianNotes: string | null;
  reportIssues: string | null;
  /** Existing photos already attached to the report — 0 when no report exists yet. Lets the resubmission form show "N already added" without a separate photo-listing RPC. */
  reportPhotoCount: number;
  /** true = specification completed (the normal case); false = the technician previously selected "Something not done". null only when no report exists yet for this visit — treated as the default (true) by the caller. */
  reportSpecMet: boolean | null;
  /** Technicians assigned to this visit (1 = ordinary single-technician visit) - see technician_shared_visits(). The report_* fields above always describe THIS technician's own contribution. */
  assignedCount: number;
}

interface RpcVisitDetailRow {
  visit_id: string;
  scheduled_date: string;
  visit_status: TechnicianVisitStatus;
  job_id: string;
  job_summary: string;
  job_type: string;
  job_notes: string | null;
  building_name: string | null;
  building_address: string;
  building_postcode: string | null;
  site_instructions: string | null;
  key_safe_code: string | null;
  keyholder_name: string | null;
  keyholder_phone: string | null;
  parking_notes: string | null;
  access_notes: string | null;
  report_id: string | null;
  report_review_status: TechnicianReportReviewStatus | null;
  report_return_reason: string | null;
  report_work_carried_out: string | null;
  report_technician_notes: string | null;
  report_issues: string | null;
  report_photo_count: number;
  report_spec_met: boolean | null;
}

/**
 * A `useQuery({ retry: ... })` policy shared by JobFilePage.tsx/
 * JobReportPage.tsx's visit-detail query: at most one retry, and none at
 * all while `navigator.onLine` is false. Without this, TanStack Query's
 * default (`retry: 3`, no online-awareness) spends several seconds
 * hammering a request that cannot succeed offline before finally
 * surfacing a raw network error to the technician. `navigator.onLine` can
 * itself be wrong (true while genuinely unreachable, e.g. mobile data
 * specifically turned off) — this doesn't fix that, it only avoids
 * compounding it with pointless automatic retries.
 */
export function retryUnlessOffline(failureCount: number): boolean {
  return navigator.onLine && failureCount < 1;
}

/**
 * A single visit's operational detail — technician-safe columns only (no
 * price, no client identity, no invoice/Xero data, no manager-only report
 * fields). Returns null when the visit doesn't exist, isn't scheduled to
 * this technician, or the caller isn't a technician at all —
 * technician_visit_detail() returns zero rows in every one of those cases,
 * indistinguishably, by design (never reveals which case it was).
 */
export async function getVisitDetail(visitId: string): Promise<TechnicianVisitDetail | null> {
  const [{ data, error }, shared] = await Promise.all([
    supabase.rpc('technician_visit_detail', { p_visit_id: visitId }).maybeSingle(),
    listSharedVisitCounts(),
  ]);
  if (error) throw new Error(`Failed to load visit: ${error.message}`);
  if (!data) return null;

  const row = data as unknown as RpcVisitDetailRow;
  return {
    visitId: row.visit_id,
    scheduledDate: row.scheduled_date,
    status: row.visit_status,
    jobId: row.job_id,
    jobSummary: row.job_summary,
    jobType: row.job_type,
    jobNotes: row.job_notes,
    buildingName: row.building_name,
    buildingAddress: row.building_address,
    buildingPostcode: row.building_postcode,
    siteInstructions: row.site_instructions,
    keySafeCode: row.key_safe_code,
    keyholderName: row.keyholder_name,
    keyholderPhone: row.keyholder_phone,
    parkingNotes: row.parking_notes,
    accessNotes: row.access_notes,
    reportId: row.report_id,
    reportReviewStatus: row.report_review_status,
    reportReturnReason: row.report_return_reason,
    reportWorkCarriedOut: row.report_work_carried_out,
    reportTechnicianNotes: row.report_technician_notes,
    reportIssues: row.report_issues,
    reportPhotoCount: row.report_photo_count,
    reportSpecMet: row.report_spec_met,
    assignedCount: shared.get(row.visit_id) ?? 1,
  };
}

export interface TechnicianCorrectionSummary {
  visitId: string;
  reportId: string;
  scheduledDate: string;
  jobId: string;
  jobSummary: string;
  jobType: string;
  buildingName: string | null;
  buildingAddress: string;
  buildingPostcode: string | null;
  returnReason: string | null;
}

interface RpcNeedsCorrectionRow {
  visit_id: string;
  report_id: string;
  scheduled_date: string;
  job_id: string;
  job_summary: string;
  job_type: string;
  building_name: string | null;
  building_address: string;
  building_postcode: string | null;
  return_reason: string | null;
}

/** The technician's own reports currently returned for correction, regardless of date — see technician_needs_correction(). */
export async function listNeedsCorrection(): Promise<TechnicianCorrectionSummary[]> {
  const { data, error } = await supabase.rpc('technician_needs_correction');
  if (error) throw new Error(`Failed to load returned reports: ${error.message}`);

  return ((data ?? []) as RpcNeedsCorrectionRow[]).map((row) => ({
    visitId: row.visit_id,
    reportId: row.report_id,
    scheduledDate: row.scheduled_date,
    jobId: row.job_id,
    jobSummary: row.job_summary,
    jobType: row.job_type,
    buildingName: row.building_name,
    buildingAddress: row.building_address,
    buildingPostcode: row.building_postcode,
    returnReason: row.return_reason,
  }));
}

/** Before / During / After / Other Photos - the shared photo sections (src/lib/photoPhases.ts). */
export type { PhotoPhase } from '../lib/photoPhases';

export interface UploadedPhoto {
  storagePath: string;
  phase: PhotoPhase;
}

const VISIT_PHOTOS_BUCKET = 'visit-photos';

/**
 * Generates a photo's storage path — `{visitId}/{phase}/{uuid}.{ext}`, the
 * same convention the Storage policy and technician_submit_report() both
 * check against. Split out from the actual upload call (see
 * uploadVisitPhotoToPath below) specifically so the offline sync queue can
 * generate this ONCE at capture time and reuse the exact same path on
 * every retry — the path itself is what makes a retried upload idempotent,
 * not anything about the upload call.
 */
export function newVisitPhotoStoragePath(visitId: string, phase: PhotoPhase, filename: string): string {
  const ext = filename.includes('.') ? filename.split('.').pop() : 'jpg';
  return `${visitId}/${phase}/${crypto.randomUUID()}.${ext}`;
}

/**
 * Uploads one photo to a specific, already-decided storage path, under the
 * private `visit-photos` bucket — idempotent under retry, which is what
 * makes it safe for the offline sync queue to call repeatedly on the same
 * photo until it succeeds.
 *
 * The idempotency mechanism is a check-then-upload, NOT `upsert: true` —
 * confirmed via a real, live test (not assumed) that upsert fails on a
 * retry: technicians only ever have INSERT + SELECT policies on
 * `storage.objects` (see 20260908090000_fix_technician_storage_policy_ownership.sql
 * and its sibling SELECT policy), deliberately no UPDATE policy, and an
 * upsert of an already-existing object is an UPDATE under the hood — RLS
 * correctly rejects it. So: if a previous attempt already succeeded (e.g.
 * the network dropped before its success response arrived), `.exists()`
 * (covered by the existing SELECT policy) finds it and this returns
 * immediately without re-uploading; only a genuinely new object goes
 * through `.upload(..., { upsert: false })`. No RLS/schema change needed
 * or made.
 */
export async function uploadVisitPhotoToPath(storagePath: string, file: Blob): Promise<void> {
  const { data: alreadyExists } = await supabase.storage.from(VISIT_PHOTOS_BUCKET).exists(storagePath);
  if (alreadyExists) return;

  const { error } = await supabase.storage.from(VISIT_PHOTOS_BUCKET).upload(storagePath, file, { upsert: false });
  if (error) throw new Error(`Failed to upload photo: ${error.message}`);
}

// ---- the offline queue's own photo upload: cancellable, and checked against the server's copy ------------------------------------------
//
// The queue (offline/syncEngine.ts) uses these two instead of uploadVisitPhotoToPath above. Both can be CANCELLED (AbortSignal), so an
// upload that hangs on a weak signal is really stopped and frees its place in the queue. And "a file exists at this path" is no longer
// taken as proof: the stored file's size is read back and must equal the photo's size.

/** The same headers the Supabase client sends: the signed-in user's token, or (as the client does when nobody is signed in) the
 * public key - Storage's own policies then decide, exactly as before. */
async function storageAuthHeaders(): Promise<Record<string, string>> {
  const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string;
  const { data } = await supabase.auth.getSession();
  return { apikey: anonKey, Authorization: `Bearer ${data.session?.access_token ?? anonKey}` };
}

function storageObjectUrl(kind: 'object' | 'object/info', storagePath: string): string {
  const base = (import.meta.env.VITE_SUPABASE_URL as string).replace(/\/$/, '');
  return `${base}/storage/v1/${kind}/${VISIT_PHOTOS_BUCKET}/${storagePath.split('/').map(encodeURIComponent).join('/')}`;
}

/** An upload the server refused, with its HTTP status - so the queue can tell a refusal from a dropped connection. */
export class PhotoUploadError extends Error {
  readonly status: number | null;
  constructor(message: string, status: number | null) {
    super(message);
    this.name = 'PhotoUploadError';
    this.status = status;
  }
}

/** What the server holds at a photo's storage path: nothing, or a file of this size (null only if the server didn't say). */
export type ServerPhotoCopy = { found: false } | { found: true; sizeBytes: number | null };

/** Reads the stored file's details (Storage "object info" - the technician's existing SELECT policy covers it). Throws on no answer. */
export async function checkVisitPhotoOnServer(storagePath: string, signal?: AbortSignal): Promise<ServerPhotoCopy> {
  const res = await fetch(storageObjectUrl('object/info', storagePath), { headers: await storageAuthHeaders(), signal });
  if (res.status === 404 || res.status === 400) {
    // Storage answers "Object not found" as 400 or 404 depending on version.
    const body = (await res.json().catch(() => ({}))) as { statusCode?: string | number; error?: string; message?: string };
    if (res.status === 404 || String(body.statusCode) === '404' || /not.?found/i.test(`${body.error ?? ''} ${body.message ?? ''}`)) return { found: false };
    throw new PhotoUploadError(body.message ?? `Could not check the photo (HTTP ${res.status}).`, res.status);
  }
  if (!res.ok) throw new PhotoUploadError(`Could not check the photo (HTTP ${res.status}).`, res.status);
  const info = (await res.json().catch(() => ({}))) as { size?: unknown; metadata?: { size?: unknown } };
  const size = typeof info.size === 'number' ? info.size : typeof info.metadata?.size === 'number' ? info.metadata.size : null;
  return { found: true, sizeBytes: size };
}

/** Upload progress: bytes of the request body handed to the network so far, out of the body's total. */
export type UploadProgress = (sentBytes: number, totalBytes: number) => void;

/**
 * POSTs a form with upload progress. XMLHttpRequest, not fetch: fetch has no upload progress in browsers, and the queue needs it to
 * tell a slow upload that is still moving (keep going) from one that has stopped (cancel and retry). Same request as fetch would send:
 * the given headers only, no cookies (withCredentials stays false). Settles exactly once: the response, a TypeError for a network
 * failure (like fetch), or an AbortError when `signal` cancels it (the request itself is aborted, freeing the connection).
 * Exported for the network-simulation harness, which sends the real request through it to a local stand-in server.
 */
export function sendFormWithProgress(
  url: string,
  headers: Record<string, string>,
  body: FormData,
  signal?: AbortSignal,
  onProgress?: UploadProgress,
): Promise<{ status: number; text: string }> {
  if (typeof XMLHttpRequest === 'undefined') {
    // Not a browser (every browser has XMLHttpRequest) - e.g. the Node test runner: the same request through fetch, without progress.
    return fetch(url, { method: 'POST', headers, body, signal }).then(async (res) => ({ status: res.status, text: await res.text() }));
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('The upload was cancelled.', 'AbortError'));
      return;
    }
    const xhr = new XMLHttpRequest();
    const cancel = () => xhr.abort();
    const finish = () => signal?.removeEventListener('abort', cancel);
    xhr.open('POST', url);
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    if (onProgress) xhr.upload.onprogress = (e) => onProgress(e.loaded, e.lengthComputable ? e.total : 0);
    xhr.onload = () => { finish(); resolve({ status: xhr.status, text: xhr.responseText }); };
    xhr.onerror = () => { finish(); reject(new TypeError('Network request failed')); };
    xhr.onabort = () => { finish(); reject(new DOMException('The upload was cancelled.', 'AbortError')); };
    signal?.addEventListener('abort', cancel, { once: true });
    xhr.send(body);
  });
}

/**
 * Sends one photo (the exact bytes given - the queue passes an in-memory copy, never the stored Blob itself) as a new object
 * (x-upsert false: technicians may only add files). 'exists' when a file was already there (an earlier attempt that did arrive) - the
 * caller then checks that copy's size. `onProgress` reports how much has been sent, so the queue can tell slow from stalled.
 */
export async function uploadVisitPhotoBytes(
  storagePath: string,
  body: Blob,
  contentType: string,
  signal?: AbortSignal,
  onProgress?: UploadProgress,
): Promise<'created' | 'exists'> {
  const form = new FormData();
  form.append('cacheControl', '3600');
  form.append('', body.type === contentType ? body : new Blob([body], { type: contentType }));
  const res = await sendFormWithProgress(storageObjectUrl('object', storagePath), { ...(await storageAuthHeaders()), 'x-upsert': 'false' }, form, signal, onProgress);
  if (res.status >= 200 && res.status < 300) return 'created';
  let detail: { statusCode?: string | number; message?: string; error?: string } = {};
  try {
    detail = JSON.parse(res.text) as typeof detail;
  } catch {
    /* not JSON - the HTTP status alone decides */
  }
  const status = Number(detail.statusCode ?? res.status);
  const message = detail.message ?? detail.error ?? `Upload failed (HTTP ${res.status}).`;
  if (status === 409 || /already exists|duplicate/i.test(message)) return 'exists';
  throw new PhotoUploadError(`Failed to upload photo: ${message}`, Number.isFinite(status) ? status : res.status);
}

/**
 * Removes one photo FILE from Storage (through the Storage API - never a SQL delete, which
 * would leave the file behind). Storage only lets a technician delete an object they
 * uploaded, in a visit they are on, that is not part of a submitted report, while their part
 * is still editable - see the technician_own_unsubmitted_photos_delete policy. A refusal
 * comes back from the API as an empty result rather than an error, so an empty result is
 * checked: if the file is already gone that is a success, otherwise it is reported.
 */
export async function removePhotoObject(storagePath: string): Promise<void> {
  const { data, error } = await supabase.storage.from(VISIT_PHOTOS_BUCKET).remove([storagePath]);
  if (error) throw new Error(`Could not delete the photo: ${error.message}`);
  if ((data ?? []).length > 0) return;

  const { data: stillThere } = await supabase.storage.from(VISIT_PHOTOS_BUCKET).exists(storagePath);
  if (stillThere) {
    throw new Error('This photo cannot be deleted - it may already be part of a submitted report, or it is not yours.');
  }
}

/** The photo record was removed from the report but its file could not be deleted yet - nothing is lost, the removal can simply be retried. */
export class PhotoFileCleanupError extends Error {
  storagePath: string;
  constructor(storagePath: string, cause: unknown) {
    super(`The photo was removed from your report, but its file could not be deleted yet (${cause instanceof Error ? cause.message : 'unknown error'}). Tap to retry.`);
    this.name = 'PhotoFileCleanupError';
    this.storagePath = storagePath;
  }
}

/**
 * Deletes one of the technician OWN photos that is already part of the report. The database
 * function removes the record, and only while their part has been returned for correction
 * and only for their own photo; then the file is removed through the Storage API. If the
 * database step fails nothing has changed. If only the file step fails, a
 * PhotoFileCleanupError says so explicitly (the photo is no longer in the report).
 */
export async function deleteSubmittedPhoto(storagePath: string): Promise<void> {
  const { error } = await supabase.rpc('technician_delete_photo', { p_storage_path: storagePath });
  if (error) throw new RpcError(error.message, error.code);
  try {
    await removePhotoObject(storagePath);
  } catch (err) {
    throw new PhotoFileCleanupError(storagePath, err);
  }
}

/** One of the signed-in technician own photos already in the report for a visit. */
export interface TechnicianOwnPhoto {
  storagePath: string;
  phase: PhotoPhase;
  /** True only while their part is returned for correction - decided by the database, not the app. */
  canDelete: boolean;
}

interface RpcMyPhotoRow {
  storage_path: string;
  phase: PhotoPhase;
  can_delete: boolean;
}

/**
 * The technician own photos already in the report for this visit - see technician_my_photos().
 * Best effort by design: if it cannot load (offline, or the database function is not there
 * yet) the form still works and just shows the plain count instead.
 */
export async function listMyReportPhotos(visitId: string): Promise<TechnicianOwnPhoto[]> {
  const { data, error } = await supabase.rpc('technician_my_photos', { p_visit_id: visitId });
  if (error) return [];
  return ((data ?? []) as RpcMyPhotoRow[]).map((row) => ({ storagePath: row.storage_path, phase: row.phase, canDelete: row.can_delete }));
}

/**
 * This technician's own part of a visit's report as the server holds it - for checking a permanently failed local draft against it
 * (see offline/draftReconciliation.ts). null = no report of theirs, or the visit is no longer theirs to see. Unlike
 * listMyReportPhotos this is strict: ANY error throws, so a failed check can never be mistaken for "no photos".
 */
export async function getMyServerReportForVisit(visitId: string): Promise<ServerReportForDraft | null> {
  const visit = await getVisitDetail(visitId);
  if (!visit?.reportId) return null;
  if (visit.visitId !== visitId) throw new Error('The server answered for a different visit.');
  // Incomplete or unexpected data proves nothing: a missing field must never compare equal to an empty draft field.
  const textOk = (v: unknown) => v === null || typeof v === 'string';
  if (typeof visit.reportReviewStatus !== 'string' || ![visit.reportWorkCarriedOut, visit.reportTechnicianNotes, visit.reportIssues].every(textOk)
    || !(visit.reportSpecMet === null || typeof visit.reportSpecMet === 'boolean')) {
    throw new Error('The server returned incomplete report details.');
  }
  const { data, error } = await supabase.rpc('technician_my_photos', { p_visit_id: visitId });
  if (error) throw new Error(`Failed to load report photos: ${error.message}`);
  if (!Array.isArray(data) || !data.every((row) => typeof (row as RpcMyPhotoRow)?.storage_path === 'string')) {
    throw new Error('The server returned incomplete photo details.');
  }
  return {
    reportId: visit.reportId,
    reviewStatus: visit.reportReviewStatus,
    workCarriedOut: visit.reportWorkCarriedOut,
    technicianNotes: visit.reportTechnicianNotes,
    issues: visit.reportIssues,
    specMet: visit.reportSpecMet,
    photoPaths: (data as RpcMyPhotoRow[]).map((row) => row.storage_path),
  };
}

/** Short-lived signed URLs for thumbnails of photos already in the report; any that fail to sign are simply left out. */
export async function signPhotoUrls(storagePaths: string[]): Promise<Record<string, string>> {
  if (storagePaths.length === 0) return {};
  const { data, error } = await supabase.storage.from(VISIT_PHOTOS_BUCKET).createSignedUrls(storagePaths, 60 * 60);
  if (error || !data) return {};
  const urls: Record<string, string> = {};
  for (const item of data) {
    if (item.path && item.signedUrl) urls[item.path] = item.signedUrl;
  }
  return urls;
}

export interface SubmitReportInput {
  visitId: string;
  workCarriedOut: string | null;
  technicianNotes: string | null;
  issues: string | null;
  /** ISO timestamps — captured client-side at the moment of the technician's own action (never typed), per the established localStorage start-time approach. */
  onSiteStart: string;
  onSiteEnd: string;
  photos: UploadedPhoto[];
  /** true = specification completed (default); false = "Something not done" — never blocks submission either way. */
  specMet: boolean;
}

/**
 * First (and, this phase, only) report submission for a visit — every rule
 * (ownership, no double-submit, required timestamps with end >= start, at
 * least one real visit-owned photo) is enforced server-side by
 * technician_submit_report(); this function only shapes the request.
 */
export async function submitReport(input: SubmitReportInput): Promise<string> {
  const { data, error } = await supabase.rpc('technician_submit_report', {
    p_visit_id: input.visitId,
    p_work_carried_out: input.workCarriedOut,
    p_technician_notes: input.technicianNotes,
    p_issues: input.issues,
    p_on_site_start: input.onSiteStart,
    p_on_site_end: input.onSiteEnd,
    p_photos: input.photos.map((p) => ({ storage_path: p.storagePath, phase: p.phase })),
    p_spec_met: input.specMet,
  });

  if (error) throw new RpcError(error.message, error.code);
  return data as string;
}

export interface ResubmitReportInput {
  reportId: string;
  workCarriedOut: string | null;
  technicianNotes: string | null;
  issues: string | null;
  /** May be empty — zero additional photos is a valid resubmission (e.g. a text-only fix). Never re-collects on_site_start/on_site_end: a correction fixes the existing report, it is not a second visit. */
  additionalPhotos: UploadedPhoto[];
  /** true = specification completed; false = "Something not done" — preserved from the original submission and freely correctable here, never blocks resubmission either way. */
  specMet: boolean;
}

/**
 * Resubmits a report that's currently returned_for_correction. Every rule
 * (ownership, must actually be returned, photo validity if any are given)
 * is enforced server-side by technician_resubmit_report() — this function
 * only shapes the request. Never sends on-site timing; the original visit's
 * on_site_start/on_site_end are left untouched by design.
 */
export interface TechnicianWhoAmI {
  technicianId: string;
  name: string;
}

/**
 * The signed-in technician's own name, for the app header — see
 * technician_whoami(). null only if the caller somehow isn't a linked
 * technician (shouldn't happen once past AuthProvider's own role check,
 * but the RPC returns zero rows rather than an error in that case, same
 * as every other technician RPC).
 */
export async function getCurrentTechnician(): Promise<TechnicianWhoAmI | null> {
  const { data, error } = await supabase.rpc('technician_whoami').maybeSingle();
  if (error) throw new Error(`Failed to load technician profile: ${error.message}`);
  if (!data) return null;

  const row = data as { technician_id: string; technician_name: string };
  return { technicianId: row.technician_id, name: row.technician_name };
}

export async function resubmitReport(input: ResubmitReportInput): Promise<void> {
  const { error } = await supabase.rpc('technician_resubmit_report', {
    p_report_id: input.reportId,
    p_work_carried_out: input.workCarriedOut,
    p_technician_notes: input.technicianNotes,
    p_issues: input.issues,
    p_additional_photos: input.additionalPhotos.map((p) => ({ storage_path: p.storagePath, phase: p.phase })),
    p_spec_met: input.specMet,
  });

  if (error) throw new RpcError(error.message, error.code);
}
