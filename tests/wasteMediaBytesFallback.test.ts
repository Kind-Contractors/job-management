// When the phone's browser refuses to keep a FILE (Blob) in IndexedDB - as on an iPhone in production: "UnknownError: Error preparing
// Blob/File data to be stored in object store" for even a 1 KB Blob, while plain records saved fine - the photo/video is kept as plain
// data parts instead (src/waste/offline/wasteDb.ts putMedia) and everything after works the same: listed, previewed, uploaded byte
// for byte (videos a chunk at a time, resumable), checked, sent, removed. Files that save normally, and records saved before this
// change, are untouched.
//
// The refusal is simulated (fake-indexeddb): these tests prove what the app does once a browser refuses, not that a real iPhone
// refuses or accepts. The real-browser check is the Playwright run described in the change notes.
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDB } from 'idb';

import { setCurrentUserId } from '../src/auth/currentUser';
import {
  addWasteFiles,
  getOrCreateEditingDraft,
  kick,
  listWasteMedia,
  recoverAfterRestart,
  removeWasteMedia,
  requestWasteSubmit,
  retryWaitingUploads,
  setWasteEngineDepsForTests,
  updateWasteDraftFields,
  waitForWasteWorker,
  type WasteEngineDeps,
} from '../src/waste/offline/wasteSyncEngine';
import {
  deleteDraft,
  deleteMedia,
  fileStorageRefusal,
  getDraft,
  listDrafts,
  listMediaForOwner,
  PART_BYTES,
  removeLeftoverParts,
  resetFileStorageForTests,
  storedFileOf,
  WASTE_DB_NAME,
} from '../src/waste/offline/wasteDb';
import { inMemoryChunks } from '../src/waste/wasteTus';
import { readRange, type MediaBytes } from '../src/waste/storedFile';
import { UploadError } from '../src/lib/reportVideoUpload';
import type { VideoUploadOptions } from '../src/waste/wasteApi';

const OWNER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const WEBKIT_REFUSAL = 'Error preparing Blob/File data to be stored in object store';
const TUS_CHUNK = 6 * 1024 * 1024;
let ids = 0;
let clock = Date.parse('2026-12-15T10:00:00Z');

const bytes = (n: number, seed: number) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed + (i >> 10)) % 251);
const photo = (name: string, n = 3000, seed = 1) => new File([bytes(n, seed)], name, { type: 'image/jpeg', lastModified: seed });
/** A video bigger than one upload chunk and several storage parts. */
const VIDEO_BYTES = TUS_CHUNK + Math.floor(PART_BYTES / 3);
const video = (name: string, n = VIDEO_BYTES, seed = 9) => new File([bytes(n, seed)], name, { type: 'video/mp4', lastModified: seed });
const POSTER = bytes(400, 5);

/** What reached the "server", per storage path: the exact bytes. */
let server = new Map<string, Uint8Array>();
/** A video upload that should stop after its first confirmed chunk (a dropped connection). */
let dropAfterFirstChunk = false;
let uploadsStarted = { small: 0, video: 0 };

async function readAll(file: MediaBytes): Promise<Uint8Array> {
  return new Uint8Array(await readRange(file, 0, file.size));
}

/** The video upload as tus does it: our own chunk reader, 6 MB at a time, from the server's confirmed offset. */
async function fakeTus(path: string, file: MediaBytes, o: VideoUploadOptions): Promise<void> {
  uploadsStarted.video++;
  const source = await inMemoryChunks.openFile(file);
  const have = server.get(path) ?? new Uint8Array(0);
  const parts: Uint8Array[] = [have];
  let offset = o.tusUrl ? have.length : 0;
  if (!o.tusUrl) parts.length = 0;
  o.onUploadUrl(`https://tus/${path}`);
  while (offset < source.size) {
    const { value } = await source.slice(offset, offset + TUS_CHUNK);
    const chunk = new Uint8Array(await (value as Blob).arrayBuffer());
    parts.push(chunk);
    offset += chunk.length;
    server.set(path, concat(parts));
    o.onProgress(offset, source.size);
    o.onChunkComplete?.(offset, source.size);
    if (dropAfterFirstChunk && offset < source.size) {
      dropAfterFirstChunk = false;
      throw new UploadError('Network connection was lost', null);
    }
  }
}
const concat = (list: Uint8Array[]) => {
  const out = new Uint8Array(list.reduce((n, a) => n + a.length, 0));
  let at = 0;
  for (const a of list) { out.set(a, at); at += a.length; }
  return out;
};

let online = true;
function deps(over: Partial<WasteEngineDeps> = {}): Partial<WasteEngineDeps> {
  return {
    isOnline: () => online,
    now: () => new Date(clock),
    newId: () => `0000000${++ids}`.slice(-8) + '-0000-4000-8000-000000000000',
    uploadSmallFile: async (path, blob) => { uploadsStarted.small++; server.set(path, new Uint8Array(await blob.arrayBuffer())); },
    uploadVideoFile: (path, file, _t, o) => fakeTus(path, file, o),
    // The server measures what it stored: completion is checked against the file's real size.
    checkUploadedFile: async (path) => (server.has(path) ? { result: 'ok', durationSeconds: /\.mp4$/.test(path) ? 12 : null, sizeBytes: server.get(path)!.length } : { result: 'missing' }),
    removeFiles: async (paths) => { for (const p of paths) server.delete(p); },
    submitReport: async () => ({ created: true }),
    preparePhoto: async (file) => ({ blob: file, filename: file.name }),
    readVideoMetadata: async () => ({ durationSeconds: 12, thumbnail: new Blob([POSTER], { type: 'image/jpeg' }) }),
    stallMs: 5_000,
    videoTurnMs: 60_000,
    // isReadable: NOT replaced - the app's own check reads the saved bytes (from the parts, for a file kept that way).
    ...over,
  };
}

// ---- how the browser refuses -------------------------------------------------------------------------------------------------
type Refusal = 'throws' | 'aborts' | 'corrupts' | 'everything' | null;
let refusal: Refusal = null;
let blobPuts = 0;
const hasBlob = (v: unknown): boolean => v instanceof Blob || (!!v && typeof v === 'object' && !(v instanceof ArrayBuffer) && Object.values(v as object).some(hasBlob));
const proto = (globalThis as unknown as { IDBObjectStore: { prototype: { put: (...a: unknown[]) => unknown } } }).IDBObjectStore.prototype;
const realPut = proto.put;
proto.put = function (this: { name: string; transaction: { abort(): void } }, ...args: unknown[]) {
  if (this.name === 'media') {
    const value = args[0] as Record<string, unknown>;
    if (hasBlob(value)) blobPuts++;
    if (refusal === 'everything') throw new DOMException('refused', 'UnknownError');
    if (hasBlob(value) && refusal === 'throws') throw new DOMException(WEBKIT_REFUSAL, 'UnknownError');
    if (hasBlob(value) && refusal === 'aborts') {
      // As WebKit answers: the request fails afterwards and the whole transaction is rolled back.
      const req = realPut.apply(this, args);
      this.transaction.abort();
      return req;
    }
    if (hasBlob(value) && refusal === 'corrupts' && value.blob instanceof Blob) {
      // Stored, but not the file that was given (the read-back check must catch it).
      return realPut.apply(this, [{ ...value, blob: value.blob.slice(0, Math.floor(value.blob.size / 2)) }]);
    }
  }
  return realPut.apply(this, args);
};

async function rawRows(): Promise<{ key: string; value: Record<string, unknown> }[]> {
  const db = await openDB(WASTE_DB_NAME);
  const [keys, values] = await Promise.all([db.getAllKeys('media'), db.getAll('media')]);
  db.close();
  return keys.map((k, i) => ({ key: String(k), value: values[i] as Record<string, unknown> }));
}

beforeEach(async () => {
  setCurrentUserId(OWNER);
  await waitForWasteWorker();
  refusal = null;
  for (const d of await listDrafts(OWNER)) await deleteDraft(OWNER, d.reportId);
  for (const m of await listMediaForOwner(OWNER)) await deleteMedia(m.id);
  await removeLeftoverParts(Number.MAX_SAFE_INTEGER);
  resetFileStorageForTests();
  server = new Map();
  dropAfterFirstChunk = false;
  uploadsStarted = { small: 0, video: 0 };
  blobPuts = 0;
  online = true;
  setWasteEngineDepsForTests(deps());
});
afterEach(() => {
  refusal = null;
  setWasteEngineDepsForTests(null);
});

async function draft(text = 'Skip cleared, 3 bags') {
  const d = await getOrCreateEditingDraft();
  await updateWasteDraftFields(d.reportId, { address: '1 Test St', description: text });
  return d.reportId;
}
async function settle() {
  await kick();
  await waitForWasteWorker();
  await new Promise((r) => setTimeout(r, 5));
  await waitForWasteWorker();
}

test('BLOB REFUSED (the iPhone`s error): the photo and video are still saved - as plain data - and listed; no Blob is stored anywhere', async () => {
  const reportId = await draft();
  refusal = 'throws';
  assert.equal(await addWasteFiles(reportId, 'before', 'photo', [photo('p.jpg')]), null, 'no error shown');
  assert.equal(await addWasteFiles(reportId, 'after', 'video', [video('v.mp4')]), null);
  const media = await listWasteMedia(reportId);
  assert.deepEqual(media.map((m) => [m.kind, m.phase, m.storage, m.sizeBytes]), [['photo', 'before', 'bytes', 3000], ['video', 'after', 'bytes', VIDEO_BYTES]]);
  assert.deepEqual(fileStorageRefusal(), { name: 'UnknownError', message: WEBKIT_REFUSAL }, 'the browser`s own reason is kept for the device check');
  const rows = await rawRows();
  assert.ok(rows.every((r) => !hasBlob(r.value)), 'nothing stored holds a Blob');
  assert.equal(rows.filter((r) => r.key.startsWith(media[1].id + '::part::')).length, Math.ceil(VIDEO_BYTES / PART_BYTES), 'the video in parts');
});

test('INTEGRITY: what is read back from the parts is byte-for-byte the picked file (photo, video, poster); the photo previews from memory', async () => {
  const reportId = await draft();
  refusal = 'throws';
  await addWasteFiles(reportId, 'before', 'photo', [photo('p.jpg', 2 * PART_BYTES + 17, 3)]);
  await addWasteFiles(reportId, 'during', 'video', [video('v.mp4')]);
  const [p, v] = await listWasteMedia(reportId);
  assert.ok(p.blob instanceof Blob, 'a photo kept as parts is a normal in-memory Blob for its preview');
  assert.deepEqual(new Uint8Array(await p.blob!.arrayBuffer()), bytes(2 * PART_BYTES + 17, 3));
  assert.equal(v.blob, null, 'a video is never read into memory whole');
  assert.deepEqual(await readAll(storedFileOf(v)!), bytes(VIDEO_BYTES, 9));
  // Any range, across part boundaries.
  const file = storedFileOf(v)!;
  assert.deepEqual(new Uint8Array(await readRange(file, PART_BYTES - 5, PART_BYTES + 5)), bytes(VIDEO_BYTES, 9).slice(PART_BYTES - 5, PART_BYTES + 5));
  assert.deepEqual(new Uint8Array(await v.thumbnail!.arrayBuffer()), POSTER, 'the poster is kept');
});

test('ASYNC REFUSAL (request fails, transaction rolled back) and a file that COMES BACK DIFFERENT: both fall back - never a false "saved"', async () => {
  for (const mode of ['aborts', 'corrupts'] as const) {
    resetFileStorageForTests();
    const reportId = await draft();
    refusal = mode;
    assert.equal(await addWasteFiles(reportId, 'before', 'photo', [photo(`${mode}.jpg`)]), null, mode);
    const [m] = await listWasteMedia(reportId);
    assert.equal(m.storage, 'bytes', mode);
    assert.deepEqual(new Uint8Array(await m.blob!.arrayBuffer()), bytes(3000, 1), `${mode}: the real bytes, not the damaged copy`);
    assert.ok((await rawRows()).every((r) => !hasBlob(r.value)), `${mode}: the refused/damaged record was removed`);
    await deleteDraft(OWNER, reportId);
    await deleteMedia(m.id);
  }
});

test('AFTER ONE REFUSAL the next files go straight to plain data (no repeated failing attempts this page load)', async () => {
  const reportId = await draft();
  refusal = 'throws';
  await addWasteFiles(reportId, 'before', 'photo', [photo('a.jpg', 1000, 1), photo('b.jpg', 1000, 2), photo('c.jpg', 1000, 3)]);
  assert.equal(blobPuts, 1, 'only the first file tried the Blob way');
  assert.deepEqual((await listWasteMedia(reportId)).map((m) => m.storage), ['bytes', 'bytes', 'bytes']);
});

test('UNCHANGED where files can be kept: saved as files exactly as before (one write with the Blob, no parts)', async () => {
  const reportId = await draft();
  await addWasteFiles(reportId, 'before', 'photo', [photo('p.jpg')]);
  await addWasteFiles(reportId, 'after', 'video', [video('v.mp4', 5000)]);
  const media = await listWasteMedia(reportId);
  assert.deepEqual(media.map((m) => m.storage), ['blob', 'blob']);
  assert.ok(media.every((m) => m.blob instanceof Blob));
  assert.equal((await rawRows()).filter((r) => r.key.includes('::part::')).length, 0);
  assert.equal(fileStorageRefusal(), null);
});

test('UPLOAD: photo and video kept as parts reach the server byte for byte, are checked against their real size, and the report is sent', async () => {
  const reportId = await draft();
  refusal = 'throws';
  await addWasteFiles(reportId, 'before', 'photo', [photo('p.jpg')]);
  await addWasteFiles(reportId, 'after', 'video', [video('v.mp4')]);
  await settle();
  const media = await listWasteMedia(reportId);
  assert.deepEqual(media.map((m) => m.status), ['ready', 'ready']);
  assert.deepEqual(server.get(media[0].storagePath), bytes(3000, 1));
  assert.deepEqual(server.get(media[1].storagePath), bytes(VIDEO_BYTES, 9));
  assert.deepEqual(server.get(media[1].thumbPath!), POSTER);
  assert.deepEqual(uploadsStarted, { small: 2, video: 1 }, 'each uploaded once - no duplicates');
  await requestWasteSubmit(reportId);
  await settle();
  assert.equal(await getDraft(OWNER, reportId), undefined, 'sent');
  assert.deepEqual(await rawRows(), [], 'every part removed once the server confirmed the report');
});

test('RELOAD: after the page is reopened, the parts are read again from storage and upload intact; an interrupted upload resumes', async () => {
  const reportId = await draft();
  refusal = 'throws';
  online = false; // added offline: saved, nothing sent
  await addWasteFiles(reportId, 'after', 'video', [video('v.mp4')]);
  await addWasteFiles(reportId, 'before', 'photo', [photo('p.jpg')]);
  await settle();
  assert.equal(server.size, 0, 'nothing sent while offline');
  assert.deepEqual((await listWasteMedia(reportId)).map((m) => m.status), ['pending', 'pending']);

  // A new page load: nothing held in memory any more.
  resetFileStorageForTests();
  refusal = null; // the new page may or may not refuse files - the saved parts are read the same way
  online = true;
  dropAfterFirstChunk = true;
  await recoverAfterRestart();
  await settle();
  let [v, p] = await listWasteMedia(reportId);
  assert.equal(p.status, 'ready');
  assert.deepEqual(server.get(p.storagePath), bytes(3000, 1));
  assert.equal(v.status, 'pending', 'the video stopped after its first chunk - waiting to retry, not failed');
  assert.equal(v.bytesConfirmed, TUS_CHUNK);
  assert.ok(v.tusUrl, 'it keeps its resumable upload');

  await retryWaitingUploads(reportId, { manual: true });
  await settle();
  [v] = await listWasteMedia(reportId);
  assert.equal(v.status, 'ready');
  assert.deepEqual(server.get(v.storagePath), bytes(VIDEO_BYTES, 9), 'resumed from the confirmed offset: the stored video is exactly the file');
  assert.equal(uploadsStarted.video, 2);
});

test('DAMAGED PART: a part that no longer matches its checksum is never uploaded; the file is checked again (not sent wrong)', async () => {
  const reportId = await draft();
  refusal = 'throws';
  online = false;
  await addWasteFiles(reportId, 'after', 'video', [video('v.mp4')]);
  const [m] = await listWasteMedia(reportId);
  const db = await openDB(WASTE_DB_NAME);
  const key = `${m.id}::part::000003`;
  const part = (await db.get('media', key)) as { bytes: ArrayBuffer };
  new Uint8Array(part.bytes)[10] ^= 0xff;
  await db.put('media', part);
  db.close();
  online = true;
  await settle();
  const [after] = await listWasteMedia(reportId);
  assert.equal(server.has(m.storagePath), false, 'nothing of it uploaded');
  assert.equal(after.status, 'pending');
  assert.match(after.lastErrorDetail ?? '', /Reading the saved file failed/);
});

test('SAVE FAILS PART-WAY (out of space): nothing of that file is left, the report text and the files already added are kept', async () => {
  const reportId = await draft('Bins collected; gate locked');
  await addWasteFiles(reportId, 'before', 'photo', [photo('kept.jpg')]); // saved normally, before the problem
  refusal = 'throws';
  // The 3rd part of the video can't be written: the phone is full.
  let partPuts = 0;
  const put = proto.put;
  proto.put = function (this: { name: string }, ...args: unknown[]) {
    if (this.name === 'media' && String((args[0] as { id: string }).id).includes('::part::') && ++partPuts === 3) throw new DOMException('quota', 'QuotaExceededError');
    return put.apply(this, args);
  };
  let problem: string | null;
  try {
    problem = await addWasteFiles(reportId, 'after', 'video', [video('big.mp4')]);
  } finally {
    proto.put = put;
  }
  assert.match(problem ?? '', /^This video couldn’t be saved on this phone, so it hasn’t been added: the phone is out of storage space\. Your report and the photos and videos already added are kept\./);
  const media = await listWasteMedia(reportId);
  assert.deepEqual(media.map((m) => m.fileName), ['kept.jpg']);
  assert.ok((await rawRows()).every((r) => !r.key.includes('::part::')), 'no parts left behind');
  assert.equal((await getDraft(OWNER, reportId))?.description, 'Bins collected; gate locked');
  assert.deepEqual(new Uint8Array(await media[0].blob!.arrayBuffer()), bytes(3000, 1), 'the earlier photo is intact');
});

test('BOTH WAYS REFUSED: not added, plain message, nothing left behind, nothing uploaded', async () => {
  const reportId = await draft();
  refusal = 'everything';
  const problem = await addWasteFiles(reportId, 'before', 'photo', [photo('p.jpg')]);
  refusal = null;
  assert.match(problem ?? '', /^This photo couldn’t be saved on this phone, so it hasn’t been added\. Your report and the photos and videos already added are kept\./);
  await settle();
  assert.deepEqual(await listWasteMedia(reportId), []);
  assert.deepEqual(await rawRows(), []);
  assert.equal(server.size, 0);
});

test('DUPLICATES: the same file twice in a section is still refused when kept as parts; each file uploads once', async () => {
  const reportId = await draft();
  refusal = 'throws';
  assert.equal(await addWasteFiles(reportId, 'before', 'photo', [photo('p.jpg')]), null);
  assert.equal(await addWasteFiles(reportId, 'before', 'photo', [photo('p.jpg')]), 'That file is already in this section.');
  await settle();
  await retryWaitingUploads(reportId, { manual: true });
  await settle();
  assert.equal((await listWasteMedia(reportId)).length, 1);
  assert.equal(uploadsStarted.small, 1);
});

test('REMOVE: removing a file kept as parts removes its record, progress and every part', async () => {
  const reportId = await draft();
  refusal = 'throws';
  online = false;
  await addWasteFiles(reportId, 'after', 'video', [video('v.mp4')]);
  await addWasteFiles(reportId, 'before', 'photo', [photo('p.jpg')]);
  const [v, p] = await listWasteMedia(reportId);
  await removeWasteMedia(v.id);
  const keys = (await rawRows()).map((r) => r.key);
  assert.ok(keys.every((k) => !k.startsWith(v.id)), JSON.stringify(keys));
  assert.ok(keys.some((k) => k.startsWith(p.id + '::part::')), 'the other file is untouched');
});

test('LEFT-OVER PARTS (the app closed mid-save): removed when old enough; never parts of a saved file or a save in progress', async () => {
  const reportId = await draft();
  refusal = 'throws';
  await addWasteFiles(reportId, 'before', 'photo', [photo('p.jpg')]);
  const [saved] = await listWasteMedia(reportId);
  const db = await openDB(WASTE_DB_NAME);
  const now = Date.now();
  await db.put('media', { id: 'orphan-old::part::000000', bytes: new ArrayBuffer(8), sum: 0, at: now - 2 * 60 * 60_000 });
  await db.put('media', { id: 'orphan-new::part::000000', bytes: new ArrayBuffer(8), sum: 0, at: now });
  db.close();
  assert.equal(await removeLeftoverParts(now), 1);
  const keys = (await rawRows()).map((r) => r.key);
  assert.ok(!keys.includes('orphan-old::part::000000'));
  assert.ok(keys.includes('orphan-new::part::000000'), 'a recent one may still be being written');
  assert.ok(keys.some((k) => k.startsWith(saved.id + '::part::')), 'a saved file`s parts are kept');
  assert.deepEqual(new Uint8Array(await (await listWasteMedia(reportId))[0].blob!.arrayBuffer()), bytes(3000, 1));
});

test('EXISTING RECORDS (saved by the previous version, with a Blob and a ::state row) read, upload and send exactly as before', async () => {
  const reportId = await draft();
  const id = '99999999-0000-4000-8000-000000000000';
  const old = {
    id, ownerId: OWNER, reportId, kind: 'photo', phase: 'before', blob: new Blob([bytes(1500, 7)], { type: 'image/jpeg' }), fileName: 'old.jpg', mime: 'image/jpeg', ext: 'jpg',
    sizeBytes: 1500, sourceKey: 'old.jpg|1500|7', durationSeconds: null, thumbnail: null, storagePath: `${OWNER}/${reportId}/before/${id}.jpg`, thumbPath: null,
    fileUploaded: false, thumbUploaded: false, tusUrl: null, status: 'pending', progress: 0, lastError: null, permanentFailure: false, attempts: 0, nextAttemptAt: null,
    sortOrder: 0, createdAt: '2026-11-20T10:00:00.000Z',
  };
  const db = await openDB(WASTE_DB_NAME);
  await db.put('media', old);
  const { id: _i, ownerId: _o, reportId: _r, blob: _b, thumbnail: _t, ...state } = old;
  await db.put('media', { id: `${id}::state`, state: { ...state, attempts: 2, noThumbnail: true } });
  db.close();
  refusal = 'throws'; // even on a page that now refuses new files
  const [m] = await listWasteMedia(reportId);
  assert.equal(m.storage, undefined, 'read as before');
  assert.equal(m.attempts, 2);
  assert.ok(storedFileOf(m) instanceof Blob);
  await settle();
  assert.equal((await listWasteMedia(reportId))[0].status, 'ready');
  assert.deepEqual(server.get(old.storagePath), bytes(1500, 7));
});

/**
 * What an OLDER version of the app (another tab still open on it, or a rollback) writes for a file kept as parts: it reads the record as
 * an ordinary one with no file, marks it "nothing saved" for good, and saves its whole merged view as the `::state` row - including
 * the parts' own fields and "noThumbnail" (it sees no poster). Exactly the production engine's readFailure + stateOf.
 */
async function writeAsOlderVersion(id: string) {
  const db = await openDB(WASTE_DB_NAME);
  const head = (await db.get('media', id)) as Record<string, unknown>;
  const { id: _i, ownerId: _o, reportId: _r, blob: _b, thumbnail: _t, ...rest } = head;
  await db.put('media', {
    id: `${id}::state`,
    state: {
      ...rest,
      noThumbnail: true,
      status: 'failed',
      permanentFailure: true,
      failureKind: 'unreadable',
      readFailures: 1,
      lastError: 'This file can’t be read from your phone. Remove it and add it again.',
      lastErrorDetail: 'Nothing saved for this file',
      lastErrorAt: new Date(clock).toISOString(),
      nextAttemptAt: null,
    },
  });
  db.close();
}

test('OLDER VERSION marks a file kept as parts "nothing saved": its writes never change the bytes or the poster, and the mark is cleared by itself', async () => {
  const reportId = await draft();
  refusal = 'throws';
  online = false;
  await addWasteFiles(reportId, 'after', 'video', [video('v.mp4')]);
  const [v] = await listWasteMedia(reportId);
  await writeAsOlderVersion(v.id);

  let [seen] = await listWasteMedia(reportId);
  assert.equal(seen.storage, 'bytes', 'still read from its parts');
  assert.deepEqual(new Uint8Array(await seen.thumbnail!.arrayBuffer()), POSTER, 'the older version`s "no poster" is ignored');
  for (const key of ['partCount', 'thumbBytes', 'thumbType']) assert.ok(!(key in seen), `${key} copied into the state row is ignored`);
  assert.equal(seen.status, 'failed', 'the mark is visible until this version looks at it');

  online = true;
  resetFileStorageForTests(); // as on opening the new version
  await recoverAfterRestart();
  [seen] = await listWasteMedia(reportId);
  assert.deepEqual([seen.status, seen.permanentFailure, seen.failureKind, seen.lastError], ['pending', false, null, null], 'read again: it carries on');
  await settle();
  [seen] = await listWasteMedia(reportId);
  assert.equal(seen.status, 'ready');
  assert.deepEqual(server.get(seen.storagePath), bytes(VIDEO_BYTES, 9));
  assert.deepEqual(server.get(seen.thumbPath!), POSTER, 'the poster went too');
  const state = (await rawRows()).find((r) => r.key === `${v.id}::state`)!.value.state as Record<string, unknown>;
  for (const key of ['partCount', 'thumbBytes', 'thumbType', 'storage']) assert.ok(!(key in state), `${key} is not written back`);
});

test('OLDER VERSION mark is also cleared while the app keeps running (each upload round), not only on opening', async () => {
  const reportId = await draft();
  refusal = 'throws';
  await addWasteFiles(reportId, 'before', 'photo', [photo('p.jpg')]);
  await settle();
  const [p] = await listWasteMedia(reportId);
  assert.equal(p.status, 'ready');
  await addWasteFiles(reportId, 'after', 'photo', [photo('q.jpg', 2000, 4)]);
  const q = (await listWasteMedia(reportId))[1];
  await writeAsOlderVersion(q.id); // the older tab got to it first
  await settle();
  const [, after] = await listWasteMedia(reportId);
  assert.equal(after.status, 'ready');
  assert.deepEqual(server.get(after.storagePath), bytes(2000, 4));
});

test('A REAL read problem on a file kept as parts is NOT mistaken for an older version`s mark (it stays marked until read again by Try again)', async () => {
  const reportId = await draft();
  refusal = 'throws';
  online = false;
  await addWasteFiles(reportId, 'after', 'photo', [photo('p.jpg')]);
  const [m] = await listWasteMedia(reportId);
  const db = await openDB(WASTE_DB_NAME);
  await db.delete('media', `${m.id}::part::000000`); // the bytes really are gone
  const { id: _i, ownerId: _o, reportId: _r, blob: _b, thumbnail: _t, ...rest } = m;
  await db.put('media', { id: `${m.id}::state`, state: { ...rest, noThumbnail: true, status: 'failed', permanentFailure: true, failureKind: 'unreadable', lastErrorDetail: 'Reading the saved file failed' } });
  db.close();
  online = true;
  resetFileStorageForTests();
  await recoverAfterRestart();
  await settle();
  const [after] = await listWasteMedia(reportId);
  assert.deepEqual([after.status, after.failureKind], ['failed', 'unreadable']);
  assert.equal(server.size, 0, 'nothing uploaded');
});

test('SENT WHILE SAVING (another tab pressed Send mid-save): the file is taken out again and he is told - it never joins the report afterwards', async () => {
  const reportId = await draft();
  refusal = 'throws';
  online = false;
  // The report is sent the moment the file's first part is written - i.e. during the (slower) plain-data save.
  const put = proto.put;
  let sent = false;
  proto.put = function (this: { name: string }, ...args: unknown[]) {
    const r = put.apply(this, args);
    if (!sent && this.name === 'media' && String((args[0] as { id: string }).id).includes('::part::')) {
      sent = true;
      void requestWasteSubmit(reportId);
    }
    return r;
  };
  let problem: string | null;
  try {
    problem = await addWasteFiles(reportId, 'after', 'video', [video('v.mp4')]);
  } finally {
    proto.put = put;
  }
  assert.ok(sent);
  assert.equal(problem, 'This report was sent while the file was being saved, so it wasn’t added.');
  assert.deepEqual(await listWasteMedia(reportId), []);
  assert.ok((await rawRows()).every((r) => !r.key.includes('::part::')), 'its parts removed too');
});
