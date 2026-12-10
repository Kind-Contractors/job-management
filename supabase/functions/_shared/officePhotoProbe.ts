// The server's check of a photo the OFFICE adds to a waste report (manager-waste-photo-check). It runs the reporter's own photo check
// first (mediaProbe.checkMediaFile: the real type from the first bytes, matching the extension, and the 25 MB limit) and then reads the
// image's own structure, so a file that merely starts like a JPEG / PNG is not accepted:
//   * PNG  - the IHDR header (first chunk, 13 bytes, CRC checked) gives a real width / height, and the file must end with IEND;
//   * JPEG - the segments are walked from the start: a frame header (SOFn) with a real width / height must come before the image data
//            (SOS), every segment length must fit inside the file. (The end marker is not required: some cameras add data after it.)
// Width and height must each be 1..20,000 px and the image at most 120 megapixels. Pure code - the caller supplies `read`, as for
// mediaProbe. It does NOT decode the pixels: a file with a valid structure but damaged image data would still pass, and would show as
// a broken photo in the office (it can then be hidden).
// Kept separate from mediaProbe.ts so the reporter's check (waste-media-check) is unchanged.
import { checkMediaFile, type CheckResult, type Reader } from './mediaProbe.ts';

export const OFFICE_PHOTO_LIMITS = {
  maxEdgePx: 20_000,
  maxPixels: 120_000_000,
  /** How far into a JPEG the frame header is looked for (EXIF / ICC / XMP segments come first and can be large). */
  jpegHeaderWindow: 4 * 1024 * 1024,
} as const;

export interface ImageInfo {
  width: number;
  height: number;
}

export interface OfficePhotoResult extends CheckResult {
  width: number | null;
  height: number | null;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const u32 = (b: Uint8Array, o: number) => ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];
const u16 = (b: Uint8Array, o: number) => (b[o] << 8) + b[o + 1];
const ascii = (b: Uint8Array, o: number, n: number) => String.fromCharCode(...b.subarray(o, o + n));

/** Width / height of a PNG, or null when its header or ending is not a real PNG's. */
export async function pngInfo(read: Reader, size: number): Promise<ImageInfo | null> {
  if (size < 8 + 25 + 12) return null;
  const head = await read(0, 33);
  if (head.length < 33 || u32(head, 8) !== 13 || ascii(head, 12, 4) !== 'IHDR') return null;
  if (crc32(head.subarray(12, 29)) !== u32(head, 29)) return null;
  const width = u32(head, 16);
  const height = u32(head, 20);
  const tail = await read(size - 12, 12);
  if (tail.length < 12 || u32(tail, 0) !== 0 || ascii(tail, 4, 4) !== 'IEND') return null;
  return { width, height };
}

/** SOFn markers that carry a frame header (C4 = DHT, C8 = JPG, CC = DAC are not frames). */
const isFrame = (m: number) => m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;

/** Width / height of a JPEG from its frame header, or null when no valid frame header comes before the image data. */
export async function jpegInfo(read: Reader, size: number): Promise<ImageInfo | null> {
  const b = await read(0, Math.min(size, OFFICE_PHOTO_LIMITS.jpegHeaderWindow));
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let o = 2;
  let frame: ImageInfo | null = null;
  for (let n = 0; n < 1024; n++) {
    while (o < b.length && b[o] === 0xff && b[o + 1] === 0xff) o++; // fill bytes
    if (o + 4 > b.length || b[o] !== 0xff) return null;
    const marker = b[o + 1];
    if (marker === 0xd8 || marker === 0xd9) return null; // a second start, or the end, before any image data
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      o += 2; // standalone markers have no length
      continue;
    }
    const length = u16(b, o + 2);
    if (length < 2 || o + 2 + length > size) return null;
    if (marker === 0xda) return frame; // image data starts: the frame header must already have been seen
    if (isFrame(marker)) {
      if (length < 8 || o + 9 > b.length) return null;
      frame = { height: u16(b, o + 5), width: u16(b, o + 7) };
    }
    o += 2 + length;
  }
  return null;
}

/** The office photo check: the reporter's photo check, then the image's own structure and dimensions. Throws only for a failed read. */
export async function checkOfficePhoto(path: string, size: number, read: Reader): Promise<OfficePhotoResult> {
  const base = await checkMediaFile(path, size, read);
  if (!base.ok) return { ...base, width: null, height: null };
  if (base.kind !== 'photo') return { ...base, ok: false, mime: null, reason: 'Only photos can be added here.', width: null, height: null };
  const info = base.mime === 'image/png' ? await pngInfo(read, size) : await jpegInfo(read, size);
  const fail = (reason: string): OfficePhotoResult => ({ ...base, ok: false, mime: null, reason, width: info?.width ?? null, height: info?.height ?? null });
  if (!info) return fail('That photo couldn’t be read as an image. It may be damaged - choose it again.');
  const { width, height } = info;
  if (width < 1 || height < 1) return fail('That photo has no picture in it. Choose another.');
  if (width > OFFICE_PHOTO_LIMITS.maxEdgePx || height > OFFICE_PHOTO_LIMITS.maxEdgePx || width * height > OFFICE_PHOTO_LIMITS.maxPixels) {
    return fail(`That photo is ${width} × ${height} pixels, which is too large.`);
  }
  return { ...base, width, height };
}
