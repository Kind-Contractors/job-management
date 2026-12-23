// A saved photo/video as the upload code reads it: either the File/Blob the browser kept, or the same bytes kept as plain data parts
// (offline/wasteDb.ts - for browsers that can't keep a File in their storage). Both are read one range at a time, so a big video is
// never held in memory whole.

/** A file kept as plain data parts: its size and type, and a way to read any range of its bytes. */
export interface StoredFile {
  readonly size: number;
  readonly type: string;
  /** Bytes [start, end) - rejects if a part is missing or damaged. */
  read(start: number, end: number): Promise<ArrayBuffer>;
}

export type MediaBytes = Blob | StoredFile;

/** Bytes [start, end) of a saved file, whichever way it is kept. */
export function readRange(file: MediaBytes, start: number, end: number): Promise<ArrayBuffer> {
  return file instanceof Blob ? file.slice(start, end).arrayBuffer() : file.read(start, end);
}

/** The whole file as an in-memory Blob of `type` - for photos and posters only (small); videos are read a range at a time. */
export async function toBlob(file: MediaBytes, type: string): Promise<Blob> {
  return file instanceof Blob ? file : new Blob([await file.read(0, file.size)], { type });
}

/** FNV-1a (32-bit) of some bytes: a cheap fingerprint to tell whether a saved part came back exactly as it was written. */
export function checksum(bytes: ArrayBuffer): number {
  const view = new Uint8Array(bytes);
  let h = 0x811c9dc5;
  for (let i = 0; i < view.length; i++) h = Math.imul(h ^ view[i], 0x01000193);
  return h >>> 0;
}
