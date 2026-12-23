import { supabase } from '../lib/supabaseClient';
import type { RouteGroup, RoutePlan, RouteStop } from '../domain/routing';
import type { Occurrence } from '../lib/occurrences';

/**
 * Routing Planner phase 2 data access (20261204100000_route_plans.sql). Plans and stops are manager-only (RLS). Placing,
 * approving and publishing go through database functions so each is one transaction with the database's own checks;
 * publishing is the only step that creates visits.
 */

/** The database's refusals, in plain words (anything else keeps the database message). */
const RULE_MESSAGES: [RegExp, string][] = [
  [/route_plans_open_period_key/, 'There is already an open plan for this month. Refresh to see it.'],
  [/route_plan_groups_name_check/, 'A group name must be 1 to 80 characters.'],
  [/route_plan_groups_colour_check/, 'A group colour must be a #RRGGBB colour.'],
  [/route_plan_groups_name_key/, 'Two groups have the same name. Give each group its own name.'],
  [/Could not find the function public\.route_plan_save_groups|relation "public\.route_plan_groups" does not exist/, 'Groups need the route-plan groups database update (20261207100200) applied.'],
  [/route_plan_stops_occurrence_key/, 'That visit is already in the plan.'],
];
const fail = (what: string, error: { message: string } | null) => {
  if (!error) return;
  const plain = RULE_MESSAGES.find(([re]) => re.test(error.message))?.[1];
  throw new Error(plain ?? (/^(Cannot|The |This |Only |Place |Approve |There |A |Two |Each |Groups |Not authorized)/.test(error.message) ? error.message : `Failed to ${what}: ${error.message}`));
};

const PLAN_SELECT =
  'id, period_from, period_to, status, revision, approved_revision, approved_at, approved_by, approval_note, published_at, published_by, publish_result, created_at';
const STOP_SELECT =
  'id, plan_id, job_id, occurrence_key, nominal_date, window_from, window_to, match_from, match_to, crew_day_id, sequence, published_visit_id, locked, planned_arrival, planned_start, planned_end, travel_minutes, travel_km';

export function mapRoutePlan(r: Record<string, unknown>): RoutePlan {
  return {
    id: r.id as string,
    periodFrom: r.period_from as string,
    periodTo: r.period_to as string,
    status: r.status as RoutePlan['status'],
    revision: Number(r.revision),
    approvedRevision: r.approved_revision == null ? null : Number(r.approved_revision),
    approvedAt: (r.approved_at as string | null) ?? null,
    approvedBy: (r.approved_by as string | null) ?? null,
    approvalNote: (r.approval_note as string | null) ?? null,
    publishedAt: (r.published_at as string | null) ?? null,
    publishedBy: (r.published_by as string | null) ?? null,
    publishResult: (r.publish_result as RoutePlan['publishResult']) ?? null,
    createdAt: r.created_at as string,
  };
}

export function mapRouteStop(r: Record<string, unknown>): RouteStop {
  return {
    id: r.id as string,
    planId: r.plan_id as string,
    jobId: r.job_id as string,
    occurrenceKey: r.occurrence_key as string,
    nominalDate: (r.nominal_date as string | null) ?? null,
    windowFrom: r.window_from as string,
    windowTo: r.window_to as string,
    matchFrom: r.match_from as string,
    matchTo: r.match_to as string,
    crewDayId: (r.crew_day_id as string | null) ?? null,
    sequence: r.sequence == null ? null : Number(r.sequence),
    publishedVisitId: (r.published_visit_id as string | null) ?? null,
    locked: r.locked === true,
    plannedArrival: hhmm(r.planned_arrival),
    plannedStart: hhmm(r.planned_start),
    plannedEnd: hhmm(r.planned_end),
    travelMinutes: r.travel_minutes == null ? null : Number(r.travel_minutes),
    travelKm: r.travel_km == null ? null : Number(r.travel_km),
    groupId: (r.group_id as string | null) ?? null,
  };
}

const hhmm = (t: unknown): string | null => (typeof t === 'string' && t ? t.slice(0, 5) : null);

/** The plan to show for a period: the open one, else the most recent published one, else null. Cancelled are skipped. */
export async function getPlanForPeriod(from: string, to: string): Promise<RoutePlan | null> {
  const { data, error } = await supabase
    .from('route_plans')
    .select(PLAN_SELECT)
    .eq('period_from', from)
    .eq('period_to', to)
    .neq('status', 'cancelled')
    .order('created_at', { ascending: false });
  fail('load the route plan', error);
  const plans = (data ?? []).map(mapRoutePlan);
  return plans.find((p) => p.status === 'draft' || p.status === 'approved') ?? plans[0] ?? null;
}

export async function createRoutePlan(from: string, to: string, createdBy: string): Promise<RoutePlan> {
  const { data, error } = await supabase.from('route_plans').insert({ period_from: from, period_to: to, created_by: createdBy }).select(PLAN_SELECT).single();
  fail('start a route plan', error);
  return mapRoutePlan(data as Record<string, unknown>);
}

export async function cancelRoutePlan(planId: string): Promise<void> {
  const { error } = await supabase.from('route_plans').update({ status: 'cancelled' }).eq('id', planId);
  fail('cancel the plan', error);
}

/** Takes back an approval so the plan can be changed (it must then be approved again). */
export async function reopenRoutePlan(planId: string): Promise<void> {
  const { error } = await supabase.from('route_plans').update({ status: 'draft' }).eq('id', planId).eq('status', 'approved');
  fail('reopen the plan', error);
}

export async function listRouteStops(planId: string): Promise<RouteStop[]> {
  const first = await supabase.from('route_plan_stops').select(`${STOP_SELECT}, group_id`).eq('plan_id', planId);
  // Before the groups database update (20261207100200) there is no group_id: load the stops without it, ungrouped.
  const { data, error } = first.error && /group_id/.test(first.error.message)
    ? await supabase.from('route_plan_stops').select(STOP_SELECT).eq('plan_id', planId)
    : first;
  fail('load the plan', error);
  return (data ?? []).map((r) => mapRouteStop(r as Record<string, unknown>));
}

// ---- geographic groups (20261207100200_route_plan_groups.sql) ---------------------------------------------------------
export function mapRouteGroup(r: Record<string, unknown>): RouteGroup {
  return {
    id: r.id as string,
    planId: r.plan_id as string,
    name: r.name as string,
    colour: r.colour as string,
    areaId: (r.area_id as string | null) ?? null,
    sortOrder: Number(r.sort_order ?? 0),
    source: r.source === 'suggested' ? 'suggested' : 'manual',
    basis: (r.basis as string | null) ?? null,
  };
}

export async function listRouteGroups(planId: string): Promise<RouteGroup[]> {
  const { data, error } = await supabase
    .from('route_plan_groups')
    .select('id, plan_id, name, colour, area_id, sort_order, source, basis')
    .eq('plan_id', planId)
    .order('sort_order')
    .order('name');
  fail('load the groups', error);
  return (data ?? []).map((r) => mapRouteGroup(r as Record<string, unknown>));
}

export const BASIS_MAX = 300;
const shortBasis = (b: string | null) => (b && b.length > BASIS_MAX ? `${b.slice(0, BASIS_MAX - 1)}…` : b);

export interface SaveGroupsInput {
  groups: { id: string; name: string; colour: string; areaId: string | null; source: 'suggested' | 'manual'; basis: string | null; stopIds: string[] }[];
}

/** The RPC payload for a grouping: the complete list of groups (in order) and every grouped stop. */
export function groupsPayload(input: SaveGroupsInput): { groups: Record<string, unknown>[]; assign: { stop_id: string; group_id: string }[] } {
  return {
    groups: input.groups.map((g, i) => ({
      // The explanation is for reading only: a long one (many merges) is shortened rather than blocking the save.
      id: g.id, name: g.name.trim(), colour: g.colour, area_id: g.areaId, sort_order: i + 1, source: g.source, basis: shortBasis(g.basis),
    })),
    assign: input.groups.flatMap((g) => g.stopIds.map((s) => ({ stop_id: s, group_id: g.id }))),
  };
}

/**
 * Saves the plan's whole grouping in one transaction (route_plan_save_groups): snapshots the plan before and after, so it
 * can be restored from Versions. Refused if the plan changed since `revision` was loaded. Never moves a stop's crew-day.
 */
export async function saveRouteGroups(planId: string, revision: number, input: SaveGroupsInput, label: string | null): Promise<{ revision: number }> {
  const { groups, assign } = groupsPayload(input);
  const { data, error } = await supabase.rpc('route_plan_save_groups', {
    p_plan_id: planId, p_plan_revision: revision, p_groups: groups, p_assign: assign, p_label: label,
  });
  fail('save the groups', error);
  return { revision: Number((data as { revision?: number } | null)?.revision ?? revision + 1) };
}

/**
 * Adds occurrences that still need a visit as unplaced stops. Ones already in the plan are skipped by the database's own
 * unique key (plan, job, occurrence), so running it twice never duplicates anything. Returns how many were sent.
 */
export async function addRouteStops(planId: string, occurrences: Occurrence[]): Promise<number> {
  const rows = occurrences
    .filter((o) => o.status === 'needed')
    .map((o) => ({
      plan_id: planId, job_id: o.jobId, occurrence_key: o.occurrenceKey, nominal_date: o.nominalDate,
      window_from: o.windowFrom, window_to: o.windowTo, match_from: o.matchFrom, match_to: o.matchTo,
    }));
  if (rows.length === 0) return 0;
  const { error } = await supabase.from('route_plan_stops').upsert(rows, { onConflict: 'plan_id,job_id,occurrence_key', ignoreDuplicates: true });
  fail('add visits to the plan', error);
  return rows.length;
}

export async function removeRouteStop(stopId: string): Promise<void> {
  const { error } = await supabase.from('route_plan_stops').delete().eq('id', stopId);
  fail('remove the stop', error);
}

export interface StopPlacement {
  stopId: string;
  crewDayId: string | null;
  sequence: number | null;
}

/** Saves the placement of every moved stop in one transaction (route_plan_place_stops). */
export async function placeRouteStops(planId: string, items: StopPlacement[]): Promise<void> {
  if (items.length === 0) return;
  const { error } = await supabase.rpc('route_plan_place_stops', {
    p_plan_id: planId,
    p_items: items.map((i) => ({ stop_id: i.stopId, crew_day_id: i.crewDayId, sequence: i.sequence })),
  });
  fail('move the stop', error);
}

export interface BlockingIssueRow {
  stopId: string;
  rule: string;
  message: string;
}

/** The database's own list of hard-rule breaks for the plan (the same rules approval and publishing enforce). */
export async function listBlockingIssues(planId: string): Promise<BlockingIssueRow[]> {
  const { data, error } = await supabase.rpc('route_plan_blocking_issues', { p_plan_id: planId });
  fail('check the plan', error);
  return ((data ?? []) as { stop_id: string; rule: string; message: string }[]).map((r) => ({ stopId: r.stop_id, rule: r.rule, message: r.message }));
}

export async function approveRoutePlan(planId: string, revision: number, note: string | null): Promise<void> {
  const { error } = await supabase.rpc('route_plan_approve', { p_plan_id: planId, p_revision: revision, p_note: note });
  fail('approve the plan', error);
}

export interface PublishResult {
  visitsCreated: number;
  dates: string[];
  alreadyPublished: boolean;
}

/** Publishes the approved revision: creates the visits, all or nothing. Calling it again returns the same result. */
export async function publishRoutePlan(planId: string, revision: number): Promise<PublishResult> {
  const { data, error } = await supabase.rpc('route_plan_publish', { p_plan_id: planId, p_revision: revision });
  fail('publish the plan', error);
  const r = (data ?? {}) as { visits_created?: number; dates?: string[]; already_published?: boolean };
  return { visitsCreated: r.visits_created ?? 0, dates: r.dates ?? [], alreadyPublished: !!r.already_published };
}
