import type { ScheduleActivity, WeekVisit } from '../domain/types';

/**
 * One entry in a day's running order: a job visit or an activity. Jobs and activities share ONE
 * sequence per day (the database's sort_order on both tables), so the screen merges them here and
 * orders them with compareDayItems. Time (start/end) is deliberately not part of any comparison.
 */
export type DayItem =
  | { kind: 'visit'; id: string; sortOrder: number | null; createdAt: string; visit: WeekVisit }
  | { kind: 'activity'; id: string; sortOrder: number | null; createdAt: string; activity: ScheduleActivity };

/** Row id used for the "Unassigned" row in the technician grid (unassigned visits that still need someone, and unassigned activities). */
export const UNASSIGNED_ROW_ID = '__unassigned__';

export function visitDayItem(visit: WeekVisit): DayItem {
  // `?? null` / `?? ''`: a visit restored from a cache written before these fields existed must not crash the screen.
  return { kind: 'visit', id: visit.id, sortOrder: visit.sortOrder ?? null, createdAt: visit.createdAt ?? '', visit };
}

export function activityDayItem(activity: ScheduleActivity): DayItem {
  return { kind: 'activity', id: activity.id, sortOrder: activity.sortOrder ?? null, createdAt: activity.createdAt ?? '', activity };
}

/** A database timestamp ('2026-12-02T08:46:00.242792+00:00', any offset, 0-6+ fraction digits). */
const TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}(?::?\d{2})?)?$/i;

/** [whole seconds since 1970 UTC, fraction as 9 digits] - exact to the microsecond (a JS Date keeps only milliseconds). */
function timestampKey(value: string): [number, string] | null {
  const m = TIMESTAMP.exec(value.trim());
  if (!m) return null;
  const [, y, mo, d, h, mi, se, frac = '', tz = 'Z'] = m;
  let offsetMinutes = 0;
  if (tz.toUpperCase() !== 'Z') {
    const sign = tz.startsWith('-') ? -1 : 1;
    const digits = tz.slice(1).replace(':', '');
    offsetMinutes = sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4) || '0'));
  }
  const seconds = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(se)) / 1000 - offsetMinutes * 60;
  return [seconds, frac.padEnd(9, '0').slice(0, 9)];
}

/** Plain character order (what the database uses for ids) - never localeCompare, whose rules depend on the locale. */
export function compareCodePoints(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * Chronological order of two database timestamps, as Postgres orders them: by the instant, to the microsecond, whatever
 * the offset or the number of fraction digits. Text order is not enough ("...:05+00:00" sorts after "...:05.1+00:00" with
 * localeCompare). A value that cannot be read (e.g. '' from an old cache) falls back to character order.
 */
export function compareTimestamps(a: string, b: string): number {
  const ka = timestampKey(a);
  const kb = timestampKey(b);
  if (!ka || !kb) return compareCodePoints(a, b);
  return ka[0] - kb[0] || compareCodePoints(ka[1], kb[1]);
}

/**
 * The running order within a day, identical to the database (technician_day_items): manually ordered
 * items first (lowest number first), then unordered ones by creation time; on a complete tie a job comes
 * before an activity, then by id. A start/end time plays no part.
 */
export function compareDayItems(a: DayItem, b: DayItem): number {
  if (a.sortOrder != null && b.sortOrder != null && a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
  if (a.sortOrder != null && b.sortOrder == null) return -1;
  if (a.sortOrder == null && b.sortOrder != null) return 1;
  const byCreated = compareTimestamps(a.createdAt, b.createdAt);
  if (byCreated !== 0) return byCreated;
  if (a.kind !== b.kind) return a.kind === 'visit' ? -1 : 1;
  return compareCodePoints(a.id, b.id);
}

/** Visits and activities merged into one ordered list. Cancelled items are included - callers split them off with isLiveDayItem. */
export function mergeDayItems(visits: WeekVisit[], activities: ScheduleActivity[]): DayItem[] {
  return [...visits.map(visitDayItem), ...activities.map(activityDayItem)].sort(compareDayItems);
}

/** True for an item that is part of someone's day: not a cancelled visit and not a cancelled activity. */
export function isLiveDayItem(item: DayItem): boolean {
  return item.kind === 'visit' ? item.visit.status !== 'cancelled' : (item.activity.cancelledAt ?? null) == null;
}

/** The ordered list the database's set_day_order expects: exactly the day's live items, in order. */
export function toDayOrderPayload(items: DayItem[]): { kind: 'visit' | 'activity'; id: string }[] {
  return items.map((i) => ({ kind: i.kind, id: i.id }));
}

/** True when this technician is the activity's assignee. (An activity has one assignee; an unassigned one belongs to nobody.) */
export function isActivityAssignedTo(activity: ScheduleActivity, technicianId: string): boolean {
  return activity.technicianId === technicianId;
}

/** A key that is unique across visits and activities (their ids come from different tables). */
export function dayItemKey(item: DayItem): string {
  return `${item.kind}:${item.id}`;
}

/** The item's start time ('HH:MM'), or null when it has none. */
export function dayItemStartTime(item: DayItem): string | null {
  return (item.kind === 'visit' ? item.visit.startTime : item.activity.startTime) ?? null;
}

/**
 * "Order by time": items with a start time first, earliest first (a tie keeps the current order); items without
 * a time after them, in their current order. Only the order is computed - no time is created or changed.
 */
export function orderByTime(items: DayItem[]): DayItem[] {
  const timed = items.filter((i) => dayItemStartTime(i) != null);
  const untimed = items.filter((i) => dayItemStartTime(i) == null);
  // Array.prototype.sort is stable, so equal start times keep their current relative order.
  return [...[...timed].sort((a, b) => compareCodePoints(dayItemStartTime(a)!, dayItemStartTime(b)!)), ...untimed];
}

/** True when both lists hold the same items in the same order. */
export function sameDayOrder(a: DayItem[], b: DayItem[]): boolean {
  return a.length === b.length && a.every((item, i) => dayItemKey(item) === dayItemKey(b[i]));
}

/**
 * Moves ONE item to a new position within one technician's cell (or the Unassigned row's) and returns the whole
 * day's new order, or null when nothing would change.
 *
 * The day has one shared sequence (sort_order), and each cell shows its own items in that sequence. Only the dragged
 * item moves: it is taken out of the day's order and put back directly before or after its new neighbour in the
 * cell. Every other item keeps its place relative to every other item, so any cell the dragged item is not in - every
 * other technician's - keeps exactly the same sequence. (A visit shared by several technicians is in several cells,
 * so moving it would change the others too; the caller refuses that.)
 *
 * `cellKeys`: the cell's items as shown, in order. `newIndex`: the dragged item's position in the cell afterwards.
 */
export function moveWithinCell(dayItems: DayItem[], cellKeys: string[], draggedKey: string, newIndex: number): DayItem[] | null {
  const from = cellKeys.indexOf(draggedKey);
  const dragged = dayItems.find((i) => dayItemKey(i) === draggedKey);
  if (from === -1 || !dragged) return null;
  const rest = cellKeys.filter((k) => k !== draggedKey);
  const to = Math.max(0, Math.min(newIndex, rest.length));
  if (to === from) return null;
  const others = dayItems.filter((i) => dayItemKey(i) !== draggedKey);
  // New neighbour in the cell: the item it now follows, or (when it goes first) the item it now precedes.
  const anchorKey = to > 0 ? rest[to - 1] : rest[0];
  const anchorAt = others.findIndex((i) => dayItemKey(i) === anchorKey);
  if (anchorAt === -1) return null;
  const insertAt = to > 0 ? anchorAt + 1 : anchorAt;
  return [...others.slice(0, insertAt), dragged, ...others.slice(insertAt)];
}

/** What the database says when a day's order no longer matches what was on screen; the screen then refreshes. */
export const DAY_CHANGED_MESSAGE = 'The day has changed since it was loaded. Refresh and try again.';

/**
 * Builds the order to save for a WHOLE day from a change made on screen.
 *
 * `fullDay`: every live item on the date, freshly read from the database and in its current order - including items
 * Schedule does not show (visits of jobs that are no longer active, which technicians can still see). `seenVisible`: the
 * items that were on screen, in the order they were shown. `newVisible`: the same items in their new order.
 *
 * Every item that was not on screen keeps its exact position; only the positions held by on-screen items are refilled,
 * in the new order. Nothing is left out and nothing hidden moves. If the on-screen items are no longer on the day, or are
 * no longer in the order that was shown (someone else changed it since it was loaded), it throws DAY_CHANGED_MESSAGE
 * rather than overwrite the newer order with an old view.
 */
export function mergeVisibleOrder(fullDay: DayItem[], seenVisible: DayItem[], newVisible: DayItem[]): DayItem[] {
  const seenKeys = seenVisible.map(dayItemKey);
  const newKeys = newVisible.map(dayItemKey);
  const sameItems = seenKeys.length === newKeys.length && [...seenKeys].sort().join('|') === [...newKeys].sort().join('|');
  if (!sameItems) throw new Error(DAY_CHANGED_MESSAGE);
  const onScreen = new Set(seenKeys);
  const freshOnScreen = fullDay.filter((i) => onScreen.has(dayItemKey(i))).map(dayItemKey);
  if (freshOnScreen.join('|') !== seenKeys.join('|')) throw new Error(DAY_CHANGED_MESSAGE);
  const byKey = new Map(fullDay.map((i) => [dayItemKey(i), i]));
  let next = 0;
  return fullDay.map((item) => (onScreen.has(dayItemKey(item)) ? byKey.get(newKeys[next++])! : item));
}
