// Routing Planner - JMS draft plan <-> Google Route Optimization (through the DEV relay). Pure code (no Deno, no network): the
// optimoroute Edge Function's Google path and the Node tests use exactly this.
//
// OUT: one Google VEHICLE per usable crew-day (van + crew on one date) and one SHIPMENT per plan stop that may be sent.
//   - The same rules as the OptimoRoute mapping decide what may be sent and who may do it: an active job, approved routing
//     details, coordinates, a fixed time that fits the site's hours, test records only unless real data is switched on, and a
//     crew-day JMS says can do it (crewCannot: two people, equipment, tickets in date, named technician, van height).
//   - Google is told exactly which crew-days may do each stop (allowedVehicleIndices) - no limit on how many different
//     restrictions a run can hold. Locked stops may only go to their own crew-day.
//   - Time on site differs for a pair and for one person: the shorter time is the visit's duration and crew-days that need longer
//     get the difference as extra time for that visit (extraVisitDurationForVisitType).
//   - Only coordinates, minutes, times and opaque labels are sent: no names, addresses, contacts, prices, access details or ids.
// IN: Google's routes become the same PROPOSAL as OptimoRoute's - checked again here (a stop on a crew-day it was not allowed,
//     a locked stop moved, or a visit outside its crew-day's date is refused), with Google's reasons for anything not placed.
//     A proposal from Google never carries a driving path (polyline is always null): Google's road geometry must not be drawn on
//     JMS's OpenStreetMap map. Road paths are not requested from Google either.
import { crewCannot, fromMin, MappingError, MAX_ORDERS_PER_RUN, minutesFor, YARD_LEAD_MINUTES, type CrewRow, type PlanInput, type Proposal } from './optimorouteMapping.ts';

const LONDON = 'Europe/London';
/** Google weighs plans by these: driving time and distance. */
export const GOOGLE_COSTS = { costPerTraveledHour: 30, costPerKilometer: 0.3 } as const;
/**
 * Cost of each hour a vehicle is out (leaving the yard to getting back: driving, waiting AND time on site). With the departure fixed
 * (below) this is what makes waiting and long days cost something - without it Google is indifferent to starting late or to
 * idling at a site until its fixed time opens, so it could put a 09:00 appointment first and leave the yard at 08:35.
 */
export const VEHICLE_COST_PER_HOUR = 20;
/**
 * A vehicle leaves the yard at its day's start (the first-arrival time less the yard lead, or the crew's own start) give or take
 * this many minutes. A flexible departure would let Google simply start later, which costs nothing and hides the idle time.
 */
export const DEPARTURE_SLACK_MINUTES = 5;
/** While real data is off, only buildings named "ZZ E2E ..." (the synthetic route-planner test set) may be sent to Google - not any other ZZ record. */
export const GOOGLE_TEST_RECORD = /^ZZ E2E(?: |$)/;
/**
 * What leaving a visit out costs the plan. A visit is only ever skipped when it cannot be done, so the base must exceed the most
 * that ANY visit can cost to include - bounded here by a whole 14-hour vehicle day: 14 h x (20 + 30) + 600 km x 0.3 = 880.
 * Otherwise Google could drop contracted work just to save some driving. On top of the base, each pound of the job's value adds
 * SKIP_PENALTY_PER_POUND, so when something genuinely cannot fit the cheaper visit is dropped first. Values are rounded to 10
 * (the number tells Google roughly what the job is worth) and capped.
 */
export const SKIP_PENALTY_BASE = 1_000;
export const SKIP_PENALTY_PER_POUND = 10;
export const SKIP_VALUE_CAP = 10_000;
/** A locked visit must stay where it is: dearer than any value-based penalty. */
export const LOCKED_SKIP_PENALTY = 1_000_000;

/** The penalty for leaving a visit out, from its value (price per visit, else planning value). Unknown value: `unknownAs`. */
export function skipPenalty(value: number | null, unknownAs: number): number {
  const v = Math.min(Math.max(value ?? unknownAs, 0), SKIP_VALUE_CAP);
  return SKIP_PENALTY_BASE + SKIP_PENALTY_PER_POUND * (Math.round(v / 10) * 10);
}

const pad = (n: number) => String(n).padStart(2, '0');
const toMin = (hhmm: string) => {
  const [h, m] = hhmm.slice(0, 5).split(':').map(Number);
  return h * 60 + m;
};
const hhmm = (t: string | null) => (t ? t.slice(0, 5) : null);
const addDay = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
};

function londonOffsetMinutes(utcMs: number): number {
  const tz = new Intl.DateTimeFormat('en-GB', { timeZone: LONDON, timeZoneName: 'shortOffset' }).formatToParts(new Date(utcMs)).find((p) => p.type === 'timeZoneName')?.value ?? 'GMT';
  const m = /GMT(?:([+-])(\d{1,2})(?::(\d{2}))?)?/.exec(tz);
  if (!m || !m[1]) return 0;
  return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] ?? 0));
}

/** A UK wall-clock time on a date as RFC 3339 with the right offset (GMT or BST). */
export function londonIso(date: string, time: string): string {
  const [y, mo, d] = date.split('-').map(Number);
  const [h, mi] = time.split(':').map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const off = londonOffsetMinutes(guess - londonOffsetMinutes(guess) * 60_000);
  const a = Math.abs(off);
  return `${date}T${pad(h)}:${pad(mi)}:00${off < 0 ? '-' : '+'}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}

/** An RFC 3339 instant as the UK date and HH:MM. */
export function londonParts(iso: string | undefined): { date: string; hhmm: string } | null {
  const t = iso ? Date.parse(iso) : Number.NaN;
  if (Number.isNaN(t)) return null;
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { timeZone: LONDON, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(t))
      .map((x) => [x.type, x.value]),
  );
  return { date: `${p.year}-${p.month}-${p.day}`, hhmm: `${p.hour}:${p.minute}` };
}

/** Google durations look like "1800s" or "12.5s". */
const seconds = (d: unknown) => (typeof d === 'string' && /^\d+(\.\d+)?s$/.test(d) ? Number.parseFloat(d) : 0);

export interface GoogleBuildOptions {
  from: string;
  to: string;
  allowRealData: boolean;
  maxShipments?: number;
  /**
   * Keep every placed visit on the crew-day (van + date) it is placed on: Google may only order and time it within that crew-day.
   * A visit that is not placed, is placed on a crew that cannot be used or cannot do it, or is placed outside its allowed dates is
   * LEFT OUT with the reason - never silently moved. Off: a visit may go to any eligible crew-day inside its date window. The
   * optimoroute function turns this on unless the manager asked for "weekly" (day changes allowed).
   */
  keepPlacedCrewDay?: boolean;
}

export interface SentShipment {
  stop_id: string;
  minutes_solo: number | null;
  minutes_pair: number | null;
  /** The crew-days JMS allows for it - checked again when the answer comes back. */
  allowed_crew_day_ids: string[];
  locked_crew_day_id?: string;
}

export interface GoogleVehicle {
  label: string;
  crew_day_id: string;
  work_date: string;
  pair: boolean;
}

export interface GoogleBuildResult {
  model: { shipments: Record<string, unknown>[]; vehicles: Record<string, unknown>[]; globalStartTime: string; globalEndTime: string };
  /** By shipment label. */
  sentShipments: Record<string, SentShipment>;
  /** Shipment labels in model order (Google may answer with an index). */
  shipmentLabels: string[];
  /** In model order. */
  vehicles: GoogleVehicle[];
  excluded: { stop_id: string; reason: string }[];
  warnings: string[];
}

export function buildGoogleModel(input: PlanInput, opts: GoogleBuildOptions): GoogleBuildResult {
  const maxShipments = Math.min(opts.maxShipments ?? MAX_ORDERS_PER_RUN, MAX_ORDERS_PER_RUN);
  const { yard_lat, yard_lng } = input.settings;
  if (yard_lat == null || yard_lng == null) throw new MappingError('NO_YARD', 'Set the yard location (latitude and longitude) in Route planning > Setup first.');
  const inRange = (d: string) => d >= opts.from && d <= opts.to;
  const vanById = new Map(input.vans.map((v) => [v.id, v]));
  const crewById = new Map(input.crews.map((c) => [c.id, c]));
  const warnings: string[] = [];
  const valueOf = (jobId: string): number | null => {
    const n = input.jobs.get(jobId)?.price_per_visit ?? input.profiles.get(jobId)?.planning_value ?? null;
    return n != null && Number.isFinite(Number(n)) ? Number(n) : null;
  };
  // A visit with no known value (variable price, no planning value) counts as the dearest in this request: never the first dropped.
  const unknownValue = Math.max(0, ...input.stops.map((s) => valueOf(s.job_id) ?? 0));

  // Crew-days Google may use: in the period, an active van, everyone on it active. (No OptimoRoute driver id is needed.)
  const usable = input.crews
    .filter((c) => inRange(c.work_date) && vanById.get(c.van_id)?.is_active && [c.lead_technician_id, c.second_technician_id].filter(Boolean).every((t) => input.activeTechnicianIds.has(t as string)))
    .sort((a, b) => a.work_date.localeCompare(b.work_date) || (vanById.get(a.van_id)!.name).localeCompare(vanById.get(b.van_id)!.name) || a.id.localeCompare(b.id));
  const vehicles: GoogleVehicle[] = usable.map((c, i) => ({ label: `V${String(i + 1).padStart(3, '0')}`, crew_day_id: c.id, work_date: c.work_date, pair: !!c.second_technician_id }));
  const vehicleIndex = new Map(usable.map((c, i) => [c.id, i]));
  const extras: Record<string, string>[] = usable.map(() => ({}));

  const excluded: GoogleBuildResult['excluded'] = [];
  const exclude = (stop_id: string, reason: string) => excluded.push({ stop_id, reason });
  const shipments: Record<string, unknown>[] = [];
  const sentShipments: Record<string, SentShipment> = {};
  const shipmentLabels: string[] = [];

  for (const stop of input.stops) {
    if (stop.published_visit_id) continue;
    const placed = stop.crew_day_id ? crewById.get(stop.crew_day_id) ?? null : null;
    if (placed ? !inRange(placed.work_date) : stop.window_to < opts.from || stop.window_from > opts.to) continue;
    const job = input.jobs.get(stop.job_id);
    const profile = input.profiles.get(stop.job_id);
    if (!job || job.lifecycle_status !== 'active') { exclude(stop.id, 'The job is no longer active.'); continue; }
    if (!opts.allowRealData && !GOOGLE_TEST_RECORD.test(job.building_name ?? '')) { exclude(stop.id, 'Not a ZZ E2E test record - sending other jobs to Google is not switched on yet.'); continue; }
    if (!profile || profile.status !== 'approved') { exclude(stop.id, 'Its routing details are not approved.'); continue; }
    const site = input.buildingRouting.get(job.building_id);
    if (site?.lat == null || site?.lng == null) { exclude(stop.id, 'The building has no coordinates.'); continue; }
    let from = profile.window_from ? toMin(profile.window_from) : 0;
    let to = profile.window_to ? toMin(profile.window_to) : 24 * 60 - 1;
    if (site.access_from) from = Math.max(from, toMin(site.access_from));
    if (site.access_to) to = Math.min(to, toMin(site.access_to));
    if (from >= to) { exclude(stop.id, 'Its fixed time and the site opening hours do not overlap.'); continue; }
    const timed = !!(profile.window_from || profile.window_to || site.access_from || site.access_to);

    const minutes = (c: CrewRow) => minutesFor(profile, !!c.second_technician_id);
    let able: CrewRow[];
    let locked: CrewRow | null = null;
    if (stop.locked && placed) {
      if (!usable.includes(placed)) { exclude(stop.id, 'It is locked to a crew that cannot be used (an inactive van or someone inactive).'); continue; }
      if (minutes(placed) == null) { exclude(stop.id, 'It has no time on site for that crew size.'); continue; }
      able = [placed];
      locked = placed;
    } else if (opts.keepPlacedCrewDay) {
      // Not "locked" (it may still be dropped if its day cannot hold everything, at its value-based penalty) but pinned to its crew-day.
      if (!placed) { exclude(stop.id, 'It is not placed on a crew-day yet - place it on the Plan tab first, or untick "Keep each visit on its crew and day".'); continue; }
      if (!usable.includes(placed)) { exclude(stop.id, 'It is placed on a crew that cannot be used (an inactive van or someone inactive).'); continue; }
      if (placed.work_date < stop.window_from || placed.work_date > stop.window_to) { exclude(stop.id, 'It is placed on a day outside its allowed dates.'); continue; }
      const why = crewCannot(input, placed, vanById.get(placed.van_id)!, profile, site) ?? (minutes(placed) == null ? 'it has no time on site for that crew size' : null);
      if (why) { exclude(stop.id, `The crew it is placed on cannot do it (${why}).`); continue; }
      able = [placed];
    } else {
      const pool = usable.filter((c) => c.work_date >= stop.window_from && c.work_date <= stop.window_to);
      const reasons = new Set<string>();
      able = pool.filter((c) => {
        const why = crewCannot(input, c, vanById.get(c.van_id)!, profile, site) ?? (minutes(c) == null ? 'it has no time on site for that crew size' : null);
        if (why) reasons.add(why);
        return !why;
      });
      if (able.length === 0) {
        exclude(stop.id, pool.length === 0 ? 'No crew is out on any of its allowed dates.' : `No crew on its dates can do it (${[...reasons].join('; ')}).`);
        continue;
      }
    }

    const n = shipments.length + 1;
    const label = `S${String(n).padStart(3, '0')}`;
    const type = `T${String(n).padStart(3, '0')}`;
    const base = Math.min(...able.map((c) => minutes(c)!));
    let extra = false;
    for (const c of able) {
      const m = minutes(c)!;
      if (m > base) {
        extras[vehicleIndex.get(c.id)!][type] = `${(m - base) * 60}s`;
        extra = true;
      }
    }
    const dates = [...new Set(able.map((c) => c.work_date))].sort();
    shipments.push({
      label,
      deliveries: [{
        arrivalLocation: { latitude: site.lat, longitude: site.lng },
        duration: `${base * 60}s`,
        ...(timed ? { timeWindows: dates.map((d) => ({ startTime: londonIso(d, fromMin(from)), endTime: londonIso(d, fromMin(to)) })) } : {}),
        ...(extra ? { visitTypes: [type] } : {}),
      }],
      allowedVehicleIndices: able.map((c) => vehicleIndex.get(c.id)!).sort((a, b) => a - b),
      penaltyCost: locked ? LOCKED_SKIP_PENALTY : skipPenalty(valueOf(stop.job_id), unknownValue),
    });
    shipmentLabels.push(label);
    sentShipments[label] = {
      stop_id: stop.id,
      minutes_solo: minutesFor(profile, false),
      minutes_pair: minutesFor(profile, true),
      allowed_crew_day_ids: able.map((c) => c.id),
      ...(locked ? { locked_crew_day_id: locked.id } : {}),
    };
  }
  if (shipments.length > maxShipments) {
    throw new MappingError('TOO_MANY_ORDERS', `This would send ${shipments.length} visits; at most ${maxShipments} can be optimised at once. Optimise fewer days.`);
  }

  const yard = { latitude: yard_lat, longitude: yard_lng };
  const modelVehicles = usable.map((c, i) => {
    const start = c.starts_at ? hhmm(c.starts_at)! : fromMin(toMin(input.settings.first_arrival) - YARD_LEAD_MINUTES);
    const end = c.ends_at ? hhmm(c.ends_at)! : hhmm(input.settings.return_by)!;
    // Leaves at its start time (not "any time up to the end of the day") and is back by its end time.
    const leaveBy = fromMin(Math.min(toMin(start) + DEPARTURE_SLACK_MINUTES, toMin(end)));
    return {
      label: vehicles[i].label,
      startLocation: yard,
      endLocation: yard,
      startTimeWindows: [{ startTime: londonIso(c.work_date, start), endTime: londonIso(c.work_date, leaveBy) }],
      endTimeWindows: [{ startTime: londonIso(c.work_date, start), endTime: londonIso(c.work_date, end) }],
      ...GOOGLE_COSTS,
      costPerHour: VEHICLE_COST_PER_HOUR,
      ...(Object.keys(extras[i]).length ? { extraVisitDurationForVisitType: extras[i] } : {}),
    };
  });
  if (usable.length === 0 && input.crews.some((c) => inRange(c.work_date))) warnings.push('No crew-day in these dates can be used (inactive vans or people).');

  return {
    model: { shipments, vehicles: modelVehicles, globalStartTime: londonIso(opts.from, '00:00'), globalEndTime: londonIso(addDay(opts.to), '00:00') },
    sentShipments,
    shipmentLabels,
    vehicles,
    excluded,
    warnings,
  };
}

// ---- the answer ---------------------------------------------------------------------------------------------------------
interface GVisit { shipmentIndex?: number; shipmentLabel?: string; isPickup?: boolean; startTime?: string }
interface GTransition { travelDuration?: string; travelDistanceMeters?: number; waitDuration?: string }
interface GRoute {
  vehicleIndex?: number; vehicleLabel?: string; vehicleStartTime?: string; vehicleEndTime?: string;
  visits?: GVisit[]; transitions?: GTransition[];
  metrics?: { travelDuration?: string; travelDistanceMeters?: number };
}
interface GSkipped { index?: number; label?: string; reasons?: { code?: string }[] }

const SKIP_REASON: Record<string, string> = {
  NO_VEHICLE: 'no crew is available for it',
  VEHICLE_NOT_ALLOWED: 'none of the crews allowed to do it can take it',
  CANNOT_BE_PERFORMED_WITHIN_VEHICLE_TIME_WINDOWS: 'it does not fit within any allowed crew’s working hours',
  CANNOT_BE_PERFORMED_WITHIN_VEHICLE_DURATION_LIMIT: 'it would make an allowed crew’s day too long',
  CANNOT_BE_PERFORMED_WITHIN_VEHICLE_TRAVEL_DURATION_LIMIT: 'the driving would make an allowed crew’s day too long',
  CANNOT_BE_PERFORMED_WITHIN_VEHICLE_DISTANCE_LIMIT: 'it is too far for an allowed crew',
  DEMAND_EXCEEDS_VEHICLE_CAPACITY: 'no allowed crew has capacity for it',
};

export type GoogleProposal = Proposal & { unscheduled_reasons: Record<string, string[]> };

/** Google's answer -> a JMS proposal, re-checked against what JMS allowed. Nothing Google says is taken on trust. */
export function parseGoogleRoutes(
  response: unknown,
  sent: { sentShipments: Record<string, SentShipment>; shipmentLabels: string[]; vehicles: GoogleVehicle[] },
  lockedStopIds: Set<string> = new Set(),
): GoogleProposal {
  const r = (response && typeof response === 'object' ? response : {}) as { routes?: GRoute[]; skippedShipments?: GSkipped[] };
  const byLabel = new Map(sent.vehicles.map((v) => [v.label, v]));
  const placed = new Set<string>();
  const outside: { stop_id: string; scheduled_date: string }[] = [];
  const stops: Proposal['stops'] = [];
  const routes: Proposal['routes'] = [];

  for (const route of r.routes ?? []) {
    const vehicle = (route.vehicleLabel && byLabel.get(route.vehicleLabel)) || (typeof route.vehicleIndex === 'number' ? sent.vehicles[route.vehicleIndex] : undefined);
    const visits = route.visits ?? [];
    if (!vehicle || visits.length === 0) continue;
    const transitions = route.transitions ?? [];
    const ours: { s: SentShipment; visit: GVisit; t: GTransition | undefined; start: string }[] = [];
    let partial = false;
    visits.forEach((visit, i) => {
      const label = visit.shipmentLabel ?? (typeof visit.shipmentIndex === 'number' ? sent.shipmentLabels[visit.shipmentIndex] : undefined);
      const s = label ? sent.sentShipments[label] : undefined;
      if (!s || visit.isPickup) {
        partial = true;
        return;
      }
      const when = londonParts(visit.startTime);
      const bad = !when || when.date !== vehicle.work_date || !s.allowed_crew_day_ids.includes(vehicle.crew_day_id) || (s.locked_crew_day_id && s.locked_crew_day_id !== vehicle.crew_day_id);
      if (bad) {
        outside.push({ stop_id: s.stop_id, scheduled_date: when?.date ?? vehicle.work_date });
        partial = true;
        return;
      }
      ours.push({ s, visit, t: transitions[i], start: when!.hhmm });
    });
    ours.forEach(({ s, t, start }, i) => {
      const minutes = (vehicle.pair ? s.minutes_pair ?? s.minutes_solo : s.minutes_solo ?? s.minutes_pair) ?? 0;
      const wait = Math.round(seconds(t?.waitDuration) / 60);
      placed.add(s.stop_id);
      stops.push({
        stop_id: s.stop_id,
        crew_day_id: vehicle.crew_day_id,
        sequence: i + 1,
        planned_arrival: fromMin(toMin(start) - wait),
        planned_start: start,
        planned_end: fromMin(toMin(start) + minutes),
        travel_minutes: t ? Math.round(seconds(t.travelDuration) / 60) : null,
        travel_km: t && typeof t.travelDistanceMeters === 'number' ? Math.round(t.travelDistanceMeters / 10) / 100 : null,
        scheduled_at: londonIso(vehicle.work_date, start),
        ...(lockedStopIds.has(s.stop_id) ? { locked: true } : {}),
      });
    });
    if (ours.length === 0) continue;
    // Route totals and the driving path describe every visit on the route: they are only kept when every visit was accepted.
    const leave = partial ? null : londonParts(route.vehicleStartTime)?.hhmm ?? null;
    const back = partial ? null : londonParts(route.vehicleEndTime)?.hhmm ?? null;
    const routeMinutes = !partial && route.vehicleStartTime && route.vehicleEndTime ? Math.round((Date.parse(route.vehicleEndTime) - Date.parse(route.vehicleStartTime)) / 60_000) : null;
    routes.push({
      crew_day_id: vehicle.crew_day_id,
      leave_yard: leave,
      back_at_yard: back,
      drive_minutes: partial ? null : Math.round(seconds(route.metrics?.travelDuration) / 60),
      distance_km: !partial && typeof route.metrics?.travelDistanceMeters === 'number' ? Math.round(route.metrics.travelDistanceMeters / 10) / 100 : null,
      route_minutes: routeMinutes,
      polyline: null,
    });
  }

  const reasons: Record<string, string[]> = {};
  for (const k of r.skippedShipments ?? []) {
    const label = k.label ?? (typeof k.index === 'number' ? sent.shipmentLabels[k.index] : undefined);
    const s = label ? sent.sentShipments[label] : undefined;
    if (!s) continue;
    const why = (k.reasons ?? []).map((x) => SKIP_REASON[x.code ?? ''] ?? String(x.code ?? '').toLowerCase().replace(/_/g, ' ')).filter(Boolean);
    if (why.length) reasons[s.stop_id] = [...new Set(why)];
  }
  // Same rule as OptimoRoute: a locked stop that could not be fitted, or one refused above, stays exactly where it is.
  const refused = new Set(outside.map((o) => o.stop_id));
  const unscheduled = Object.values(sent.sentShipments).map((s) => s.stop_id).filter((id) => !placed.has(id) && !lockedStopIds.has(id) && !refused.has(id));
  return { stops, routes, unscheduled, outside_dates: outside, unscheduled_reasons: Object.fromEntries(Object.entries(reasons).filter(([id]) => unscheduled.includes(id))) };
}
