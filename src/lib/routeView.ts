import type { CrewDay, CrewDayRoute, RouteStop } from '../domain/routing';
import { decodePolyline } from './polyline';

/**
 * Routes on the map (Organise > Routes): one view model for the three things that can be shown - the plan as it is, an
 * OptimoRoute proposal that has not been applied, and a saved version - so the map and the list always read the same rows.
 * Pure and read-only: nothing here changes a placement, an order, a lock or a booking.
 */

/** A placement as every source has it (the plan's stops, a proposal's stops and a saved version's stops share these keys). */
export interface PlacementIn {
  stop_id: string;
  crew_day_id: string | null;
  sequence: number | null;
  locked?: boolean;
  planned_arrival?: string | null;
  planned_start?: string | null;
  planned_end?: string | null;
  travel_minutes?: number | null;
  travel_km?: number | null;
}

export type RouteSourceKind = 'plan' | 'proposal' | 'revision';

export interface RouteSource {
  kind: RouteSourceKind;
  placements: PlacementIn[];
  routes: CrewDayRoute[];
  /** Proposal only: the dates it covers (other days are not part of it). */
  period?: { from: string; to: string };
}

/** What the map needs about a stop that the placement does not carry. */
export interface StopFacts {
  jobId: string;
  buildingName: string;
  jobSummary: string;
  clientName: string;
  lat: number | null;
  lng: number | null;
  /** The plan stop is already a booked visit (published). */
  published: boolean;
}

export interface RouteStopView {
  stopId: string;
  sequence: number;
  facts: StopFacts | null;
  arrival: string | null;
  start: string | null;
  end: string | null;
  travelMinutes: number | null;
  travelKm: number | null;
  locked: boolean;
}

export interface CrewRouteView {
  crewDayId: string;
  date: string;
  vanId: string;
  vanName: string;
  people: string[];
  colour: string;
  stops: RouteStopView[];
  leaveYard: string | null;
  backAtYard: string | null;
  driveMinutes: number | null;
  distanceKm: number | null;
  routeMinutes: number | null;
  /** The line to draw: OptimoRoute's driving path, or the stops joined in order (from and back to the yard when it is set). */
  path: [number, number][];
  pathKind: 'road' | 'straight' | 'none';
  /** Stops placed here have no estimated times (e.g. changed by hand since optimising): only the order is known. */
  timesOutOfDate: boolean;
  /** Stops that cannot be drawn (no coordinates). */
  unmapped: RouteStopView[];
  /** Estimated arrival at the first visit. */
  firstArrival: string | null;
  /**
   * The drive from the last visit back to the yard, from OptimoRoute's own route figures: back-at-yard minus the end of the
   * last visit, and the route's distance minus the earlier legs. Null when those figures are not there (e.g. changed by hand).
   */
  returnLeg: { minutes: number | null; km: number | null } | null;
}

const toMin = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** The last leg (last visit -> yard) from the route's totals; never negative, never invented. */
export function returnLegOf(stops: RouteStopView[], route: CrewDayRoute | null): CrewRouteView['returnLeg'] {
  if (!route || stops.length === 0) return null;
  const last = stops[stops.length - 1];
  const minutes = route.backAtYard && last.end ? toMin(route.backAtYard) - toMin(last.end) : null;
  const legsKm = stops.every((s) => s.travelKm != null) ? stops.reduce((a, s) => a + (s.travelKm ?? 0), 0) : null;
  const km = route.distanceKm != null && legsKm != null ? Math.round((route.distanceKm - legsKm) * 100) / 100 : null;
  const ok = (n: number | null) => (n != null && n >= 0 ? n : null);
  if (ok(minutes) == null && ok(km) == null) return null;
  return { minutes: ok(minutes), km: ok(km) };
}

export const CREW_PALETTE = ['#1E6FD9', '#D97706', '#7C3AED', '#059669', '#DC2626', '#0891B2', '#C026D3', '#65A30D'];

export function buildRouteDays(input: {
  source: RouteSource;
  crews: CrewDay[];
  vans: { id: string; name: string }[];
  technicians: { id: string; name: string }[];
  facts: Map<string, StopFacts>;
  yard: { lat: number; lng: number } | null;
}): Map<string, CrewRouteView[]> {
  const { source } = input;
  const crewById = new Map(input.crews.map((c) => [c.id, c]));
  const vanOrder = [...input.vans].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const colourOf = (vanId: string) => CREW_PALETTE[Math.max(0, vanOrder.findIndex((v) => v.id === vanId)) % CREW_PALETTE.length];
  const nameOf = (id: string | null) => input.technicians.find((t) => t.id === id)?.name ?? null;
  const routeOf = new Map(source.routes.map((r) => [r.crewDayId, r]));

  const byCrew = new Map<string, PlacementIn[]>();
  for (const p of source.placements) {
    if (!p.crew_day_id || p.sequence == null) continue;
    const crew = crewById.get(p.crew_day_id);
    if (!crew) continue;
    if (source.period && (crew.workDate < source.period.from || crew.workDate > source.period.to)) continue;
    byCrew.set(p.crew_day_id, [...(byCrew.get(p.crew_day_id) ?? []), p]);
  }

  const days = new Map<string, CrewRouteView[]>();
  for (const [crewDayId, list] of byCrew) {
    const crew = crewById.get(crewDayId)!;
    const route = routeOf.get(crewDayId) ?? null;
    const stops: RouteStopView[] = [...list].sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0)).map((p) => ({
      stopId: p.stop_id, sequence: p.sequence!, facts: input.facts.get(p.stop_id) ?? null,
      arrival: p.planned_arrival ?? null, start: p.planned_start ?? null, end: p.planned_end ?? null,
      travelMinutes: p.travel_minutes ?? null, travelKm: p.travel_km ?? null, locked: !!p.locked,
    }));
    const mapped = stops.filter((s) => s.facts?.lat != null && s.facts?.lng != null);
    const road = decodePolyline(route?.polyline);
    const straight: [number, number][] = [
      ...(input.yard ? [[input.yard.lat, input.yard.lng] as [number, number]] : []),
      ...mapped.map((s) => [s.facts!.lat!, s.facts!.lng!] as [number, number]),
      ...(input.yard ? [[input.yard.lat, input.yard.lng] as [number, number]] : []),
    ];
    const pathKind = road.length > 1 ? 'road' : straight.length > 1 ? 'straight' : 'none';
    const view: CrewRouteView = {
      crewDayId, date: crew.workDate, vanId: crew.vanId, vanName: input.vans.find((v) => v.id === crew.vanId)?.name ?? 'Van',
      people: [nameOf(crew.leadTechnicianId), nameOf(crew.secondTechnicianId)].filter((n): n is string => !!n),
      colour: colourOf(crew.vanId), stops,
      leaveYard: route?.leaveYard ?? null, backAtYard: route?.backAtYard ?? null, driveMinutes: route?.driveMinutes ?? null,
      distanceKm: route?.distanceKm ?? null, routeMinutes: route?.routeMinutes ?? null,
      path: pathKind === 'road' ? road : pathKind === 'straight' ? straight : [],
      pathKind,
      timesOutOfDate: stops.some((s) => !s.start),
      unmapped: stops.filter((s) => !mapped.includes(s)),
      firstArrival: stops[0]?.arrival ?? stops[0]?.start ?? null,
      returnLeg: returnLegOf(stops, route),
    };
    days.set(crew.workDate, [...(days.get(crew.workDate) ?? []), view]);
  }
  for (const list of days.values()) list.sort((a, b) => a.vanName.localeCompare(b.vanName) || a.crewDayId.localeCompare(b.crewDayId));
  return new Map([...days.entries()].sort((a, b) => a[0].localeCompare(b[0])));
}

export type RoutesMapKind = 'google' | 'hidden';

/**
 * Is what is on show a Google Route Optimization result? true: yes (a Google proposal, or - once a Google optimisation was applied -
 * the plan itself or a saved version of it). false: it is OptimoRoute's or hand-made. null: not known yet (loading, or the check failed).
 */
export function isGoogleResult(input: { sourceKind: RouteSourceKind; proposalProvider?: 'google' | 'optimoroute' | null; planHasGoogle: boolean | null }): boolean | null {
  if (input.sourceKind === 'proposal') {
    if (input.proposalProvider === 'google') return true;
    return input.planHasGoogle === null ? null : false;
  }
  return input.planHasGoogle;
}

/**
 * Which map draws the routes on show: a Google map for EVERY source - Google proposals and results, hand-made plans, older
 * OptimoRoute plans and saved versions - whenever the restricted browser key is configured. Without the key: no map (the list still
 * shows everything). OpenStreetMap is no longer used for routes, so a Google result can never end up on it.
 */
export function routesMapKind(input: { googleMapsConfigured: boolean }): RoutesMapKind {
  return input.googleMapsConfigured ? 'google' : 'hidden';
}

/** The plan's own stops as placements (for the "current plan" source). */
export const planPlacements = (stops: RouteStop[]): PlacementIn[] => stops.map((s) => ({
  stop_id: s.id, crew_day_id: s.crewDayId, sequence: s.sequence, locked: s.locked, planned_arrival: s.plannedArrival,
  planned_start: s.plannedStart, planned_end: s.plannedEnd, travel_minutes: s.travelMinutes, travel_km: s.travelKm,
}));

/** Hours and minutes in plain words ("1 h 54 min", "45 min"). */
export const minutesText = (m: number | null) => (m == null ? null : m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`);
