// What the Optimise dialog tells the manager about a proposal (src/lib/optimiseReview.ts), whichever optimiser made it:
// honest wording about what is sent, visits placed out of those eligible, visits not sent grouped by reason with what to do,
// and what the plan checks would say if the proposal were applied (low revenue, late start, late return, over-utilised day...).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyProposalToContext, classifyExcluded, groupExcluded, keepDaysByDefault, keepModeSkippedPlaced, keepDaysMode, KEEP_DAYS_LABEL, placedSummary, providerCopy, reviewProposal, PROVIDER_COPY, type ProposalResultIn,
} from '../src/lib/optimiseReview';
import type { PlanContext } from '../src/lib/routePlanValidation';
import type { Technician } from '../src/domain/types';

// ---- wording -------------------------------------------------------------------------------------------------------------

test('WORDING: Google says plainly that precise locations and value-based numbers are sent; it never claims prices or everything sensitive are excluded', () => {
  const g = providerCopy('google').intro;
  assert.match(g, /precise location \(latitude and longitude\)/);
  assert.match(g, /penalty number worked out from the job's value/);
  assert.match(g, /price per visit, or planning value, rounded to the nearest £10/);
  assert.match(g, /not sent names, addresses, contacts, notes, access details or job ids/);
  assert.match(g, /can still identify a site and what it is worth/);
  assert.match(g, /only test records are sent until real data is switched on/);
  assert.doesNotMatch(g, /no names, addresses, contacts or prices/i, 'that claim is OptimoRoute\'s, and false for Google');
  assert.doesNotMatch(g, /no (sensitive|personal) data|nothing sensitive|anonymous|anonymised/i);
});

test('WORDING: OptimoRoute keeps exactly the words it always had', () => {
  assert.equal(
    PROVIDER_COPY.optimoroute.intro,
    'OptimoRoute orders each crew\'s visits and estimates driving and arrival times. Only approved routing details are sent (coordinates, minutes on site, dates, fixed times) - no names, addresses, contacts or prices.',
  );
  assert.deepEqual(
    [PROVIDER_COPY.optimoroute.working, PROVIDER_COPY.optimoroute.notSent, PROVIDER_COPY.optimoroute.placedNothing, PROVIDER_COPY.optimoroute.couldNotFit, PROVIDER_COPY.optimoroute.outsideDates],
    ['OptimoRoute is working on', 'Not sent to OptimoRoute', 'OptimoRoute placed nothing.', 'OptimoRoute could not fit', 'OptimoRoute placed'],
  );
  assert.equal(providerCopy('google').name, 'Google');
});

// ---- visits not sent, grouped ----------------------------------------------------------------------------------------------

const EIGHT = [
  { stop_id: 'harlow', reason: 'The building has no coordinates.' },
  { stop_id: 'zz9', reason: 'Not a ZZ E2E test record - sending other jobs to Google is not switched on yet.' },
  { stop_id: 'moulsham', reason: 'No crew on its dates can do it (needs two people).' },
  { stop_id: 'forest', reason: 'Its routing details are not approved.' },
  { stop_id: 'victoria', reason: 'No crew on its dates can do it (needs two people).' },
  { stop_id: 'quay', reason: 'No crew on its dates can do it (needs two people).' },
  { stop_id: 'shad', reason: 'No crew on its dates can do it (needs two people).' },
  { stop_id: 'essex', reason: 'Not a ZZ E2E test record - sending other jobs to Google is not switched on yet.' },
];

test('NOT SENT: the eight real excluded visits fall into four groups, each with what to do; fixable ones first, "not a test record" last', () => {
  const groups = groupExcluded(EIGHT, 'google');
  assert.deepEqual(groups.map((g) => [g.key, g.stopIds.length]), [['needs_two', 4], ['no_location', 1], ['details_not_approved', 1], ['not_test_record', 2]]);
  assert.deepEqual(groups[0].stopIds, ['moulsham', 'victoria', 'quay', 'shad']);
  assert.match(groups[0].action, /Crews \(step 2\), add a second person/);
  assert.match(groups[1].action, /Building locations/);
  assert.match(groups[2].action, /Save and approve/);
  assert.match(groups[3].action, /Real jobs are not sent to Google yet/);
  assert.equal(groups.every((g) => g.action.length > 10), true);
  assert.equal(groups.flatMap((g) => g.stopIds).length, 8, 'no visit is lost in grouping');
});

test('NOT SENT: every other reason the optimisers give has a group and an action; an unknown reason is kept as it was, never dropped', () => {
  const cases: [string, string][] = [
    ['The job is no longer active.', 'inactive'],
    ['Its fixed time and the site opening hours do not overlap.', 'time_vs_site_hours'],
    ['It is locked to a crew that cannot be used (an inactive van or someone inactive).', 'locked_unusable'],
    ['It is locked to a crew OptimoRoute cannot use (van without a driver ID, or someone inactive).', 'locked_unusable'],
    ['It has no time on site for that crew size.', 'no_duration'],
    ['No crew is out on any of its allowed dates.', 'no_crew_on_dates'],
    ['No crew on its dates can do it (the van does not carry WFP).', 'needs_equipment'],
    ['No crew on its dates can do it (nobody on the crew holds IPAF).', 'needs_ticket'],
    ['No crew on its dates can do it (it must be done by a named technician).', 'named_technician'],
    ['No crew on its dates can do it (the van is too tall for the site).', 'van_too_tall'],
    ['Too many different crew restrictions in one optimisation - optimise fewer days, or place it by hand.', 'too_many_restrictions'],
    ['Weekly planning is not available on this OptimoRoute account - put it on a day first, then optimise.', 'other_account'],
  ];
  for (const [reason, key] of cases) assert.equal(classifyExcluded(reason, 'google').key, key, reason);
  const odd = classifyExcluded('Something nobody foresaw.', 'google');
  assert.equal(odd.title, 'Something nobody foresaw.');
  assert.match(odd.action, /by hand/);
  assert.match(classifyExcluded('Not a test record - sending real jobs to OptimoRoute is not switched on yet.', 'optimoroute').action, /not sent to OptimoRoute yet/);
});

// ---- placed against eligible -------------------------------------------------------------------------------------------------

test('PLACED OF ELIGIBLE: all placed; and a partial plan (some not fitted, one refused, one missing) adds up', () => {
  const stop = (id: string) => ({ stop_id: id, crew_day_id: 'c', sequence: 1, planned_arrival: null, planned_start: null, planned_end: null, travel_minutes: null, travel_km: null });
  const all: ProposalResultIn = { stops: Array.from({ length: 14 }, (_, i) => stop(`s${i}`)), routes: [], unscheduled: [] };
  assert.deepEqual(placedSummary({ sentCount: 14, excluded: EIGHT, result: all }), { eligible: 14, placed: 14, unplaced: 0, refused: 0, missing: 0, notSent: 8, considered: 22 });
  const partial: ProposalResultIn = { stops: Array.from({ length: 9 }, (_, i) => stop(`s${i}`)), routes: [], unscheduled: ['a', 'b', 'c'], outside_dates: [{ stop_id: 'd', scheduled_date: '2027-02-12' }] };
  const s = placedSummary({ sentCount: 14, excluded: EIGHT, result: partial });
  assert.deepEqual([s.placed, s.unplaced, s.refused, s.missing, s.eligible], [9, 3, 1, 1, 14]);
  assert.equal(s.placed + s.unplaced + s.refused + s.missing, s.eligible);
});

// ---- what the plan checks would say --------------------------------------------------------------------------------------------

const settings = { yardAddress: null, yardLat: null, yardLng: null, firstArrival: '07:00', returnBy: '16:00', minRevenueSolo: 400, minRevenuePair: 600, dailyBufferMinutes: 30, maxUtilisationPercent: 90, defaultFlex: {} };
const tech = (id: string): Technician => ({ id, name: id, isActive: true }) as Technician;
const mkCrew = (id: string, date: string, second: string | null = null) => ({ id, workDate: date, vanId: 'v1', leadTechnicianId: 't1', secondTechnicianId: second, startsAt: null, endsAt: null, notes: null });
function plan(prices: Record<string, number>, minutes: number, over: Partial<PlanContext> = {}): PlanContext {
  const ids = Object.keys(prices);
  const stops = ids.map((id, i) => ({
    id, planId: 'p', jobId: `j-${id}`, occurrenceKey: id, nominalDate: '2027-02-09', windowFrom: '2027-02-09', windowTo: '2027-02-11', matchFrom: '2027-02-01', matchTo: '2027-02-28',
    crewDayId: null as string | null, sequence: null as number | null, publishedVisitId: null, locked: false, plannedArrival: null, plannedStart: null, plannedEnd: null, travelMinutes: null, travelKm: null, groupId: null, _i: i,
  }));
  return {
    stops, crews: [mkCrew('c9', '2027-02-09'), mkCrew('c10', '2027-02-10')],
    vans: [{ id: 'v1', name: 'Van A', isActive: true, ulezCompliant: true, heightM: 2, capabilityIds: [] }], capabilities: [], technicianCapabilities: [], technicians: [tech('t1'), tech('t2')],
    jobs: new Map(ids.map((id) => [`j-${id}`, { id: `j-${id}`, buildingId: 'b', lifecycleStatus: 'active', pricePerVisit: prices[id] }])),
    profiles: new Map(ids.map((id) => [`j-${id}`, { jobId: `j-${id}`, status: 'approved', duration1pMin: minutes, duration2pMin: null, minCrew: 1, windowFrom: null, windowTo: null, requiredCapabilityIds: [], preferredTechnicianId: null, preferenceStrength: null, planningValue: null }])),
    buildingRouting: new Map(), postcodes: new Map(), zones: [], settings, routes: new Map(),
    ...over,
  } as unknown as PlanContext;
}
const placeStop = (id: string, crew: string, seq: number, start: string, end: string) => ({ stop_id: id, crew_day_id: crew, sequence: seq, planned_arrival: start, planned_start: start, planned_end: end, travel_minutes: 10, travel_km: 3 });
const route = (crew: string, leave: string, back: string) => ({ crew_day_id: crew, leave_yard: leave, back_at_yard: back, drive_minutes: 85, distance_km: 72, route_minutes: 300 });

test('REVIEW: a V001-like proposal flags low revenue, a late start, a late return and an over-long day - all as warnings; untouched days are not mentioned', () => {
  // Four visits worth £370 on one day, two hours each (480 min against 456 usable), first at 09:00, back at 17:10.
  const ctx = plan({ a: 180, b: 40, c: 55, d: 95, other: 500 }, 120);
  const result: ProposalResultIn = {
    stops: [placeStop('a', 'c9', 1, '09:00', '11:00'), placeStop('b', 'c9', 2, '11:10', '13:10'), placeStop('c', 'c9', 3, '13:20', '15:20'), placeStop('d', 'c9', 4, '15:30', '17:30')],
    routes: [route('c9', '08:35', '17:10')], unscheduled: [],
  };
  const r = reviewProposal(ctx, result);
  assert.deepEqual(r.blocking, []);
  assert.deepEqual(r.byRule.map((x) => x.rule).sort(), ['day_too_long', 'late_return', 'late_start', 'low_revenue', 'unplaced']);
  const text = r.warnings.map((w) => w.message).join('\n');
  assert.match(text, /first visit starts at 09:00, after 07:00/);
  assert.match(text, /£370 planned, below the £400 minimum for a solo day/);
  assert.match(text, /back at the yard about 17:10, after 16:00/);
  assert.match(text, /480 min on site against 7h 36m|on site against/);
  assert.equal(r.warnings.find((w) => w.rule === 'low_revenue')!.label, 'Low revenue');
  assert.equal(r.warnings.filter((w) => w.rule !== 'unplaced').every((w) => w.isNew), true, 'none of the day problems was there before');
  assert.equal(r.warnings.find((w) => w.rule === 'unplaced')!.isNew, false, 'the unrelated visit was already not placed');
  // The unrelated, still unplaced visit is counted as plan-wide "not placed", never as a day problem.
  assert.equal(r.warnings.filter((w) => w.crewDayId === 'c10').length, 0);
});

test('REVIEW: a good proposal is clear; the same flags already on the plan are marked "already there", not new', () => {
  const ctx = plan({ a: 300, b: 300 }, 60);
  const good: ProposalResultIn = { stops: [placeStop('a', 'c9', 1, '06:40', '07:40'), placeStop('b', 'c9', 2, '08:00', '09:00')], routes: [route('c9', '06:30', '09:30')], unscheduled: [] };
  const clear = reviewProposal(ctx, good);
  assert.deepEqual([clear.blocking.length, clear.warnings.length], [0, 0]);
  // A day already late before: the proposal that keeps it late reports it, not as new.
  const late = plan({ a: 300, b: 300 }, 60, { routes: new Map([['c9', { crewDayId: 'c9', leaveYard: '09:00', backAtYard: '12:00', driveMinutes: 10, distanceKm: 3, routeMinutes: 180, polyline: null }]]) });
  late.stops = late.stops.map((s, i) => ({ ...s, crewDayId: 'c9', sequence: i + 1, plannedStart: i === 0 ? '09:30' : '10:45', plannedEnd: i === 0 ? '10:30' : '11:45', plannedArrival: i === 0 ? '09:30' : '10:45' }));
  const kept = reviewProposal(late, { stops: [placeStop('a', 'c9', 1, '09:35', '10:35'), placeStop('b', 'c9', 2, '10:50', '11:50')], routes: [route('c9', '09:00', '12:10')], unscheduled: [] });
  const ls = kept.warnings.find((w) => w.rule === 'late_start')!;
  assert.equal(ls.isNew, false);
});

test('REVIEW: a visit the proposal puts on a crew that cannot do it would block approval - shown before applying', () => {
  const ctx = plan({ a: 500 }, 60);
  (ctx.profiles.get('j-a') as { minCrew: number }).minCrew = 2;
  const r = reviewProposal(ctx, { stops: [placeStop('a', 'c9', 1, '07:00', '08:00')], routes: [route('c9', '06:30', '08:30')], unscheduled: [] });
  assert.deepEqual(r.blocking.map((b) => b.rule), ['needs_two']);
});

test('APPLYING (as the plan checks see it): only touched crew-days change - others keep their routes and times; left-behind visits lose their times; unplaced ones come off', () => {
  const ctx = plan({ a: 100, b: 100, c: 100, d: 100 }, 60);
  const stamp = (id: string, crew: string, seq: number, t: string) => { const s = ctx.stops.find((x) => x.id === id)!; Object.assign(s, { crewDayId: crew, sequence: seq, plannedStart: t, plannedArrival: t, plannedEnd: '10:00', travelMinutes: 5, travelKm: 1 }); };
  stamp('a', 'c9', 1, '08:00'); stamp('b', 'c9', 2, '09:00'); stamp('c', 'c10', 1, '08:00'); stamp('d', 'c10', 2, '09:00');
  ctx.routes = new Map([
    ['c9', { crewDayId: 'c9', leaveYard: '07:00', backAtYard: '11:00', driveMinutes: 1, distanceKm: 1, routeMinutes: 1, polyline: null }],
    ['c10', { crewDayId: 'c10', leaveYard: '07:10', backAtYard: '12:00', driveMinutes: 2, distanceKm: 2, routeMinutes: 2, polyline: null }],
  ]);
  // The proposal re-places only 'a' (c9) and takes 'd' off its crew; 'b' is left on c9, 'c' on c10.
  const { ctx: after, touched } = applyProposalToContext(ctx, { stops: [placeStop('a', 'c9', 1, '07:30', '08:30')], routes: [route('c9', '07:00', '09:00')], unscheduled: ['d'] });
  assert.deepEqual([...touched].sort(), ['c10', 'c9'], 'd came off c10, so c10 is touched too');
  const s = (id: string) => after.stops.find((x) => x.id === id)!;
  assert.deepEqual([s('a').plannedStart, s('a').crewDayId], ['07:30', 'c9']);
  assert.deepEqual([s('b').crewDayId, s('b').plannedStart, s('b').travelMinutes], ['c9', null, null], 'left behind on a touched day: order kept, times gone');
  assert.deepEqual([s('c').crewDayId, s('c').plannedStart], ['c10', null], 'c10 was touched (d left it): its remaining visit loses its time too');
  assert.deepEqual([s('d').crewDayId, s('d').sequence, s('d').plannedStart], [null, null, null]);
  assert.deepEqual([...after.routes!.keys()], ['c9'], 'c10\'s estimate is gone with its visits changing; c9 has the new one');
  assert.equal(after.routes!.get('c9')!.backAtYard, '09:00');
  // A day the proposal does not touch is left exactly alone.
  const only = applyProposalToContext(ctx, { stops: [placeStop('a', 'c9', 1, '07:30', '08:30')], routes: [route('c9', '07:00', '09:00')], unscheduled: [] });
  assert.equal(only.ctx.routes!.get('c10')!.backAtYard, '12:00');
  assert.equal(only.ctx.stops.find((x) => x.id === 'c')!.plannedStart, '08:00');
  // The input plan is never changed.
  assert.equal(ctx.stops.find((x) => x.id === 'a')!.plannedStart, '08:00');
});

test('KEEP ON CREW-DAY: the new exclusion reasons get their own plain titles and actions (not the generic "no crew has two")', () => {
  const g = (r: string) => classifyExcluded(r, 'google');
  const unplaced = g('It is not placed on a crew-day yet - place it on the Plan tab first, or untick "Keep each visit on its crew and day".');
  assert.equal(unplaced.key, 'not_placed_yet');
  assert.match(unplaced.action, /Place it on a crew-day on the plan board \(step 2\)/);
  assert.equal(g('It is placed on a day outside its allowed dates.').key, 'placed_outside_dates');
  assert.equal(g('It is placed on a crew that cannot be used (an inactive van or someone inactive).').key, 'placed_crew_unusable');
  const c = g('The crew it is placed on cannot do it (it needs two people).');
  assert.equal(c.key, 'placed_crew_cannot');
  assert.match(c.action, /untick/);
});

test('KEEP-DAYS DEFAULT: Google keeps by default, OptimoRoute does not; the box sends daily (keep) or weekly (allow changes)', () => {
  assert.equal(keepDaysByDefault('google'), true);
  assert.equal(keepDaysByDefault('optimoroute'), false);
  assert.equal(keepDaysMode(true), 'daily');
  assert.equal(keepDaysMode(false), 'weekly');
  assert.equal(KEEP_DAYS_LABEL.optimoroute, 'Keep each visit on its day (order and vans only)', 'the OptimoRoute wording is unchanged');
  assert.match(KEEP_DAYS_LABEL.google, /crew and day/);
});

// ---- keep mode: placed visits Google could not fit ----------------------------------------------------------------------------

test('KEEP SKIPS: only a Google keep-mode (daily) run flags placed visits it skipped; weekly and OptimoRoute are unchanged', () => {
  const stops = [
    { id: 'placed', crewDayId: 'c9' }, { id: 'placed2', crewDayId: 'c10' }, { id: 'unplaced', crewDayId: null },
    { id: 'published', crewDayId: 'c9', publishedVisitId: 'v1' }, { id: 'excluded', crewDayId: 'c9' }, { id: 'locked', crewDayId: 'c9' },
  ];
  // excluded (not sent) and locked visits are never in unscheduled; an unplaced one can't be skipped in keep mode, but is ignored anyway
  const result = { unscheduled: ['placed', 'placed2', 'unplaced', 'published'] };
  assert.deepEqual(keepModeSkippedPlaced({ provider: 'google', mode: 'daily' }, result, stops), ['placed', 'placed2']);
  assert.deepEqual(keepModeSkippedPlaced({ provider: 'google', mode: 'weekly' }, result, stops), [], 'weekly: day changes allowed, behaviour unchanged');
  assert.deepEqual(keepModeSkippedPlaced({ provider: 'google', mode: null }, result, stops), []);
  assert.deepEqual(keepModeSkippedPlaced({ provider: 'optimoroute', mode: 'daily' }, result, stops), [], 'OptimoRoute: behaviour unchanged');
  assert.deepEqual(keepModeSkippedPlaced({ provider: 'google', mode: 'daily' }, { unscheduled: [] }, stops), []);
});

test('APPLY PREVIEW (unchanged rule, now pinned by tests): a skipped visit is unplaced; a visit not sent stays on its day; untouched days keep everything', () => {
  const ctx = plan({ a: 100, b: 100, c: 100, x: 100, y: 100 }, 60);
  const put = (id: string, crew: string, seq: number, start: string) => ({ crewDayId: crew, sequence: seq, plannedArrival: start, plannedStart: start, plannedEnd: start, travelMinutes: 5, travelKm: 1 });
  const at: Record<string, ReturnType<typeof put>> = { a: put('a', 'c9', 1, '07:00'), b: put('b', 'c9', 2, '08:00'), c: put('c', 'c9', 3, '09:00'), x: put('x', 'c10', 1, '07:30'), y: put('y', 'c10', 2, '09:30') };
  const placedCtx = { ...ctx, stops: ctx.stops.map((s) => ({ ...s, ...at[s.id] })), routes: new Map([['c10', { crewDayId: 'c10', leaveYard: '06:30', backAtYard: '11:00', driveMinutes: 40, distanceKm: 20, routeMinutes: 270, polyline: null }]]) } as PlanContext;
  // Google kept a on c9, skipped b (unscheduled); c was not sent at all (excluded). c10 is not part of the proposal.
  const result: ProposalResultIn = { stops: [placeStop('a', 'c9', 1, '07:05', '08:05')], routes: [route('c9', '06:45', '08:30')], unscheduled: ['b'] };
  const { ctx: after, touched } = applyProposalToContext(placedCtx, result);
  const by = (id: string) => after.stops.find((s) => s.id === id)!;
  assert.equal(by('b').crewDayId, null, 'the skipped visit would be taken off its crew-day - which is why keep mode now blocks it');
  assert.equal(by('c').crewDayId, 'c9', 'a visit not sent stays on its day');
  assert.equal(by('c').plannedStart, null, '... but loses its estimated times, because its day was re-routed');
  assert.deepEqual([...touched].sort(), ['c9']);
  assert.deepEqual(['x', 'y'].map((id) => [by(id).crewDayId, by(id).plannedStart]), [['c10', '07:30'], ['c10', '09:30']], 'an untouched day keeps its visits and times');
  assert.equal(after.routes!.get('c10')!.backAtYard, '11:00', '... and its route estimate');
});
