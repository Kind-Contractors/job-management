// The office photo check (supabase/functions/_shared/officePhotoProbe.ts): the reporter's photo check plus the image's own structure -
// a real PNG header (CRC) and ending, or a JPEG frame header before the image data - and its size in pixels.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkOfficePhoto, jpegInfo, pngInfo } from '../supabase/functions/_shared/officePhotoProbe';
import type { Reader } from '../supabase/functions/_shared/mediaProbe';

const reader = (b: Uint8Array): Reader => async (o, n) => b.subarray(o, o + n);
const cat = (...p: Uint8Array[]) => {
  const out = new Uint8Array(p.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const x of p) {
    out.set(x, o);
    o += x.length;
  }
  return out;
};
const u32 = (n: number) => new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const u16 = (n: number) => new Uint8Array([(n >>> 8) & 255, n & 255]);
const enc = new TextEncoder();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}
const chunk = (type: string, data: Uint8Array, badCrc = false) => {
  const body = cat(enc.encode(type), data);
  return cat(u32(data.length), body, u32(badCrc ? 0 : crc32(body)));
};
const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const png = (w: number, h: number, opts: { badCrc?: boolean; noEnd?: boolean } = {}) =>
  cat(PNG_SIG, chunk('IHDR', cat(u32(w), u32(h), new Uint8Array([8, 2, 0, 0, 0])), opts.badCrc), chunk('IDAT', new Uint8Array(20)), opts.noEnd ? new Uint8Array(12) : chunk('IEND', new Uint8Array(0)));

const seg = (marker: number, payload: Uint8Array) => cat(new Uint8Array([0xff, marker]), u16(payload.length + 2), payload);
const sof = (w: number, h: number) => seg(0xc0, cat(new Uint8Array([8]), u16(h), u16(w), new Uint8Array([3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1])));
const jpeg = (parts: Uint8Array[]) => cat(new Uint8Array([0xff, 0xd8]), ...parts, new Uint8Array(50), new Uint8Array([0xff, 0xd9]));
const APP1 = seg(0xe1, cat(enc.encode('Exif\0\0'), new Uint8Array(3000)));
const SOS = seg(0xda, new Uint8Array([1, 1, 0, 0, 63, 0]));
const PATH = 'office/22222222-2222-4222-8222-222222222222/33333333-3333-4333-8333-333333333333';

test('PNG: real header gives the size; a bad CRC or a missing end is not a PNG', async () => {
  const ok = png(1600, 1200);
  assert.deepEqual(await pngInfo(reader(ok), ok.length), { width: 1600, height: 1200 });
  const bad = png(1600, 1200, { badCrc: true });
  assert.equal(await pngInfo(reader(bad), bad.length), null);
  const cut = png(1600, 1200, { noEnd: true });
  assert.equal(await pngInfo(reader(cut), cut.length), null);
});

test('JPEG: the frame header before the image data gives the size (after a large EXIF block); none, or a broken segment, is not a JPEG', async () => {
  const ok = jpeg([APP1, sof(1600, 1200), SOS]);
  assert.deepEqual(await jpegInfo(reader(ok), ok.length), { width: 1600, height: 1200 });
  const noFrame = jpeg([APP1, SOS]);
  assert.equal(await jpegInfo(reader(noFrame), noFrame.length), null);
  const overlong = cat(new Uint8Array([0xff, 0xd8, 0xff, 0xe1]), u16(60000), new Uint8Array(100));
  assert.equal(await jpegInfo(reader(overlong), overlong.length), null, 'a segment longer than the file');
  const junk = cat(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), new Uint8Array(500)); // passes the first-bytes check only
  assert.equal(await jpegInfo(reader(junk), junk.length), null);
});

test('checkOfficePhoto: good JPEG / PNG pass with their size in pixels', async () => {
  const j = jpeg([APP1, sof(1600, 1200), SOS]);
  const r = await checkOfficePhoto(`${PATH}.jpg`, j.length, reader(j));
  assert.deepEqual([r.ok, r.mime, r.width, r.height, r.sizeBytes], [true, 'image/jpeg', 1600, 1200, j.length]);
  const p = png(800, 600);
  const rp = await checkOfficePhoto(`${PATH}.png`, p.length, reader(p));
  assert.deepEqual([rp.ok, rp.mime, rp.width, rp.height], [true, 'image/png', 800, 600]);
});

test('checkOfficePhoto rejects: only the right first bytes, a PNG named .jpg, zero or huge dimensions, a video, too many bytes', async () => {
  const junk = cat(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), new Uint8Array(500));
  let r = await checkOfficePhoto(`${PATH}.jpg`, junk.length, reader(junk));
  assert.equal(r.ok, false);
  assert.match(r.reason!, /couldn’t be read as an image/);
  const p = png(10, 10);
  assert.equal((await checkOfficePhoto(`${PATH}.jpg`, p.length, reader(p))).ok, false, 'the extension must match the bytes');
  const zero = jpeg([sof(0, 100), SOS]);
  assert.match((await checkOfficePhoto(`${PATH}.jpg`, zero.length, reader(zero))).reason!, /no picture/);
  const huge = png(30000, 10);
  assert.match((await checkOfficePhoto(`${PATH}.png`, huge.length, reader(huge))).reason!, /30000 × 10 pixels, which is too large/);
  const many = png(15000, 15000);
  assert.equal((await checkOfficePhoto(`${PATH}.png`, many.length, reader(many))).ok, false, 'over 120 megapixels');
  r = await checkOfficePhoto(`${PATH}.mp4`, 100, reader(new Uint8Array(100)));
  assert.equal(r.ok, false);
  const j = jpeg([sof(10, 10), SOS]);
  assert.match((await checkOfficePhoto(`${PATH}.jpg`, 26 * 1024 * 1024, reader(j))).reason!, /too large/, 'the reporter’s 25 MB limit still applies');
});
