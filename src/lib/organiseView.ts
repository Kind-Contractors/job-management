import type { BuildingRow } from '../domain/types';
import type { PlanningArea, RouteStop } from '../domain/routing';
import type { Occurrence } from './occurrences';
import type { RoutePlanningRow } from './routePlanningRows';
import { areaForPostcode } from './routingData';
import { locationReason, locationStatus, validCoordinates, type LocationStatus } from './geocode';

/**
 * Organise (Routing Planner): the period's visits as places for the list and the map - one per plan stop (or, before a
 * plan exists, per occurrence still to book) with its planning area, coordinates and due window. Pure. Nothing is ever
 * dropped: every job that cannot be grouped is returned in `notGroupable` with the reason (no coordinates and why, no
 * schedule, already booked, not in the plan yet).
 */

export interface OrganiseVisit {
  /** The plan stop id, or `${jobId}|${occurrenceKey}` before the plan exists. */
  key: string;
  stop: RouteStop | null;
  row: RoutePlanningRow;
  jobId: string;
  buildingId: string;
  occurrenceKey: string;
  nominalDate: string | null;
  windowFrom: string;
  windowTo: string;
  lat: number;
  lng: number;
  /** True when the coordinates are a postcode's centre (approximate). */
  approximate: boolean;
  area: PlanningArea | null;
}

export type NotGroupableKind = Exclude<LocationStatus['kind'], 'located'> | 'not_in_plan';

export interface NotGroupable {
  key: string;
  row: RoutePlanningRow;
  kind: NotGroupableKind;
  reason: string;
}

/** Headings for the "cannot be grouped" list, in this order: location problems first (worst first), then the rest. */
export const NOT_GROUPABLE_HEADINGS: Record<NotGroupableKind, string> = {
  invalid_coordinates: 'Coordinates look wrong',
  not_found: 'Postcode not found',
  several_postcodes: 'More than one postcode',
  no_postcode: 'No postcode',
  postcode: 'Not looked up yet',
  not_in_plan: 'Not in the plan yet',
};

/** The location kinds of NotGroupableKind - shown together as "Needs a location" (real visits of the month, just not mappable). */
export const LOCATION_KINDS: ReadonlySet<NotGroupableKind> = new Set(['invalid_coordinates', 'not_found', 'several_postcodes', 'no_postcode', 'postcode']);

export interface OrganiseFilters {
  clientId: string | null;
  division: string | null;
  /** RoutePlanningRow readiness, or null for all. */
  status: RoutePlanningRow['readiness'] | null;
  /** Only jobs with an occurrence whose window touches this date range ('YYYY-MM-DD'), or null for the whole period. */
  from: string | null;
  to: string | null;
}

export const NO_FILTERS: OrganiseFilters = { clientId: null, division: null, status: null, from: null, to: null };

export function matchesFilters(row: RoutePlanningRow, f: OrganiseFilters): boolean {
  if (f.clientId && row.job.clientId !== f.clientId) return false;
  if (f.division && row.job.division !== f.division) return false;
  if (f.status && row.readiness !== f.status) return false;
  if (f.from || f.to) {
    const from = f.from ?? '0000-01-01';
    const to = f.to ?? '9999-12-31';
    if (!row.occurrences.some((o) => o.windowTo >= from && o.windowFrom <= to)) return false;
  }
  return true;
}

export const ddmm = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;

function locationOf(row: RoutePlanningRow, buildings: Map<string, BuildingRow>, notFound: ReadonlySet<string>) {
  const r = row.buildingRouting;
  if (r?.lat != null && r?.lng != null && validCoordinates(r.lat, r.lng)) {
    return { ok: true as const, lat: Number(r.lat), lng: Number(r.lng), approximate: r.geocodeSource === 'postcode' };
  }
  const b = buildings.get(row.job.buildingId);
  return { ok: false as const, status: locationStatus({ postcode: b?.postcode ?? null, address: b?.address ?? null }, r, notFound) };
}

/**
 * The visits to organise. With a plan (`stops` not null) a visit is a plan stop that is not yet published; occurrences
 * still to book that are not in the plan are listed as "not in the plan yet" (and returned in `notInPlan` so they can be
 * added). Without a plan, a visit is an occurrence still to book.
 */
export function organiseVisits(
  rows: RoutePlanningRow[],
  buildings: Map<string, BuildingRow>,
  areas: PlanningArea[],
  filters: OrganiseFilters = NO_FILTERS,
  notFound: ReadonlySet<string> = new Set(),
  stops: RouteStop[] | null = null,
): { visits: OrganiseVisit[]; notGroupable: NotGroupable[]; notInPlan: Occurrence[] } {
  const visits: OrganiseVisit[] = [];
  const notGroupable: NotGroupable[] = [];
  const notInPlan: Occurrence[] = [];
  const stopsByJob = new Map<string, RouteStop[]>();
  for (const s of stops ?? []) {
    if (s.publishedVisitId) continue;
    if (!stopsByJob.has(s.jobId)) stopsByJob.set(s.jobId, []);
    stopsByJob.get(s.jobId)!.push(s);
  }

  for (const row of rows.filter((r) => matchesFilters(r, filters))) {
    const jobId = row.job.id;
    const jobStops = (stopsByJob.get(jobId) ?? []).sort((a, b) => a.windowFrom.localeCompare(b.windowFrom) || a.id.localeCompare(b.id));
    // Only the month's workload is organised (monthPlanningSet): a job with no trusted occurrence this month (a schedule problem -
    // listed under "Needs attention" instead) or with every visit already booked (counted in the readiness line) is not listed.
    // A job that already has a stop in the plan is ALWAYS shown, whatever has changed since: its stops are never hidden here.
    const needed = row.problem ? [] : row.occurrences.filter((o) => o.status === 'needed');
    if (needed.length === 0 && jobStops.length === 0) continue;
    const loc = locationOf(row, buildings, notFound);
    if (!loc.ok) {
      if (loc.status.kind !== 'located') notGroupable.push({ key: `${jobId}|location`, row, kind: loc.status.kind, reason: locationReason(loc.status) });
      continue;
    }
    const base = { row, jobId, buildingId: row.job.buildingId, lat: loc.lat, lng: loc.lng, approximate: loc.approximate, area: areaForPostcode(row.postcode, areas) };
    if (!stops) {
      for (const o of needed) {
        visits.push({ ...base, key: `${jobId}|${o.occurrenceKey}`, stop: null, occurrenceKey: o.occurrenceKey, nominalDate: o.nominalDate, windowFrom: o.windowFrom, windowTo: o.windowTo });
      }
      continue;
    }
    for (const s of jobStops) {
      visits.push({ ...base, key: s.id, stop: s, occurrenceKey: s.occurrenceKey, nominalDate: s.nominalDate, windowFrom: s.windowFrom, windowTo: s.windowTo });
    }
    for (const o of needed.filter((n) => !jobStops.some((s) => s.occurrenceKey === n.occurrenceKey))) {
      notInPlan.push(o);
      notGroupable.push({ key: `${jobId}|${o.occurrenceKey}`, row, kind: 'not_in_plan', reason: `Due ${ddmm(o.windowFrom)}-${ddmm(o.windowTo)} but not in the plan yet - add the new due visits to group it` });
    }
  }
  const order = Object.keys(NOT_GROUPABLE_HEADINGS) as NotGroupableKind[];
  notGroupable.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || a.row.job.buildingName.localeCompare(b.row.job.buildingName));
  return { visits, notGroupable, notInPlan };
}

/** Items by planning area, areas in their order, then "No area" (the list before a plan exists). */
export function byArea<T extends { area: PlanningArea | null }>(items: T[]): { area: PlanningArea | null; items: T[] }[] {
  const groups = new Map<string, { area: PlanningArea | null; items: T[] }>();
  for (const p of items) {
    const key = p.area?.id ?? '';
    if (!groups.has(key)) groups.set(key, { area: p.area, items: [] });
    groups.get(key)!.items.push(p);
  }
  return [...groups.values()].sort((a, b) => {
    if (a.area && b.area) return a.area.sortOrder - b.area.sortOrder || a.area.name.localeCompare(b.area.name);
    return a.area ? -1 : 1;
  });
}

/** The box that holds every point (for fitting the map), or null with none. */
export function boundsOf(points: { lat: number; lng: number }[]): { south: number; west: number; north: number; east: number } | null {
  if (points.length === 0) return null;
  return {
    south: Math.min(...points.map((p) => p.lat)), north: Math.max(...points.map((p) => p.lat)),
    west: Math.min(...points.map((p) => p.lng)), east: Math.max(...points.map((p) => p.lng)),
  };
}

/** One map marker per building: its visits share the coordinates, so they share a marker. */
export function byBuilding<T extends { buildingId: string; lat: number; lng: number }>(items: T[]): { buildingId: string; lat: number; lng: number; items: T[] }[] {
  const out = new Map<string, { buildingId: string; lat: number; lng: number; items: T[] }>();
  for (const p of items) {
    if (!out.has(p.buildingId)) out.set(p.buildingId, { buildingId: p.buildingId, lat: p.lat, lng: p.lng, items: [] });
    out.get(p.buildingId)!.items.push(p);
  }
  return [...out.values()];
}

// ---- the Organise > Groups map (Google Maps) --------------------------------------------------------------------------------------

/**
 * The list's selection rule, shared by the list and the map: a plain click selects exactly these visits; Ctrl/Shift/Cmd adds them -
 * or, when every one of them is already selected, takes them out again.
 */
export function pickSelection(prev: ReadonlySet<string>, keys: string[], additive: boolean): Set<string> {
  if (!additive) return new Set(keys);
  const n = new Set(prev);
  const allIn = keys.every((k) => n.has(k));
  for (const k of keys) {
    if (allIn) n.delete(k);
    else n.add(k);
  }
  return n;
}

/** Was the click "add to the selection" (Ctrl, Shift or Cmd held)? */
export const isAdditiveClick = (e?: { ctrlKey?: boolean; shiftKey?: boolean; metaKey?: boolean } | null): boolean => !!e && !!(e.ctrlKey || e.shiftKey || e.metaKey);

const UNGROUPED_FILL = '#FFFFFF';

/** How one building's marker looks: the group / area colour, a darker ring when selected, a grey ring when not in a group, dashed when approximate. */
export interface OrganiseMarkerStyle { fill: string; fillOpacity: number; stroke: string; strokeWidth: number; radius: number; dashed: boolean }
export function organiseMarkerStyle(place: { fill: string; approximate: boolean }, selected: boolean): OrganiseMarkerStyle {
  const ungrouped = place.fill.toUpperCase() === UNGROUPED_FILL;
  return {
    fill: place.fill,
    fillOpacity: ungrouped ? 1 : 0.85,
    stroke: selected ? '#1C281C' : ungrouped ? '#6B7280' : place.fill,
    strokeWidth: selected ? 3 : 2,
    radius: selected ? 11 : 7,
    dashed: place.approximate,
  };
}

/** The marker as a small SVG image (Google's built-in symbols cannot draw a dashed ring). Colours are validated hex only. */
export function organiseMarkerSvg(st: OrganiseMarkerStyle): { url: string; size: number } {
  const hex = (c: string, fallback: string) => (/^#[0-9A-Fa-f]{3,8}$/.test(c) ? c : fallback);
  const size = 2 * (st.radius + st.strokeWidth);
  const c = size / 2;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">`
    + `<circle cx="${c}" cy="${c}" r="${st.radius}" fill="${hex(st.fill, '#FFFFFF')}" fill-opacity="${st.fillOpacity}" stroke="${hex(st.stroke, '#6B7280')}" stroke-width="${st.strokeWidth}"${st.dashed ? ' stroke-dasharray="3 3"' : ''}/></svg>`;
  return { url: `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`, size };
}

/** The marker's hover text: building · group or area · the visit (or how many) · whether it is only the postcode centre. */
export function organiseMarkerTitle(place: { buildingName: string; label: string; approximate: boolean; items: { title: string }[] }): string {
  return `${place.buildingName} · ${place.label} · ${place.items.length === 1 ? place.items[0].title : `${place.items.length} visits`}${place.approximate ? ' · postcode centre' : ''}`;
}

/** How to frame the places: nothing, one point (zoom 15), or their bounding box (never closer than zoom 15). */
export type MapFit = { kind: 'none' } | { kind: 'point'; lat: number; lng: number; zoom: number } | { kind: 'bounds'; south: number; west: number; north: number; east: number; maxZoom: number };
export function organiseMapFit(places: { lat: number; lng: number }[]): MapFit {
  const box = boundsOf(places);
  if (!box) return { kind: 'none' };
  if (box.south === box.north && box.west === box.east) return { kind: 'point', lat: box.south, lng: box.west, zoom: 15 };
  return { kind: 'bounds', ...box, maxZoom: 15 };
}
