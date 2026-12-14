// JMS draft plan <-> Google Route Optimization model (supabase/functions/_shared/googleRouteMapping.ts). Pure code.
// Proved: the same safeguards as the OptimoRoute mapping (active job, approved details, coordinates, site hours, test records only,
// crew eligibility, locked stops, the 250 cap); UK times with the right offset; pair / one-person durations; nothing identifying is
// sent; Google's answer is checked again (wrong crew, moved locked stop, wrong date refused) and its skip reasons are kept.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildGoogleModel, GOOGLE_COSTS, londonIso, londonParts, LOCKED_SKIP_PENALTY, parseGoogleRoutes, skipPenalty, SKIP_PENALTY_BASE, SKIP_VALUE_CAP, VEHICLE_COST_PER_HOUR,
  type GoogleBuildResult,
} from '../supabase/functions/_shared/googleRouteMapping';
import { validateRoutePlan, type PlanContext } from '../src/lib/routePlanValidation';
import type { Technician } from '../src/domain/types';
import type { PlanInput, ProfileRow } from '../supabase/functions/_shared/optimorouteMapping';

const profile = (over: Partial<ProfileRow> = {}): ProfileRow => ({
  status: 'approved', min_crew: 1, duration_1p_min: 60, duration_2p_min: 40, window_from: null, window_to: null, preferred_technician_id: null, preference_strength: null, required_capability_ids: [], ...over,
});

function input(over: Partial<PlanInput> = {}): PlanInput {
  return {
    settings: { yard_lat: 51.6321, yard_lng: 0.290187, first_arrival: '07:00:00', return_by: '16:00:00' },
    stops: [
      { id: 's1', job_id: 'j1', window_from: '2031-03-17', window_to: '2031-03-18', crew_day_id: null, sequence: null, locked: false, published_visit_id: null },
      { id: 's2', job_id: 'j2', window_from: '2031-03-18', window_to: '2031-03-18', crew_day_id: 'cB18', sequence: 1, locked: true, published_visit_id: null },
    ],
    crews: [
      { id: 'cA17', work_date: '2031-03-17', van_id: 'vA', lead_technician_id: 't1', second_technician_id: 't2', starts_at: null, ends_at: null },
      { id: 'cA18', work_date: '2031-03-18', van_id: 'vA', lead_technician_id: 't1', second_technician_id: null, starts_at: null, ends_at: null },
      { id: 'cB18', work_date: '2031-03-18', van_id: 'vB', lead_technician_id: 't3', second_technician_id: null, starts_at: '08:00:00', ends_at: '15:00:00' },
    ],
    vans: [
      { id: 'vA', name: 'ZZ Van A', is_active: true, height_m: 2.1, optimoroute_driver_external_id: null, capability_ids: ['wfp'] },
      { id: 'vB', name: 'ZZ Van B', is_active: true, height_m: 2.8, optimoroute_driver_external_id: null, capability_ids: [] },
    ],
    capabilities: [{ id: 'wfp', code: 'WFP', kind: 'equipment' }, { id: 'ipaf', code: 'IPAF', kind: 'ticket' }],
    techCaps: [{ technician_id: 't3', capability_id: 'ipaf', expires_on: '2031-03-17' }],
    activeTechnicianIds: new Set(['t1', 't2', 't3']),
    profiles: new Map([['j1', profile()], ['j2', profile({ duration_1p_min: 30, duration_2p_min: 20 })]]),
    jobs: new Map([['j1', { building_id: 'b1', lifecycle_status: 'active', building_name: 'ZZ E2E House One, 1 Secret Street' }], ['j2', { building_id: 'b2', lifecycle_status: 'active', building_name: 'ZZ E2E House Two' }]]),
    buildingRouting: new Map([['b1', { lat: 51.5, lng: -0.1, vehicle_height_limit_m: null, access_from: null, access_to: null }], ['b2', { lat: 51.6, lng: -0.2, vehicle_height_limit_m: null, access_from: null, access_to: null }]]),
    ...over,
  };
}
const OPTS = { from: '2031-03-17', to: '2031-03-18', allowRealData: false };
const ship = (b: GoogleBuildResult, stopId: string) => {
  const label = Object.keys(b.sentShipments).find((k) => b.sentShipments[k].stop_id === stopId)!;
  return { label, model: b.model.shipments[b.shipmentLabels.indexOf(label)] as any, sent: b.sentShipments[label] };
};
const crewOf = (b: GoogleBuildResult, i: number) => b.vehicles[i].crew_day_id;

test('UK time: GMT in winter, BST in summer; Google instants read back as UK date and time', () => {
  assert.equal(londonIso('2031-01-15', '07:00'), '2031-01-15T07:00:00+00:00');
  assert.equal(londonIso('2031-07-15', '07:00'), '2031-07-15T07:00:00+01:00');
  assert.deepEqual(londonParts('2031-07-15T06:00:00Z'), { date: '2031-07-15', hhmm: '07:00' });
  assert.deepEqual(londonParts('2031-01-15T23:30:00Z'), { date: '2031-01-15', hhmm: '23:30' });
  assert.equal(londonParts('nonsense'), null);
});

test('VEHICLES: one per usable crew-day (no OptimoRoute driver id needed), yard start and end, the crew’s hours as UK times', () => {
  const b = buildGoogleModel(input(), OPTS);
  assert.deepEqual(b.vehicles.map((v) => [v.label, v.crew_day_id, v.pair]), [['V001', 'cA17', true], ['V002', 'cA18', false], ['V003', 'cB18', false]]);
  const v1 = b.model.vehicles[0] as any;
  assert.deepEqual(v1.startLocation, { latitude: 51.6321, longitude: 0.290187 });
  assert.deepEqual(v1.endLocation, v1.startLocation);
  assert.deepEqual(v1.startTimeWindows, [{ startTime: '2031-03-17T06:00:00+00:00', endTime: '2031-03-17T06:05:00+00:00' }], 'leaves at first arrival 07:00 minus 60 min, give or take 5 min - not any time in the day');
  assert.deepEqual(v1.endTimeWindows, [{ startTime: '2031-03-17T06:00:00+00:00', endTime: '2031-03-17T16:00:00+00:00' }], 'back by the return time');
  assert.equal(v1.costPerHour, VEHICLE_COST_PER_HOUR, 'every hour out costs something, so waiting and long days are not free');
  assert.deepEqual((b.model.vehicles[2] as any).startTimeWindows, [{ startTime: '2031-03-18T08:00:00+00:00', endTime: '2031-03-18T08:05:00+00:00' }], 'own start');
  assert.deepEqual((b.model.vehicles[2] as any).endTimeWindows, [{ startTime: '2031-03-18T08:00:00+00:00', endTime: '2031-03-18T15:00:00+00:00' }], 'own hours');
  assert.deepEqual([b.model.globalStartTime, b.model.globalEndTime], ['2031-03-17T00:00:00+00:00', '2031-03-19T00:00:00+00:00']);
  const inactive = input({ activeTechnicianIds: new Set(['t1', 't3']) });
  assert.ok(!buildGoogleModel(inactive, OPTS).vehicles.some((v) => v.crew_day_id === 'cA17'), 'a crew with someone inactive is not used');
});

test('SHIPMENTS: only coordinates, minutes and labels - no names, addresses or ids; a locked stop may only go to its own crew-day', () => {
  const b = buildGoogleModel(input(), OPTS);
  const text = JSON.stringify(b.model);
  assert.doesNotMatch(text, /Secret Street|ZZ E2E House|"s1"|"s2"|"j1"|"b1"|cA17|cB18/);
  const s1 = ship(b, 's1');
  assert.deepEqual(s1.model.allowedVehicleIndices, [0, 1, 2]);
  assert.deepEqual(s1.model.deliveries[0].arrivalLocation, { latitude: 51.5, longitude: -0.1 });
  assert.equal(s1.model.penaltyCost, SKIP_PENALTY_BASE);
  const s2 = ship(b, 's2');
  assert.deepEqual(s2.model.allowedVehicleIndices, [2]);
  assert.equal(s2.sent.locked_crew_day_id, 'cB18');
  assert.equal(s2.model.penaltyCost, 1_000_000);
});

test('DURATIONS: the shorter crew time is the visit; crew-days needing longer get the difference as extra time for that visit only', () => {
  const b = buildGoogleModel(input(), OPTS);
  const s1 = ship(b, 's1');
  assert.equal(s1.model.deliveries[0].duration, '2400s', 'the pair time (40 min)');
  assert.deepEqual(s1.model.deliveries[0].visitTypes, ['T001']);
  assert.equal((b.model.vehicles[1] as any).extraVisitDurationForVisitType.T001, '1200s', 'one person: +20 min');
  assert.equal((b.model.vehicles[0] as any).extraVisitDurationForVisitType, undefined, 'the pair needs nothing extra');
  assert.deepEqual([s1.sent.minutes_solo, s1.sent.minutes_pair], [60, 40]);
});

test('ELIGIBILITY: two-person jobs, equipment, tickets in date, named technician and van height decide who may do a stop - with no limit on how many restriction sets', () => {
  const only = (p: Partial<ProfileRow>, site: Record<string, unknown> = {}) => {
    const i = input({ profiles: new Map([['j1', profile(p)], ['j2', profile()]]) });
    if (Object.keys(site).length) i.buildingRouting.set('b1', { ...i.buildingRouting.get('b1')!, ...site } as never);
    const b = buildGoogleModel(i, OPTS);
    const s = ship(b, 's1');
    return s.model ? s.model.allowedVehicleIndices.map((x: number) => crewOf(b, x)) : b.excluded.find((e) => e.stop_id === 's1')!.reason;
  };
  assert.deepEqual(only({ min_crew: 2 }), ['cA17']);
  assert.deepEqual(only({ required_capability_ids: ['wfp'] }), ['cA17', 'cA18']);
  // Only t3 holds IPAF, and it expires on the 17th - t3 works on the 18th: nobody may do it.
  assert.match(String(only({ required_capability_ids: ['ipaf'] })), /nobody on the crew holds IPAF/);
  assert.deepEqual(only({ preferred_technician_id: 't3', preference_strength: 'required' }), ['cB18']);
  assert.deepEqual(only({}, { vehicle_height_limit_m: 2.5 }), ['cA17', 'cA18'], 'van B is too tall');
  // Many different restriction sets in one run (OptimoRoute's load trick allowed four).
  const stops = Array.from({ length: 8 }, (_, i) => ({ id: `x${i}`, job_id: `jx${i}`, window_from: '2031-03-17', window_to: '2031-03-18', crew_day_id: null, sequence: null, locked: false, published_visit_id: null }));
  const profs = new Map(stops.map((s, i) => [s.job_id, profile(i % 2 ? { min_crew: 2 } : { preferred_technician_id: i % 4 ? 't3' : 't1', preference_strength: 'required' })]));
  const jobs = new Map(stops.map((s) => [s.job_id, { building_id: 'b1', lifecycle_status: 'active', building_name: 'ZZ E2E Many' }]));
  const many = buildGoogleModel(input({ stops, profiles: profs, jobs }), OPTS);
  assert.equal(many.model.shipments.length, 8);
  assert.equal(many.excluded.length, 0);
});

test('EXCLUSIONS: inactive job, real record (test data only), unapproved details, no coordinates, time and opening hours apart, no able crew - with reasons; NO_YARD; the 250 cap', () => {
  const i = input();
  i.jobs.set('j1', { ...i.jobs.get('j1')!, building_name: 'Real Customer Ltd' });
  let b = buildGoogleModel(i, OPTS);
  assert.match(b.excluded.find((e) => e.stop_id === 's1')!.reason, /Not a ZZ E2E test record/);
  assert.equal(buildGoogleModel(i, { ...OPTS, allowRealData: true }).excluded.length, 0);
  const j = input({ profiles: new Map([['j1', profile({ status: 'draft' })], ['j2', profile({ window_from: '18:00:00', window_to: '19:00:00' })]]) });
  j.buildingRouting.set('b2', { ...j.buildingRouting.get('b2')!, access_to: '17:00:00' });
  b = buildGoogleModel(j, OPTS);
  assert.deepEqual(b.excluded.map((e) => e.reason), ['Its routing details are not approved.', 'Its fixed time and the site opening hours do not overlap.']);
  assert.throws(() => buildGoogleModel(input({ settings: { ...input().settings, yard_lat: null } }), OPTS), /yard/);
  const lots = Array.from({ length: 251 }, (_, n) => ({ id: `y${n}`, job_id: 'j1', window_from: '2031-03-17', window_to: '2031-03-18', crew_day_id: null, sequence: null, locked: false, published_visit_id: null }));
  assert.throws(() => buildGoogleModel(input({ stops: lots }), OPTS), /at most 250/);
  assert.throws(() => buildGoogleModel(input({ stops: lots.slice(0, 20) }), { ...OPTS, maxShipments: 10 }), /at most 10/);
});

test('TIME WINDOWS: a fixed time (narrowed by site hours) becomes one window on each allowed day, in UK time', () => {
  const i = input({ profiles: new Map([['j1', profile({ window_from: '09:00:00', window_to: '12:00:00' })], ['j2', profile()]]) });
  i.buildingRouting.set('b1', { ...i.buildingRouting.get('b1')!, access_from: '10:00:00' });
  const s1 = ship(buildGoogleModel(i, OPTS), 's1');
  assert.deepEqual(s1.model.deliveries[0].timeWindows, [
    { startTime: '2031-03-17T10:00:00+00:00', endTime: '2031-03-17T12:00:00+00:00' },
    { startTime: '2031-03-18T10:00:00+00:00', endTime: '2031-03-18T12:00:00+00:00' },
  ]);
  assert.equal(ship(buildGoogleModel(input(), OPTS), 's1').model.deliveries[0].timeWindows, undefined, 'no fixed time: the crew hours bound it');
});

// ---- the answer ---------------------------------------------------------------------------------------------------------------
const answer = (b: GoogleBuildResult, over: Record<string, unknown> = {}) => ({
  routes: [
    {
      vehicleIndex: 0, vehicleLabel: 'V001', vehicleStartTime: '2031-03-17T06:30:00Z', vehicleEndTime: '2031-03-17T08:45:00Z',
      visits: [{ shipmentLabel: ship(b, 's1').label, startTime: '2031-03-17T07:10:00Z' }],
      transitions: [{ travelDuration: '1800s', travelDistanceMeters: 21_500, waitDuration: '600s' }, { travelDuration: '1500s', travelDistanceMeters: 20_000 }],
      metrics: { travelDuration: '3300s', travelDistanceMeters: 41_500 },
      routePolyline: { points: '_p~iF~ps|U_ulLnnqC' },
    },
    {
      vehicleIndex: 2, vehicleLabel: 'V003', vehicleStartTime: '2031-03-18T08:00:00Z', vehicleEndTime: '2031-03-18T09:30:00Z',
      visits: [{ shipmentIndex: b.shipmentLabels.indexOf(ship(b, 's2').label), startTime: '2031-03-18T08:30:00Z' }],
      transitions: [{ travelDuration: '1800s', travelDistanceMeters: 15_000 }],
      metrics: { travelDuration: '3000s', travelDistanceMeters: 30_000 },
    },
  ],
  ...over,
});

test('ANSWER -> PROPOSAL: crew-day, order, UK arrival / start / end, travel and route totals - never a driving path', () => {
  const b = buildGoogleModel(input(), OPTS);
  const p = parseGoogleRoutes(answer(b), b, new Set(['s2']));
  assert.deepEqual(p.stops.map((s) => [s.stop_id, s.crew_day_id, s.sequence, s.planned_arrival, s.planned_start, s.planned_end, s.travel_minutes, s.travel_km]), [
    ['s1', 'cA17', 1, '07:00', '07:10', '07:50', 30, 21.5],
    ['s2', 'cB18', 1, '08:30', '08:30', '09:00', 30, 15],
  ]);
  assert.equal(p.stops[1].locked, true);
  // Even if Google sent a road path, a Google proposal never carries one (it must not be drawn on the OpenStreetMap map).
  assert.deepEqual(p.routes[0], { crew_day_id: 'cA17', leave_yard: '06:30', back_at_yard: '08:45', drive_minutes: 55, distance_km: 41.5, route_minutes: 135, polyline: null });
  assert.deepEqual([p.unscheduled, p.outside_dates], [[], []]);
});

test('ANSWER CHECKED: a stop on a crew-day JMS did not allow, a locked stop moved, or a visit on another date is refused - and that route’s totals and path dropped', () => {
  const i = input({ profiles: new Map([['j1', profile({ min_crew: 2 })], ['j2', profile()]]) });
  const b = buildGoogleModel(i, OPTS);
  const tampered = answer(b);
  (tampered.routes[0] as any).vehicleLabel = 'V002'; // the one-person crew-day: not allowed for a two-person job
  (tampered.routes[0] as any).vehicleIndex = 1;
  (tampered.routes[0] as any).visits[0].startTime = '2031-03-18T07:10:00Z';
  (tampered.routes[1] as any).vehicleLabel = 'V002'; // the locked stop on another crew-day
  (tampered.routes[1] as any).vehicleIndex = 1;
  const p = parseGoogleRoutes(tampered, b, new Set(['s2']));
  assert.deepEqual(p.stops, []);
  assert.deepEqual(p.outside_dates!.map((o) => o.stop_id).sort(), ['s1', 's2']);
  assert.deepEqual(p.unscheduled, [], 'refused stops are left exactly where they are');
  const wrongDate = answer(buildGoogleModel(input(), OPTS));
  (wrongDate.routes[0] as any).visits[0].startTime = '2031-03-18T07:10:00Z';
  assert.equal(parseGoogleRoutes(wrongDate, buildGoogleModel(input(), OPTS)).outside_dates!.length, 1);
});

test('SKIPPED: unplaced stops come back with Google’s reason in plain words; a locked stop that could not fit stays put', () => {
  const b = buildGoogleModel(input(), OPTS);
  const p = parseGoogleRoutes({
    routes: [],
    skippedShipments: [
      { label: ship(b, 's1').label, reasons: [{ code: 'CANNOT_BE_PERFORMED_WITHIN_VEHICLE_TIME_WINDOWS' }, { code: 'SOMETHING_NEW' }] },
      { index: b.shipmentLabels.indexOf(ship(b, 's2').label), reasons: [{ code: 'VEHICLE_NOT_ALLOWED' }] },
    ],
  }, b, new Set(['s2']));
  assert.deepEqual(p.unscheduled, ['s1']);
  assert.deepEqual(p.unscheduled_reasons, { s1: ['it does not fit within any allowed crew’s working hours', 'something new'] });
  assert.deepEqual(parseGoogleRoutes(null, b).stops, [], 'an empty answer places nothing');
});

test('TEST-DATA GUARD: only buildings named "ZZ E2E ..." are sent while real data is off - other ZZ records and look-alikes are not', () => {
  const sent = (name: string | null) => {
    const i = input();
    i.jobs.set('j1', { ...i.jobs.get('j1')!, building_name: name });
    return !buildGoogleModel(i, OPTS).excluded.some((e) => e.stop_id === 's1');
  };
  assert.equal(sent('ZZ E2E Kings Road House'), true);
  assert.equal(sent('ZZ E2E'), true);
  for (const other of ['ZZ9 Recurrence House', 'ZZ8 Building', 'ZZ House One', 'ZZ Test', 'ZZ E2EX House', 'zz e2e House', ' ZZ E2E House', 'Real ZZ E2E House', '', null]) {
    assert.equal(sent(other), false, `${other} must not be sent`);
  }
  // Switching real data on is the only way past it.
  const i = input();
  i.jobs.set('j1', { ...i.jobs.get('j1')!, building_name: 'ZZ9 Recurrence House' });
  assert.equal(buildGoogleModel(i, { ...OPTS, allowRealData: true }).excluded.some((e) => e.stop_id === 's1'), false);
});

// ---- how the plan is weighed: early start, waiting, and what a skipped visit costs ------------------------------------------------
// A small exact solver that scores a generated model the way Google's cost works (hourly cost over the whole time out, driving
// time and distance, skipped-visit penalties; fixed departure window, visit windows, return window; waiting allowed). It stands in
// for Google here: it shows which plan the numbers we send make cheapest, not what Google's heuristic will return.
type Pt = { latitude: number; longitude: number };
const km = (a: Pt, b: Pt) => {
  const r = (x: number) => (x * Math.PI) / 180;
  const h = Math.sin(r(b.latitude - a.latitude) / 2) ** 2 + Math.cos(r(a.latitude)) * Math.cos(r(b.latitude)) * Math.sin(r(b.longitude - a.longitude) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h)) * 1.35; // a road is longer than the crow flies
};
const driveMin = (a: Pt, b: Pt) => (km(a, b) / 40) * 60; // 40 km/h on average
const mins = (iso: string) => Date.parse(iso) / 60_000;
const secs = (d: string) => Number.parseFloat(d) / 60;
const perms = <T,>(a: T[]): T[][] => (a.length < 2 ? [a] : a.flatMap((x, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map((r) => [x, ...r])));

interface Plan { cost: number; order: string[]; arrivals: Record<string, number>; leave: number; skipped: string[] }
/** The cheapest way for one vehicle to do some subset of the visits it may do (all of them, or exactly `only`). */
function cheapest(model: any, v: number, only?: string[], fixedOrder = false): Plan | null {
  const veh = model.vehicles[v];
  const mine = (model.shipments as any[]).filter((s) => s.allowedVehicleIndices.includes(v));
  const win = veh.startTimeWindows[0];
  const leaves: number[] = [];
  for (let t = mins(win.startTime); t <= mins(win.endTime); t += 5) leaves.push(t);
  let best: Plan | null = null;
  for (let mask = 0; mask < 1 << mine.length; mask++) {
    const chosen = mine.filter((_, i) => mask & (1 << i));
    if (only && JSON.stringify(chosen.map((s) => s.label).sort()) !== JSON.stringify([...only].sort())) continue;
    const left = mine.filter((_, i) => !(mask & (1 << i)));
    const skippedPenalty = left.reduce((a, s) => a + s.penaltyCost, 0);
    for (const order of fixedOrder ? [chosen] : perms(chosen)) {
      for (const leave of leaves) {
        let t = leave;
        let at: Pt = veh.startLocation;
        let travel = 0;
        let dist = 0;
        let ok = true;
        const arrivals: Record<string, number> = {};
        for (const s of order) {
          const d = s.deliveries[0];
          const dm = driveMin(at, d.arrivalLocation);
          travel += dm;
          dist += km(at, d.arrivalLocation);
          t += dm;
          if (d.timeWindows) {
            const w = d.timeWindows.find((x: any) => t <= mins(x.endTime));
            if (!w) { ok = false; break; }
            t = Math.max(t, mins(w.startTime));
          }
          arrivals[s.label] = t;
          t += secs(d.duration);
          at = d.arrivalLocation;
        }
        if (!ok) continue;
        const home = driveMin(at, veh.endLocation);
        travel += home;
        dist += km(at, veh.endLocation);
        t += home;
        if (!veh.endTimeWindows.some((w: any) => t >= mins(w.startTime) && t <= mins(w.endTime))) continue;
        const cost = (travel / 60) * veh.costPerTraveledHour + dist * veh.costPerKilometer + ((t - leave) / 60) * (veh.costPerHour ?? 0) + skippedPenalty;
        if (!best || cost < best.cost - 1e-9) best = { cost, order: order.map((s) => s.label), arrivals, leave, skipped: left.map((s) => s.label) };
      }
    }
  }
  return best;
}
/** The cheapest plan that visits exactly these shipments in exactly this order. */
function costOf(model: any, order: string[]): Plan {
  const only = { ...model, shipments: order.map((l) => model.shipments.find((s: any) => s.label === l)) };
  return cheapest(only, 0, order, true)!;
}
const clock = (minutes: number) => new Date(minutes * 60_000).toISOString().slice(11, 16);

const KINGS = { lat: 51.618355, lng: 0.307842 }; // 2.4 km from the yard
const EASTGATE = { lat: 51.569416, lng: 0.460901 };
const DUKE = { lat: 51.736812, lng: 0.465435 }; // Chelmsford, the far one
type Visit = { id: string; at: { lat: number; lng: number }; minutes: number; from?: string; to?: string; price?: number | null };
const day = (visits: Visit[], crew: Record<string, unknown> = {}) => {
  const i = input({
    stops: visits.map((v) => ({ id: `s-${v.id}`, job_id: `j-${v.id}`, window_from: '2031-03-17', window_to: '2031-03-17', crew_day_id: null, sequence: null, locked: false, published_visit_id: null })),
    crews: [{ id: 'cX', work_date: '2031-03-17', van_id: 'vA', lead_technician_id: 't1', second_technician_id: null, starts_at: null, ends_at: null, ...crew }],
    profiles: new Map(visits.map((v) => [`j-${v.id}`, profile({ duration_1p_min: v.minutes, duration_2p_min: null, window_from: v.from ?? null, window_to: v.to ?? null })])),
    jobs: new Map(visits.map((v) => [`j-${v.id}`, { building_id: `b-${v.id}`, lifecycle_status: 'active', building_name: `ZZ E2E ${v.id}`, price_per_visit: v.price === undefined ? 100 : v.price }])),
    buildingRouting: new Map(visits.map((v) => [`b-${v.id}`, { lat: v.at.lat, lng: v.at.lng, vehicle_height_limit_m: null, access_from: null, access_to: null }])),
  });
  return buildGoogleModel(i, { from: '2031-03-17', to: '2031-03-17', allowRealData: false });
};
const labelOf = (b: GoogleBuildResult, id: string) => Object.keys(b.sentShipments).find((k) => b.sentShipments[k].stop_id === `s-${id}`)!;
/** The model as it was before this change: flexible departure all day, no cost for time out. */
const oldStyle = (model: any) => ({
  ...model,
  vehicles: model.vehicles.map((v: any) => {
    const { costPerHour: _gone, ...rest } = v;
    return { ...rest, startTimeWindows: v.endTimeWindows };
  }),
});
const EARLY: Visit[] = [
  { id: 'kings', at: KINGS, minutes: 60 },
  { id: 'eastgate', at: EASTGATE, minutes: 30 },
  { id: 'duke', at: DUKE, minutes: 90, from: '09:00:00', to: '12:00:00' },
];

test('EARLY START POSSIBLE: with a 09:00 appointment on the day, the cheapest plan does the free visits first and the appointment later; the old model could not tell the two apart', () => {
  const b = day(EARLY);
  const [kings, eastgate, duke] = ['kings', 'eastgate', 'duke'].map((id) => labelOf(b, id));
  const now = cheapest(b.model, 0)!;
  assert.deepEqual(now.skipped, []);
  assert.equal(now.order[now.order.length - 1], duke, 'the 09:00 appointment is not first');
  assert.ok(now.arrivals[now.order[0]] <= mins('2031-03-17T07:00:00+00:00'), `first site at ${clock(now.arrivals[now.order[0]])}`);
  assert.ok(now.arrivals[duke] >= mins('2031-03-17T09:00:00+00:00') && now.arrivals[duke] <= mins('2031-03-17T12:00:00+00:00'), 'the appointment is still kept');
  // The same visits with the appointment first (what the first Google run did) now cost clearly more: waiting at the site until
  // 09:00 is paid for...
  const appointmentFirst = costOf(b.model, [duke, eastgate, kings]);
  const early = costOf(b.model, [kings, eastgate, duke]);
  assert.equal(appointmentFirst.order[0], duke);
  assert.ok(appointmentFirst.cost - early.cost > 30, `appointment-first costs £${(appointmentFirst.cost - early.cost).toFixed(0)} more`);
  // ...whereas before this change the two directions cost exactly the same, so nothing preferred the early start.
  const old = oldStyle(b.model);
  assert.ok(Math.abs(costOf(old, [duke, eastgate, kings]).cost - costOf(old, [kings, eastgate, duke]).cost) < 1e-6, 'old model: a tie');
});

test('EARLY START IMPOSSIBLE: when every visit has a fixed appointment, the first site is later than 07:00, nothing is skipped and the windows are kept', () => {
  const b = day([
    { id: 'kings', at: KINGS, minutes: 60, from: '10:00:00', to: '13:00:00' },
    { id: 'eastgate', at: EASTGATE, minutes: 30, from: '09:30:00', to: '12:30:00' },
    { id: 'duke', at: DUKE, minutes: 90, from: '09:00:00', to: '12:00:00' },
  ]);
  const plan = cheapest(b.model, 0)!;
  assert.deepEqual(plan.skipped, []);
  assert.ok(plan.arrivals[plan.order[0]] >= mins('2031-03-17T09:00:00+00:00'), `first site at ${clock(plan.arrivals[plan.order[0]])}`);
  for (const s of b.model.shipments as any[]) {
    const t = plan.arrivals[s.label];
    assert.ok(s.deliveries[0].timeWindows.some((w: any) => t >= mins(w.startTime) && t <= mins(w.endTime)), `${s.label} inside its window`);
  }
  assert.ok(['06:00', '06:05'].includes(clock(plan.leave)), 'it leaves at the day’s start (give or take the 5-minute slack); the wait is paid for, not hidden');
});

test('DEPARTURE: a crew with its own start leaves then; the departure window never passes the end of the day', () => {
  const b = day([{ id: 'kings', at: KINGS, minutes: 60 }], { starts_at: '08:00:00', ends_at: '08:02:00' });
  const w = (b.model.vehicles[0] as any).startTimeWindows[0];
  assert.deepEqual([w.startTime.slice(11, 16), w.endTime.slice(11, 16)], ['08:00', '08:02']);
});

test('SKIPPED VISITS: the penalty grows with the job’s value, never falls below the base, copes with unknown prices, and a locked visit is dearer than any of them', () => {
  assert.equal(skipPenalty(40, 0), SKIP_PENALTY_BASE + 400);
  assert.equal(skipPenalty(290, 0), SKIP_PENALTY_BASE + 2900);
  assert.equal(skipPenalty(43, 0), skipPenalty(40, 0), 'rounded to £10: the number does not reveal the exact price');
  assert.equal(skipPenalty(null, 120), skipPenalty(120, 0), 'unknown value counts as the given fallback');
  assert.equal(skipPenalty(-5, 0), SKIP_PENALTY_BASE);
  assert.equal(skipPenalty(1e9, 0), skipPenalty(SKIP_VALUE_CAP, 0), 'capped');
  assert.ok(skipPenalty(1e9, 0) < LOCKED_SKIP_PENALTY);
  // The base beats the dearest possible visit: a whole 14-hour vehicle day.
  assert.ok(SKIP_PENALTY_BASE > 14 * (VEHICLE_COST_PER_HOUR + GOOGLE_COSTS.costPerTraveledHour) + 600 * GOOGLE_COSTS.costPerKilometer);
  const b = day([
    { id: 'cheap', at: KINGS, minutes: 30, price: 40 },
    { id: 'dear', at: EASTGATE, minutes: 30, price: 290 },
    { id: 'unknown', at: KINGS, minutes: 30, price: null },
  ]);
  const pen = (id: string) => (b.model.shipments[b.shipmentLabels.indexOf(labelOf(b, id))] as any).penaltyCost;
  assert.deepEqual([pen('cheap'), pen('dear'), pen('unknown')], [1400, 3900, 3900], 'no price: treated as the dearest in the request');
  const locked = buildGoogleModel(input(), OPTS);
  assert.equal((ship(locked, 's2').model as any).penaltyCost, LOCKED_SKIP_PENALTY);
  assert.equal((ship(locked, 's1').model as any).penaltyCost, SKIP_PENALTY_BASE, 'no values at all: the base');
});

test('SKIP ECONOMICS: a visit that can be done is never dropped to save driving (even a £20 job 40 km away); when only one of two fits, the cheaper one is dropped', () => {
  const far = day([{ id: 'wembley', at: { lat: 51.556694, lng: -0.279643 }, minutes: 60, price: 20 }]);
  assert.deepEqual(cheapest(far.model, 0)!.skipped, [], 'the cost of the trip is far below the penalty');
  // Two 90-minute visits, but the day is only 06:00-08:30: one fits.
  for (const [cheapPrice, dearPrice] of [[40, 290], [290, 40]]) {
    const m = day([{ id: 'a', at: KINGS, minutes: 90, price: cheapPrice }, { id: 'b', at: EASTGATE, minutes: 90, price: dearPrice }], { ends_at: '08:30:00' });
    const p = cheapest(m.model, 0)!;
    assert.deepEqual(p.order, [labelOf(m, cheapPrice > dearPrice ? 'a' : 'b')], 'keeps the dearer job');
    assert.equal(p.skipped.length, 1);
  }
});

test('POST-OPTIMISATION WARNINGS stay with the plan checks: low revenue, a late first visit, a late return, an over-long day - as warnings, never blocking', () => {
  const settings = { yardAddress: null, yardLat: null, yardLng: null, firstArrival: '07:00', returnBy: '16:00', minRevenueSolo: 400, minRevenuePair: 600, dailyBufferMinutes: 30, maxUtilisationPercent: 90, defaultFlex: {} };
  const tech = { id: 't1', name: 'Anna', isActive: true } as Technician;
  const prices = [180, 40, 55, 95];
  const stops = prices.map((_, i) => ({ id: `s${i}`, planId: 'p', jobId: `j${i}`, occurrenceKey: 'k', nominalDate: '2027-02-09', windowFrom: '2027-02-09', windowTo: '2027-02-09', matchFrom: '2027-02-01', matchTo: '2027-02-28', crewDayId: 'c1', sequence: i + 1, publishedVisitId: null, plannedStart: i === 0 ? '09:00' : '10:00', plannedArrival: null, plannedEnd: null, travelMinutes: null, travelKm: null, locked: false }));
  const ctx = {
    stops,
    crews: [{ id: 'c1', workDate: '2027-02-09', vanId: 'v1', leadTechnicianId: 't1', secondTechnicianId: null, startsAt: null, endsAt: null, notes: null }],
    vans: [{ id: 'v1', name: 'Van', isActive: true, ulezCompliant: true, heightM: 2, capabilityIds: [] }],
    capabilities: [], technicianCapabilities: [], technicians: [tech],
    jobs: new Map(stops.map((s, i) => [s.jobId, { id: s.jobId, buildingId: 'b1', lifecycleStatus: 'active', pricePerVisit: prices[i] }])),
    profiles: new Map(stops.map((s) => [s.jobId, { jobId: s.jobId, status: 'approved', duration1pMin: 120, duration2pMin: null, minCrew: 1, windowFrom: null, windowTo: null, requiredCapabilityIds: [], preferredTechnicianId: null, preferenceStrength: null, planningValue: null }])),
    buildingRouting: new Map(), postcodes: new Map(), zones: [], settings,
    routes: new Map([['c1', { crewDayId: 'c1', leaveYard: '08:35', backAtYard: '17:10', driveMinutes: 85, distanceKm: 72, routeMinutes: 515, polyline: null }]]),
  } as unknown as PlanContext;
  const issues = validateRoutePlan(ctx).issues;
  assert.deepEqual(issues.filter((i) => i.severity === 'blocking').map((i) => i.rule), []);
  const w = issues.filter((i) => i.severity === 'warning').map((i) => i.rule);
  for (const rule of ['low_revenue', 'late_start', 'late_return', 'day_too_long']) assert.ok(w.includes(rule), `${rule} warned: ${w.join(',')}`);
});

// ---- STEP K: keep each placed visit on its crew-day ----
const KEEP = { ...OPTS, keepPlacedCrewDay: true };
const placedInput = (stopOver: Record<string, unknown> = {}, over: Partial<PlanInput> = {}) => {
  const base = input(over);
  base.stops = base.stops.map((s) => (s.id === 's1' ? { ...s, crew_day_id: 'cA17', sequence: 1, ...stopOver } : s));
  return base;
};

test('KEEP: a placed flexible visit may only go to the crew-day it is placed on (not any crew inside its date window)', () => {
  const b = buildGoogleModel(placedInput(), KEEP);
  const s1 = ship(b, 's1');
  assert.deepEqual(s1.model.allowedVehicleIndices.map((i: number) => crewOf(b, i)), ['cA17']);
  assert.deepEqual(s1.sent.allowed_crew_day_ids, ['cA17']);
  assert.equal(s1.model.penaltyCost, SKIP_PENALTY_BASE, 'still value-based - not the locked penalty, so an overfull day may drop it instead of moving it');
  assert.equal(s1.sent.locked_crew_day_id ?? null, null);
  const b2 = buildGoogleModel(placedInput({ crew_day_id: 'cA18' }), KEEP);
  assert.deepEqual(ship(b2, 's1').sent.allowed_crew_day_ids, ['cA18'], 'crew-day, not just the date (cB18 is also on 18 March)');
});

test('KEEP off (the builder default) is exactly today’s behaviour: the same visit may go to every eligible crew-day in its window', () => {
  const off = buildGoogleModel(placedInput(), OPTS);
  assert.deepEqual(ship(off, 's1').model.allowedVehicleIndices, [0, 1, 2]);
  assert.equal(JSON.stringify(buildGoogleModel(placedInput(), { ...OPTS, keepPlacedCrewDay: false }).model), JSON.stringify(off.model));
});

test('KEEP: an unplaced visit is excluded with a clear reason, not placed by Google', () => {
  const b = buildGoogleModel(input(), KEEP);
  assert.ok(!Object.values(b.sentShipments).some((x) => x.stop_id === 's1'));
  const e = b.excluded.find((x) => x.stop_id === 's1')!;
  assert.match(e.reason, /not placed on a crew-day yet.*Plan tab.*untick/);
  assert.ok(Object.values(b.sentShipments).some((x) => x.stop_id === 's2'), 'the locked visit is still sent');
});

test('KEEP: placed outside its allowed dates, on an unusable crew, or on a crew that cannot do it - excluded with the reason, never moved', () => {
  const out = buildGoogleModel(placedInput({ crew_day_id: 'cA18', window_from: '2031-03-17', window_to: '2031-03-17' }), KEEP);
  assert.match(out.excluded.find((x) => x.stop_id === 's1')!.reason, /outside its allowed dates/);
  const dead = buildGoogleModel(placedInput({}, { activeTechnicianIds: new Set(['t1', 't3']) }), KEEP);
  assert.match(dead.excluded.find((x) => x.stop_id === 's1')!.reason, /placed on a crew that cannot be used/);
  const pair = placedInput({ crew_day_id: 'cA18' }, { profiles: new Map([['j1', profile({ min_crew: 2 })], ['j2', profile({ duration_1p_min: 30, duration_2p_min: 20 })]]) });
  const r = buildGoogleModel(pair, KEEP);
  assert.match(r.excluded.find((x) => x.stop_id === 's1')!.reason, /crew it is placed on cannot do it/);
  assert.ok(!Object.values(r.sentShipments).some((x) => x.stop_id === 's1'));
  assert.deepEqual(ship(buildGoogleModel(pair, OPTS), 's1').sent.allowed_crew_day_ids, ['cA17'], 'without keep the same visit is offered the pair day');
});

test('KEEP: a locked visit behaves exactly as before (pinned, locked penalty), in both modes', () => {
  for (const o of [OPTS, KEEP]) {
    const s2 = ship(buildGoogleModel(placedInput(), o), 's2');
    assert.deepEqual(s2.model.allowedVehicleIndices, [2]);
    assert.equal(s2.sent.locked_crew_day_id, 'cB18');
    assert.equal(s2.model.penaltyCost, LOCKED_SKIP_PENALTY);
  }
});

test('KEEP SKIPS: a placed visit Google could not fit comes back in unscheduled (with its reason); a locked one stays put; an unplaced one was never sent', () => {
  const b = buildGoogleModel(placedInput(), KEEP);
  const p = parseGoogleRoutes({
    routes: [],
    skippedShipments: [
      { label: ship(b, 's1').label, reasons: [{ code: 'CANNOT_BE_PERFORMED_WITHIN_VEHICLE_DURATION_LIMIT' }] },
      { label: ship(b, 's2').label, reasons: [{ code: 'CANNOT_BE_PERFORMED_WITHIN_VEHICLE_DURATION_LIMIT' }] },
    ],
  }, b, new Set(['s2']));
  assert.deepEqual(p.unscheduled, ['s1'], 'the placed, unlocked visit is the one the apply would unplace');
  assert.deepEqual(p.unscheduled_reasons, { s1: ['it would make an allowed crew’s day too long'] });
  // an unplaced visit is excluded before sending in keep mode, so it can never be in unscheduled
  const unplaced = buildGoogleModel(input(), KEEP);
  assert.ok(unplaced.excluded.some((e) => e.stop_id === 's1'));
  assert.deepEqual(parseGoogleRoutes({ routes: [], skippedShipments: [] }, unplaced, new Set(['s2'])).unscheduled, []);
});
