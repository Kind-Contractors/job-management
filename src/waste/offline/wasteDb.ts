// The waste reporter's durable on-phone storage: report drafts and the photos/videos waiting to upload.
//
// A SEPARATE IndexedDB database from the technician app's (offline/db.ts and offline/videoDb.ts): nothing here reads or writes
// those, so neither can ever need the other's schema upgrade. Every record belongs to the signed-in user (ownerId) and is only ever
// listed, uploaded or sent for that user.
//
// A draft stays here until the server has confirmed its report (waste_submit_report); only then are the draft and its files
// deleted. Files upload as soon as they are added (big videos get a head start), each one checked by the server afterwards.
import { openDB, unwrap, type DBSchema, type IDBPDatabase } from 'idb';
import type { WasteMediaKind, WastePhase } from '../wasteRules';
import { checksum, readRange, type MediaBytes, type StoredFile } from '../storedFile';

export interface WasteDraft {
  ownerId: string;
  /** Chosen on the phone when the draft starts; also the report's id on the server, so sending twice can never make two reports. */
  reportId: string;
  address: string;
  startDate: string;
  endDate: string;
  description: string;
  /** "Send report" was pressed: the report goes as soon as every file has uploaded and passed its check. Fields are locked. */
  submitRequested: boolean;
  submitError: string | null;
  /** The server refused the report in a way retrying can't fix; it needs Jack to act (the message says what). */
  permanentFailure: boolean;
  createdAt: string;
  updatedAt: string;
}

/**
 *  pending    waiting for its turn / a connection / the next retry
 *  uploading  being sent (videos resume where they stopped)
 *  checking   uploaded; the server is checking it
 *  ready      uploaded and passed the server's check
 *  failed     stopped for good: refused by the server, or unreadable on the phone (permanentFailure) - remove it
 */
export type WasteMediaStatus = 'pending' | 'uploading' | 'checking' | 'ready' | 'failed';

export interface WasteMedia {
  id: string;
  ownerId: string;
  reportId: string;
  kind: WasteMediaKind;
  phase: WastePhase;
  /**
   * The file. Null only for a video kept as plain data parts (storage 'bytes', see below) - read it with storedFileOf(), a range at
   * a time. A photo kept as parts is read back into memory here (it is small).
   */
  blob: Blob | null;
  fileName: string;
  mime: string;
  ext: string;
  sizeBytes: number;
  /** name|size|lastModified of the picked file - stops the same file being added twice to one section. */
  sourceKey: string;
  /** What the phone could read (videos); the server's own figure replaces it once checked. */
  durationSeconds: number | null;
  /** A JPEG poster made on the phone for a video, or null. */
  thumbnail: Blob | null;
  storagePath: string;
  thumbPath: string | null;
  fileUploaded: boolean;
  thumbUploaded: boolean;
  /** Resumable-upload URL of an unfinished video upload, so the next attempt carries on from the last accepted chunk. */
  tusUrl: string | null;
  status: WasteMediaStatus;
  /** 0..1 while uploading. */
  progress: number;
  lastError: string | null;
  permanentFailure: boolean;
  attempts: number;
  nextAttemptAt: string | null;
  sortOrder: number;
  createdAt: string;
  // ---- added 2026-11 (optional: records saved before have none, and need no database upgrade) ----
  /** Why a stopped file stopped: refused by the server, or the phone can no longer read it. */
  failureKind?: 'refused' | 'unreadable' | null;
  /** Bytes of a video the server has CONFIRMED (shown after the app is reopened; the upload resumes from the server's own offset). */
  bytesConfirmed?: number;
  /** Paused to give another report's video its turn - not a failure. */
  pausedForTurn?: boolean;
  /** When lastError happened. */
  lastErrorAt?: string | null;
  /** The technical detail behind lastError (HTTP status, browser message) - for troubleshooting; shown in small print. */
  lastErrorDetail?: string | null;
  /** Failed readability checks in a row, and when the first of them happened (a file is only given up after several, over time). */
  readFailures?: number;
  firstReadFailureAt?: string | null;
  /** Why a video's optional preview image was skipped (the video itself was sent without it). */
  posterSkipped?: string | null;
  // ---- added 2026-12 (optional: records saved before are 'blob') ----
  /** How the file is kept on the phone: as the file itself ('blob'), or copied into plain data parts ('bytes' - see below). */
  storage?: 'blob' | 'bytes';
}

// ---- a saved file is written ONCE; its progress is kept beside it ----------------------------------------------------------------
//
// Safari (WebKit) can lose a saved photo or video when a record holding it is written again with the file it read back: after the
// page has been reloaded or reopened, putting that file back under the same key can make it unreadable - the copy in storage too
// (WebKit bugs 235687 / 240216, reproduced with the app's own pattern). Every status change used to write the whole record again,
// files included, so a file could be lost while it was waiting or uploading.
//
// So the record with the file(s) is written once, when the file is added, and never again. Everything that changes afterwards (status,
// attempts, upload URL, errors...) is written to a separate small record in the same store - key `<id>::state`, no files, no ownerId
// (so the existing indexes never list it; no database upgrade). Reading a file merges the two. The files themselves can only be
// dropped from use (a skipped poster), never replaced, after the first save.
const STATE_SUFFIX = '::state';
const stateKey = (id: string) => `${id}${STATE_SUFFIX}`;

/** The changing part of a file's record (never a Blob, never the owner/report that the indexes use). */
type MediaState = Omit<WasteMedia, 'id' | 'ownerId' | 'reportId' | 'blob' | 'thumbnail'> & {
  /** The poster was dropped (skipped): read as thumbnail null. The stored poster itself is never rewritten. */
  noThumbnail: boolean;
};
interface MediaStateRow {
  id: string;
  state: MediaState;
}

// ---- when the browser can't keep a FILE: the same bytes, kept as plain data ----------------------------------------------------------
//
// Safari/WebKit can refuse to keep any Blob/File in IndexedDB - "UnknownError: Error preparing Blob/File data to be stored in object
// store" - even a fresh 1 KB one, while ordinary records save normally (seen on an iPhone in production with plenty of space; WebKit
// bugs 188438 and 268037 - private tabs are one known cause). That error comes from the step where WebKit copies a Blob's data out
// to its own files before storing the record; plain data (an ArrayBuffer) is stored inside the record itself and never takes that
// step. So when a file can't be kept as a file (or comes back different), its bytes are copied into PART_BYTES parts, each written in
// its own transaction, read back and compared before the next. The record that makes the file part of a report (with ownerId, so the
// indexes list it) is written LAST: until then nothing is added, and a failure removes every part already written.
//
// Same store, no database upgrade: parts are keyed `<id>::part::000000`, with no ownerId (never listed), like the `::state` rows. A
// file that saved as a file keeps exactly the old shape; records saved before this change are read as before.
export const PART_BYTES = 1024 * 1024;
const PART_INFIX = '::part::';
const partKey = (id: string, index: number) => `${id}${PART_INFIX}${String(index).padStart(6, '0')}`;
const partRange = (id: string) => IDBKeyRange.bound(`${id}${PART_INFIX}`, `${id}${PART_INFIX}\uffff`);
/** Parts whose file record never followed (the app was closed mid-save) are removed after this long - never while being written. */
const ORPHAN_PARTS_AFTER_MS = 60 * 60_000;

interface MediaPartRow {
  id: string;
  bytes: ArrayBuffer;
  /** checksum() of `bytes` as written: a part that comes back different is never used. */
  sum: number;
  /** When it was written (ms) - for removing parts left behind by a save that never finished. */
  at: number;
}

/** A file kept as parts: the usual record, with no Blob anywhere in it. */
interface BytesMediaRecord extends Omit<WasteMedia, 'blob' | 'thumbnail' | 'storage'> {
  blob: null;
  thumbnail: null;
  storage: 'bytes';
  partCount: number;
  /** The video's poster (small) - kept inside the record. */
  thumbBytes: ArrayBuffer | null;
  thumbType: string | null;
}

type MediaRow = WasteMedia | BytesMediaRecord | MediaStateRow | MediaPartRow;

interface WasteQueueDB extends DBSchema {
  drafts: {
    key: [string, string];
    value: WasteDraft;
    indexes: { 'by-owner': string };
  };
  media: {
    key: string;
    value: MediaRow;
    indexes: { 'by-owner': string; 'by-owner-report': [string, string] };
  };
}

function stateOf(media: WasteMedia): MediaState {
  const { id: _id, ownerId: _owner, reportId: _report, blob: _blob, thumbnail, ...rest } = media;
  const state: Record<string, unknown> = { ...rest, noThumbnail: thumbnail == null };
  for (const key of RECORD_ONLY) delete state[key]; // kept on the file's own record only
  // Defensive: a Blob is never written again after the first save.
  for (const [k, v] of Object.entries(state)) if (typeof Blob !== 'undefined' && v instanceof Blob) delete state[k];
  return state as MediaState;
}

/**
 * Fields of a file kept as parts that only its own record may hold. An OLDER version of the app (another tab still open on it, or a
 * rollback) reads such a record as an ordinary one and can copy these into the `::state` row when it saves a status: they are ignored
 * there, so whatever it wrote can never change where the bytes are or how they are read.
 */
const RECORD_ONLY = ['partCount', 'thumbBytes', 'thumbType', 'storage'] as const;

function merged(base: WasteMedia, row: MediaStateRow | undefined): WasteMedia {
  if (!row) return base;
  const { noThumbnail, ...state } = row.state as MediaState & Record<string, unknown>;
  for (const key of RECORD_ONLY) delete (state as Record<string, unknown>)[key];
  // A poster is only ever dropped together with its upload path (see the engine's withoutPoster). An older version reads a file
  // kept as parts as having no poster and saves "noThumbnail" for it - so for those, the path decides, not that flag.
  const posterDropped = base.storage === 'bytes' ? state.thumbPath == null : noThumbnail;
  return { ...base, ...state, id: base.id, ownerId: base.ownerId, reportId: base.reportId, blob: base.blob, thumbnail: posterDropped ? null : base.thumbnail, storage: base.storage };
}

const isFileRecord = (v: MediaRow | undefined): v is WasteMedia | BytesMediaRecord => !!v && !v.id.endsWith(STATE_SUFFIX) && !v.id.includes(PART_INFIX);
const isBytesRecord = (v: WasteMedia | BytesMediaRecord): v is BytesMediaRecord => v.storage === 'bytes';

/** A file kept as parts, read a range at a time (each part checked against its checksum). */
function partsFile(id: string, size: number, type: string): StoredFile {
  return { size, type, read: (start, end) => readParts(id, size, start, end) };
}

async function readParts(id: string, size: number, start: number, end: number): Promise<ArrayBuffer> {
  const from = Math.max(0, start);
  const to = Math.min(end, size);
  if (to <= from) return new ArrayBuffer(0);
  const first = Math.floor(from / PART_BYTES);
  const last = Math.floor((to - 1) / PART_BYTES);
  const tx = (await getDb()).transaction('media', 'readonly');
  const rows = await Promise.all(Array.from({ length: last - first + 1 }, (_, j) => tx.store.get(partKey(id, first + j))));
  await tx.done;
  const out = new Uint8Array(to - from);
  rows.forEach((row, j) => {
    const index = first + j;
    const partStart = index * PART_BYTES;
    const expected = Math.min(PART_BYTES, size - partStart);
    const part = row as MediaPartRow | undefined;
    if (!part || !(part.bytes instanceof ArrayBuffer) || part.bytes.byteLength !== expected || checksum(part.bytes) !== part.sum) {
      throw new Error(`Part ${index + 1} of the saved file is missing or damaged`);
    }
    const a = Math.max(from, partStart);
    const b = Math.min(to, partStart + expected);
    out.set(new Uint8Array(part.bytes, a - partStart, b - a), a - from);
  });
  return out.buffer;
}

/** Photos and posters kept as parts, read back into memory once per page load (small), so lists don't copy them every time. */
const inMemory = new Map<string, { blob: Blob | null; thumbnail: Blob | null }>();

async function fromBytesRecord(row: BytesMediaRecord): Promise<WasteMedia> {
  let held = inMemory.get(row.id);
  if (!held) {
    const thumbnail = row.thumbBytes ? new Blob([row.thumbBytes], { type: row.thumbType || 'image/jpeg' }) : null;
    let blob: Blob | null = null;
    let complete = true;
    if (row.kind === 'photo') {
      try {
        blob = new Blob([await readParts(row.id, row.sizeBytes, 0, row.sizeBytes)], { type: row.mime });
      } catch {
        complete = false; // read again next time; the upload's own read reports the problem
      }
    }
    held = { blob, thumbnail };
    if (complete) inMemory.set(row.id, held);
  }
  const { partCount: _parts, thumbBytes: _thumb, thumbType: _type, ...rest } = row;
  return { ...rest, blob: held.blob, thumbnail: held.thumbnail, storage: 'bytes' };
}

const toMedia = (row: WasteMedia | BytesMediaRecord): Promise<WasteMedia> | WasteMedia => (isBytesRecord(row) ? fromBytesRecord(row) : row);

/** The saved file, whichever way it is kept, for reading and uploading; null when nothing was saved. */
export function storedFileOf(media: WasteMedia): MediaBytes | null {
  if (media.storage === 'bytes') return media.blob ?? partsFile(media.id, media.sizeBytes, media.mime);
  return media.blob;
}

export const WASTE_DB_NAME = 'kind-contractors-waste-reports';
const DB_VERSION = 1;

let dbPromise: Promise<IDBPDatabase<WasteQueueDB>> | null = null;

function getDb(): Promise<IDBPDatabase<WasteQueueDB>> {
  if (!dbPromise) {
    dbPromise = openDB<WasteQueueDB>(WASTE_DB_NAME, DB_VERSION, {
      upgrade(db) {
        const drafts = db.createObjectStore('drafts', { keyPath: ['ownerId', 'reportId'] });
        drafts.createIndex('by-owner', 'ownerId');
        const media = db.createObjectStore('media', { keyPath: 'id' });
        media.createIndex('by-owner', 'ownerId');
        media.createIndex('by-owner-report', ['ownerId', 'reportId']);
      },
    });
  }
  return dbPromise;
}

/**
 * The app's own database connection (opened - and created if new - exactly as the app does), for the device compatibility check only:
 * it writes its own test records, never linked to anyone (no ownerId, so no list ever returns them), and removes them again.
 */
export async function wasteDbForDeviceCheck(): Promise<IDBDatabase> {
  return unwrap(await getDb()) as IDBDatabase;
}

export async function putDraft(draft: WasteDraft): Promise<void> {
  await (await getDb()).put('drafts', draft);
}

export async function getDraft(ownerId: string, reportId: string): Promise<WasteDraft | undefined> {
  return (await getDb()).get('drafts', [ownerId, reportId]);
}

export async function listDrafts(ownerId: string): Promise<WasteDraft[]> {
  const drafts = await (await getDb()).getAllFromIndex('drafts', 'by-owner', ownerId);
  return drafts.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Writes the draft only if it still exists - a late status write can never bring back a draft that was sent or discarded. */
export async function updateDraftIfPresent(draft: WasteDraft): Promise<boolean> {
  const db = await getDb();
  const tx = db.transaction('drafts', 'readwrite');
  const current = await tx.store.get([draft.ownerId, draft.reportId]);
  if (!current) {
    await tx.done;
    return false;
  }
  await tx.store.put(draft);
  await tx.done;
  return true;
}

export async function deleteDraft(ownerId: string, reportId: string): Promise<void> {
  await (await getDb()).delete('drafts', [ownerId, reportId]);
}

/**
 * The FIRST and only write of a file's record, with its file(s) - when it is added. Later changes: updateMediaIfPresent.
 *
 * Kept as the file itself when the browser can (read back and compared before it counts), otherwise as plain data parts (see above).
 * Resolves with how it was kept; rejects - with nothing of this file left behind - only when neither way works.
 */
export async function putMedia(media: WasteMedia): Promise<'blob' | 'bytes'> {
  const file = media.blob;
  if (!file) throw new Error('There is no file to save.');
  if (!filesRefused) {
    try {
      const db = await getDb();
      await db.put('media', { ...media, storage: 'blob' });
      const saved = await db.get('media', media.id);
      const intact =
        isFileRecord(saved) &&
        (await savedFileIntact(saved.blob, file)) &&
        (!media.thumbnail || (await savedFileIntact(saved.thumbnail, media.thumbnail)));
      if (intact) return 'blob';
      fileRefusal = { name: 'ReadBack', message: 'The saved file came back different' };
    } catch (err) {
      // Out of space: plain data needs the same space - say so rather than trying again.
      if ((err as { name?: unknown } | null)?.name === 'QuotaExceededError') throw err;
      fileRefusal = errorFacts(err);
    }
    await deleteMedia(media.id).catch(() => undefined);
    filesRefused = true; // the next files go straight to plain data (this page load)
  }
  writing.add(media.id);
  try {
    await putMediaAsBytes(media, file);
    return 'bytes';
  } catch (err) {
    await deleteMedia(media.id).catch(() => undefined);
    throw err;
  } finally {
    writing.delete(media.id);
  }
}

/** This page load: the browser refused to keep a file as a file, and why (its own error) - for the device check. */
let filesRefused = false;
let fileRefusal: { name: string | null; message: string | null } | null = null;
export function fileStorageRefusal(): { name: string | null; message: string | null } | null {
  return fileRefusal;
}
/** Test hook only: start as a fresh page load would. */
export function resetFileStorageForTests(): void {
  filesRefused = false;
  fileRefusal = null;
  inMemory.clear();
}

const errorFacts = (err: unknown) => ({
  name: typeof (err as { name?: unknown } | null)?.name === 'string' ? (err as { name: string }).name.slice(0, 100) : null,
  message: err instanceof Error ? err.message.slice(0, 300) : err == null ? null : String(err).slice(0, 300),
});

/** Ids whose parts are being written right now (never removed as left behind). */
const writing = new Set<string>();

/** Whether a file kept as a file came back as given: the same size, and the same bytes at its start, middle and end. */
async function savedFileIntact(saved: unknown, original: Blob): Promise<boolean> {
  if (!(saved instanceof Blob) || saved.size !== original.size) return false;
  const span = 4096;
  const spots = [0, Math.max(0, Math.floor(original.size / 2) - span / 2), Math.max(0, original.size - span)];
  for (const at of spots) {
    const [a, b] = await Promise.all([readRange(saved, at, at + span), readRange(original, at, at + span)]);
    if (a.byteLength !== b.byteLength || checksum(a) !== checksum(b)) return false;
  }
  return true;
}

/** Copies the file into parts (one read, write and check at a time), then writes the record that adds it. */
async function putMediaAsBytes(media: WasteMedia, file: Blob): Promise<void> {
  const db = await getDb();
  const partCount = Math.max(1, Math.ceil(file.size / PART_BYTES));
  for (let index = 0; index < partCount; index++) {
    // Read outside the transaction (a transaction ends by itself while anything else is awaited).
    const bytes = await file.slice(index * PART_BYTES, Math.min(file.size, (index + 1) * PART_BYTES)).arrayBuffer();
    const sum = checksum(bytes);
    const key = partKey(media.id, index);
    const part: MediaPartRow = { id: key, bytes, sum, at: Date.now() };
    await db.put('media', part);
    const back = (await db.get('media', key)) as MediaPartRow | undefined;
    if (!back || !(back.bytes instanceof ArrayBuffer) || back.bytes.byteLength !== bytes.byteLength || checksum(back.bytes) !== sum) {
      throw new Error('A part of the file came back different after it was saved.');
    }
  }
  const { blob: _blob, thumbnail, storage: _storage, ...rest } = media;
  const thumbBytes = thumbnail ? await thumbnail.arrayBuffer() : null;
  const record: BytesMediaRecord = { ...rest, blob: null, thumbnail: null, storage: 'bytes', partCount, thumbBytes, thumbType: thumbnail?.type || null };
  await db.put('media', record);
}

/**
 * Removes parts whose file record was never written (the app was closed or the phone ran out of space mid-save), once they are old
 * enough that no save can still be writing them. Called when the app starts.
 */
export async function removeLeftoverParts(now = Date.now()): Promise<number> {
  const db = await getDb();
  const keys = await db.getAllKeys('media');
  const records = new Set(keys.filter((k) => !k.includes(PART_INFIX) && !k.endsWith(STATE_SUFFIX)));
  const orphans = new Set(
    keys
      .filter((k) => k.includes(PART_INFIX))
      .map((k) => k.slice(0, k.indexOf(PART_INFIX)))
      .filter((id) => !records.has(id) && !writing.has(id)),
  );
  let removed = 0;
  for (const id of orphans) {
    const first = (await db.getAll('media', partRange(id), 1))[0] as MediaPartRow | undefined;
    if (first && now - first.at < ORPHAN_PARTS_AFTER_MS) continue;
    await db.delete('media', partRange(id));
    removed++;
  }
  return removed;
}

export async function getMedia(id: string): Promise<WasteMedia | undefined> {
  const tx = (await getDb()).transaction('media', 'readonly');
  const [base, row] = await Promise.all([tx.store.get(id), tx.store.get(stateKey(id))]);
  await tx.done;
  return isFileRecord(base) ? merged(await toMedia(base), row as MediaStateRow | undefined) : undefined;
}

/**
 * Saves what changed about a file (status, attempts, upload URL, errors...) - never the file itself (see above). Same rule as
 * updateDraftIfPresent: a removed file is never recreated by a late status update.
 */
export async function updateMediaIfPresent(media: WasteMedia): Promise<boolean> {
  const db = await getDb();
  const tx = db.transaction('media', 'readwrite');
  const current = await tx.store.get(media.id);
  if (!isFileRecord(current)) {
    await tx.done;
    return false;
  }
  await tx.store.put({ id: stateKey(media.id), state: stateOf(media) });
  await tx.done;
  return true;
}

async function withState(bases: MediaRow[]): Promise<WasteMedia[]> {
  const files = bases.filter(isFileRecord);
  if (files.length === 0) return [];
  const tx = (await getDb()).transaction('media', 'readonly');
  const rows = await Promise.all(files.map((m) => tx.store.get(stateKey(m.id))));
  await tx.done;
  const media = await Promise.all(files.map(toMedia));
  return media.map((m, i) => merged(m, rows[i] as MediaStateRow | undefined));
}

export async function listMediaForReport(ownerId: string, reportId: string): Promise<WasteMedia[]> {
  const media = await withState(await (await getDb()).getAllFromIndex('media', 'by-owner-report', [ownerId, reportId]));
  return media.sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt.localeCompare(b.createdAt));
}

export async function listMediaForOwner(ownerId: string): Promise<WasteMedia[]> {
  return withState(await (await getDb()).getAllFromIndex('media', 'by-owner', ownerId));
}

/** Removes a file's record, its progress and (if it was kept as plain data) every part of it. */
export async function deleteMedia(id: string): Promise<void> {
  const tx = (await getDb()).transaction('media', 'readwrite');
  await Promise.all([tx.store.delete(id), tx.store.delete(stateKey(id)), tx.store.delete(partRange(id))]);
  await tx.done;
  inMemory.delete(id);
}
