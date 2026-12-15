// Page-side harness for tests/browser/wasteMediaStorage.browser.mjs: the app's REAL media storage (src/waste/offline/wasteDb.ts), the
// TUS chunk reader the upload uses (src/waste/wasteTus.ts) and the device check, exposed on window.H. Bundled by the runner; never part
// of the app build. No network: nothing here uploads or talks to Supabase.
import { deleteMedia, fileStorageRefusal, listMediaForOwner, putMedia, storedFileOf, wasteDbForDeviceCheck, WASTE_DB_NAME, type WasteMedia } from '../../src/waste/offline/wasteDb';
import { inMemoryChunks } from '../../src/waste/wasteTus';
import { runIndexedDbCheck, verdictOf, type DeviceCheckReport } from '../../src/waste/deviceCheck';

const OWNER = 'browser-test-owner';
const CHUNK = 6 * 1024 * 1024;

async function sha256(buf: ArrayBuffer): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(d)).map((b) => b.toString(16).padStart(2, '0')).join('');
}
const hasBlob = (v: unknown): boolean => v instanceof Blob || (!!v && typeof v === 'object' && !(v instanceof ArrayBuffer) && Object.values(v as object).some(hasBlob));

const H = {
  /** One 1 KB Blob put in a scratch database, with no emulation: does THIS browser session refuse Blobs? */
  nativeBlobRefusal(): Promise<string | null> {
    return new Promise((resolve) => {
      const open = indexedDB.open(`browser-test-probe-${Math.random()}`, 1);
      open.onupgradeneeded = () => open.result.createObjectStore('s');
      open.onerror = () => resolve(`open failed: ${String(open.error)}`);
      open.onsuccess = () => {
        const tx = open.result.transaction('s', 'readwrite');
        tx.objectStore('s').put(new Blob([new Uint8Array(1024)]), 'b');
        tx.oncomplete = () => resolve(null);
        tx.onabort = () => resolve(`${tx.error?.name}: ${tx.error?.message}`);
      };
    });
  },
  /** Makes every put holding a Blob fail the way the production iPhone's did (for browsers that accept Blobs). */
  emulateBlobRefusal(): void {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['put']>) {
      if (hasBlob(args[0])) throw new DOMException('Error preparing Blob/File data to be stored in object store', 'UnknownError');
      return put.apply(this, args);
    };
  },
  /** Saves picked file `index` (from <input id="f">) with the app's own putMedia, as a media record of `kind`. */
  async save(index: number, kind: 'photo' | 'video'): Promise<{ id: string; storage: string }> {
    const file = (document.getElementById('f') as HTMLInputElement).files![index];
    const id = crypto.randomUUID();
    const media: WasteMedia = {
      id, ownerId: OWNER, reportId: 'browser-test-report', kind, phase: 'before', blob: file, fileName: file.name, mime: file.type || 'application/octet-stream',
      ext: 'bin', sizeBytes: file.size, sourceKey: `${file.name}|${file.size}|${file.lastModified}`, durationSeconds: null,
      thumbnail: kind === 'video' ? new Blob([new Uint8Array(500).fill(7)], { type: 'image/jpeg' }) : null,
      storagePath: `test/${id}`, thumbPath: null, fileUploaded: false, thumbUploaded: false, tusUrl: null, status: 'pending', progress: 0,
      lastError: null, permanentFailure: false, attempts: 0, nextAttemptAt: null, sortOrder: index, createdAt: new Date().toISOString(),
    };
    return { id, storage: await putMedia(media) };
  },
  /** Reads a saved file back exactly as the upload does (6 MB chunks through the app's tus reader) and fingerprints it. */
  async readBack(id: string) {
    const m = (await listMediaForOwner(OWNER)).find((x) => x.id === id);
    if (!m) return null;
    const source = await inMemoryChunks.openFile(storedFileOf(m)!);
    const out = new Uint8Array(source.size);
    for (let at = 0; at < source.size; at += CHUNK) {
      const { value } = await source.slice(at, at + CHUNK);
      out.set(new Uint8Array(await (value as Blob).arrayBuffer()), at);
    }
    return {
      storage: m.storage ?? null,
      sha: await sha256(out.buffer),
      previewSha: m.blob ? await sha256(await m.blob.arrayBuffer()) : null,
      heldInMemory: m.blob instanceof Blob,
      posterBytes: m.thumbnail?.size ?? null,
    };
  },
  remove: (id: string) => deleteMedia(id),
  rawKeys(): Promise<string[]> {
    return new Promise((resolve, reject) => {
      const open = indexedDB.open(WASTE_DB_NAME);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const req = open.result.transaction('media', 'readonly').objectStore('media').getAllKeys();
        req.onsuccess = () => { resolve((req.result as IDBValidKey[]).map(String)); open.result.close(); };
        req.onerror = () => reject(req.error);
      };
    });
  },
  refusal: () => fileStorageRefusal(),
  async deviceCheck() {
    const indexedDb = await runIndexedDbCheck({ openDb: wasteDbForDeviceCheck, newId: () => crypto.randomUUID(), now: () => performance.now(), indexedDbAvailable: true });
    return { blobOk: indexedDb.blob.ok, dataOk: !!indexedDb.arrayBuffer?.ok && !!indexedDb.arrayBuffer.bytesMatch, cleanup: indexedDb.cleanup.ok, verdict: verdictOf({ storage: { indexedDbAvailable: true }, indexedDb } as unknown as DeviceCheckReport) };
  },
};
(window as unknown as { H: typeof H }).H = H;
