// Routing Planner phase 4 - JMS draft plan <-> OptimoRoute. Pure code (no Deno, no network): the optimoroute Edge Function
// and the Node tests use exactly this.
//
// OUT: one OptimoRoute order per plan stop that may be sent, and per-day driver parameters for each van.
//   - The OptimoRoute "driver" is the VAN (vans.optimoroute_driver_external_id); its crew changes by day (crew_days).
//   - What a crew can do (two people, equipment, tickets held that day, height, "must be done by") is decided HERE from
//     JMS data, never left to OptimoRoute's own skills/features (those are fixed per driver, set up by hand in its web app,
//     and cannot follow a crew that changes daily). Each distinct set of crew-days a stop must avoid becomes one of the four
//     load dimensions: the stop carries load 1 in it and the crew-days to avoid get capacity 0 in it. So the optimiser can
//     only put a stop on a crew-day JMS says can do it.
//   - Locked stops are forced onto their van and day (assignedTo + that date only).
//   - Only approved routing details are sent: coordinates, minutes on site, dates, a time window and a site reference.
//     No names, addresses, contacts, prices, access information or notes.
// IN: OptimoRoute's routes become a PROPOSAL (crew-day + order + estimated times per stop); applying it is the manager's choice.

export const MAX_ORDERS_PER_RUN = 250;
const BIG = 1000;
/** Crews leave the yard this long before the first-arrival time, unless the crew-day has its own hours. */
export const YARD_LEAD_MINUTES = 60;

export interface PlanStopRow {
  id: string; job_id: string; window_from: string; window_to: string; crew_day_id: string | null; sequence: number | null;
  locked: boolean; published_visit_id: string | null;
}
export interface CrewRow { id: string; work_date: string; van_id: string; lead_technician_id: string; second_technician_id: string | null; starts_at: string | null; ends_at: string | null }
export interface VanRow { id: string; name: string; is_active: boolean; height_m: number | null; optimoroute_driver_external_id: string | null; capability_ids: string[] }
export interface CapabilityRow { id: string; code: string; kind: 'equipment' | 'ticket' }
export interface TechCapRow { technician_id: string; capability_id: string; expires_on: string | null }
export interface ProfileRow {
  status: string; min_crew: number | null; duration_1p_min: number | null; duration_2p_min: number | null; window_from: string | null; window_to: string | null;
  preferred_technician_id: string | null; preference_strength: string | null; required_capability_ids: string[];
  /** For variable-priced jobs only (the job has no price). Used by the Google path to weigh a skipped visit. */
  planning_value?: number | null;
}
export interface JobRow { building_id: string; lifecycle_status: string; building_name: string | null; /** Price per visit; used by the Google path only to weigh a skipped visit. */ price_per_visit?: number | null }
export interface BuildingRoutingRow { lat: number | null; lng: number | null; vehicle_height_limit_m: number | null; access_from: string | null; access_to: string | null }

export interface PlanInput {
  settings: { yard_lat: number | null; yard_lng: number | null; first_arrival: string; return_by: string };
  stops: PlanStopRow[];
  crews: CrewRow[];
  vans: VanRow[];
  capabilities: CapabilityRow[];
  techCaps: TechCapRow[];
  activeTechnicianIds: Set<string>;
  profiles: Map<string, ProfileRow>;
  jobs: Map<string, JobRow>;
  buildingRouting: Map<string, BuildingRoutingRow>;
}

export interface BuildOptions {
  from: string;
  to: string;
  mode: 'weekly' | 'daily';
  /** Short unique key for this run, used in every order number so only this run's orders are ever deleted. */
  runKey: string;
  allowRealData: boolean;
  maxOrders?: number;
}

export interface SentOrder {
  stop_id: string;
  duration: number;
  /** The dates JMS allows for it, checked again when the answer comes back (OptimoRoute's own answer is not trusted). */
  allowed_from?: string;
  allowed_to?: string;
  /** For a locked stop: the crew-day it must stay on. */
  locked_crew_day_id?: string;
}
export interface BuildResult {
  orders: Record<string, unknown>[];
  driverUpdates: Record<string, unknown>[];
  sentOrders: Record<string, SentOrder>;
  excluded: { stop_id: string; reason: string }[];
  warnings: string[];
  useDrivers: { driverExternalId: string }[];
  /** 'ext|date' -> crew_day_id for every crew-day offered to OptimoRoute. */
  crewByDriverDate: Record<string, string>;
  planning: ({ dateRange: { from: string; to: string } } | { date: string })[];
  datesWithOrders: string[];
}

export class MappingError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

const toMin = (hhmm: string) => {
  const [h, m] = hhmm.slice(0, 5).split(':').map(Number);
  return h * 60 + m;
};
export const fromMin = (m: number) => {
  const x = ((Math.round(m) % 1440) + 1440) % 1440;
  return `${String(Math.floor(x / 60)).padStart(2, '0')}:${String(x % 60).padStart(2, '0')}`;
};
const hhmm = (t: string | null) => (t ? t.slice(0, 5) : null);

/** Why a crew-day cannot do a stop, or null when it can. The same hard rules as the plan's blocking checks. */
export function crewCannot(input: PlanInput, crew: CrewRow, van: VanRow, profile: ProfileRow, building: BuildingRoutingRow | undefined): string | null {
  const people = [crew.lead_technician_id, crew.second_technician_id].filter((x): x is string => !!x);
  if (profile.min_crew === 2 && !crew.second_technician_id) return 'needs two people';
  const caps = new Map(input.capabilities.map((c) => [c.id, c]));
  for (const id of profile.required_capability_ids) {
    const c = caps.get(id);
    if (!c) continue;
    if (c.kind === 'equipment' && !van.capability_ids.includes(id)) return `the van does not carry ${c.code}`;
    if (c.kind === 'ticket' && !input.techCaps.some((t) => t.capability_id === id && people.includes(t.technician_id) && (t.expires_on == null || t.expires_on >= crew.work_date))) {
      return `nobody on the crew holds ${c.code}`;
    }
  }
  if (profile.preference_strength === 'required' && profile.preferred_technician_id && !people.includes(profile.preferred_technician_id)) {
    return 'it must be done by a named technician';
  }
  if (van.height_m != null && building?.vehicle_height_limit_m != null && van.height_m > building.vehicle_height_limit_m) return 'the van is too tall for the site';
  return null;
}

/** Minutes on site for a crew size: the two-person time for a pair, else the one-person time. Never derived from the other. */
export function minutesFor(profile: ProfileRow, pair: boolean): number | null {
  return pair ? profile.duration_2p_min ?? (profile.min_crew === 2 ? null : profile.duration_1p_min) : profile.duration_1p_min;
}

export function buildOptimisation(input: PlanInput, opts: BuildOptions): BuildResult {
  const maxOrders = Math.min(opts.maxOrders ?? MAX_ORDERS_PER_RUN, MAX_ORDERS_PER_RUN);
  const { yard_lat, yard_lng } = input.settings;
  if (yard_lat == null || yard_lng == null) throw new MappingError('NO_YARD', 'Set the yard location (latitude and longitude) in Route planning > Setup first.');
  const inRange = (d: string) => d >= opts.from && d <= opts.to;
  const vanById = new Map(input.vans.map((v) => [v.id, v]));
  const warnings: string[] = [];
  const crewById = new Map(input.crews.map((c) => [c.id, c]));

  // Crew-days OptimoRoute may use: in the period, active van with a driver id, everyone on it active.
  const usable: CrewRow[] = [];
  for (const c of input.crews.filter((x) => inRange(x.work_date))) {
    const van = vanById.get(c.van_id);
    if (!van?.is_active) continue;
    if (!van.optimoroute_driver_external_id) {
      const w = `${van.name} has no OptimoRoute driver ID, so its crews were not used.`;
      if (!warnings.includes(w)) warnings.push(w);
      continue;
    }
    if (![c.lead_technician_id, c.second_technician_id].filter(Boolean).every((t) => input.activeTechnicianIds.has(t as string))) continue;
    usable.push(c);
  }
  const ext = (c: CrewRow) => vanById.get(c.van_id)!.optimoroute_driver_external_id!;
  const key = (c: CrewRow) => `${ext(c)}|${c.work_date}`;
  const crewByDriverDate = Object.fromEntries(usable.map((c) => [key(c), c.id]));

  const excluded: BuildResult['excluded'] = [];
  const exclude = (stop_id: string, reason: string) => excluded.push({ stop_id, reason });
  type Draft = { stop: PlanStopRow; duration: number; dates: string[]; avoid: string[]; assigned: CrewRow | null; tw: { twFrom: string; twTo: string } | null; site: BuildingRoutingRow; buildingId: string };
  const drafts: Draft[] = [];

  for (const stop of input.stops) {
    if (stop.published_visit_id) continue;
    const placed = stop.crew_day_id ? crewById.get(stop.crew_day_id) ?? null : null;
    // Only stops of this period: placed on a crew in it, or not placed with dates overlapping it.
    if (placed ? !inRange(placed.work_date) : stop.window_to < opts.from || stop.window_from > opts.to) continue;
    const job = input.jobs.get(stop.job_id);
    const profile = input.profiles.get(stop.job_id);
    if (!job || job.lifecycle_status !== 'active') { exclude(stop.id, 'The job is no longer active.'); continue; }
    if (!opts.allowRealData && !/^ZZ/.test(job.building_name ?? '')) { exclude(stop.id, 'Not a test record - sending real jobs to OptimoRoute is not switched on yet.'); continue; }
    if (!profile || profile.status !== 'approved') { exclude(stop.id, 'Its routing details are not approved.'); continue; }
    const site = input.buildingRouting.get(job.building_id);
    if (site?.lat == null || site?.lng == null) { exclude(stop.id, 'The building has no coordinates.'); continue; }
    let from = profile.window_from ? toMin(profile.window_from) : 0;
    let to = profile.window_to ? toMin(profile.window_to) : 24 * 60 - 1;
    if (site.access_from) from = Math.max(from, toMin(site.access_from));
    if (site.access_to) to = Math.min(to, toMin(site.access_to));
    if (from >= to) { exclude(stop.id, 'Its fixed time and the site opening hours do not overlap.'); continue; }
    const tw = profile.window_from || site.access_from ? { twFrom: fromMin(from), twTo: fromMin(to) } : null;

    if (stop.locked && placed) {
      if (!usable.includes(placed)) { exclude(stop.id, 'It is locked to a crew OptimoRoute cannot use (van without a driver ID, or someone inactive).'); continue; }
      const duration = minutesFor(profile, !!placed.second_technician_id);
      if (duration == null) { exclude(stop.id, 'It has no time on site for that crew size.'); continue; }
      drafts.push({ stop, duration, dates: [placed.work_date], avoid: [], assigned: placed, tw, site, buildingId: job.building_id });
      continue;
    }
    if (opts.mode === 'daily' && !placed) { exclude(stop.id, 'Weekly planning is not available on this OptimoRoute account - put it on a day first, then optimise.'); continue; }
    const pool = usable.filter((c) => (opts.mode === 'daily' ? c.work_date === placed!.work_date : c.work_date >= stop.window_from && c.work_date <= stop.window_to));
    const reasons = new Set<string>();
    const able = pool.filter((c) => {
      const why = crewCannot(input, c, vanById.get(c.van_id)!, profile, site);
      if (why) reasons.add(why);
      return !why;
    });
    if (able.length === 0) {
      exclude(stop.id, pool.length === 0 ? 'No crew is out on any of its allowed dates.' : `No crew on its dates can do it (${[...reasons].join('; ')}).`);
      continue;
    }
    const pairsOnly = able.every((c) => !!c.second_technician_id);
    const duration = minutesFor(profile, pairsOnly) ?? minutesFor(profile, !pairsOnly);
    if (duration == null) { exclude(stop.id, 'It has no time on site.'); continue; }
    const dates = [...new Set(able.map((c) => c.work_date))].sort();
    const ableKeys = new Set(able.map(key));
    // Crew-days OptimoRoute could reach for it (same date span) that cannot do it.
    const avoid = usable.filter((c) => c.work_date >= dates[0] && c.work_date <= dates[dates.length - 1] && !ableKeys.has(key(c))).map(key).sort();
    drafts.push({ stop, duration, dates, avoid, assigned: null, tw, site, buildingId: job.building_id });
  }

  // One load dimension per distinct set of crew-days to avoid (at most four).
  const dims = new Map<string, number>();
  const finalDrafts: (Draft & { dim: number | null })[] = [];
  for (const d of drafts) {
    if (d.avoid.length === 0) { finalDrafts.push({ ...d, dim: null }); continue; }
    const k = d.avoid.join(',');
    if (!dims.has(k) && dims.size < 4) dims.set(k, dims.size + 1);
    const dim = dims.get(k);
    if (dim) { finalDrafts.push({ ...d, dim }); continue; }
    exclude(d.stop.id, 'Too many different crew restrictions in one optimisation - optimise fewer days, or place it by hand.');
  }
  if (finalDrafts.length > maxOrders) {
    throw new MappingError('TOO_MANY_ORDERS', `This would send ${finalDrafts.length} visits; at most ${maxOrders} can be optimised at once. Optimise fewer days.`);
  }

  const sentOrders: Record<string, SentOrder> = {};
  const orders = finalDrafts.map((d, i) => {
    const orderNo = `JMS-${opts.runKey}-${String(i + 1).padStart(3, '0')}`;
    sentOrders[orderNo] = {
      stop_id: d.stop.id, duration: d.duration, allowed_from: d.dates[0], allowed_to: d.dates[d.dates.length - 1],
      ...(d.assigned ? { locked_crew_day_id: d.assigned.id } : {}),
    };
    const loads: Record<string, number> = {};
    if (d.dim) loads[`load${d.dim}`] = 1;
    return {
      operation: 'SYNC',
      orderNo,
      type: 'T',
      date: d.dates[0],
      ...(opts.mode === 'weekly' ? { allowedDates: { from: d.dates[0], to: d.dates[d.dates.length - 1] } } : {}),
      duration: d.duration,
      location: { locationNo: `JMS-${d.buildingId}`, locationName: `JMS site ${d.buildingId.slice(0, 8)}`, latitude: d.site.lat, longitude: d.site.lng },
      timeWindows: d.tw ? [d.tw] : [],
      ...(d.assigned ? { assignedTo: { externalId: ext(d.assigned) } } : {}),
      ...loads,
      notificationPreference: 'dont_notify',
    };
  });

  // Driver parameters for every van with a driver id, for every day of the period: enabled only with a usable crew.
  const datesInRange: string[] = [];
  for (let d = opts.from; d <= opts.to; d = addDay(d)) datesInRange.push(d);
  const driverIds = [...new Set(input.vans.filter((v) => v.is_active && v.optimoroute_driver_external_id).map((v) => v.optimoroute_driver_external_id!))].sort();
  const usableByKey = new Map(usable.map((c) => [key(c), c]));
  const driverUpdates: Record<string, unknown>[] = [];
  for (const id of driverIds) {
    for (const date of datesInRange) {
      const c = usableByKey.get(`${id}|${date}`);
      if (!c) { driverUpdates.push({ driver: { externalId: id }, date, enabled: false }); continue; }
      const caps: Record<string, number> = {};
      for (const [k, dim] of dims) caps[`vehicleCapacity${dim}`] = k.split(',').includes(`${id}|${date}`) ? 0 : BIG;
      const start = c.starts_at ? hhmm(c.starts_at)! : fromMin(toMin(input.settings.first_arrival) - YARD_LEAD_MINUTES);
      const end = c.ends_at ? hhmm(c.ends_at)! : hhmm(input.settings.return_by)!;
      const yard = { type: 'custom', latitude: yard_lat, longitude: yard_lng };
      driverUpdates.push({ driver: { externalId: id }, date, enabled: true, workTime: { from: start, to: end }, startLocation: yard, endLocation: yard, ...caps });
    }
  }

  const datesWithOrders = [...new Set(finalDrafts.flatMap((d) => (opts.mode === 'daily' ? [d.dates[0]] : d.dates)))].sort();
  const usedDates = [...new Set(usable.map((c) => c.work_date))].sort();
  const planning: BuildResult['planning'] =
    finalDrafts.length === 0 ? [] : opts.mode === 'weekly' ? [{ dateRange: { from: usedDates[0], to: usedDates[usedDates.length - 1] } }] : datesWithOrders.map((date) => ({ date }));
  return {
    orders, driverUpdates, sentOrders, excluded, warnings, useDrivers: driverIds.map((d) => ({ driverExternalId: d })),
    crewByDriverDate, planning, datesWithOrders,
  };
}

function addDay(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

// ---- the answer ---------------------------------------------------------------------------------------------------------
export interface RouteStopOut { orderNo?: string; scheduledAt?: string; scheduledAtDt?: string; arrivalTimeDt?: string; travelTime?: number; distance?: number; type?: string }
export interface RouteOut { driverExternalId?: string; duration?: number; distance?: number; stops?: RouteStopOut[]; /** Encoded driving path (get_routes includeRoutePolyline). */ routePolyline?: string }

export interface Proposal {
  stops: {
    stop_id: string; crew_day_id: string; sequence: number; planned_arrival: string | null; planned_start: string | null; planned_end: string | null;
    travel_minutes: number | null; travel_km: number | null; locked?: boolean;
    /** OptimoRoute's own date-time for the stop, kept for checking. */
    scheduled_at?: string | null;
  }[];
  routes: {
    crew_day_id: string; leave_yard: string | null; back_at_yard: string | null; drive_minutes: number | null; distance_km: number | null; route_minutes: number | null;
    /** OptimoRoute's encoded driving path for exactly this crew-day's stops, or null when it would not match them. */
    polyline?: string | null;
  }[];
  /** Sent but not placed by OptimoRoute (it gives no reason - the plan's checks explain the likely one). */
  unscheduled: string[];
  /** Placed by OptimoRoute outside the dates JMS allows (or a locked stop moved): refused, never applied. */
  outside_dates?: { stop_id: string; scheduled_date: string }[];
}

/**
 * Turns OptimoRoute's routes into a proposal. Each stop goes to the crew-day of ITS OWN scheduled date (scheduledAtDt),
 * not the date that was asked for - a week-long plan can come back under another day's request. An order seen twice
 * (e.g. the same route returned for several requested dates) is counted once.
 */
export function parseRoutes(
  byDate: { date: string; routes: RouteOut[] }[],
  sentOrders: Record<string, SentOrder>,
  crewByDriverDate: Record<string, string>,
  lockedStopIds: Set<string> = new Set(),
): Proposal {
  const placed = new Set<string>();
  const seen = new Set<string>();
  const outside: { stop_id: string; scheduled_date: string }[] = [];
  const stops: Proposal['stops'] = [];
  const routes: Proposal['routes'] = [];
  for (const { date, routes: rs } of byDate) {
    for (const r of rs) {
      if (!r.driverExternalId) continue;
      // Group this route's stops by their own date.
      const groups = new Map<string, RouteStopOut[]>();
      for (const s of r.stops ?? []) {
        if (!s.orderNo || !sentOrders[s.orderNo] || s.type || seen.has(s.orderNo)) continue;
        seen.add(s.orderNo);
        const d = (s.scheduledAtDt ?? s.arrivalTimeDt ?? '').slice(0, 10) || date;
        groups.set(d, [...(groups.get(d) ?? []), s]);
      }
      for (const [d, group] of groups) {
        let ours = group;
        const crewDayId = crewByDriverDate[`${r.driverExternalId}|${d}`];
        if (!crewDayId) continue;
        // JMS checks OptimoRoute's answer: outside the allowed dates, or a locked stop moved, is refused.
        const bad = ours.filter((s) => {
          const o = sentOrders[s.orderNo!];
          return (o.allowed_from && d < o.allowed_from) || (o.allowed_to && d > o.allowed_to) || (o.locked_crew_day_id && o.locked_crew_day_id !== crewDayId);
        });
        for (const s of bad) outside.push({ stop_id: sentOrders[s.orderNo!].stop_id, scheduled_date: d });
        ours = ours.filter((s) => !bad.includes(s));
        // OptimoRoute's route totals include the refused stops, so they would mislead: none are given for this crew-day.
        const partial = bad.length > 0;
        if (ours.length === 0) continue;
        let work = 0;
        let wait = 0;
        ours.forEach((s, i) => {
          const sent = sentOrders[s.orderNo!];
          const start = s.scheduledAt ?? s.scheduledAtDt?.slice(11, 16) ?? null;
          const arrival = s.arrivalTimeDt?.slice(11, 16) ?? start;
          if (start && arrival) wait += Math.max(0, toMin(start) - toMin(arrival));
          work += sent.duration;
          placed.add(sent.stop_id);
          stops.push({
            stop_id: sent.stop_id, crew_day_id: crewDayId, sequence: i + 1,
            planned_arrival: arrival, planned_start: start, planned_end: start ? fromMin(toMin(start) + sent.duration) : null,
            travel_minutes: typeof s.travelTime === 'number' ? Math.round(s.travelTime / 60) : null,
            travel_km: typeof s.distance === 'number' ? Math.round(s.distance / 10) / 100 : null,
            scheduled_at: s.scheduledAtDt ?? null,
            ...(lockedStopIds.has(sent.stop_id) ? { locked: true } : {}),
          });
        });
        const first = ours[0];
        const firstArrival = first.arrivalTimeDt?.slice(11, 16) ?? first.scheduledAt ?? null;
        const leave = !partial && firstArrival && typeof first.travelTime === 'number' ? fromMin(toMin(firstArrival) - Math.round(first.travelTime / 60)) : null;
        // Route totals are per route; when one route holds several days, they are not split - leave/back stay per day.
        // The driving path is only kept when it is exactly this crew-day's visits: not when JMS refused some stops, when the
        // route covers several days, or when it also visits orders that are not this run's (the line would show detours).
        const foreign = (r.stops ?? []).some((s) => !s.type && s.orderNo && !sentOrders[s.orderNo]);
        const polyline = !partial && groups.size === 1 && !foreign && typeof r.routePolyline === 'string' && r.routePolyline.trim() ? r.routePolyline : null;
        const routeMinutes = !partial && groups.size === 1 && typeof r.duration === 'number' ? Math.round(r.duration) : null;
        routes.push({
          crew_day_id: crewDayId,
          leave_yard: leave,
          back_at_yard: leave && routeMinutes != null ? fromMin(toMin(leave) + routeMinutes) : null,
          drive_minutes: routeMinutes != null ? Math.max(0, routeMinutes - work - wait) : null,
          distance_km: !partial && groups.size === 1 && typeof r.distance === 'number' ? Math.round(r.distance * 100) / 100 : null,
          route_minutes: routeMinutes,
          polyline,
        });
      }
    }
  }
  // A locked stop OptimoRoute could not fit stays where the manager put it; only unlocked ones are taken off their crew.
  // Stops put outside their dates are left exactly where they are (neither placed nor taken off their crew).
  const refused = new Set(outside.map((o) => o.stop_id));
  const unscheduled = Object.values(sentOrders).map((o) => o.stop_id).filter((id) => !placed.has(id) && !lockedStopIds.has(id) && !refused.has(id));
  return { stops, routes, unscheduled, outside_dates: outside };
}
