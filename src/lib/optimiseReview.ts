import type { CrewDayRoute, RouteStop } from '../domain/routing';
import { validateRoutePlan, type PlanContext, type PlanIssue } from './routePlanValidation';

/**
 * What the Optimise dialog tells the manager about a proposal, whichever optimiser made it (Google or OptimoRoute): the wording,
 * how many visits were placed out of those eligible, the visits not sent grouped by reason with what to do about each, the
 * reasons for visits the optimiser could not fit, and what the plan checks would say if the proposal were applied. Pure - nothing
 * here reads or writes anything.
 */

export type OptimiserProvider = 'google' | 'optimoroute';

export interface ProposalStopIn {
  stop_id: string; crew_day_id: string; sequence: number; planned_arrival: string | null; planned_start: string | null; planned_end: string | null;
  travel_minutes: number | null; travel_km: number | null; locked?: boolean;
}
export interface ProposalRouteIn {
  crew_day_id: string; leave_yard: string | null; back_at_yard: string | null; drive_minutes: number | null; distance_km: number | null; route_minutes: number | null;
}
export interface ProposalResultIn {
  stops: ProposalStopIn[]; routes: ProposalRouteIn[]; unscheduled: string[];
  outside_dates?: { stop_id: string; scheduled_date: string }[];
  /** Google only: why each visit it could not place was left out, in plain words. */
  unscheduled_reasons?: Record<string, string[]>;
}

// ---- wording -------------------------------------------------------------------------------------------------------------

export interface ProviderCopy {
  name: string;
  /** The paragraph under the dialog title: what is sent, and what is not. */
  intro: string;
  working: string;
  notSent: string;
  placedNothing: string;
  couldNotFit: string;
  outsideDates: string;
}

/**
 * Google's wording is deliberately plain about what leaves the building: exact building locations and a number worked out from
 * each job's value are sent. (OptimoRoute's wording is unchanged: it was never sent a value.)
 */
export const PROVIDER_COPY: Record<OptimiserProvider, ProviderCopy> = {
  optimoroute: {
    name: 'OptimoRoute',
    intro: 'OptimoRoute orders each crew\'s visits and estimates driving and arrival times. Only approved routing details are sent (coordinates, minutes on site, dates, fixed times) - no names, addresses, contacts or prices.',
    working: 'OptimoRoute is working on',
    notSent: 'Not sent to OptimoRoute',
    placedNothing: 'OptimoRoute placed nothing.',
    couldNotFit: 'OptimoRoute could not fit',
    outsideDates: 'OptimoRoute placed',
  },
  google: {
    name: 'Google',
    intro: 'Google Route Optimization orders each crew\'s visits and estimates driving and arrival times. For each visit it is sent the building\'s precise location (latitude and longitude), the minutes on site, any fixed arrival time, which crews may do it, and a penalty number worked out from the job\'s value (its price per visit, or planning value, rounded to the nearest £10); for each crew, the yard\'s location, working hours and cost settings. It is not sent names, addresses, contacts, notes, access details or job ids. A precise location and a value-based number can still identify a site and what it is worth, so only test records are sent until real data is switched on.',
    working: 'Google is working on',
    notSent: 'Not sent to Google',
    placedNothing: 'Google placed nothing.',
    couldNotFit: 'Google could not fit',
    outsideDates: 'Google placed',
  },
};
export const providerCopy = (p: OptimiserProvider): ProviderCopy => PROVIDER_COPY[p];

/**
 * "Keep each visit on its day" (OptimoRoute) / "...on its crew and day" (Google). OptimoRoute: off unless ticked (as it always was).
 * Google: ON unless the manager unticks it - day changes are an explicit choice. The same box sends 'daily' (keep) or 'weekly' (allow changes).
 */
export const keepDaysByDefault = (p: OptimiserProvider): boolean => p === 'google';
export const keepDaysMode = (keep: boolean): 'daily' | 'weekly' => (keep ? 'daily' : 'weekly');
export const KEEP_DAYS_LABEL: Record<OptimiserProvider, string> = {
  optimoroute: 'Keep each visit on its day (order and vans only)',
  google: 'Keep each visit on its crew and day (untick to let flexible visits move between days)',
};

// ---- visits not sent, grouped by reason ----------------------------------------------------------------------------------

export interface ExcludedGroup {
  key: string;
  title: string;
  /** What the manager can do about it. */
  action: string;
  stopIds: string[];
  /** The exact reasons given (one group can hold several wordings). */
  reasons: string[];
}

interface Rule { key: string; test: RegExp; title: string; action: string }
const RULES: Rule[] = [
  { key: 'not_placed_yet', test: /not placed on a crew-day yet/i, title: 'Not placed on a day yet', action: 'Place it on a crew-day on the plan board (step 2), or untick "Keep each visit on its crew and day" so Google may place it.' },
  { key: 'placed_outside_dates', test: /placed on a day outside its allowed dates/i, title: 'Placed on a day outside its allowed dates', action: 'Move it to a day inside its dates on the plan board (step 2), or fix its dates.' },
  { key: 'placed_crew_unusable', test: /placed on a crew that cannot be used/i, title: 'Placed on a crew that cannot be used', action: 'Fix that crew-day (an inactive van or person) or move the visit to another crew.' },
  { key: 'placed_crew_cannot', test: /crew it is placed on cannot do it/i, title: 'The crew it is placed on cannot do it', action: 'Move it to a crew that can (plan board, step 2), fix the requirement in Routing details, or untick "Keep each visit on its crew and day".' },
  { key: 'details_not_approved', test: /routing details are not approved/i, title: 'Routing details not approved', action: 'Open the visit\'s Routing details (Check readiness) and press Save and approve.' },
  { key: 'no_location', test: /no coordinates/i, title: 'No location', action: 'Building Details > Edit building: look up the postcode (or enter the coordinates), then save. Planning settings > Building locations lists every building without one.' },
  { key: 'needs_two', test: /needs two people/i, title: 'Needs two people, but no crew on its dates has two', action: 'Under Crews (step 2), add a second person to a crew on one of its allowed dates.' },
  { key: 'needs_equipment', test: /does not carry/i, title: 'Needs equipment no van on its dates carries', action: 'Put a van that carries it out on one of its allowed dates (Crews, step 2), or add the equipment to a van in Setup.' },
  { key: 'needs_ticket', test: /nobody on the crew holds/i, title: 'Needs a ticket nobody on its dates holds', action: 'Crew someone who holds it (valid on that date) on one of its allowed dates, or update the ticket in Setup.' },
  { key: 'named_technician', test: /named technician/i, title: 'Must be done by a named technician who is not out', action: 'Crew that technician on one of its allowed dates, or change the requirement in Routing details.' },
  { key: 'van_too_tall', test: /too tall/i, title: 'Van too tall for the site', action: 'Use a lower van on one of its dates, or correct the site\'s height limit.' },
  { key: 'no_crew_on_dates', test: /no crew is out on any of its allowed dates/i, title: 'No crew out on its allowed dates', action: 'Add crews on its dates (Crews, step 2), or move its allowed dates.' },
  { key: 'no_duration', test: /no time on site/i, title: 'No time on site for the crew', action: 'Fill in the minutes for that crew size in Routing details, then approve.' },
  { key: 'time_vs_site_hours', test: /fixed time and the site opening hours do not overlap/i, title: 'Fixed arrival time outside the site\'s opening hours', action: 'Change the arrival window in Routing details, or the building\'s opening hours.' },
  { key: 'locked_unusable', test: /locked to a crew/i, title: 'Locked to a crew that cannot be used', action: 'Unlock it on the plan board (step 2), or fix the crew (an inactive van or person).' },
  { key: 'inactive', test: /job is no longer active/i, title: 'Job no longer active', action: 'Reactivate the job, or take the visit out of the plan.' },
  { key: 'other_account', test: /weekly planning is not available/i, title: 'Needs placing on a day first', action: 'Put it on a day on the plan board (step 2), then optimise.' },
  { key: 'too_many_restrictions', test: /too many different crew restrictions/i, title: 'Too many different crew restrictions in one run', action: 'Optimise fewer days at a time, or place it by hand.' },
];

/** Why a visit was not sent, as a group with what to do about it. Reasons are classified by their wording; unknown ones stay listed as they were. */
export function classifyExcluded(reason: string, provider: OptimiserProvider): { key: string; title: string; action: string } {
  if (/not a (zz e2e )?test record/i.test(reason)) {
    return {
      key: 'not_test_record', title: 'Not a test record',
      action: `Real jobs are not sent to ${PROVIDER_COPY[provider].name} yet - that stays off until the privacy review is signed off. Nothing to do now; place it by hand.`,
    };
  }
  const rule = RULES.find((r) => r.test.test(reason));
  return rule ? { key: rule.key, title: rule.title, action: rule.action } : { key: `other:${reason}`, title: reason, action: 'Place it by hand on the plan board (step 2).' };
}

export function groupExcluded(excluded: { stop_id: string; reason: string }[], provider: OptimiserProvider): ExcludedGroup[] {
  const groups = new Map<string, ExcludedGroup>();
  for (const e of excluded) {
    const c = classifyExcluded(e.reason, provider);
    const g = groups.get(c.key) ?? { key: c.key, title: c.title, action: c.action, stopIds: [], reasons: [] };
    g.stopIds.push(e.stop_id);
    if (!g.reasons.includes(e.reason)) g.reasons.push(e.reason);
    groups.set(c.key, g);
  }
  // Fixable-by-the-manager reasons first; "not a test record" last (nothing to do about it).
  const rank = (g: ExcludedGroup) => (g.key === 'not_test_record' ? 2 : g.key.startsWith('other:') ? 1 : 0);
  return [...groups.values()].sort((a, b) => rank(a) - rank(b) || b.stopIds.length - a.stopIds.length || a.title.localeCompare(b.title));
}

// ---- placed against eligible ---------------------------------------------------------------------------------------------

export interface PlacedSummary {
  /** Visits sent to the optimiser: the eligible ones. */
  eligible: number;
  placed: number;
  /** Sent but not fitted. */
  unplaced: number;
  /** Placed on a day it was not allowed (or a locked one moved): refused. */
  refused: number;
  /** Sent, and not in the answer at all (should be 0). */
  missing: number;
  /** Not eligible at all (see the groups). */
  notSent: number;
  /** Every visit the run looked at: eligible + not sent. */
  considered: number;
}
export function placedSummary(input: { sentCount: number; excluded: unknown[]; result: ProposalResultIn }): PlacedSummary {
  const placed = input.result.stops.length;
  const unplaced = input.result.unscheduled.length;
  const refused = (input.result.outside_dates ?? []).length;
  const eligible = input.sentCount;
  return { eligible, placed, unplaced, refused, missing: Math.max(0, eligible - placed - unplaced - refused), notSent: input.excluded.length, considered: eligible + input.excluded.length };
}

// ---- keep mode: placed visits Google could not fit ------------------------------------------------------------------------

/**
 * Google with "Keep each visit on its crew and day" (run mode 'daily'): the placed visits Google skipped. Using the proposal would take
 * them off their crew-day (they are in result.unscheduled, which the apply unplaces), so the dialog blocks it until the manager decides.
 * Empty for weekly runs and for OptimoRoute (their behaviour is unchanged). Locked visits and visits refused for a wrong date never appear
 * in unscheduled (they stay put), and visits not sent at all are not in it either.
 */
export function keepModeSkippedPlaced(
  run: { provider: OptimiserProvider; mode: 'weekly' | 'daily' | null },
  result: Pick<ProposalResultIn, 'unscheduled'>,
  stops: { id: string; crewDayId: string | null; publishedVisitId?: string | null }[],
): string[] {
  if (run.provider !== 'google' || run.mode !== 'daily') return [];
  const placed = new Set(stops.filter((s) => s.crewDayId && !s.publishedVisitId).map((s) => s.id));
  return result.unscheduled.filter((id) => placed.has(id));
}

// ---- what the plan checks would say --------------------------------------------------------------------------------------

/** The plan as it would be if the proposal were applied (the same rule as the database's scoped apply: only touched crew-days change). */
export function applyProposalToContext(ctx: PlanContext, result: ProposalResultIn): { ctx: PlanContext; touched: Set<string>; changedStops: Set<string> } {
  const byId = new Map(result.stops.map((s) => [s.stop_id, s]));
  const unplaced = new Set(result.unscheduled);
  const touched = new Set<string>();
  const changedStops = new Set<string>();
  for (const r of result.routes) touched.add(r.crew_day_id);
  for (const s of result.stops) touched.add(s.crew_day_id);
  const clear = { plannedArrival: null, plannedStart: null, plannedEnd: null, travelMinutes: null, travelKm: null } as const;
  let stops: RouteStop[] = ctx.stops.map((s) => {
    const p = byId.get(s.id);
    if (p && !s.publishedVisitId) {
      if (s.crewDayId) touched.add(s.crewDayId);
      changedStops.add(s.id);
      return {
        ...s, crewDayId: p.crew_day_id, sequence: p.sequence, locked: p.locked ?? s.locked, plannedArrival: p.planned_arrival, plannedStart: p.planned_start,
        plannedEnd: p.planned_end, travelMinutes: p.travel_minutes, travelKm: p.travel_km,
      };
    }
    if (unplaced.has(s.id) && !s.publishedVisitId) {
      if (s.crewDayId) touched.add(s.crewDayId);
      changedStops.add(s.id);
      return { ...s, crewDayId: null, sequence: null, locked: false, ...clear };
    }
    return s;
  });
  // Visits left on a touched crew-day that the proposal did not place lose their estimated times.
  stops = stops.map((s) => (s.crewDayId && touched.has(s.crewDayId) && !byId.has(s.id) && !s.publishedVisitId ? { ...s, ...clear } : s));
  const routes = new Map([...(ctx.routes ?? new Map<string, CrewDayRoute>())].filter(([id]) => !touched.has(id)));
  for (const r of result.routes) {
    routes.set(r.crew_day_id, {
      crewDayId: r.crew_day_id, leaveYard: r.leave_yard, backAtYard: r.back_at_yard, driveMinutes: r.drive_minutes, distanceKm: r.distance_km,
      routeMinutes: r.route_minutes, polyline: null,
    });
  }
  return { ctx: { ...ctx, stops, routes }, touched, changedStops };
}

export const RULE_LABELS: Record<string, string> = {
  low_revenue: 'Low revenue', late_start: 'Late start', late_return: 'Late return', day_too_long: 'Over-utilised day', congestion: 'Congestion charge',
  ulez: 'ULEZ', preferred_technician: 'Preferred technician not on it', fixed_time: 'Fixed time to check', site_hours: 'Site hours to check', unplaced: 'Visits not placed',
};

export interface ReviewIssue extends PlanIssue {
  label: string;
  /** Present after applying but not before. */
  isNew: boolean;
}
export interface ProposalReview {
  blocking: ReviewIssue[];
  warnings: ReviewIssue[];
  /** Warning counts by rule, for the summary line. */
  byRule: { rule: string; label: string; count: number }[];
}

/**
 * What the plan checks (the same ones shown on the plan board (step 2)) would flag if this proposal were applied, for the crew-days and visits
 * it changes - plus the plan-wide "not placed" count. Low revenue, late first visit (after the first-arrival target), late return,
 * a day over the utilisation limit (with the buffer) and the rest. Warnings are judgement calls; blocking ones would stop approval.
 */
export function reviewProposal(ctx: PlanContext, result: ProposalResultIn): ProposalReview {
  const after = applyProposalToContext(ctx, result);
  const before = validateRoutePlan(ctx).issues;
  const key = (i: PlanIssue) => `${i.rule}|${i.stopId ?? ''}|${i.crewDayId ?? ''}`;
  const had = new Set(before.map(key));
  const relevant = (i: PlanIssue) => i.rule === 'unplaced' || (i.crewDayId != null && after.touched.has(i.crewDayId)) || (i.stopId != null && after.changedStops.has(i.stopId));
  const issues: ReviewIssue[] = validateRoutePlan(after.ctx).issues.filter(relevant).map((i) => ({ ...i, label: RULE_LABELS[i.rule] ?? i.rule, isNew: !had.has(key(i)) }));
  const warnings = issues.filter((i) => i.severity === 'warning');
  const counts = new Map<string, number>();
  for (const w of warnings) counts.set(w.rule, (counts.get(w.rule) ?? 0) + 1);
  return {
    blocking: issues.filter((i) => i.severity === 'blocking'),
    warnings,
    byRule: [...counts.entries()].map(([rule, count]) => ({ rule, label: RULE_LABELS[rule] ?? rule, count })).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)),
  };
}
