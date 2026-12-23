// Routing Planner - Organise: areas from postcodes, bulk postcode look-up, and the month's visits as map points with every
// job that cannot be grouped kept and explained (src/lib/routingData.ts, src/lib/geocode.ts, src/lib/organiseView.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { areaForPostcode, normaliseDistrict, postcodesIn } from '../src/lib/routingData';
import { locationReason, locationStatus, lookupPostcodes, validCoordinates } from '../src/lib/geocode';
import { byArea, byBuilding, boundsOf, organiseVisits } from '../src/lib/organiseView';
import { cleanAreaInput } from '../src/repository/routingRepository';
import type { PlanningArea, RouteStop } from '../src/domain/routing';
import type { RoutePlanningRow } from '../src/lib/routePlanningRows';
import type { BuildingRow } from '../src/domain/types';

const area = (id: string, name: string, districts: string[], sortOrder = 0): PlanningArea => ({ id, name, colour: '#123456', postcodeDistricts: districts, sortOrder, isActive: true });
const central = area('c', 'Central', ['EC1', 'EC2', 'WC1', 'N1'], 1);
const east = area('e', 'East', ['E2', 'E3', 'E8', 'E14'], 2);

test('areas: exact district, then the district a lettered sub-district belongs to; districts normalised', () => {
  assert.equal(areaForPostcode('EC1M 4AA', [central, east])?.name, 'Central', 'EC1M is inside EC1');
  assert.equal(areaForPostcode('e14 0rs', [central, east])?.name, 'East');
  assert.equal(areaForPostcode('N16 7AB', [central, east]), null, 'N16 is not N1');
  assert.equal(areaForPostcode('W1J 5HG', [central, east]), null);
  assert.equal(areaForPostcode('not a postcode', [central]), null);
  assert.equal(areaForPostcode('E2 9RA', [{ ...east, isActive: false }]), null, 'inactive areas are ignored');
  assert.equal(normaliseDistrict(' ec1 '), 'EC1');
  assert.equal(normaliseDistrict('E2 9RA'), null);
});

test('area input: districts cleaned and de-duplicated; anything else refused, saying which', () => {
  assert.deepEqual(cleanAreaInput({ name: ' East ', colour: '#000000', postcodeDistricts: ['e2', ' E3', 'E2', ''], sortOrder: 2, isActive: true }).postcode_districts, ['E2', 'E3']);
  assert.throws(() => cleanAreaInput({ name: 'X', colour: '#000000', postcodeDistricts: ['E2', 'Hackney'], sortOrder: 0, isActive: true }), /Not a postcode district: Hackney/);
});

test('location status: located, own postcode, postcode in the address, none, or several', () => {
  assert.equal(locationStatus({ postcode: null, address: null }, { lat: 51.5, lng: -0.1, geocodeSource: 'postcode' } as any).kind, 'located');
  assert.deepEqual(locationStatus({ postcode: 'n1 6pb', address: '' }, null), { kind: 'postcode', postcode: 'N1 6PB', from: 'building' });
  assert.deepEqual(locationStatus({ postcode: null, address: 'Geller House 51 Hoxton Square London N1 6PB' }, null), { kind: 'postcode', postcode: 'N1 6PB', from: 'address' });
  assert.equal(locationStatus({ postcode: null, address: '12 High St' }, null).kind, 'no_postcode');
  assert.deepEqual(locationStatus({ postcode: null, address: 'Flat 1, E2 9RA / E3 4AA' }, null), { kind: 'several_postcodes', postcodes: ['E2 9RA', 'E3 4AA'] });
  assert.deepEqual(postcodesIn('No postcode here'), []);
});

test('location status: a postcode the service did not know says "Postcode not found", never "can be looked up"', () => {
  const nf = new Set(['N1 6PB']);
  const s = locationStatus({ postcode: null, address: 'Geller House 51 Hoxton Square London N1 6PB' }, null, nf);
  assert.deepEqual(s, { kind: 'not_found', postcode: 'N1 6PB', from: 'address' });
  assert.match(locationReason(s), /^Postcode not found - /);
  assert.doesNotMatch(locationReason(s), /can be looked up/);
  assert.equal(locationStatus({ postcode: 'E2 9RA', address: null }, null, nf).kind, 'postcode', 'other postcodes unaffected');
});

test('coordinates: only real numbers inside the UK box are placed; anything else is "coordinates look wrong"', () => {
  assert.ok(validCoordinates(51.5, -0.1));
  assert.ok(validCoordinates('54.6', '-5.9'), 'Belfast; numeric strings from Postgres');
  for (const [a, o] of [[0, 0], [-0.1, 51.5], [51.5, null], [NaN, 1], [91, 0], [40.7, -74]] as const) assert.equal(validCoordinates(a, o), false, `${a},${o}`);
  const s = locationStatus({ postcode: 'E2 9RA', address: null }, { lat: 0, lng: 0, geocodeSource: 'manual' } as any);
  assert.deepEqual(s, { kind: 'invalid_coordinates', lat: 0, lng: 0 });
  assert.match(locationReason(s), /Coordinates look wrong/);
});

test('bulk look-up: only postcodes sent, 100 per request, unknown postcodes come back as null', async () => {
  const calls: any[] = [];
  const fake = (async (url: string, init: any) => {
    const body = JSON.parse(init.body);
    calls.push({ url, n: body.postcodes.length, body });
    return new Response(JSON.stringify({ result: body.postcodes.map((q: string) => ({ query: q, result: q === 'E9 9ZZ' ? null : { latitude: 51.5, longitude: -0.1 } })) }), { status: 200 });
  }) as unknown as typeof fetch;
  const many = Array.from({ length: 150 }, (_, i) => `E${(i % 9) + 1} ${i % 9}AA`);
  const r = await lookupPostcodes([...many, 'e99zz', 'E9 9ZZ', 'rubbish'], fake);
  assert.ok(calls.every((c) => c.url === 'https://api.postcodes.io/postcodes' && c.n <= 100));
  assert.deepEqual(Object.keys(calls[0].body), ['postcodes'], 'nothing but postcodes is sent');
  assert.equal(r.get('E9 9ZZ'), null, 'a real-looking postcode the service does not know');
  assert.equal(r.has('rubbish'), false, 'invalid postcodes are never sent');
  await assert.rejects(lookupPostcodes(['E2 9RA'], (async () => new Response('x', { status: 503 })) as unknown as typeof fetch), /Nothing was saved/);
});

const row = (id: string, over: Partial<RoutePlanningRow> = {}): RoutePlanningRow => ({
  job: { id, buildingId: `b-${id}`, clientId: 'c1', division: 'General', buildingName: id, clientName: 'ABC', jobSummary: 'Windows' } as any,
  occurrences: [{ jobId: id, occurrenceKey: '2027-01-14', kind: 'date', nominalDate: '2027-01-14', windowFrom: '2027-01-12', windowTo: '2027-01-16', matchFrom: '2027-01-01', matchTo: '2027-01-31', status: 'needed', visitId: null, visitStatus: null, visitDate: null }],
  unmatchedVisitIds: [], problem: null, neededCount: 1, profile: null, buildingRouting: null, postcode: null, postcodeFromAddress: false, missing: [], readiness: 'missing_data',
  ...over,
});

const buildingsFor = () => new Map<string, BuildingRow>([
  ['b-d', { id: 'b-d', postcode: null, address: '1 Road E3 4AA' } as any],
  ['b-e', { id: 'b-e', postcode: null, address: 'No postcode' } as any],
]);
const sampleRows = () => [
  row('a', { postcode: 'E2 9RA', buildingRouting: { lat: 51.53, lng: -0.06, geocodeSource: 'postcode' } as any }),
  row('b', { postcode: 'EC1M 4AA', buildingRouting: { lat: 51.52, lng: -0.1, geocodeSource: 'manual' } as any }),
  row('c', { postcode: 'W1J 5HG', buildingRouting: { lat: 51.51, lng: -0.15, geocodeSource: 'manual' } as any }),
  row('d', { postcode: 'E3 4AA' }),
  row('e', { job: { id: 'e', buildingId: 'b-e', clientId: 'c2', division: 'Specialist', buildingName: 'e' } as any }),
];

test('visits (no plan yet): one per occurrence to book, with area; every job that cannot be grouped is kept with the reason; filters apply to both', () => {
  const rows = sampleRows();
  const buildings = buildingsFor();
  const { visits, notGroupable, notInPlan } = organiseVisits(rows, buildings, [central, east]);
  assert.deepEqual(visits.map((p) => [p.key, p.area?.name ?? null, p.approximate, p.windowFrom, p.stop]), [
    ['a|2027-01-14', 'East', true, '2027-01-12', null], ['b|2027-01-14', 'Central', false, '2027-01-12', null], ['c|2027-01-14', null, false, '2027-01-12', null],
  ]);
  assert.deepEqual(notGroupable.map((u) => [u.row.job.id, u.kind, u.reason]), [
    ['e', 'no_postcode', 'No postcode on the building or in its address'],
    ['d', 'postcode', 'Not located yet - postcode E3 4AA (found in the address) can be looked up'],
  ], 'worst problem first');
  assert.deepEqual(notInPlan, []);
  const afterLookup = organiseVisits(rows, buildings, [central, east], undefined, new Set(['E3 4AA']));
  assert.equal(afterLookup.notGroupable.find((u) => u.row.job.id === 'd')?.kind, 'not_found');
  assert.deepEqual(byArea(visits).map((g) => g.area?.name ?? 'No area'), ['Central', 'East', 'No area']);
  assert.deepEqual(boundsOf(visits), { south: 51.51, north: 51.53, west: -0.15, east: -0.06 });
  const bad = organiseVisits([row('z', { postcode: 'E2 9RA', buildingRouting: { lat: -0.06, lng: 51.53, geocodeSource: 'manual' } as any })], new Map(), [east]);
  assert.deepEqual([bad.visits.length, bad.notGroupable[0].kind], [0, 'invalid_coordinates'], 'swapped lat/lng never go on the map');
  const twoVisits = [...visits, { ...visits[0], key: 'a|2027-01-28' }];
  assert.deepEqual(byBuilding(twoVisits).map((m) => [m.buildingId, m.items.length]), [['b-a', 2], ['b-b', 1], ['b-c', 1]], 'one marker per building');
  const onlyC2 = organiseVisits(rows, buildings, [central, east], { clientId: 'c2', division: null, status: null, from: null, to: null });
  assert.deepEqual([onlyC2.visits.length, onlyC2.notGroupable.map((u) => u.row.job.id)], [0, ['e']]);
  const lateJan = organiseVisits(rows, buildings, [central, east], { clientId: null, division: null, status: null, from: '2027-01-20', to: '2027-01-31' });
  assert.equal(lateJan.visits.length + lateJan.notGroupable.length, 0, 'windows 12-16 Jan do not touch 20-31 Jan');
});

const stop = (id: string, jobId: string, over: Partial<RouteStop> = {}): RouteStop => ({
  id, planId: 'p', jobId, occurrenceKey: '2027-01-14', nominalDate: '2027-01-14', windowFrom: '2027-01-12', windowTo: '2027-01-16',
  matchFrom: '2027-01-01', matchTo: '2027-01-31', crewDayId: null, sequence: null, publishedVisitId: null, locked: false,
  plannedArrival: null, plannedStart: null, plannedEnd: null, travelMinutes: null, travelKm: null, groupId: null, ...over,
});

test('visits (with a plan): one per unpublished stop; due occurrences missing from the plan are listed; booked jobs and jobs without a schedule are NOT organised (counted / Needs attention instead)', () => {
  const rows = [
    ...sampleRows(),
    row('f', { postcode: 'E2 9RA', buildingRouting: { lat: 51.53, lng: -0.06, geocodeSource: 'postcode' } as any }),
    row('g', {
      postcode: 'E2 9RA', buildingRouting: { lat: 51.53, lng: -0.06, geocodeSource: 'postcode' } as any,
      occurrences: [{ jobId: 'g', occurrenceKey: '2027-01-14', kind: 'date', nominalDate: '2027-01-14', windowFrom: '2027-01-12', windowTo: '2027-01-16', matchFrom: '2027-01-01', matchTo: '2027-01-31', status: 'booked', visitId: 'v1', visitStatus: 'booked', visitDate: '2027-01-13' } as any],
      neededCount: 0, readiness: 'nothing_to_plan',
    }),
    row('h', { occurrences: [], problem: 'no_schedule', neededCount: 0, readiness: 'cannot_place' }),
  ];
  const stops = [
    stop('s-a', 'a', { crewDayId: 'cd1', sequence: 1, locked: true, groupId: 'g1' }),
    stop('s-b', 'b'),
    stop('s-c', 'c', { publishedVisitId: 'v9' }),
  ];
  const r = organiseVisits(rows, buildingsFor(), [central, east], undefined, new Set(), stops);
  assert.deepEqual(r.visits.map((v) => [v.key, v.stop?.locked ?? null]), [['s-a', true], ['s-b', false]], 'published stop c is not a visit to organise');
  assert.deepEqual(r.notInPlan.map((o) => o.jobId), ['c', 'f'], 'due, not in the plan (c: its stop was published; f: never added)');
  const byJob = Object.fromEntries(r.notGroupable.map((n) => [n.row.job.id, [n.kind, n.reason]]));
  assert.deepEqual(byJob.f, ['not_in_plan', 'Due 12/01-16/01 but not in the plan yet - add the new due visits to group it']);
  assert.equal(byJob.g, undefined, 'all booked: counted in the readiness line (monthPlanningSet), not listed in Organise');
  assert.equal(byJob.h, undefined, 'no schedule: listed under Needs attention (monthPlanningSet), not in Organise');
  assert.deepEqual(byJob.d[0], 'postcode');
  assert.deepEqual(r.notGroupable.map((n) => n.kind), ['no_postcode', 'postcode', 'not_in_plan', 'not_in_plan'], 'location problems first');
  // A job that already has a stop in the plan is never hidden, even if its schedule has since become a problem or it is now booked.
  const later = organiseVisits(
    rows.map((x) => (x.job.id === 'a' ? { ...x, problem: 'no_schedule' as const, occurrences: [], neededCount: 0, readiness: 'cannot_place' as const } : x)),
    buildingsFor(), [central, east], undefined, new Set(), stops,
  );
  assert.ok(later.visits.some((v) => v.key === 's-a'), 'its stop s-a is still shown (and so keeps its group)');
});
