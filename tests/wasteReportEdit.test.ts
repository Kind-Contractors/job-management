// The office's edit of a waste report, without React (src/lib/wasteReportEdit.ts): the draft, hide / restore, move, reorder, new photos,
// the checks the database repeats, the save payload (every existing media row; no spurious reordering) and the history wording.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WasteReportDetail, WasteReportMedia } from '../src/repository/wasteReportsRepository';
import {
  addNewPhoto,
  checkWasteEdit,
  describeWasteEdit,
  isWasteEditDirty,
  moveToOtherSection,
  moveWithinSection,
  newPhotoPaths,
  removeNewPhoto,
  sectionMedia,
  startWasteEdit,
  toggleHidden,
  wasteEditPayload,
} from '../src/lib/wasteReportEdit';

const media = (id: string, kind: 'photo' | 'video', phase: 'before' | 'after', sortOrder: number, over: Partial<WasteReportMedia> = {}): WasteReportMedia => ({
  id,
  kind,
  phase,
  storagePath: `u/r1/${phase}/${id}.${kind === 'photo' ? 'jpg' : 'mp4'}`,
  thumbnailPath: kind === 'video' ? `u/r1/${phase}/${id}.thumb.jpg` : null,
  mimeType: kind === 'photo' ? 'image/jpeg' : 'video/mp4',
  sizeBytes: 10,
  durationSeconds: kind === 'video' ? 20 : null,
  sortOrder,
  hiddenAt: null,
  hiddenBy: null,
  addedBy: null,
  ...over,
});

const report: WasteReportDetail = {
  id: 'r1',
  address: '12 High Street',
  startDate: '2026-12-01',
  endDate: '2026-12-01',
  submittedAt: '2026-12-01T10:00:00Z',
  reporterName: 'Jack',
  photoCount: 3,
  videoCount: 1,
  sentAt: null,
  sentBy: null,
  archivedAt: null,
  archivedBy: null,
  description: 'Cleared bins',
  version: 4,
  // Positions as the reporter's app stores them: shared numbering across kinds, gaps allowed.
  media: [media('b1', 'photo', 'before', 0), media('b2', 'photo', 'before', 1), media('a1', 'photo', 'after', 5), media('v1', 'video', 'after', 6)],
  events: [],
};

test('the form starts with the report as it is: fields, and the media Before then After in display order', () => {
  const d = startWasteEdit(report);
  assert.deepEqual([d.address, d.startDate, d.endDate, d.description], ['12 High Street', '2026-12-01', '2026-12-01', 'Cleared bins']);
  assert.deepEqual(d.media.map((m) => m.id), ['b1', 'b2', 'a1', 'v1']);
  assert.equal(isWasteEditDirty(report, d), false);
  assert.deepEqual(checkWasteEdit(report, d), []);
});

test('a text-only edit sends every media row with its ORIGINAL position (nothing recorded as reordered)', () => {
  const d = { ...startWasteEdit(report), address: '  12 High Street, Leeds  ', description: 'Cleared bins and the yard' };
  assert.equal(isWasteEditDirty(report, d), true);
  const p = wasteEditPayload(report, d);
  assert.equal(p.expectedVersion, 4);
  assert.equal(p.address, '12 High Street, Leeds', 'trimmed, as the database stores it');
  assert.deepEqual(p.media, [
    { id: 'b1', phase: 'before', sortOrder: 0, hidden: false },
    { id: 'b2', phase: 'before', sortOrder: 1, hidden: false },
    { id: 'a1', phase: 'after', sortOrder: 5, hidden: false },
    { id: 'v1', phase: 'after', sortOrder: 6, hidden: false },
  ]);
  assert.deepEqual(p.newPhotos, []);
});

test('hide and show again: only the hidden mark changes; hiding back to the start is not a change', () => {
  let d = toggleHidden(startWasteEdit(report), 'v1');
  assert.equal(d.media.find((m) => m.id === 'v1')!.hidden, true);
  assert.deepEqual(wasteEditPayload(report, d).media.find((m) => m.id === 'v1'), { id: 'v1', phase: 'after', sortOrder: 6, hidden: true });
  assert.equal(isWasteEditDirty(report, d), true);
  d = toggleHidden(d, 'v1');
  assert.equal(isWasteEditDirty(report, d), false);
  // An already-hidden item starts hidden and can be shown again.
  const withHidden = { ...report, media: report.media.map((m) => (m.id === 'b2' ? { ...m, hiddenAt: '2026-12-02T00:00:00Z', hiddenBy: 'Luke' } : m)) };
  const restored = toggleHidden(startWasteEdit(withHidden), 'b2');
  assert.equal(wasteEditPayload(withHidden, restored).media.find((m) => m.id === 'b2')!.hidden, false);
});

test('move to the other section: goes to its end; the items that stay keep their positions (no reordering recorded for them)', () => {
  const d = moveToOtherSection(startWasteEdit(report), 'b1');
  assert.deepEqual(sectionMedia(d, 'before').map((m) => m.id), ['b2']);
  assert.deepEqual(sectionMedia(d, 'after').map((m) => m.id), ['a1', 'v1', 'b1']);
  const p = wasteEditPayload(report, d);
  assert.deepEqual(p.media.map((m) => [m.id, m.phase, m.sortOrder]), [['b2', 'before', 1], ['a1', 'after', 5], ['v1', 'after', 6], ['b1', 'after', 7]]);
  // Moving it back restores the original positions exactly - nothing to save.
  assert.equal(isWasteEditDirty(report, moveToOtherSection(d, 'b1')), true, 'back at the END of Before, after b2: a real reorder');
  const back = moveWithinSection(moveToOtherSection(d, 'b1'), 'b1', -1);
  assert.equal(isWasteEditDirty(report, back), false);
});

test('a moved-in item placed BEFORE the ones that stayed: the section is renumbered in display order', () => {
  const d = moveWithinSection(moveToOtherSection(startWasteEdit(report), 'b1'), 'b1', -1); // b1 before a1 (photos)
  assert.deepEqual(sectionMedia(d, 'after').map((m) => m.id), ['b1', 'v1', 'a1']);
  const after = wasteEditPayload(report, d).media.filter((m) => m.phase === 'after');
  assert.deepEqual(after.map((m) => [m.id, m.sortOrder]), [['b1', 0], ['v1', 1], ['a1', 2]]);
});

test('reorder: swaps with the neighbour of the same kind in the section; the ends do nothing', () => {
  let d = moveWithinSection(startWasteEdit(report), 'b2', -1);
  assert.deepEqual(sectionMedia(d, 'before').map((m) => m.id), ['b2', 'b1']);
  assert.deepEqual(wasteEditPayload(report, d).media.filter((m) => m.phase === 'before').map((m) => [m.id, m.sortOrder]), [['b2', 0], ['b1', 1]]);
  d = moveWithinSection(d, 'b2', -1);
  assert.deepEqual(sectionMedia(d, 'before').map((m) => m.id), ['b2', 'b1'], 'already first');
  // A photo does not jump over a video (photos and videos are ordered separately).
  const d2 = moveWithinSection(startWasteEdit(report), 'a1', 1);
  assert.deepEqual(sectionMedia(d2, 'after').map((m) => m.id), ['a1', 'v1']);
});

test('new photos: added at the end of their section after the existing positions; removable; listed for clean-up', () => {
  let d = addNewPhoto(startWasteEdit(report), { id: 'n1', storagePath: 'office/r1/n1.jpg', phase: 'after' });
  d = addNewPhoto(d, { id: 'n2', storagePath: 'office/r1/n2.png', phase: 'before' });
  assert.equal(isWasteEditDirty(report, d), true);
  assert.deepEqual(newPhotoPaths(d), ['office/r1/n2.png', 'office/r1/n1.jpg']);
  const p = wasteEditPayload(report, d);
  assert.deepEqual(p.newPhotos, [
    { id: 'n2', storagePath: 'office/r1/n2.png', phase: 'before', sortOrder: 2 },
    { id: 'n1', storagePath: 'office/r1/n1.jpg', phase: 'after', sortOrder: 7 },
  ]);
  assert.deepEqual(p.media.map((m) => m.sortOrder), [0, 1, 5, 6], 'existing positions unchanged');
  assert.equal(toggleHidden(d, 'n1').media.find((m) => m.id === 'n1')!.hidden, false, 'a new photo is removed, not hidden');
  d = removeNewPhoto(removeNewPhoto(d, 'n1'), 'n2');
  assert.equal(isWasteEditDirty(report, d), false);
  assert.deepEqual(removeNewPhoto(d, 'b1').media.length, 4, 'an existing item is never removed');
});

test('checks: address, dates (future allowed; end not before start; at most a year), description length', () => {
  const d = startWasteEdit(report);
  assert.deepEqual(checkWasteEdit(report, { ...d, startDate: '2027-06-01', endDate: '2027-06-03' }), [], 'future work dates are allowed');
  assert.deepEqual(checkWasteEdit(report, { ...d, address: '   ' }), ['Enter the job address.']);
  assert.match(checkWasteEdit(report, { ...d, address: 'x'.repeat(501) })[0], /too long/);
  assert.deepEqual(checkWasteEdit(report, { ...d, endDate: '' }), ['Enter the start and end dates.']);
  assert.deepEqual(checkWasteEdit(report, { ...d, startDate: '2026-12-05', endDate: '2026-12-01' }), ['The end date cannot be before the start date.']);
  assert.deepEqual(checkWasteEdit(report, { ...d, startDate: '2026-01-01', endDate: '2027-01-02' }), [], '366 days is allowed');
  assert.deepEqual(checkWasteEdit(report, { ...d, startDate: '2026-01-01', endDate: '2027-01-03' }), ['The work cannot span more than a year.']);
  assert.match(checkWasteEdit(report, { ...d, description: 'x'.repeat(10_001) })[0], /description is too long/);
});

test('section limits: checked only when the edit makes a section show more; hiding counts; at most 20 new photos', () => {
  const many = { ...report, media: Array.from({ length: 31 }, (_, i) => media(`p${i}`, 'photo', 'before', i)) };
  const d = startWasteEdit(many);
  assert.deepEqual(checkWasteEdit(many, { ...d, address: 'x' }), [], 'already over: a text edit is still allowed');
  const plus = addNewPhoto(d, { id: 'n', storagePath: 'office/r1/n.jpg', phase: 'before' });
  assert.deepEqual(checkWasteEdit(many, plus), ['Before can show at most 30 photos. Hide some first.']);
  assert.deepEqual(checkWasteEdit(many, toggleHidden(toggleHidden(plus, 'p0'), 'p1')), [], 'hidden photos make room');
  let lots = startWasteEdit(report);
  for (let i = 0; i < 21; i++) lots = addNewPhoto(lots, { id: `n${i}`, storagePath: `office/r1/n${i}.jpg`, phase: 'after' });
  assert.ok(checkWasteEdit(report, lots).includes('Add at most 20 photos at a time.'));
  const videos = { ...report, media: Array.from({ length: 5 }, (_, i) => media(`v${i}`, 'video', 'after', i)).concat(media('vb', 'video', 'before', 0)) };
  assert.deepEqual(checkWasteEdit(videos, moveToOtherSection(startWasteEdit(videos), 'vb')), ['After can show at most 5 videos. Hide some first.']);
});

test('history: each field before → after, media changes in words, added photos, and "after it had been sent"', () => {
  const lines = describeWasteEdit({
    fromVersion: 1,
    toVersion: 2,
    wasSent: true,
    fields: { address: { from: '12 High St', to: '12 High Street, Leeds' }, work_start_date: { from: '2026-12-01', to: '2027-03-01' }, description: { from: 'a\nb', to: '' } },
    media: [
      { id: 'v1', kind: 'video', change: 'hidden', phase: 'after' },
      { id: 'p1', kind: 'photo', change: 'hidden', phase: 'after' },
      { id: 'p2', kind: 'photo', change: 'restored', phase: 'before' },
      { id: 'p3', kind: 'photo', change: 'moved', from: 'before', to: 'after' },
      { id: 'p4', kind: 'photo', change: 'reordered', phase: 'before', from: 0, to: 1 },
      { id: 'p5', kind: 'photo', change: 'reordered', phase: 'before', from: 1, to: 0 },
    ],
    addedPhotos: [{ id: 'n1', phase: 'after' }],
  });
  assert.deepEqual(lines, [
    'Address: “12 High St” → “12 High Street, Leeds”',
    'Start date: 1 Dec 2026 → 1 Mar 2027',
    'Work carried out: “a b” → “(empty)”',
    'Hid 1 photo and 1 video',
    'Showed again 1 photo',
    'Moved 1 photo to After',
    'Reordered 2 photos',
    'Added 1 photo',
    'Edited after it had been marked as sent',
  ]);
});
