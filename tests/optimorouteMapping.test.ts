// Routing Planner phase 4: JMS plan -> OptimoRoute orders/driver days, and routes -> proposal
// (supabase/functions/_shared/optimorouteMapping.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildOptimisation, parseRoutes, MappingError, type PlanInput, type ProfileRow } from '../supabase/functions/_shared/optimorouteMapping';

const profile = (over: Partial<ProfileRow> = {}): ProfileRow => ({
  status: 'approved', min_crew: 1, duration_1p_min: 60, duration_2p_min: 35, window_from: null, window_to: null,
  preferred_technician_id: null, preference_strength: null, required_capability_ids: [], ...over,
});
const base = (): PlanInput => ({
  settings: { yard_lat: 51.5, yard_lng: -0.1, first_arrival: '07:00:00', return_by: '16:00:00' },
  stops: [
    { id: 's1', job_id: 'j1', window_from: '2031-03-17', window_to: '2031-03-21', crew_day_id: null, sequence: null, locked: false, published_visit_id: null },
  ],
  crews: [
    { id: 'cA17', work_date: '2031-03-17', van_id: 'vA', lead_technician_id: 't1', second_technician_id: 't2', starts_at: null, ends_at: null },
    { id: 'cB17', work_date: '2031-03-17', van_id: 'vB', lead_technician_id: 't3', second_technician_id: null, starts_at: null, ends_at: null },
    { id: 'cA18', work_date: '2031-03-18', van_id: 'vA', lead_technician_id: 't1', second_technician_id: 't2', starts_at: '06:30:00', ends_at: '15:00:00' },
  ],
  vans: [
    { id: 'vA', name: 'Van A', is_active: true, height_m: 2.5, optimoroute_driver_external_id: 'VAN-A', capability_ids: ['pole'] },
    { id: 'vB', name: 'Van B', is_active: true, height_m: 3.0, optimoroute_driver_external_id: 'VAN-B', capability_ids: [] },
  ],
  capabilities: [{ id: 'pole', code: 'pole', kind: 'equipment' }, { id: 'ipaf', code: 'ipaf', kind: 'ticket' }],
  techCaps: [{ technician_id: 't1', capability_id: 'ipaf', expires_on: null }],
  activeTechnicianIds: new Set(['t1', 't2', 't3']),
  profiles: new Map([['j1', profile()]]),
  jobs: new Map([['j1', { building_id: 'b1', lifecycle_status: 'active', building_name: 'ZZ House' }]]),
  buildingRouting: new Map([['b1', { lat: 51.51, lng: -0.11, vehicle_height_limit_m: null, access_from: null, access_to: null }]]),
});
const opts = { from: '2031-03-17', to: '2031-03-21', mode: 'weekly' as const, runKey: 'ABC', allowRealData: false };

test('an unrestricted visit: one order, its dates, no loads; drivers on for crew days and off otherwise; only safe fields sent', () => {
  const b = buildOptimisation(base(), opts);
  assert.equal(b.orders.length, 1);
  const o = b.orders[0] as any;
  assert.equal(o.orderNo, 'JMS-ABC-001');
  assert.deepEqual(o.allowedDates, { from: '2031-03-17', to: '2031-03-18' });
  assert.equal(o.duration, 60);
  assert.equal(o.notificationPreference, 'dont_notify');
  assert.equal(o.operation, 'SYNC');
  assert.deepEqual(Object.keys(o.location).sort(), ['latitude', 'locationName', 'locationNo', 'longitude']);
  assert.ok(!('load1' in o || 'assignedTo' in o));
  assert.doesNotMatch(JSON.stringify(b.orders), /ZZ House/);
  const a17 = b.driverUpdates.find((d: any) => d.driver.externalId === 'VAN-A' && d.date === '2031-03-17') as any;
  assert.deepEqual(a17.workTime, { from: '06:00', to: '16:00' }, 'leave the yard an hour before first arrival');
  assert.deepEqual(a17.startLocation, { type: 'custom', latitude: 51.5, longitude: -0.1 });
  const a18 = b.driverUpdates.find((d: any) => d.driver.externalId === 'VAN-A' && d.date === '2031-03-18') as any;
  assert.deepEqual(a18.workTime, { from: '06:30', to: '15:00' }, 'a crew-day with its own hours');
  const b18 = b.driverUpdates.find((d: any) => d.driver.externalId === 'VAN-B' && d.date === '2031-03-18') as any;
  assert.equal(b18.enabled, false, 'no crew that day');
  assert.equal(b.driverUpdates.length, 2 * 5);
  assert.deepEqual(b.planning, [{ dateRange: { from: '2031-03-17', to: '2031-03-18' } }]);
  assert.equal(b.crewByDriverDate['VAN-B|2031-03-17'], 'cB17');
});

test('crew rules become capacities: a two-person job can only go on pair crew-days; its time is the two-person time', () => {
  const p = base();
  p.profiles.set('j1', profile({ min_crew: 2 }));
  const b = buildOptimisation(p, opts);
  const o = b.orders[0] as any;
  assert.equal(o.load1, 1);
  assert.equal(o.duration, 35);
  const cap = (id: string, date: string) => (b.driverUpdates.find((d: any) => d.driver.externalId === id && d.date === date) as any).vehicleCapacity1;
  assert.equal(cap('VAN-B', '2031-03-17'), 0, 'the solo crew cannot take it');
  assert.equal(cap('VAN-A', '2031-03-17'), 1000);
  assert.equal(cap('VAN-A', '2031-03-18'), 1000);
});

test('equipment, tickets, height and "must be done by" all narrow the crews; the same restriction shares one dimension', () => {
  const p = base();
  p.stops.push({ ...p.stops[0], id: 's2', job_id: 'j2' }, { ...p.stops[0], id: 's3', job_id: 'j3' });
  p.jobs.set('j2', p.jobs.get('j1')!); p.jobs.set('j3', { ...p.jobs.get('j1')!, building_id: 'b3' });
  p.profiles.set('j1', profile({ required_capability_ids: ['pole'] }));
  p.profiles.set('j2', profile({ required_capability_ids: ['ipaf'] }));
  p.buildingRouting.set('b3', { lat: 1, lng: 1, vehicle_height_limit_m: 2.8, access_from: null, access_to: null });
  p.profiles.set('j3', profile());
  const b = buildOptimisation(p, opts);
  const dims = b.orders.map((o: any) => Object.keys(o).find((k) => k.startsWith('load')));
  assert.equal(new Set(dims).size, 1, 'pole, IPAF (only t1, on Van A) and the 2.8 m limit (Van B is 3 m) all mean "not Van B on the 17th"');
});

test('locked: forced onto its van and day; daily mode leaves unplaced visits out with the reason', () => {
  const p = base();
  p.stops[0] = { ...p.stops[0], crew_day_id: 'cB17', sequence: 1, locked: true };
  const o = buildOptimisation(p, opts).orders[0] as any;
  assert.deepEqual(o.assignedTo, { externalId: 'VAN-B' });
  assert.deepEqual(o.allowedDates, { from: '2031-03-17', to: '2031-03-17' });
  const d = buildOptimisation(base(), { ...opts, mode: 'daily' });
  assert.equal(d.orders.length, 0);
  assert.match(d.excluded[0].reason, /Weekly planning is not available/);
});

test('left out, with the reason: real records, unapproved details, no coordinates, no able crew, clashing hours', () => {
  const why = (mut: (p: PlanInput) => void, o = opts) => { const p = base(); mut(p); const b = buildOptimisation(p, o); return b.orders.length ? null : b.excluded[0]?.reason; };
  assert.match(why((p) => p.jobs.set('j1', { ...p.jobs.get('j1')!, building_name: 'Flair House' }))!, /Not a test record/);
  assert.equal(why((p) => p.jobs.set('j1', { ...p.jobs.get('j1')!, building_name: 'Flair House' }), { ...opts, allowRealData: true }), null);
  assert.match(why((p) => p.profiles.set('j1', profile({ status: 'draft' })))!, /not approved/);
  assert.match(why((p) => p.buildingRouting.set('b1', { lat: null, lng: null, vehicle_height_limit_m: null, access_from: null, access_to: null }))!, /no coordinates/);
  assert.match(why((p) => p.profiles.set('j1', profile({ preferred_technician_id: 'tX', preference_strength: 'required' })))!, /named technician/);
  assert.match(why((p) => { p.profiles.set('j1', profile({ window_from: '06:00', window_to: '07:00' })); p.buildingRouting.set('b1', { lat: 1, lng: 1, vehicle_height_limit_m: null, access_from: '08:00', access_to: '17:00' }); })!, /do not overlap/);
});

test('refuses without a yard, and above the order limit', () => {
  const p = base();
  p.settings.yard_lat = null;
  assert.throws(() => buildOptimisation(p, opts), (e: unknown) => e instanceof MappingError && e.code === 'NO_YARD');
  const q = base();
  for (let i = 2; i <= 6; i += 1) q.stops.push({ ...q.stops[0], id: `s${i}` });
  assert.throws(() => buildOptimisation(q, { ...opts, maxOrders: 5 }), (e: unknown) => e instanceof MappingError && e.code === 'TOO_MANY_ORDERS');
});

test('routes back: placements, times, driving; locked visits not fitted stay put; other orders and breaks ignored', () => {
  const sent = { 'JMS-ABC-001': { stop_id: 's1', duration: 60 }, 'JMS-ABC-002': { stop_id: 's2', duration: 30 }, 'JMS-ABC-003': { stop_id: 's3', duration: 30 }, 'JMS-ABC-004': { stop_id: 's4', duration: 30 } };
  const p = parseRoutes([{
    date: '2031-03-17',
    routes: [
      { driverExternalId: 'VAN-A', duration: 200, distance: 42.5, routePolyline: 'abc', stops: [
        { orderNo: 'JMS-ABC-002', scheduledAt: '07:00', arrivalTimeDt: '2031-03-17 06:50:00', travelTime: 1800, distance: 12000 },
        { type: 'break', scheduledAt: '08:00' },
        { orderNo: 'JMS-ABC-001', scheduledAt: '08:00', arrivalTimeDt: '2031-03-17 08:00:00', travelTime: 1200, distance: 8000 },
        { orderNo: 'SOMEONE-ELSE', scheduledAt: '09:30' },
      ] },
      { driverExternalId: 'NOT-OURS', stops: [{ orderNo: 'JMS-ABC-003', scheduledAt: '09:00' }] },
    ],
  }], sent, { 'VAN-A|2031-03-17': 'cA17' }, new Set(['s4']));
  assert.deepEqual(p.stops.map((s) => [s.stop_id, s.crew_day_id, s.sequence, s.planned_arrival, s.planned_start, s.planned_end, s.travel_minutes, s.travel_km]), [
    ['s2', 'cA17', 1, '06:50', '07:00', '07:30', 30, 12],
    ['s1', 'cA17', 2, '08:00', '08:00', '09:00', 20, 8],
  ]);
  assert.deepEqual(p.routes, [{ crew_day_id: 'cA17', leave_yard: '06:20', back_at_yard: '09:40', drive_minutes: 200 - 90 - 10, distance_km: 42.5, route_minutes: 200, polyline: null }],
    'no driving path: the route also visits an order outside this run (SOMEONE-ELSE), so the line would show a detour');
  assert.deepEqual(p.unscheduled, ['s3'], 's3 was on a driver that is not ours; s4 is locked so it is not taken off its crew');
});

test('routes back: each stop goes to the crew-day of its OWN date, and an order seen twice counts once', () => {
  const sent = { 'JMS-X-001': { stop_id: 's1', duration: 30 }, 'JMS-X-002': { stop_id: 's2', duration: 30 } };
  const route = { driverExternalId: 'VAN-A', duration: 100, distance: 10, stops: [
    { orderNo: 'JMS-X-001', scheduledAt: '07:00', scheduledAtDt: '2031-03-18 07:00:00', travelTime: 600 },
    { orderNo: 'JMS-X-002', scheduledAt: '08:00', scheduledAtDt: '2031-03-19 08:00:00', travelTime: 600 },
  ] };
  // The same route comes back for every requested date.
  const p = parseRoutes([{ date: '2031-03-17', routes: [route] }, { date: '2031-03-18', routes: [route] }], sent,
    { 'VAN-A|2031-03-17': 'c17', 'VAN-A|2031-03-18': 'c18', 'VAN-A|2031-03-19': 'c19' });
  assert.deepEqual(p.stops.map((s) => [s.stop_id, s.crew_day_id, s.sequence, s.scheduled_at]), [['s1', 'c18', 1, '2031-03-18 07:00:00'], ['s2', 'c19', 1, '2031-03-19 08:00:00']]);
  assert.equal(p.routes.length, 2);
  assert.ok(p.routes.every((r) => r.route_minutes === null), 'a route spanning days is not given one day\u2019s totals');
});

test('routes back: JMS refuses a stop OptimoRoute put outside its allowed dates, or a locked stop it moved - left where it is', () => {
  const sent = {
    'JMS-X-001': { stop_id: 's1', duration: 30, allowed_from: '2031-03-18', allowed_to: '2031-03-18' },
    'JMS-X-002': { stop_id: 's2', duration: 30, allowed_from: '2031-03-17', allowed_to: '2031-03-21' },
    'JMS-X-003': { stop_id: 's3', duration: 30, allowed_from: '2031-03-18', allowed_to: '2031-03-18', locked_crew_day_id: 'c18' },
  };
  const p = parseRoutes([{ date: '2031-03-17', routes: [{ driverExternalId: 'VAN-A', stops: [
    { orderNo: 'JMS-X-001', scheduledAt: '07:00', scheduledAtDt: '2031-03-17 07:00:00' },
    { orderNo: 'JMS-X-002', scheduledAt: '08:00', scheduledAtDt: '2031-03-17 08:00:00' },
    { orderNo: 'JMS-X-003', scheduledAt: '09:00', scheduledAtDt: '2031-03-17 09:00:00' },
  ] }] }], sent, { 'VAN-A|2031-03-17': 'c17', 'VAN-A|2031-03-18': 'c18' }, new Set(['s3']));
  assert.deepEqual(p.stops.map((s) => [s.stop_id, s.sequence]), [['s2', 1]]);
  assert.deepEqual(p.outside_dates, [{ stop_id: 's1', scheduled_date: '2031-03-17' }, { stop_id: 's3', scheduled_date: '2031-03-17' }]);
  assert.deepEqual(p.unscheduled, [], 'refused stops are not taken off their crew either');
});

test('routes back: when stops on a route were refused, no (misleading) route totals are given for that crew-day', () => {
  const sent = { 'JMS-X-001': { stop_id: 's1', duration: 30, allowed_from: '2031-03-18', allowed_to: '2031-03-18' }, 'JMS-X-002': { stop_id: 's2', duration: 60, allowed_from: '2031-03-11', allowed_to: '2031-03-31' } };
  const p = parseRoutes([{ date: '2031-03-17', routes: [{ driverExternalId: 'VAN-A', duration: 225, distance: 34, routePolyline: 'abc', stops: [
    { orderNo: 'JMS-X-001', scheduledAt: '06:27', scheduledAtDt: '2031-03-17 06:27:00', travelTime: 1680 },
    { orderNo: 'JMS-X-002', scheduledAt: '06:57', scheduledAtDt: '2031-03-17 06:57:00', travelTime: 0 },
  ] }] }], sent, { 'VAN-A|2031-03-17': 'c17' });
  assert.deepEqual(p.stops.map((s) => s.stop_id), ['s2']);
  assert.deepEqual(p.routes, [{ crew_day_id: 'c17', leave_yard: null, back_at_yard: null, drive_minutes: null, distance_km: null, route_minutes: null, polyline: null }], 'nor a driving path');
});

test('routes back: the driving path is kept only when it is exactly the crew-day visits (one day, nothing refused or foreign)', () => {
  const sent = { 'JMS-P-001': { stop_id: 's1', duration: 30 }, 'JMS-P-002': { stop_id: 's2', duration: 30 } };
  const route = (stops: any[], extra: any = {}) => ({ driverExternalId: 'VAN-A', duration: 120, distance: 20, routePolyline: '_p~iF~ps|U_ulLnnqC', stops, ...extra });
  const clean = parseRoutes([{ date: '2031-03-17', routes: [route([
    { orderNo: 'JMS-P-001', scheduledAt: '08:00', scheduledAtDt: '2031-03-17 08:00:00', travelTime: 600 },
    { type: 'break', scheduledAt: '09:00' },
    { orderNo: 'JMS-P-002', scheduledAt: '09:30', scheduledAtDt: '2031-03-17 09:30:00', travelTime: 600 },
  ])] }], sent, { 'VAN-A|2031-03-17': 'c17' });
  assert.equal(clean.routes[0].polyline, '_p~iF~ps|U_ulLnnqC', 'breaks do not matter');
  const twoDays = parseRoutes([{ date: '2031-03-17', routes: [route([
    { orderNo: 'JMS-P-001', scheduledAt: '08:00', scheduledAtDt: '2031-03-17 08:00:00' },
    { orderNo: 'JMS-P-002', scheduledAt: '08:00', scheduledAtDt: '2031-03-18 08:00:00' },
  ])] }], sent, { 'VAN-A|2031-03-17': 'c17', 'VAN-A|2031-03-18': 'c18' });
  assert.deepEqual(twoDays.routes.map((r) => r.polyline), [null, null], 'one route over two days: the line cannot be split per day');
  const none = parseRoutes([{ date: '2031-03-17', routes: [route([{ orderNo: 'JMS-P-001', scheduledAt: '08:00' }], { routePolyline: undefined })] }], sent, { 'VAN-A|2031-03-17': 'c17' });
  assert.equal(none.routes[0].polyline, null, 'not returned (e.g. the account does not give paths)');
});
