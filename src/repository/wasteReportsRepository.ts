// The manager's data access for waste reports (Jack's standalone reports - no client, building, job or visit). Reads go through RLS
// (manager_read on waste_reports / waste_report_media / waste_report_events and the waste-report-media bucket); every change goes
// through a manager-only database function that records who and when, and an event in the report's history
// (migration 20261103110000_waste_reports_manager). Editing a report (address, dates, description, hiding / moving / reordering media,
// adding office photos) goes through ONE checked function, manager_waste_update_report (migration 20261210100000): never a direct
// write, never a delete. Hidden media stays stored and listed here (so it can be restored); it is left out of the counts and the PDF.
import { FunctionsHttpError } from '@supabase/supabase-js';
import { supabase } from '../lib/supabaseClient';
import { preparePhotoForUpload } from '../technician/offline/photoCompression';

export const WASTE_MEDIA_BUCKET = 'waste-report-media';

export type WasteStatusFilter = 'active' | 'unsent' | 'sent' | 'archived' | 'all';

export interface WasteListFilters {
  /** Part of the address (case-insensitive). */
  search: string;
  /** yyyy-mm-dd: reports whose work dates overlap [from, to]. Empty = open-ended. */
  from: string;
  to: string;
  status: WasteStatusFilter;
}

export interface WasteReportListRow {
  id: string;
  address: string;
  startDate: string;
  endDate: string;
  submittedAt: string;
  reporterName: string;
  photoCount: number;
  videoCount: number;
  sentAt: string | null;
  sentBy: string | null;
  archivedAt: string | null;
  archivedBy: string | null;
}

export interface WasteReportMedia {
  id: string;
  kind: 'photo' | 'video';
  phase: 'before' | 'after';
  storagePath: string;
  thumbnailPath: string | null;
  mimeType: string;
  sizeBytes: number;
  durationSeconds: number | null;
  sortOrder: number;
  /** Set when the office has hidden it: still stored, left out of new PDFs; existing video links keep working. */
  hiddenAt: string | null;
  hiddenBy: string | null;
  /** Set for a photo the office added (never shown to the reporter). */
  addedBy: string | null;
}

export type WasteEventType = 'submitted' | 'marked_sent' | 'unmarked_sent' | 'archived' | 'restored' | 'edited';

export type WasteEditField = 'address' | 'work_start_date' | 'work_end_date' | 'description';

/** What one edit changed (waste_report_events.details of an 'edited' event). */
export interface WasteEditDetails {
  fromVersion: number | null;
  toVersion: number | null;
  wasSent: boolean;
  fields: Partial<Record<WasteEditField, { from: string; to: string }>>;
  media: { id: string; kind: 'photo' | 'video'; change: 'hidden' | 'restored' | 'moved' | 'reordered'; from?: string | number; to?: string | number; phase?: string }[];
  addedPhotos: { id: string; phase: string }[];
}

export interface WasteReportEvent {
  id: string;
  type: WasteEventType;
  actor: string;
  occurredAt: string;
  /** Only for 'edited'. */
  details: WasteEditDetails | null;
}

export interface WasteReportDetail extends WasteReportListRow {
  description: string;
  /** The edit version: a save names the version it started from and is refused if the report changed since. */
  version: number;
  media: WasteReportMedia[];
  events: WasteReportEvent[];
}

/** The most rows one list shows; the page says so when there are more. */
export const WASTE_LIST_LIMIT = 300;

/** A typed search is matched literally: % and _ (the database's wildcards) and the escape character are escaped. */
export function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

type Row = Record<string, unknown>;

function toListRow(r: Row): WasteReportListRow {
  // Hidden media is not counted: the counts describe what the report (and its PDF) shows.
  const media = ((r.waste_report_media ?? []) as { kind: string; hidden_at?: string | null }[]).filter((m) => !m.hidden_at);
  return {
    id: r.id as string,
    address: r.address as string,
    startDate: r.work_start_date as string,
    endDate: r.work_end_date as string,
    submittedAt: r.submitted_at as string,
    reporterName: r.reporter_name as string,
    photoCount: media.filter((m) => m.kind === 'photo').length,
    videoCount: media.filter((m) => m.kind === 'video').length,
    sentAt: (r.sent_to_client_at as string | null) ?? null,
    sentBy: (r.sent_to_client_by as string | null) ?? null,
    archivedAt: (r.archived_at as string | null) ?? null,
    archivedBy: (r.archived_by as string | null) ?? null,
  };
}

const LIST_COLUMNS = 'id, address, work_start_date, work_end_date, submitted_at, reporter_name, sent_to_client_at, sent_to_client_by, archived_at, archived_by, waste_report_media(kind, hidden_at)';

export async function listWasteReports(filters: WasteListFilters): Promise<{ rows: WasteReportListRow[]; truncated: boolean }> {
  let q = supabase.from('waste_reports').select(LIST_COLUMNS).order('submitted_at', { ascending: false }).limit(WASTE_LIST_LIMIT + 1);
  const search = filters.search.trim();
  if (search) q = q.ilike('address', `%${escapeLike(search)}%`);
  if (filters.from) q = q.gte('work_end_date', filters.from);
  if (filters.to) q = q.lte('work_start_date', filters.to);
  if (filters.status === 'active') q = q.is('archived_at', null);
  if (filters.status === 'unsent') q = q.is('archived_at', null).is('sent_to_client_at', null);
  if (filters.status === 'sent') q = q.is('archived_at', null).not('sent_to_client_at', 'is', null);
  if (filters.status === 'archived') q = q.not('archived_at', 'is', null);
  const { data, error } = await q;
  if (error) throw new Error(`Failed to load waste reports: ${error.message}`);
  const rows = (data ?? []).map((r) => toListRow(r as Row));
  return { rows: rows.slice(0, WASTE_LIST_LIMIT), truncated: rows.length > WASTE_LIST_LIMIT };
}

/** For the left rail: reports not yet marked as sent (archived ones excluded). */
export async function countUnsentWasteReports(): Promise<number> {
  const { count, error } = await supabase
    .from('waste_reports')
    .select('id', { count: 'exact', head: true })
    .is('archived_at', null)
    .is('sent_to_client_at', null);
  if (error) throw new Error(`Failed to count waste reports: ${error.message}`);
  return count ?? 0;
}

export async function getWasteReport(id: string): Promise<WasteReportDetail | null> {
  const { data, error } = await supabase
    .from('waste_reports')
    .select(
      'id, address, work_start_date, work_end_date, submitted_at, reporter_name, sent_to_client_at, sent_to_client_by, archived_at, archived_by, description, version, waste_report_media(id, kind, phase, storage_path, thumbnail_path, mime_type, size_bytes, duration_seconds, sort_order, hidden_at, hidden_by, added_by), waste_report_events(id, event_type, actor, occurred_at, details)',
    )
    .eq('id', id)
    .maybeSingle();
  if (error) throw new Error(`Failed to load the waste report: ${error.message}`);
  if (!data) return null;
  const r = data as unknown as Row;
  const media = ((r.waste_report_media ?? []) as Row[])
    .map((m) => ({
      id: m.id as string,
      kind: m.kind as 'photo' | 'video',
      phase: m.phase as 'before' | 'after',
      storagePath: m.storage_path as string,
      thumbnailPath: (m.thumbnail_path as string | null) ?? null,
      mimeType: m.mime_type as string,
      sizeBytes: Number(m.size_bytes),
      durationSeconds: m.duration_seconds == null ? null : Number(m.duration_seconds),
      sortOrder: Number(m.sort_order ?? 0),
      hiddenAt: (m.hidden_at as string | null) ?? null,
      hiddenBy: (m.hidden_by as string | null) ?? null,
      addedBy: (m.added_by as string | null) ?? null,
    }))
    // Ties in position are ordered by id, the same order the database's PDF link plan uses.
    .sort((a, b) => (a.phase === b.phase ? a.sortOrder - b.sortOrder || a.id.localeCompare(b.id) : a.phase === 'before' ? -1 : 1));
  const events = ((r.waste_report_events ?? []) as Row[])
    .map((e) => ({
      id: e.id as string,
      type: e.event_type as WasteEventType,
      actor: e.actor as string,
      occurredAt: e.occurred_at as string,
      details: e.event_type === 'edited' ? toEditDetails(e.details) : null,
    }))
    .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
  return {
    ...toListRow({ ...r, waste_report_media: media.map((m) => ({ kind: m.kind, hidden_at: m.hiddenAt })) }),
    description: (r.description as string) ?? '',
    version: Number(r.version ?? 1),
    media,
    events,
  };
}

function toEditDetails(raw: unknown): WasteEditDetails {
  const d = (raw && typeof raw === 'object' ? raw : {}) as Row;
  return {
    fromVersion: d.from_version == null ? null : Number(d.from_version),
    toVersion: d.to_version == null ? null : Number(d.to_version),
    wasSent: d.was_sent === true,
    fields: (d.fields && typeof d.fields === 'object' ? d.fields : {}) as WasteEditDetails['fields'],
    media: Array.isArray(d.media) ? (d.media as WasteEditDetails['media']) : [],
    addedPhotos: Array.isArray(d.added_photos) ? (d.added_photos as WasteEditDetails['addedPhotos']) : [],
  };
}

/** Short-lived links to view files (photos, posters). Missing or unreadable files are simply absent from the result. */
export async function signWasteMediaUrls(paths: string[], seconds = 3600): Promise<Record<string, string>> {
  if (paths.length === 0) return {};
  const { data, error } = await supabase.storage.from(WASTE_MEDIA_BUCKET).createSignedUrls(paths, seconds);
  if (error) throw new Error(`Failed to load the photos: ${error.message}`);
  const out: Record<string, string> = {};
  for (const item of data ?? []) if (item.path && item.signedUrl && !item.error) out[item.path] = item.signedUrl;
  return out;
}

/** A 10-minute link to play one video (asked for only when Play is pressed). */
export async function signWasteVideoPlaybackUrl(storagePath: string): Promise<string> {
  const { data, error } = await supabase.storage.from(WASTE_MEDIA_BUCKET).createSignedUrl(storagePath, 600);
  if (error || !data?.signedUrl) throw new Error('The video could not be loaded. Try again.');
  return data.signedUrl;
}

export async function setWasteReportSent(id: string, sent: boolean): Promise<void> {
  const { error } = await supabase.rpc('manager_waste_set_sent', { p_report_id: id, p_sent: sent });
  if (error) throw new Error(error.message);
}

export async function setWasteReportArchived(id: string, archived: boolean): Promise<void> {
  const { error } = await supabase.rpc('manager_waste_set_archived', { p_report_id: id, p_archived: archived });
  if (error) throw new Error(error.message);
}

// ---- editing (manager only; migration 20261210100000) ------------------------------------------------------------------------------

export interface WasteReportUpdate {
  reportId: string;
  /** The version the edit started from. */
  expectedVersion: number;
  address: string;
  startDate: string;
  endDate: string;
  description: string;
  /** EVERY existing media row of the report, as it should be after the save. */
  media: { id: string; phase: 'before' | 'after'; sortOrder: number; hidden: boolean }[];
  /** Office photos already uploaded and checked (uploadOfficePhoto), to add. */
  newPhotos: { id: string; storagePath: string; phase: 'before' | 'after'; sortOrder: number }[];
}

/** Saves an edit in one transaction. Throws with the database's plain-words reason (e.g. changed by someone else, archived). */
export async function updateWasteReport(u: WasteReportUpdate): Promise<{ version: number; changed: boolean }> {
  const { data, error } = await supabase.rpc('manager_waste_update_report', {
    p_report_id: u.reportId,
    p_expected_version: u.expectedVersion,
    p_address: u.address,
    p_work_start_date: u.startDate,
    p_work_end_date: u.endDate,
    p_description: u.description,
    p_media: u.media.map((m) => ({ id: m.id, phase: m.phase, sort_order: m.sortOrder, hidden: m.hidden })),
    p_new_photos: u.newPhotos.map((n) => ({ id: n.id, storage_path: n.storagePath, phase: n.phase, sort_order: n.sortOrder })),
  });
  if (error) throw new Error(error.message || 'The changes could not be saved. Try again.');
  const r = (data ?? {}) as { version?: number; changed?: boolean };
  return { version: Number(r.version ?? u.expectedVersion), changed: r.changed === true };
}

/** The storage path of an office photo: office/{report}/{photo id}.{jpg|png} (the only shape the policies and the save accept). */
export function officePhotoPath(reportId: string, photoId: string, ext: 'jpg' | 'png'): string {
  return `office/${reportId}/${photoId}.${ext}`;
}

export class OfficePhotoError extends Error {}

export interface UploadedOfficePhoto {
  id: string;
  storagePath: string;
  sizeBytes: number;
}

async function functionErrorMessage(error: unknown, fallback: string): Promise<string> {
  if (error instanceof FunctionsHttpError) {
    try {
      const body = (await (error.context as Response).json()) as { error?: string };
      if (body.error) return body.error;
    } catch {
      // keep the fallback
    }
  }
  return fallback;
}

/**
 * Adds one photo for an edit: shrinks it in the browser (as the reporter's app does), uploads it to the office folder, and has the
 * server check it (manager-waste-photo-check). Throws OfficePhotoError with a plain reason when it can't be used - a rejected photo
 * is removed by the server; if the check could not run, the upload is removed here (the manager's own, unused file).
 */
export async function uploadOfficePhoto(reportId: string, file: File, newId: () => string = () => crypto.randomUUID()): Promise<UploadedOfficePhoto> {
  const prepared = await preparePhotoForUpload(file);
  const type = prepared.blob.type;
  const ext = type === 'image/jpeg' ? 'jpg' : type === 'image/png' ? 'png' : null;
  if (!ext) throw new OfficePhotoError('That file isn’t a photo this report can use. Choose a JPEG or PNG photo.');
  const id = newId();
  const storagePath = officePhotoPath(reportId, id, ext);
  const up = await supabase.storage.from(WASTE_MEDIA_BUCKET).upload(storagePath, prepared.blob, { contentType: type, upsert: false, cacheControl: '3600' });
  if (up.error) throw new OfficePhotoError(`The photo could not be uploaded: ${up.error.message}`);
  const { data, error } = await supabase.functions.invoke<{ ok?: boolean; reason?: string; sizeBytes?: number }>('manager-waste-photo-check', { body: { path: storagePath } });
  if (error || !data) {
    await removeOfficeUploads([storagePath]);
    throw new OfficePhotoError(await functionErrorMessage(error, 'The photo could not be checked just now. Try adding it again.'));
  }
  if (!data.ok) throw new OfficePhotoError(data.reason || 'That photo can’t be used. Choose another.');
  return { id, storagePath, sizeBytes: Number(data.sizeBytes ?? prepared.blob.size) };
}

/**
 * Removes office photos uploaded for an edit that was not saved (Cancel, or leaving). Through the Storage API, whose policy lets a
 * manager remove only his OWN office photos that no report uses - anything else is simply not removed. Never throws; returns the
 * paths that could not be removed (they show up in the abandoned-photos check, supabase/rollbacks/..._abandoned_preview.sql).
 */
export async function removeOfficeUploads(paths: string[]): Promise<string[]> {
  if (paths.length === 0) return [];
  try {
    const { data, error } = await supabase.storage.from(WASTE_MEDIA_BUCKET).remove(paths);
    if (error) return paths;
    const removed = new Set((data ?? []).map((o) => o.name));
    return paths.filter((p) => !removed.has(p));
  } catch {
    return paths;
  }
}

/** videoId -> secure watch URL (issue-waste-video-links). The same video keeps the same link across downloads. */
export async function issueWasteVideoLinks(reportId: string): Promise<Record<string, string>> {
  const { data, error } = await supabase.functions.invoke<{ links?: { videoId: string; url: string }[]; error?: string }>('issue-waste-video-links', {
    body: { reportId },
  });
  if (error) {
    let message = error.message;
    if (error instanceof FunctionsHttpError) {
      try {
        const body = (await (error.context as Response).json()) as { error?: string };
        if (body.error) message = body.error;
      } catch {
        // keep the generic message
      }
    }
    throw new Error(message);
  }
  const out: Record<string, string> = {};
  for (const l of data?.links ?? []) out[l.videoId] = l.url;
  return out;
}
