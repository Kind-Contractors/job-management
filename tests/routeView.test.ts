// Routes on the map: decoding OptimoRoute's driving path (src/lib/polyline.ts) and the read-only day/crew view built from
// the plan, a proposal or a saved version (src/lib/routeView.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodePolyline } from '../src/lib/polyline';
import { buildRouteDays, minutesText, planPlacements, returnLegOf, type StopFacts } from '../src/lib/routeView';
import type { CrewDay, RouteStop } from '../src/domain/routing';

test('polyline: Google’s reference example decodes exactly; broken input gives no line at all', () => {
  assert.deepEqual(decodePolyline('_p~iF~ps|U_ulLnnqC_mqNvxq`@'), [[38.5, -120.2], [40.7, -120.95], [43.252, -126.453]]);
  assert.deepEqual(decodePolyline(''), []);
  assert.deepEqual(decodePolyline(null), []);
  assert.deepEqual(decodePolyline('_p~iF~ps|U_'), [], 'truncated');
  assert.deepEqual(decodePolyline('_p~iF ÿ'), [], 'characters outside the format');
});

const crew = (id: string, date: string, vanId: string, lead: string, second: string | null = null): CrewDay =>
  ({ id, workDate: date, vanId, leadTechnicianId: lead, secondTechnicianId: second, startsAt: null, endsAt: null, notes: null });
const CREWS = [crew('cA9', '2027-03-09', 'vA', 't1', 't2'), crew('cB9', '2027-03-09', 'vB', 't3'), crew('cA10', '2027-03-10', 'vA', 't1')];
const VANS = [{ id: 'vB', name: 'ZZ Van B' }, { id: 'vA', name: 'ZZ Van A' }];
const TECHS = [{ id: 't1', name: 'Ann' }, { id: 't2', name: 'Bob' }, { id: 't3', name: 'Cat' }];
const fact = (name: string, lat: number | null, lng: number | null, published = false): StopFacts =>
  ({ jobId: `j-${name}`, buildingName: name, jobSummary: 'Windows', clientName: 'ZZ', lat, lng, published });
const FACTS = new Map<string, StopFacts>([
  ['s1', fact('Bank', 51.514, -0.088)], ['s2', fact('Museum', 51.519, -0.127)], ['s3', fact('Gallery', 51.509, -0.128, true)],
  ['s4', fact('Nowhere', null, null)], ['s5', fact('Wharf', 51.505, -0.019)],
]);
const YARD = { lat: 51.5287, lng: -0.0236 };
const stop = (id: string, crewDayId: string | null, sequence: number | null, over: Partial<RouteStop> = {}): RouteStop => ({
  id, planId: 'p', jobId: `j-${id}`, occurrenceKey: '2027-03-09', nominalDate: null, windowFrom: '2027-03-09', windowTo: '2027-03-09', matchFrom: '2027-03-01',
  matchTo: '2027-03-31', crewDayId, sequence, publishedVisitId: null, locked: false, plannedArrival: null, plannedStart: null, plannedEnd: null,
  travelMinutes: null, travelKm: null, groupId: null, ...over,
});

test('current plan: crews by day in stop order, van colour, people, OptimoRoute path and figures when there is one', () => {
  const stops = [
    stop('s2', 'cA9', 2, { plannedArrival: '07:15', plannedStart: '07:15', plannedEnd: '08:00', travelMinutes: 7, travelKm: 2, locked: true }),
    stop('s1', 'cA9', 1, { plannedArrival: '06:23', plannedStart: '06:23', plannedEnd: '07:08', travelMinutes: 24, travelKm: 8.8 }),
    stop('s5', 'cB9', 1),
    stop('sX', null, null),
  ];
  const days = buildRouteDays({
    source: { kind: 'plan', placements: planPlacements(stops), routes: [{ crewDayId: 'cA9', leaveYard: '05:59', backAtYard: '10:48', driveMinutes: 64, distanceKm: 21.86, routeMinutes: 289, polyline: '_p~iF~ps|U_ulLnnqC_mqNvxq`@' }] },
    crews: CREWS, vans: VANS, technicians: TECHS, facts: FACTS, yard: YARD,
  });
  assert.deepEqual([...days.keys()], ['2027-03-09'], 'unplaced stops are not on the map; days without stops are not listed');
  const [a, b] = days.get('2027-03-09')!;
  assert.deepEqual([a.vanName, a.people, a.stops.map((s) => [s.sequence, s.facts?.buildingName, s.arrival, s.locked])], ['ZZ Van A', ['Ann', 'Bob'], [[1, 'Bank', '06:23', false], [2, 'Museum', '07:15', true]]]);
  assert.deepEqual([a.pathKind, a.path.length, a.driveMinutes, a.distanceKm, a.leaveYard, a.timesOutOfDate], ['road', 3, 64, 21.86, '05:59', false]);
  assert.equal(a.colour, '#1E6FD9', 'Van A is first by name');
  assert.equal(b.colour, '#D97706');
  // Van B has no route figures and no times: straight lines yard -> Wharf -> yard, and its times are out of date.
  assert.deepEqual([b.pathKind, b.path, b.timesOutOfDate, b.driveMinutes], ['straight', [[51.5287, -0.0236], [51.505, -0.019], [51.5287, -0.0236]], true, null]);
});

test('stops without coordinates are listed, never drawn; no yard and one stop means nothing to draw', () => {
  const days = buildRouteDays({
    source: { kind: 'plan', placements: planPlacements([stop('s4', 'cA10', 1), stop('s3', 'cA10', 2)]), routes: [] },
    crews: CREWS, vans: VANS, technicians: TECHS, facts: FACTS, yard: null,
  });
  const [r] = days.get('2027-03-10')!;
  assert.deepEqual(r.unmapped.map((s) => s.facts?.buildingName), ['Nowhere']);
  assert.deepEqual([r.pathKind, r.path], ['none', []], 'one drawable stop and no yard');
  assert.equal(r.stops[1].facts?.published, true, 'a booked visit is marked as such');
});

test('proposal: only its own dates; saved-version placements read the same way', () => {
  const placements = [
    { stop_id: 's1', crew_day_id: 'cA9', sequence: 1, planned_start: '06:23' },
    { stop_id: 's5', crew_day_id: 'cA10', sequence: 1, planned_start: '06:40' },
  ];
  const days = buildRouteDays({
    source: { kind: 'proposal', placements, routes: [], period: { from: '2027-03-10', to: '2027-03-10' } },
    crews: CREWS, vans: VANS, technicians: TECHS, facts: FACTS, yard: YARD,
  });
  assert.deepEqual([...days.keys()], ['2027-03-10']);
  assert.equal(minutesText(114), '1 h 54 min');
  assert.equal(minutesText(45), '45 min');
  assert.equal(minutesText(null), null);
});

test('depot to depot: first arrival, and the last leg back to the yard from the OptimoRoute route figures', () => {
  // Real figures from a DEV optimisation: leaves 05:59, back 10:48, 21.86 km; legs 8.82 + 2 + 1.61 + 3.44 + 1.24 km.
  const s = (sequence: number, start: string, end: string, travelKm: number | null) =>
    ({ stopId: `s${sequence}`, sequence, facts: null, arrival: start, start, end, travelMinutes: 5, travelKm, locked: false });
  const stops = [s(1, '06:23', '07:08', 8.82), s(2, '07:15', '08:00', 2), s(3, '08:06', '08:51', 1.61), s(4, '09:01', '09:46', 3.44), s(5, '09:51', '10:36', 1.24)];
  const route = { crewDayId: 'c', leaveYard: '05:59', backAtYard: '10:48', driveMinutes: 64, distanceKm: 21.86, routeMinutes: 289, polyline: null };
  assert.deepEqual(returnLegOf(stops, route), { minutes: 12, km: 4.75 });
  assert.equal(returnLegOf(stops, null), null, 'no route figures (changed by hand): nothing is invented');
  assert.deepEqual(returnLegOf([...stops.slice(0, 4), { ...stops[4], travelKm: null }], route), { minutes: 12, km: null }, 'a leg without distance: no return distance');
  assert.equal(returnLegOf(stops, { ...route, backAtYard: '10:00', distanceKm: 10 }), null, 'figures that would make it negative are not shown');
  const days = buildRouteDays({
    source: { kind: 'plan', placements: [{ stop_id: 's1', crew_day_id: 'cA9', sequence: 1, planned_arrival: '06:23', planned_start: '06:30', planned_end: '07:08', travel_km: 8.82 }], routes: [] },
    crews: CREWS, vans: VANS, technicians: TECHS, facts: FACTS, yard: YARD,
  });
  assert.equal(days.get('2027-03-09')![0].firstArrival, '06:23');
});
