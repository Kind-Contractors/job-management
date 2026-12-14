// Which map draws which routes: a Google map for EVERY routes source (Google results, hand-made plans, older OptimoRoute plans and
// saved versions), with the restricted browser key; without it, no map and a clear message, and the rest of the page still works.
// OpenStreetMap is no longer used for routes. Stored OptimoRoute driving paths are still drawn (solid); everything else is joined
// with dashed straight lines. Google Route Optimization results never carry a road path.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { buildRouteDays, routesMapKind, type RouteSource } from '../src/lib/routeView';
import { normaliseMapsKey } from '../src/lib/googleMapsConfig';
import GoogleRoutesMap from '../src/components/routePlanning/GoogleRoutesMap';
import RoutesView from '../src/components/routePlanning/RoutesView';
import { routingKeys } from '../src/components/routePlanning/routingQueries';
import type { OptimisationRun } from '../src/repository/routeOptimisationRepository';
import type { CrewDay, RoutePlan, RouteStop, Van } from '../src/domain/routing';

// ---- the rule ---------------------------------------------------------------------------------------------------------------

test('MAP RULE: a Google map whenever the key is configured, no map without it - OpenStreetMap is never an answer', () => {
  assert.equal(routesMapKind({ googleMapsConfigured: true }), 'google');
  assert.equal(routesMapKind({ googleMapsConfigured: false }), 'hidden');
});

test('THE KEY: only a plausible key is used; empty, spaces, junk and non-strings mean no Google map', () => {
  assert.equal(normaliseMapsKey('AIzaSyA-1234567890abcdefghijklmnopqrstu'), 'AIzaSyA-1234567890abcdefghijklmnopqrstu');
  assert.equal(normaliseMapsKey('  AIzaSyA-1234567890abcdefghijklmnopqrstu \n'), 'AIzaSyA-1234567890abcdefghijklmnopqrstu');
  for (const bad of ['', '   ', 'short', 'has spaces in the middle of a long enough key', 'AIza"><script>alert(1)</script>', undefined, null, 42]) assert.equal(normaliseMapsKey(bad), null, String(bad));
});

// ---- the components ---------------------------------------------------------------------------------------------------------

const KEY = 'AIzaSyA-1234567890abcdefghijklmnopqrstu';
const plan: RoutePlan = {
  id: 'plan-1', periodFrom: '2027-02-01', periodTo: '2027-02-28', status: 'draft', revision: 7, approvedRevision: null, approvedAt: null, approvedBy: null,
  approvalNote: null, publishedAt: null, publishedBy: null, publishResult: null, createdAt: '2027-01-20T09:00:00Z',
};
const range = { from: '2027-02-01', to: '2027-02-28' };
const crews: CrewDay[] = [{ id: 'c9', workDate: '2027-02-09', vanId: 'v1', leadTechnicianId: 't1', secondTechnicianId: null, startsAt: null, endsAt: null, notes: null }];
const vans: Van[] = [{ id: 'v1', name: 'ZZ Live Van A', registration: null, isActive: true, waterTankLitres: null, ulezCompliant: true, heightM: 2.5, optimorouteDriverExternalId: null, notes: null, capabilityIds: [] }];
const stop = (id: string, seq: number): RouteStop => ({
  id, planId: 'plan-1', jobId: `j-${id}`, occurrenceKey: id, nominalDate: '2027-02-09', windowFrom: '2027-02-09', windowTo: '2027-02-11', matchFrom: '2027-02-01', matchTo: '2027-02-28',
  crewDayId: 'c9', sequence: seq, publishedVisitId: null, locked: false, plannedArrival: '08:00', plannedStart: '08:00', plannedEnd: '09:00', travelMinutes: 10, travelKm: 3, groupId: null,
});
const settings = { yardAddress: '16 Windsor Road', yardLat: 51.6321, yardLng: 0.290187, firstArrival: '07:00', returnBy: '16:00', minRevenueSolo: 400, minRevenuePair: 600, dailyBufferMinutes: 30, maxUtilisationPercent: 90, defaultFlex: {} };

// A real encoded polyline (precision 5) in the format OptimoRoute stored: three points.
const STORED_PATH = '_p~iF~ps|U_ulLnnqC_mqNvxq`@';
const route = (polyline: string | null) => [{ crewDayId: 'c9', leaveYard: '07:30', backAtYard: '12:00', driveMinutes: 40, distanceKm: 30, routeMinutes: 270, polyline }];
// The map needs coordinates for each stop: the plan rows give each job a building location.
const rows = ['a', 'b'].map((id, i) => ({ job: { id: `j-${id}`, buildingName: `ZZ Building ${id}`, jobSummary: 'Clean', clientName: 'ZZ Client' }, buildingRouting: { lat: 51.5 + i / 100, lng: -0.1 } })) as never[];

function view(opts: { planHasGoogle?: boolean | null; runs?: OptimisationRun[]; mapsKey?: string | null; polyline?: string | null; source?: string }): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(routingKeys.plan(range.from, range.to), plan);
  qc.setQueryData(routingKeys.stops('plan-1'), [stop('a', 1), stop('b', 2)]);
  qc.setQueryData(['routing', 'routes', 'plan-1'], route(opts.polyline ?? null));
  qc.setQueryData(['routing', 'optRuns', 'plan-1'], opts.runs ?? []);
  qc.setQueryData(['routing', 'revisions', 'plan-1'], []);
  qc.setQueryData(routingKeys.crewDays(range.from, range.to), crews);
  qc.setQueryData(routingKeys.vans, vans);
  qc.setQueryData(routingKeys.settings, settings);
  if (opts.planHasGoogle !== null && opts.planHasGoogle !== undefined) qc.setQueryData(['routing', 'planHasGoogle', 'plan-1'], opts.planHasGoogle);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <RoutesView rows={rows} range={range} monthLabel="February 2027" technicians={[{ id: 't1', name: 'Mo' }]} onOpenJob={() => {}} mapsKey={opts.mapsKey} />
    </QueryClientProvider>,
  );
}
// The view's map box and (once its code has loaded) the Google map inside it both say which map they are: count each kind once.
const maps = (h: string) => [...new Set([...h.matchAll(/data-map="(osm|google|none)"/g)].map((m) => m[1]))];
const pathKind = (h: string) => /data-testid="route-path-kind"[^>]*>([^<]*)</.exec(h)?.[1];

test('ROUTES VIEW, hand-made / older OptimoRoute plan + key: a GOOGLE map (not OpenStreetMap), neutral estimate wording, dashed lines', () => {
  const h = view({ planHasGoogle: false, mapsKey: KEY });
  assert.deepEqual(maps(h), ['google']);
  assert.doesNotMatch(h, /data-map="osm"|openstreetmap/i);
  assert.match(h, /Times and distances are estimates made when the plan was optimised/);
  assert.match(h, /Days arranged by hand have no estimated times until they are optimised/);
  assert.doesNotMatch(h, /OptimoRoute&#x27;s estimates/, 'a plan is no longer called OptimoRoute’s just because it is not Google’s');
  assert.equal(pathKind(h), 'Dashed: visits joined in order - not the road (no driving path stored for this day).');
  assert.equal([...h.matchAll(/data-testid="route-stop"/g)].length, 2, 'both visits listed');
});

test('ROUTES VIEW, stored historical OptimoRoute driving path: drawn on the Google map as a road path', () => {
  const h = view({ planHasGoogle: false, mapsKey: KEY, polyline: STORED_PATH });
  assert.deepEqual(maps(h), ['google']);
  assert.equal(pathKind(h), 'Driving path stored from OptimoRoute when this day was optimised.');
});

test('ROUTES VIEW, plan with Google routes + key: a Google map, Google\'s estimates, dashed (no Google road path)', () => {
  const h = view({ planHasGoogle: true, mapsKey: KEY });
  assert.deepEqual(maps(h), ['google']);
  assert.match(h, /Times and distances are Google&#x27;s estimates/);
  assert.equal(pathKind(h), 'Dashed: visits joined in order - not the road (Google road paths are not requested or stored).');
});

test('ROUTES VIEW, an OptimoRoute proposal (historical) is named as OptimoRoute’s and drawn on the Google map', () => {
  const run = {
    id: 'run-o', planId: 'plan-1', baseRevision: 7, status: 'proposed', mode: 'weekly', provider: 'optimoroute', periodFrom: '2027-02-08', periodTo: '2027-02-13',
    excluded: [], warnings: [], sentCount: 2, ordersDeleted: true, errorCode: null, error: null, createdAt: '2027-02-01T10:00:00Z', createdBy: 'luke@test',
    result: { stops: [{ stop_id: 'a', crew_day_id: 'c9', sequence: 1, planned_arrival: '07:00', planned_start: '07:00', planned_end: '08:00', travel_minutes: 10, travel_km: 3 }], routes: [{ crew_day_id: 'c9', leave_yard: '06:30', back_at_yard: '09:00', drive_minutes: 20, distance_km: 10, route_minutes: 150, polyline: STORED_PATH }], unscheduled: [] },
  } as unknown as OptimisationRun;
  // the view starts on "the plan as it is"; the proposal is chosen in the selector - render the source directly through the rule instead
  const days = buildRouteDays({ source: { kind: 'proposal', placements: run.result!.stops, routes: run.result!.routes.map((r) => ({ crewDayId: r.crew_day_id, leaveYard: r.leave_yard, backAtYard: r.back_at_yard, driveMinutes: r.drive_minutes, distanceKm: r.distance_km, routeMinutes: r.route_minutes, polyline: (r as { polyline?: string }).polyline ?? null })) } as RouteSource, crews, vans, technicians: [], facts: new Map([['a', { jobId: 'j-a', buildingName: 'A', jobSummary: '', clientName: '', lat: 51.5, lng: -0.1, published: false }]]), yard: { lat: 51.6321, lng: 0.290187 } });
  assert.equal(days.get('2027-02-09')![0].pathKind, 'road');
  const h = view({ planHasGoogle: false, mapsKey: KEY, runs: [run] });
  assert.match(h, /OptimoRoute proposal [^<]*\(not applied\)/, 'offered in the selector under its own name');
  assert.deepEqual(maps(h), ['google']);
});

test('ROUTES VIEW, NO Maps key: no map and a clear message - the crews, visits and times are still listed', () => {
  for (const planHasGoogle of [false, true, null]) {
    const h = view({ planHasGoogle, mapsKey: null });
    assert.deepEqual(maps(h), ['none']);
    assert.match(h, /data-testid="routes-map-hidden"/);
    assert.match(h, /The map is not available: Google Maps is not set up here \(no restricted browser key\)/);
    assert.equal(pathKind(h), 'Not drawn: the Google map is not set up here.');
    assert.equal([...h.matchAll(/data-testid="route-stop"/g)].length, 2, 'the rest of the page still works');
    assert.doesNotMatch(h, /openstreetmap/i);
  }
});

test('ROUTES VIEW, not yet known whether Google optimised the plan: the map is drawn anyway (it is Google for every source)', () => {
  const h = view({ planHasGoogle: null, mapsKey: KEY });
  assert.deepEqual(maps(h), ['google']);
  assert.doesNotMatch(h, /Checking how this plan was optimised/);
});

test('ROUTE PATHS: a Google result (no stored path) is straight from the yard through the stops; a stored path decodes into a road path', () => {
  const facts = new Map(['a', 'b'].map((id, i) => [id, { jobId: `j-${id}`, buildingName: id, jobSummary: '', clientName: '', lat: 51.5 + i / 100, lng: -0.1, published: false }]));
  const placements = [stop('a', 1), stop('b', 2)].map((x) => ({ stop_id: x.id, crew_day_id: 'c9', sequence: x.sequence, locked: false, planned_arrival: '08:00', planned_start: '08:00', planned_end: '09:00', travel_minutes: 10, travel_km: 3 }));
  const yard = { lat: 51.6321, lng: 0.290187 };
  const straight = buildRouteDays({ source: { kind: 'proposal', placements, routes: route(null) } as RouteSource, crews, vans, technicians: [], facts, yard }).get('2027-02-09')![0];
  assert.equal(straight.pathKind, 'straight');
  assert.deepEqual(straight.path, [[51.6321, 0.290187], [51.5, -0.1], [51.51, -0.1], [51.6321, 0.290187]]);
  const road = buildRouteDays({ source: { kind: 'plan', placements, routes: route(STORED_PATH) } as RouteSource, crews, vans, technicians: [], facts, yard }).get('2027-02-09')![0];
  assert.equal(road.pathKind, 'road');
  assert.deepEqual(road.path, [[38.5, -120.2], [40.7, -120.95], [43.252, -126.453]]);
});

test('GOOGLE MAP COMPONENT: renders its own container (no OpenStreetMap), loads nothing until it is in a browser', () => {
  const h = renderToStaticMarkup(<GoogleRoutesMap crews={[]} yard={{ lat: 51.6321, lng: 0.290187 }} yardLabel="16 Windsor Road" selectedStopId={null} onSelectStop={() => {}} apiKey={KEY} />);
  assert.match(h, /data-testid="google-routes-map" data-map="google"/);
  assert.match(h, /Loading Google Map/);
  assert.doesNotMatch(h, /openstreetmap|leaflet/i);
  assert.doesNotMatch(h, new RegExp(KEY), 'the key is never written into the page by the component itself');
});

// ---- checked in the code itself ---------------------------------------------------------------------------------------------

test('SOURCE GUARDS: Routes never uses OpenStreetMap; Google results never carry a road path; the Google map draws routeView’s path', () => {
  const view = readFileSync('src/components/routePlanning/RoutesView.tsx', 'utf8');
  assert.doesNotMatch(view, /\.\/RoutesMap'|<RoutesMap\b|leaflet|openstreetmap|data-map="osm"/i, 'the Routes view no longer loads the OpenStreetMap map');
  const gmap = readFileSync('src/components/routePlanning/GoogleRoutesMap.tsx', 'utf8');
  assert.match(gmap, /c\.path\.map/, 'it draws the path routeView worked out (a stored road path, or the straight joins)');
  assert.doesNotMatch(gmap, /decodePolyline|fetch\(|directions|DirectionsService|computeRoutes/i, 'no road geometry is requested from Google');
  const relay = readFileSync('services/route-optimization-relay/src/relay.ts', 'utf8');
  assert.match(relay, /populatePolylines: false/, 'no road path is asked of Google Route Optimization');
  const google = readFileSync('supabase/functions/_shared/googleRouteMapping.ts', 'utf8');
  assert.match(google, /polyline: null/, 'a Google proposal never stores a road path');
  const keyFile = readFileSync('src/lib/googleMapsConfig.ts', 'utf8');
  assert.match(keyFile, /VITE_GOOGLE_MAPS_API_KEY/);
  assert.doesNotMatch(readFileSync('.env.example', 'utf8'), /AIza/, 'no real key in the example file');
});
