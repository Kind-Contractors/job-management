// The Optimise routes dialog (src/components/routePlanning/OptimisePanel.tsx) for BOTH optimisers, rendered to static markup with the
// query cache seeded: provider-aware wording and controls, honest Google privacy text, visits placed out of those eligible, Google's
// reasons for visits it could not fit, visits not sent grouped by reason with what to do, and the plan checks' summary before applying.
// OptimoRoute is retired as an active choice: a server still set to it cannot start anything, but earlier OptimoRoute proposals keep
// their own wording. (Starting, polling and applying are the existing, already-tested paths.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import OptimisePanel from '../src/components/routePlanning/OptimisePanel';
import type { OptimisationRun } from '../src/repository/routeOptimisationRepository';
import type { PlanContext } from '../src/lib/routePlanValidation';
import type { JobRow, Technician } from '../src/domain/types';
import type { CrewDay, RoutePlan, RouteStop, Van } from '../src/domain/routing';

const plan: RoutePlan = {
  id: 'plan-1', periodFrom: '2027-02-01', periodTo: '2027-02-28', status: 'draft', revision: 7, approvedRevision: null, approvedAt: null, approvedBy: null,
  approvalNote: null, publishedAt: null, publishedBy: null, publishResult: null, createdAt: '2027-01-20T09:00:00Z',
};
const range = { from: '2027-02-01', to: '2027-02-28' };
const crew = (id: string, date: string): CrewDay => ({ id, workDate: date, vanId: 'v1', leadTechnicianId: 't1', secondTechnicianId: null, startsAt: null, endsAt: null, notes: null });
const crews = [crew('c9', '2027-02-09'), crew('c10', '2027-02-10')];
const vans: Van[] = [{ id: 'v1', name: 'ZZ Live Van A', registration: null, isActive: true, waterTankLitres: null, ulezCompliant: true, heightM: 2.5, optimorouteDriverExternalId: null, notes: null, capabilityIds: [] }];
const technicians = [{ id: 't1', name: 'Mo', isActive: true } as Technician];
const names: Record<string, [string, number]> = { a: ['Kings Road House', 180], b: ['Warley Court', 40], c: ['Duke Street Offices', 55], d: ['Eastgate Chambers', 95], e: ['Moulsham Lodge', 400], f: ['Forest View', 100] };
const stop = (id: string): RouteStop => ({
  id, planId: 'plan-1', jobId: `j-${id}`, occurrenceKey: id, nominalDate: '2027-02-09', windowFrom: '2027-02-09', windowTo: '2027-02-11', matchFrom: '2027-02-01', matchTo: '2027-02-28',
  crewDayId: null, sequence: null, publishedVisitId: null, locked: false, plannedArrival: null, plannedStart: null, plannedEnd: null, travelMinutes: null, travelKm: null, groupId: null,
});
const stops = Object.keys(names).map(stop);
const jobs = new Map(Object.entries(names).map(([id, [building, price]]) => [`j-${id}`, { id: `j-${id}`, buildingId: 'b', buildingName: building, jobSummary: 'Clean', lifecycleStatus: 'active', pricePerVisit: price } as unknown as JobRow]));
const planContext = {
  stops, crews, vans, capabilities: [], technicianCapabilities: [], technicians, jobs,
  profiles: new Map(Object.keys(names).map((id) => [`j-${id}`, { jobId: `j-${id}`, status: 'approved', duration1pMin: 120, duration2pMin: null, minCrew: 1, windowFrom: null, windowTo: null, requiredCapabilityIds: [], preferredTechnicianId: null, preferenceStrength: null, planningValue: null }])),
  buildingRouting: new Map(), postcodes: new Map(), zones: [],
  settings: { yardAddress: null, yardLat: null, yardLng: null, firstArrival: '07:00', returnBy: '16:00', minRevenueSolo: 400, minRevenuePair: 600, dailyBufferMinutes: 30, maxUtilisationPercent: 90, defaultFlex: {} },
  routes: new Map(),
} as unknown as PlanContext;

const placed = (id: string, seq: number, start: string, end: string) => ({ stop_id: `${id}`, crew_day_id: 'c9', sequence: seq, planned_arrival: start, planned_start: start, planned_end: end, travel_minutes: 10, travel_km: 3 });
const run = (over: Partial<OptimisationRun> = {}): OptimisationRun => ({
  id: 'run-1', planId: 'plan-1', baseRevision: 7, status: 'proposed', mode: 'weekly', provider: 'google', periodFrom: '2027-02-08', periodTo: '2027-02-13',
  excluded: [], warnings: [], sentCount: 4, ordersDeleted: true, errorCode: null, error: null, createdAt: '2027-02-01T10:00:00Z', createdBy: 'luke@test',
  result: {
    stops: [placed('a', 1, '09:00', '11:00'), placed('b', 2, '11:10', '13:10'), placed('c', 3, '13:20', '15:20')],
    routes: [{ crew_day_id: 'c9', leave_yard: '08:35', back_at_yard: '17:10', drive_minutes: 85, distance_km: 72, route_minutes: 515 }],
    unscheduled: ['d'], unscheduled_reasons: { d: ['it does not fit within any allowed crew’s working hours'] },
  },
  ...over,
});

/** The same plan reduced to some visits, each worth the given price (so a day can be made clean). */
const smallContext = (ids: string[], price: number): PlanContext => ({
  ...planContext, stops: stops.filter((x) => ids.includes(x.id)),
  jobs: new Map(ids.map((id) => [`j-${id}`, { ...(jobs.get(`j-${id}`) as object), pricePerVisit: price } as unknown as JobRow])),
}) as PlanContext;

type ProviderSeed = { provider: 'google' | 'optimoroute'; enabled: boolean } | 'checking' | 'error';
function html(opts: { provider?: ProviderSeed; runs?: OptimisationRun[]; revision?: number; context?: PlanContext; stops?: RouteStop[] } = {}): string {
  // retryOnMount false: a query seeded in its error state stays an error in a one-off render (in the browser it retries on open).
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, retryOnMount: false } } });
  qc.setQueryData(['routing', 'optRuns', 'plan-1'], opts.runs ?? []);
  const providerKey = ['routing', 'optimiserProvider'];
  if (opts.provider === 'error') {
    // The provider action failed (or gave an invalid answer): the query is in its error state.
    const q = qc.getQueryCache().build(qc, { queryKey: providerKey, queryFn: async () => { throw new Error('The server gave an unexpected answer about which optimiser is in use.'); } });
    q.setState({ ...q.state, status: 'error', fetchStatus: 'idle', error: new Error('The server gave an unexpected answer about which optimiser is in use.'), errorUpdateCount: 1, errorUpdatedAt: Date.now() });
  } else if (opts.provider !== 'checking') {
    qc.setQueryData(providerKey, opts.provider ?? { provider: 'optimoroute', enabled: true });
  }
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <OptimisePanel plan={{ ...plan, revision: opts.revision ?? plan.revision }} range={range} crews={crews} vans={vans} stops={opts.stops ?? stops} jobs={jobs} technicians={technicians} planContext={opts.context ?? planContext} onClose={() => {}} />
    </QueryClientProvider>,
  );
}
const NOT_SENT = [
  { stop_id: 'e', reason: 'No crew on its dates can do it (needs two people).' },
  { stop_id: 'f', reason: 'Its routing details are not approved.' },
];

test('GOOGLE, before starting: Google wording and honest privacy text; no OptimoRoute-only controls; never claims prices are excluded', () => {
  const h = html({ provider: { provider: 'google', enabled: true } });
  assert.match(h, /data-testid="optimise-provider" data-provider="google"[^>]*>Google</);
  assert.match(h, /precise location \(latitude and longitude\)/);
  assert.match(h, /penalty number worked out from the job&#x27;s value|penalty number worked out from the job's value/);
  assert.match(h, /can still identify a site and what it is worth/);
  assert.doesNotMatch(h, /no names, addresses, contacts or prices/);
  assert.match(h, /<input type="checkbox" checked=""[^>]*\/> Keep each visit on its crew and day \(untick to let flexible visits move between days\)/, 'Google: shown and ticked by default');
  assert.doesNotMatch(h, /Keep each visit on its day/);
  assert.doesNotMatch(h, /Check OptimoRoute set-up/);
  assert.doesNotMatch(h, /OptimoRoute/, 'a Google screen never talks about OptimoRoute');
  assert.match(h, /Optimise this week/);
  assert.doesNotMatch(h, /switched off on the server/);
});

test('OPTIMOROUTE RETIRED: a server still set to OptimoRoute is named, but nothing can be started and no OptimoRoute controls are offered', () => {
  for (const enabled of [true, false]) {
    const h = html({ provider: { provider: 'optimoroute', enabled } });
    assert.match(h, /data-provider="optimoroute"[^>]*>OptimoRoute</);
    assert.match(h, /data-testid="optimise-optimoroute-retired"/);
    assert.match(h, /OptimoRoute is no longer used for route optimisation, so nothing can be started here/);
    assert.match(h, /Earlier OptimoRoute results and saved plans are kept/);
    assert.match(h, /<button[^>]*disabled=""[^>]*>Optimise this week/);
    assert.doesNotMatch(h, /Keep each visit on its|Check OptimoRoute set-up|data-testid="optimise-intro"|data-testid="optimise-off"/);
  }
});

test('SWITCHED OFF: the dialog says so and the start button is disabled', () => {
  const h = html({ provider: { provider: 'google', enabled: false } });
  assert.match(h, /data-testid="optimise-off"/);
  assert.match(h, /with Google is switched off on the server/);
  assert.match(h, /<button[^>]*disabled=""[^>]*>Optimise this week/);
});

test('GOOGLE PROPOSAL: placed of eligible, Google\'s own skip reason, not-sent visits grouped with what to do, and the plan checks before applying', () => {
  const h = html({ provider: { provider: 'google', enabled: true }, runs: [run({ excluded: NOT_SENT })] });
  assert.match(h, /Placed 3 of 4 eligible visits/);
  assert.match(h, /1 Google could not fit/);
  assert.match(h, /2 not sent at all/);
  assert.match(h, /6 visits in these dates were looked at: 4 eligible, 2 not\./);
  // Skipped visit with Google's reason.
  assert.match(h, /Eastgate Chambers - Clean/);
  assert.match(h, /data-testid="optimise-skip-reason"[^>]*> - Google says: it does not fit within any allowed crew’s working hours/);
  // Not sent, grouped, each with an action.
  assert.match(h, /Not sent to Google \(2\)/);
  assert.match(h, /data-group="needs_two"/);
  assert.match(h, /Needs two people, but no crew on its dates has two/);
  assert.match(h, /What to do: Under Crews \(step 2\), add a second person/);
  assert.match(h, /data-group="details_not_approved"/);
  assert.match(h, /What to do: Open the visit(&#x27;|')s Routing details/);
  assert.match(h, /Moulsham Lodge - Clean/);
  // Plan checks before applying.
  assert.match(h, /If you use this route, the plan checks would say/);
  assert.match(h, /data-rule="late_start"/);
  assert.match(h, /data-rule="late_return"/);
  assert.match(h, /data-rule="low_revenue"/);
  assert.match(h, /£275 planned, below the £400 minimum for a solo day/);
  assert.match(h, /Use this route/);
  assert.doesNotMatch(h, /OptimoRoute/);
});

test('PARTIAL PLAN: some placed, some not fitted, one refused - the counts add up and nothing is hidden', () => {
  const h = html({
    provider: { provider: 'google', enabled: true },
    runs: [run({
      sentCount: 6, excluded: NOT_SENT,
      result: {
        stops: [placed('a', 1, '06:10', '08:10'), placed('b', 2, '08:20', '10:20')], routes: [{ crew_day_id: 'c9', leave_yard: '06:00', back_at_yard: '11:00', drive_minutes: 40, distance_km: 30, route_minutes: 300 }],
        unscheduled: ['c', 'd'], outside_dates: [{ stop_id: 'e', scheduled_date: '2027-02-12' }], unscheduled_reasons: { c: ['it would make an allowed crew’s day too long'], d: ['no crew is available for it'] },
      },
    })],
  });
  assert.match(h, /Placed 2 of 6 eligible visits/);
  assert.match(h, /2 Google could not fit/);
  assert.match(h, /1 placed on a day not allowed \(left out\)/);
  assert.match(h, /1 not in Google&#x27;s answer|1 not in Google's answer/, 'six sent, two placed, two not fitted, one refused: one visit is unaccounted for and is said so');
  assert.match(h, /it would make an allowed crew’s day too long/);
  assert.match(h, /no crew is available for it/);
  assert.match(h, /Google placed 1 visit outside the dates allowed/);
});

test('OPTIMOROUTE PROPOSAL: its own wording, no reason for a visit it could not fit, the same placed count, groups and plan checks', () => {
  const h = html({ provider: { provider: 'optimoroute', enabled: true }, runs: [run({ provider: 'optimoroute', excluded: NOT_SENT, result: { ...run().result!, unscheduled_reasons: undefined } })] });
  assert.match(h, /Placed 3 of 4 eligible visits/);
  assert.match(h, /1 OptimoRoute could not fit/);
  assert.match(h, /OptimoRoute could not fit 1 visit; using this route takes it off their crew/);
  assert.match(h, /OptimoRoute gives no reason/);
  assert.doesNotMatch(h, /data-testid="optimise-skip-reason"/);
  assert.match(h, /Not sent to OptimoRoute \(2\)/);
  assert.match(h, /data-group="needs_two"/);
  assert.match(h, /data-testid="optimise-validation"/);
  assert.doesNotMatch(h, /Google/);
});

test('A STALE proposal cannot be used and gets no plan-check summary; a clean one says there is nothing to flag', () => {
  const stale = html({ provider: { provider: 'google', enabled: true }, runs: [run()], revision: 9 });
  assert.match(stale, /The plan has been changed since this was optimised, so it cannot be used/);
  assert.doesNotMatch(stale, /data-testid="optimise-validation"/);
  const clean = html({
    provider: { provider: 'google', enabled: true },
    runs: [run({ result: { stops: [placed('a', 1, '06:40', '08:40'), placed('f', 2, '08:50', '10:50')], routes: [{ crew_day_id: 'c9', leave_yard: '06:30', back_at_yard: '11:15', drive_minutes: 30, distance_km: 20, route_minutes: 285 }], unscheduled: [] }, sentCount: 2 })],
    context: smallContext(['a', 'f'], 300),
  });
  assert.match(clean, /Placed 2 of 2 eligible visits/);
  assert.match(clean, /data-testid="optimise-validation-clear"/);
});

test('A run made by one optimiser while the server is set to the other keeps its own wording and says so', () => {
  const h = html({ provider: { provider: 'optimoroute', enabled: true }, runs: [run({ provider: 'google' })] });
  assert.match(h, /data-provider="google"/);
  assert.match(h, /data-testid="optimise-provider-changed"/);
  assert.match(h, /made with Google, but the server is now set to OptimoRoute/);
});

test('HISTORICAL OptimoRoute proposal while Google is active: shown in its own words, can still be used, and says OptimoRoute is no longer used', () => {
  const h = html({ provider: { provider: 'google', enabled: true }, runs: [run({ provider: 'optimoroute', result: { ...run().result!, unscheduled_reasons: undefined } })] });
  assert.match(h, /data-provider="optimoroute"[^>]*>OptimoRoute</);
  assert.match(h, /OptimoRoute could not fit 1 visit/);
  assert.match(h, /made with OptimoRoute, which is no longer used\. You can still use it/);
  assert.doesNotMatch(h, /data-testid="optimise-optimoroute-retired"/, 'the retired banner is about starting, not about an existing proposal');
  assert.doesNotMatch(h.match(/<button[^>]*>Use this route<\/button>/)![0], /disabled=""/);
});

test('PROVIDER UNKNOWN (the provider action failed or gave an invalid answer): an explicit state, no optimiser named, nothing can be started - not even by falling back to OptimoRoute', () => {
  const h = html({ provider: 'error' });
  assert.match(h, /data-testid="optimise-provider-unknown"/);
  assert.match(h, /Unable to determine active optimiser/);
  assert.match(h, /The server gave an unexpected answer about which optimiser is in use/);
  assert.match(h, /data-testid="optimise-provider-retry"[^>]*>Try again</);
  assert.match(h, /data-provider="unknown"[^>]*>Unknown</);
  assert.match(h, /<button[^>]*disabled=""[^>]*>Optimise this week/);
  // No wording about what is sent, no optimiser-specific controls, and neither name appears as the active one.
  assert.doesNotMatch(h, /data-testid="optimise-intro"/);
  assert.doesNotMatch(h, /Keep each visit on its|Check OptimoRoute set-up|precise location|Only approved routing details/);
  // The explanation itself says neither is known; outside that box neither optimiser is named at all.
  assert.doesNotMatch(h.replace(/<div role="alert"[\s\S]*?<\/button><\/div>/, ''), /OptimoRoute|Google/);
});

test('PROVIDER NOT CONFIRMED YET (still checking): nothing named, nothing can be started', () => {
  const h = html({ provider: 'checking' });
  assert.match(h, /data-testid="optimise-provider-checking"/);
  assert.match(h, /data-provider="checking"[^>]*>Checking…</);
  assert.match(h, /<button[^>]*disabled=""[^>]*>Optimise this week/);
  assert.doesNotMatch(h, /data-testid="optimise-intro"|Keep each visit on its|OptimoRoute|Google/);
});

test('PROVIDER CONFIRMED: Google can start with its own control; a server set to OptimoRoute cannot (the unknown state never appears)', () => {
  const g = html({ provider: { provider: 'google', enabled: true } });
  assert.doesNotMatch(g, /optimise-provider-unknown|optimise-provider-checking|Unable to determine/);
  assert.doesNotMatch(g, /<button[^>]*disabled=""[^>]*>Optimise this week/);
  assert.match(g, /Keep each visit on its crew and day/);
  assert.doesNotMatch(g, /Check OptimoRoute set-up/);
  const o = html({ provider: { provider: 'optimoroute', enabled: true } });
  assert.doesNotMatch(o, /optimise-provider-unknown|Unable to determine/);
  assert.match(o, /<button[^>]*disabled=""[^>]*>Optimise this week/);
  assert.doesNotMatch(o, /Keep each visit on its|Check OptimoRoute set-up/);
});

test('PROVIDER UNKNOWN, but a run is already on screen: the run keeps its own wording and results; starting a new one stays impossible', () => {
  const h = html({ provider: 'error', runs: [run({ excluded: NOT_SENT })] });
  assert.match(h, /Unable to determine active optimiser/);
  assert.match(h, /data-provider="google"[^>]*>Google</);
  assert.match(h, /Placed 3 of 4 eligible visits/);
  assert.doesNotMatch(h, /Optimise this week/, 'no start controls while a proposal is on screen');
});

// ---- keep mode: a placed visit Google could not fit blocks "Use this route" until the manager confirms -------------------------
const placedStops = stops.map((s) => (['a', 'b', 'c', 'd'].includes(s.id) ? { ...s, crewDayId: 'c9' } : s));
const useRoute = (h: string) => h.match(/<button[^>]*>Use this route<\/button>/)![0];

test('KEEP SKIPS (Google, keep mode): a placed visit Google skipped blocks Use this route, says why and how to resolve it', () => {
  const h = html({ provider: { provider: 'google', enabled: true }, runs: [run({ mode: 'daily' })], stops: placedStops });
  assert.match(h, /data-testid="optimise-keep-skipped"/);
  assert.match(h, /Use this route is blocked: 1 placed visit would be taken off its crew-day/);
  assert.match(h, /Google could not fit this visit into its day(&#x27;|’|&rsquo;)s route/);
  assert.match(h, /Eastgate Chambers - Clean/);
  assert.match(h, /discard this proposal, move or lighten that day on the plan board and optimise again - or confirm below/);
  assert.match(h, /<input type="checkbox"(?![^>]*checked)[^>]*data-testid="optimise-keep-skipped-confirm"/, 'not confirmed by default');
  assert.match(useRoute(h), /disabled=""/, 'blocked until the manager decides');
  assert.match(h, /Discard/, 'discarding stays possible');
});

test('KEEP SKIPS: nothing is blocked when Google placed every visit, in weekly mode, for OptimoRoute, or for a skipped visit that was not placed', () => {
  const allPlaced = run({ mode: 'daily', result: { ...run().result!, unscheduled: [], unscheduled_reasons: {} } });
  for (const [label, opts] of [
    ['keep mode, nothing skipped', { provider: { provider: 'google', enabled: true }, runs: [allPlaced], stops: placedStops }],
    ['weekly mode', { provider: { provider: 'google', enabled: true }, runs: [run({ mode: 'weekly' })], stops: placedStops }],
    ['OptimoRoute daily', { provider: { provider: 'optimoroute', enabled: true }, runs: [run({ provider: 'optimoroute', mode: 'daily' })], stops: placedStops }],
    ['skipped visit not placed', { provider: { provider: 'google', enabled: true }, runs: [run({ mode: 'daily' })] }],
  ] as const) {
    const h = html(opts as Parameters<typeof html>[0]);
    assert.doesNotMatch(h, /optimise-keep-skipped/, label);
    assert.doesNotMatch(useRoute(h), /disabled=""/, label);
  }
});

test('KEEP SKIPS: weekly and OptimoRoute keep the old wording that using the route takes the visit off its crew', () => {
  const h = html({ provider: { provider: 'google', enabled: true }, runs: [run({ mode: 'weekly' })], stops: placedStops });
  assert.match(h, /using this route takes it off their crew/);
});
