// Creation-time tie-break (Dec 2026). Items with no manual order are ordered by created_at - in the database (and so the
// technician app) by the real instant. The screen used to compare the text with localeCompare, which put a whole-second
// timestamp ("...:05+00:00") after a fractional one in the same second ("...:05.1+00:00"). It now compares chronologically,
// to the microsecond, whatever the offset; ids are compared by plain character order, like the database's uuid order.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareCodePoints, compareTimestamps, mergeDayItems } from '../src/lib/dayItems';
import { compareVisitsInDay } from '../src/lib/visitTechnicians';
import type { WeekVisit } from '../src/domain/types';

const sorted = (xs: string[]) => [...xs].sort(compareTimestamps);

test('whole second vs fractions in the same second: chronological (the localeCompare case)', () => {
  assert.deepEqual(sorted(['2026-12-02T08:46:05.1+00:00', '2026-12-02T08:46:05+00:00', '2026-12-02T08:46:04.5+00:00', '2026-12-02T08:46:05.000001+00:00']), [
    '2026-12-02T08:46:04.5+00:00',
    '2026-12-02T08:46:05+00:00',
    '2026-12-02T08:46:05.000001+00:00',
    '2026-12-02T08:46:05.1+00:00',
  ]);
  // localeCompare gets this wrong (documents why it is no longer used):
  assert.ok('2026-12-02T08:46:05+00:00'.localeCompare('2026-12-02T08:46:05.1+00:00') > 0);
  assert.ok(compareTimestamps('2026-12-02T08:46:05+00:00', '2026-12-02T08:46:05.1+00:00') < 0);
});

test('microseconds count (a JS Date would drop them); trailing zeros do not', () => {
  assert.ok(compareTimestamps('2026-12-02T08:46:00.242791+00:00', '2026-12-02T08:46:00.242792+00:00') < 0);
  assert.equal(compareTimestamps('2026-12-02T08:46:00.5+00:00', '2026-12-02T08:46:00.500000+00:00'), 0);
  assert.ok(compareTimestamps('2026-12-02T08:46:00.09+00:00', '2026-12-02T08:46:00.1+00:00') < 0);
});

test('offsets: the same instant written in different zones is equal; order is by instant, not by text', () => {
  assert.equal(compareTimestamps('2026-12-02T10:00:00+02:00', '2026-12-02T08:00:00Z'), 0);
  assert.equal(compareTimestamps('2026-12-02T08:00:00+00:00', '2026-12-02T08:00:00Z'), 0);
  // As text "07:30-02:00" < "08:00+00:00", but 07:30-02:00 is 09:30 UTC - later.
  assert.ok(compareTimestamps('2026-12-02T07:30:00-02:00', '2026-12-02T08:00:00+00:00') > 0);
  assert.ok(compareTimestamps('2026-12-02T08:00:00+0530', '2026-12-02T02:30:00.000001Z') < 0, '+0530 form, and a 1 microsecond difference');
  assert.equal(compareTimestamps('2026-12-02 08:00:00+00', '2026-12-02T08:00:00Z'), 0, 'space separator and +00 short offset');
});

test('unreadable values (e.g. an empty createdAt from an old cache) fall back to character order, first', () => {
  assert.ok(compareTimestamps('', '2026-12-02T08:00:00Z') < 0);
  assert.equal(compareTimestamps('', ''), 0);
});

test('ids: plain character order (the database\'s uuid order), not locale order', () => {
  assert.ok(compareCodePoints('0a', 'a0') < 0);
  assert.ok(compareCodePoints('a', 'B') > 0, 'B (66) before a (97)');
  assert.equal(compareCodePoints('x', 'x'), 0);
});

test('the day order uses it: unordered items by real creation time, then visit before activity, then id', () => {
  const wv = (id: string, createdAt: string): WeekVisit => ({
    id, jobId: 'j', technicianId: 'mo', additionalTechnicianIds: [], sortOrder: null, createdAt, scheduledDate: '2027-03-17', status: 'booked', startTime: null, endTime: null,
  });
  const day = mergeDayItems([wv('v-late', '2026-12-02T08:46:05.1+00:00'), wv('v-early', '2026-12-02T08:46:05+00:00'), wv('v-b', '2026-12-02T09:00:00Z'), wv('v-a', '2026-12-02T09:00:00+00:00')], []);
  assert.deepEqual(day.map((i) => i.id), ['v-early', 'v-late', 'v-a', 'v-b']);
  const visits = [wv('v-late', '2026-12-02T08:46:05.1+00:00'), wv('v-early', '2026-12-02T08:46:05+00:00')].sort(compareVisitsInDay);
  assert.deepEqual(visits.map((v) => v.id), ['v-early', 'v-late'], 'the visit-only comparator agrees');
});
