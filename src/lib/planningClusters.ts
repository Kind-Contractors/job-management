import type { PlanningArea } from '../domain/routing';
import { outwardCode } from './routingData';

/**
 * Geographic grouping for the Routing Planner (Organise). Pure and deterministic: the same visits and settings always give
 * the same groups, and every group says why its visits are together. Grouping is geography only - it never sets a date,
 * crew or order, so due windows, fixed dates, bookings and locked stops are untouched (those stay on the plan's stops).
 *
 * Two ways to suggest groups:
 *  - 'areas': each planning area is grouped on its own (split by distance if it is spread out or large); a visit with no
 *    area joins the nearest area group when it is close enough, otherwise it is grouped by distance with the others.
 *  - 'proximity': straight-line distance only - nearby visits are grouped even across postcode districts and areas.
 * The editing helpers (rename, merge, split, move, create, delete) work on a GroupingDraft and never mutate it.
 */

export interface GroupablePoint {
  /** The plan stop id. */
  stopId: string;
  jobId: string;
  buildingId: string;
  buildingName: string;
  lat: number;
  lng: number;
  postcode: string | null;
  area: PlanningArea | null;
  windowFrom: string;
  windowTo: string;
}

export interface DraftGroup {
  id: string;
  name: string;
  colour: string;
  areaId: string | null;
  source: 'suggested' | 'manual';
  basis: string | null;
  stopIds: string[];
}

export interface GroupingDraft {
  groups: DraftGroup[];
}

export interface SuggestOptions {
  mode: 'areas' | 'proximity';
  /** Visits in a group are all within this distance of the group's first (seed) visit. */
  radiusKm: number;
  /** At most this many visits per group (a full group starts another one nearby). */
  maxPerGroup: number;
}

export const DEFAULT_SUGGEST: SuggestOptions = { mode: 'areas', radiusKm: 3, maxPerGroup: 8 };

/** Distinct, print-safe colours for groups (none is grey: grey means "not in a group"). */
export const GROUP_PALETTE = [
  '#1E6FD9', '#D97706', '#7C3AED', '#059669', '#DC2626', '#0891B2', '#C026D3', '#65A30D',
  '#B45309', '#4F46E5', '#DB2777', '#0D9488', '#9333EA', '#CA8A04', '#2563EB', '#E11D48',
];

export function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371.0088 * Math.asin(Math.min(1, Math.sqrt(h)));
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const byKey = (a: GroupablePoint, b: GroupablePoint) =>
  a.windowFrom.localeCompare(b.windowFrom) || a.buildingName.localeCompare(b.buildingName) || a.stopId.localeCompare(b.stopId);

interface Cluster {
  seed: GroupablePoint;
  members: GroupablePoint[];
  maxKm: number;
}

/**
 * Seed-and-radius grouping: repeatedly take the visit with the most other visits within `radiusKm` (ties: earliest
 * window, then name, then id), and group it with those neighbours (nearest first, up to `maxPerGroup`).
 */
function proximityClusters(points: GroupablePoint[], radiusKm: number, maxPerGroup: number): Cluster[] {
  let remaining = [...points].sort(byKey);
  const out: Cluster[] = [];
  while (remaining.length > 0) {
    let seed = remaining[0];
    let best = -1;
    for (const p of remaining) {
      const n = remaining.filter((q) => haversineKm(p, q) <= radiusKm).length;
      if (n > best) { best = n; seed = p; }
    }
    const members = remaining
      .map((q) => ({ q, d: haversineKm(seed, q) }))
      .filter((x) => x.d <= radiusKm)
      .sort((a, b) => a.d - b.d || byKey(a.q, b.q))
      .slice(0, Math.max(1, maxPerGroup));
    const ids = new Set(members.map((m) => m.q.stopId));
    out.push({ seed, members: members.map((m) => m.q), maxKm: Math.max(0, ...members.map((m) => m.d)) });
    remaining = remaining.filter((q) => !ids.has(q.stopId));
  }
  return out;
}

const districtsOf = (members: GroupablePoint[]) => {
  const counts = new Map<string, number>();
  for (const m of members) {
    const d = outwardCode(m.postcode);
    if (d) counts.set(d, (counts.get(d) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([d]) => d);
};

const visitsWord = (n: number) => `${n} visit${n === 1 ? '' : 's'}`;

/** "3 visits within 2.1 km of X"; a group of one says nothing else was close enough (or all are at one place). */
const spread = (c: Cluster, radiusKm: number) => {
  if (c.members.length === 1) return `on its own - nothing else within ${round1(radiusKm)} km of ${c.seed.buildingName}`;
  if (c.maxKm === 0) return `${visitsWord(c.members.length)} at ${c.seed.buildingName}`;
  return `${visitsWord(c.members.length)} within ${round1(c.maxKm)} km of ${c.seed.buildingName}`;
};

/** A name not already used (case-insensitive): "East", "East 2", "East 3"... */
export function uniqueName(base: string, taken: Iterable<string>): string {
  const used = new Set([...taken].map((n) => n.trim().toLowerCase()));
  const clean = base.trim() || 'Group';
  if (!used.has(clean.toLowerCase())) return clean;
  for (let i = 2; ; i++) if (!used.has(`${clean} ${i}`.toLowerCase())) return `${clean} ${i}`;
}

type AddGroup = (members: GroupablePoint[], name: string, areaId: string | null, basis: string) => void;
type AreaCluster = { area: PlanningArea; c: Cluster; joined: { p: GroupablePoint; km: number; near: GroupablePoint }[] };

const joinedText = (j: AreaCluster['joined'][number]) => `${j.p.buildingName} (no area, ${round1(j.km)} km from ${j.near.buildingName})`;

function suggestByDistance(points: GroupablePoint[], opts: SuggestOptions, add: AddGroup) {
  for (const c of proximityClusters(points, opts.radiusKm, opts.maxPerGroup)) {
    const d = districtsOf(c.members);
    const areaNames = [...new Set(c.members.map((m) => m.area?.name).filter(Boolean))];
    const districts = d.length > 1 ? ` (${d.join(', ')})` : '';
    const crosses = areaNames.length > 1 ? ` - crosses areas ${areaNames.join(', ')}` : '';
    add(c.members, d.slice(0, 2).join(' · ') || c.seed.buildingName, null,
      `By distance: ${spread(c, opts.radiusKm)}${districts}${crosses}`);
  }
}

/** The area group a visit with no area joins: the one with the closest visit to it, if within the radius and not full. */
function nearestAreaCluster(p: GroupablePoint, clusters: AreaCluster[], opts: SuggestOptions) {
  return clusters
    .filter((x) => x.c.members.length + x.joined.length < opts.maxPerGroup)
    .map((x) => {
      const closest = x.c.members.map((m) => ({ m, km: haversineKm(p, m) })).sort((a, b) => a.km - b.km || byKey(a.m, b.m))[0];
      return { x, km: closest.km, m: closest.m };
    })
    .filter((y) => y.km <= opts.radiusKm)
    .sort((a, b) => a.km - b.km || a.x.area.name.localeCompare(b.x.area.name))[0];
}

function suggestByArea(points: GroupablePoint[], opts: SuggestOptions, add: AddGroup) {
  const byArea = new Map<string, { area: PlanningArea; points: GroupablePoint[] }>();
  const noArea: GroupablePoint[] = [];
  for (const p of points) {
    if (p.area) {
      if (!byArea.has(p.area.id)) byArea.set(p.area.id, { area: p.area, points: [] });
      byArea.get(p.area.id)!.points.push(p);
    } else noArea.push(p);
  }
  const clusters: AreaCluster[] = [];
  const ordered = [...byArea.values()].sort((a, b) => a.area.sortOrder - b.area.sortOrder || a.area.name.localeCompare(b.area.name));
  for (const { area, points: ps } of ordered) {
    for (const c of proximityClusters(ps, opts.radiusKm, opts.maxPerGroup)) clusters.push({ area, c, joined: [] });
  }
  const leftover: GroupablePoint[] = [];
  for (const p of [...noArea].sort(byKey)) {
    const near = nearestAreaCluster(p, clusters, opts);
    if (near) near.x.joined.push({ p, km: near.km, near: near.m });
    else leftover.push(p);
  }
  for (const { area, c, joined } of clusters) {
    const joinedBy = joined.length ? `; joined by ${joined.map(joinedText).join(', ')}` : '';
    add([...c.members, ...joined.map((j) => j.p)], area.name, area.id,
      `Area ${area.name}: ${spread(c, opts.radiusKm)}${joinedBy}`);
  }
  for (const c of proximityClusters(leftover, opts.radiusKm, opts.maxPerGroup)) {
    const d = districtsOf(c.members);
    add(c.members, `No area · ${d.slice(0, 2).join(' · ') || c.seed.buildingName}`, null,
      `No planning area: ${spread(c, opts.radiusKm)}`);
  }
}

/**
 * Suggests groups for the visits that can go on the map. Deterministic. `newId` makes ids (crypto.randomUUID in the app,
 * a counter in tests). Returns every point in exactly one group.
 */
export function suggestGroups(points: GroupablePoint[], opts: SuggestOptions, newId: () => string): GroupingDraft {
  const groups: DraftGroup[] = [];
  const add: AddGroup = (members, name, areaId, basis) => {
    groups.push({
      id: newId(), name: uniqueName(name, groups.map((g) => g.name)), colour: GROUP_PALETTE[groups.length % GROUP_PALETTE.length],
      areaId, source: 'suggested', basis, stopIds: [...members].sort(byKey).map((m) => m.stopId),
    });
  };
  if (opts.mode === 'proximity') suggestByDistance(points, opts, add);
  else suggestByArea(points, opts, add);
  return { groups };
}

// ---- editing (pure) ----------------------------------------------------------------------------------------------------

const without = (g: DraftGroup, ids: Set<string>): DraftGroup => ({ ...g, stopIds: g.stopIds.filter((s) => !ids.has(s)) });

export function renameGroup(d: GroupingDraft, groupId: string, name: string): GroupingDraft {
  const clean = name.trim().replace(/\s+/g, ' ');
  if (!clean) throw new Error('A group needs a name.');
  if (clean.length > 80) throw new Error('Keep group names to 80 characters.');
  if (d.groups.some((g) => g.id !== groupId && g.name.trim().toLowerCase() === clean.toLowerCase())) throw new Error(`There is already a group called "${clean}".`);
  return { groups: d.groups.map((g) => (g.id === groupId ? { ...g, name: clean } : g)) };
}

/** Merges the groups into the first one listed (keeps its name and colour). */
export function mergeGroups(d: GroupingDraft, groupIds: string[]): GroupingDraft {
  if (groupIds.length < 2) throw new Error('Pick two or more groups to merge.');
  const [keep, ...rest] = groupIds;
  const restSet = new Set(rest);
  const moved = d.groups.filter((g) => restSet.has(g.id)).flatMap((g) => g.stopIds);
  const target = d.groups.find((g) => g.id === keep);
  if (!target) throw new Error('That group no longer exists.');
  const mergedNames = d.groups.filter((g) => restSet.has(g.id)).map((g) => g.name);
  return {
    groups: d.groups
      .filter((g) => !restSet.has(g.id))
      .map((g) => (g.id === keep ? { ...g, stopIds: [...g.stopIds, ...moved], basis: `${g.basis ?? g.name}; merged with ${mergedNames.join(', ')}` } : g)),
  };
}

/** Moves visits into a group (or out of every group with `groupId` null). */
export function moveStops(d: GroupingDraft, stopIds: string[], groupId: string | null): GroupingDraft {
  const ids = new Set(stopIds);
  if (groupId && !d.groups.some((g) => g.id === groupId)) throw new Error('That group no longer exists.');
  return { groups: d.groups.map((g) => (g.id === groupId ? { ...without(g, ids), stopIds: [...without(g, ids).stopIds, ...stopIds] } : without(g, ids))) };
}

/** A new group from the given visits (taken out of their current groups). */
export function createGroup(d: GroupingDraft, stopIds: string[], id: string, name: string, colour?: string): GroupingDraft {
  if (stopIds.length === 0) throw new Error('Select the visits to put in the new group.');
  const ids = new Set(stopIds);
  const taken = d.groups.map((g) => g.name);
  const g: DraftGroup = {
    id, name: uniqueName(name, taken), colour: colour ?? nextColour(d), areaId: null, source: 'manual',
    basis: `Made by hand from ${visitsWord(stopIds.length)}`, stopIds: [...stopIds],
  };
  return { groups: [...d.groups.map((x) => without(x, ids)), g] };
}

/** Splits the given visits off a group into a new group (named after the old one). */
export function splitOff(d: GroupingDraft, groupId: string, stopIds: string[], id: string): GroupingDraft {
  const g = d.groups.find((x) => x.id === groupId);
  if (!g) throw new Error('That group no longer exists.');
  const part = stopIds.filter((s) => g.stopIds.includes(s));
  if (part.length === 0) throw new Error('Select the visits in this group to split off.');
  if (part.length === g.stopIds.length) throw new Error('Leave at least one visit in the group.');
  return createGroup(d, part, id, `${g.name} (split)`);
}

/**
 * Splits a group in two by distance: the two visits furthest apart start the halves, every other visit goes to the nearer
 * one (ties to the first). Deterministic.
 */
export function splitByDistance(d: GroupingDraft, groupId: string, points: Map<string, GroupablePoint>, id: string): GroupingDraft {
  const g = d.groups.find((x) => x.id === groupId);
  if (!g) throw new Error('That group no longer exists.');
  const ps = g.stopIds.map((s) => points.get(s)).filter((p): p is GroupablePoint => !!p).sort(byKey);
  if (ps.length < 2) throw new Error('A group needs two or more visits to split.');
  let a = ps[0]; let b = ps[1]; let far = -1;
  for (let i = 0; i < ps.length; i++) for (let j = i + 1; j < ps.length; j++) {
    const km = haversineKm(ps[i], ps[j]);
    if (km > far) { far = km; a = ps[i]; b = ps[j]; }
  }
  if (far === 0) throw new Error('Every visit in this group is at the same place - pick the visits to split off instead.');
  const toB = ps.filter((p) => p.stopId !== a.stopId && (p.stopId === b.stopId || haversineKm(p, b) < haversineKm(p, a))).map((p) => p.stopId);
  return splitOff(d, groupId, toB, id);
}

export function deleteGroup(d: GroupingDraft, groupId: string): GroupingDraft {
  return { groups: d.groups.filter((g) => g.id !== groupId) };
}

export function nextColour(d: GroupingDraft): string {
  const used = new Set(d.groups.map((g) => g.colour.toUpperCase()));
  return GROUP_PALETTE.find((c) => !used.has(c.toUpperCase())) ?? GROUP_PALETTE[d.groups.length % GROUP_PALETTE.length];
}

/** Drops empty groups and stops that are no longer in the plan; order kept. What is saved. */
export function cleanDraft(d: GroupingDraft, liveStopIds: Set<string>): GroupingDraft {
  return {
    groups: d.groups
      .map((g) => ({ ...g, stopIds: [...new Set(g.stopIds)].filter((s) => liveStopIds.has(s)) }))
      .filter((g) => g.stopIds.length > 0),
  };
}

/** Same groups, names, colours and members (order of members ignored)? */
export function sameGrouping(a: GroupingDraft, b: GroupingDraft): boolean {
  const norm = (d: GroupingDraft) => JSON.stringify(d.groups.map((g) => [g.id, g.name.trim(), g.colour.toUpperCase(), [...g.stopIds].sort((x, y) => x.localeCompare(y))]));
  return norm(a) === norm(b);
}

/**
 * The dates every visit in a group can share: the overlap of their due windows, or null when they have none in common
 * (the group then needs more than one day - shown, never "fixed" by moving dates).
 */
export function commonWindow(points: GroupablePoint[]): { from: string; to: string } | null {
  if (points.length === 0) return null;
  const from = points.map((p) => p.windowFrom).reduce((a, b) => (b > a ? b : a));
  const to = points.map((p) => p.windowTo).reduce((a, b) => (b < a ? b : a));
  return from <= to ? { from, to } : null;
}

/** Removes groups left with no visits (after moves, splits or new groups) and names them, so nothing vanishes unseen. */
export function dropEmptyGroups(d: GroupingDraft): { draft: GroupingDraft; removed: string[] } {
  return { draft: { groups: d.groups.filter((g) => g.stopIds.length > 0) }, removed: d.groups.filter((g) => g.stopIds.length === 0).map((g) => g.name) };
}

/**
 * A new grouping that only re-groups SOME stops (a suggestion or an assistant proposal built from the visits in view) keeps every
 * other stop in the group it is in now: stops filtered out of view (another division, a search) or not on the map (no location)
 * are never dropped from their groups just because the suggestion could not see them - saving would otherwise clear them.
 * `keep(stopId)` says which stops the new grouping did not cover. A kept stop stays in its group (same id, name, colour); if that
 * group id is also in the new grouping the stop is added to it, otherwise the group is kept with only its kept stops.
 */
export function withPreservedStops(next: GroupingDraft, previous: GroupingDraft, keep: (stopId: string) => boolean): GroupingDraft {
  const groups = next.groups.map((g) => ({ ...g, stopIds: g.stopIds.filter((s) => !keep(s)) }));
  for (const old of previous.groups) {
    const kept = old.stopIds.filter(keep);
    if (kept.length === 0) continue;
    const same = groups.find((g) => g.id === old.id);
    if (same) same.stopIds = [...same.stopIds, ...kept.filter((s) => !same.stopIds.includes(s))];
    else groups.push({ ...old, stopIds: kept });
  }
  return { groups };
}
