import { supabase } from '../lib/supabaseClient';
import type { CrewDayRoute } from '../domain/routing';
import { describeInvokeError } from './invoicesRepository';

/**
 * Routing Planner phase 4: OptimoRoute optimisation of a draft plan (20261205110000_route_optimisation.sql + the optimoroute
 * Edge Function). The function only ever stores a PROPOSAL; applying it, restoring an earlier version and locking stops are
 * database functions / plain updates under the manager's own RLS. Nothing here publishes anything.
 */

export type OptimisationStatus = 'sending' | 'planning' | 'proposed' | 'applied' | 'discarded' | 'failed' | 'cancelled';

export interface ProposalStop {
  stop_id: string; crew_day_id: string; sequence: number; planned_arrival: string | null; planned_start: string | null; planned_end: string | null;
  travel_minutes: number | null; travel_km: number | null; locked?: boolean;
}
export interface ProposalRoute {
  crew_day_id: string; leave_yard: string | null; back_at_yard: string | null; drive_minutes: number | null; distance_km: number | null; route_minutes: number | null;
  /** OptimoRoute's encoded driving path (runs made before paths were kept have none). */
  polyline?: string | null;
}

export interface OptimisationRun {
  id: string;
  planId: string;
  baseRevision: number;
  status: OptimisationStatus;
  mode: 'weekly' | 'daily' | null;
  /** Who optimised it (the Routes view names the optimiser from this; every route is drawn on a Google map). */
  provider: 'google' | 'optimoroute';
  periodFrom: string;
  periodTo: string;
  excluded: { stop_id: string; reason: string }[];
  warnings: string[];
  sentCount: number;
  result: { stops: ProposalStop[]; routes: ProposalRoute[]; unscheduled: string[]; outside_dates?: { stop_id: string; scheduled_date: string }[]; weekly_dates_ignored?: boolean; unscheduled_reasons?: Record<string, string[]> } | null;
  ordersDeleted: boolean;
  errorCode: string | null;
  error: string | null;
  createdAt: string;
  createdBy: string | null;
}

export function mapRun(r: Record<string, unknown>): OptimisationRun {
  const drivers = (r.sent_drivers ?? {}) as { warnings?: string[]; provider?: string };
  return {
    id: r.id as string,
    planId: r.plan_id as string,
    baseRevision: Number(r.base_revision),
    status: r.status as OptimisationStatus,
    mode: (r.mode as OptimisationRun['mode']) ?? null,
    provider: drivers.provider === 'google' ? 'google' : 'optimoroute',
    periodFrom: r.period_from as string,
    periodTo: r.period_to as string,
    excluded: (r.excluded as OptimisationRun['excluded']) ?? [],
    warnings: drivers.warnings ?? [],
    sentCount: Object.keys((r.sent_orders as Record<string, unknown>) ?? {}).length,
    result: (r.result as OptimisationRun['result']) ?? null,
    ordersDeleted: r.orders_deleted === true,
    errorCode: (r.error_code as string | null) ?? null,
    error: (r.error as string | null) ?? null,
    createdAt: r.created_at as string,
    createdBy: (r.created_by as string | null) ?? null,
  };
}

const RUN_SELECT = 'id, plan_id, base_revision, status, mode, period_from, period_to, sent_orders, sent_drivers, excluded, result, orders_deleted, error_code, error, created_at, created_by';

async function invoke<T>(body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke<T & { ok?: boolean; error?: string }>('optimoroute', { body });
  if (error) throw new Error(await describeInvokeError(error));
  if (!data) throw new Error('No answer from the optimisation service.');
  return data;
}

/** The latest optimisation runs of a plan (newest first). */
export async function listOptimisationRuns(planId: string): Promise<OptimisationRun[]> {
  const { data, error } = await supabase.from('optimisation_runs').select(RUN_SELECT).eq('plan_id', planId).order('created_at', { ascending: false }).limit(5);
  if (error) throw new Error(`Failed to load optimisations: ${error.message}`);
  return (data ?? []).map((r) => mapRun(r as Record<string, unknown>));
}

/**
 * True when a Google optimisation has ever been applied to this plan. Its visit order and times may then still be in the plan (or in
 * its saved versions) even after later edits. The Routes view uses it only to say whose estimates are shown (Google's); every routes
 * source is drawn on a Google map whatever it says. A failure is an error (the wording then stays neutral).
 */
export async function planHasGoogleRoutes(planId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('optimisation_runs')
    .select('id')
    .eq('plan_id', planId)
    .eq('status', 'applied')
    .eq('sent_drivers->>provider', 'google')
    .limit(1);
  if (error) throw new Error(`Could not check how the plan was optimised: ${error.message}`);
  return (data ?? []).length > 0;
}

export async function startOptimisation(planId: string, revision: number, from: string, to: string, mode: 'weekly' | 'daily' = 'weekly', requestId: string = crypto.randomUUID()): Promise<OptimisationRun> {
  const r = await invoke<{ ok: boolean; run?: Record<string, unknown>; error?: string; code?: string }>({ action: 'start', planId, revision, from, to, mode, requestId });
  if (r.run) return mapRun(r.run);
  throw new Error(r.error ?? 'Could not start the optimisation.');
}

export async function pollOptimisation(runId: string): Promise<{ run: OptimisationRun; percentage: number | null }> {
  const r = await invoke<{ ok: boolean; run?: Record<string, unknown>; percentage?: number; error?: string }>({ action: 'poll', runId });
  if (!r.run) throw new Error(r.error ?? 'Could not check the optimisation.');
  return { run: mapRun(r.run), percentage: typeof r.percentage === 'number' ? r.percentage : null };
}

/** Stops a running optimisation, or discards a proposal. Either way the plan is not changed. */
export async function cancelOptimisation(runId: string): Promise<void> {
  const r = await invoke<{ ok: boolean; error?: string }>({ action: 'cancel', runId });
  if (!r.ok) throw new Error(r.error ?? 'Could not cancel it.');
}

/** Which optimiser the server is set up for. Asks nothing of Google or OptimoRoute: it only reads the server's own setting. */
export interface OptimiserProviderInfo { provider: 'google' | 'optimoroute'; enabled: boolean }
export async function getOptimiserProvider(): Promise<OptimiserProviderInfo> {
  const r = await invoke<{ ok?: unknown; provider?: unknown; enabled?: unknown; error?: string }>({ action: 'provider' });
  if (r.ok !== true) throw new Error(r.error ?? 'The server did not say which optimiser is in use.');
  // Strict: only exactly these answers count. Anything else is an error - the screen must never guess which optimiser is in use.
  if ((r.provider !== 'google' && r.provider !== 'optimoroute') || typeof r.enabled !== 'boolean') {
    throw new Error('The server gave an unexpected answer about which optimiser is in use.');
  }
  return { provider: r.provider, enabled: r.enabled };
}

export interface ProbeResult {
  keyOk: boolean;
  weeklyPlanning: string;
  drivers: { van: string; externalId: string | null; found: boolean; code: string | null }[];
}
export async function probeOptimoRoute(): Promise<ProbeResult> {
  const r = await invoke<ProbeResult & { ok: boolean; error?: string }>({ action: 'probe' });
  if (!r.ok) throw new Error(r.error ?? 'Could not check the OptimoRoute account.');
  return r;
}

/** Applies a proposal (saving the plan as it was first). Refused if the plan changed while OptimoRoute was working. */
export async function applyOptimisation(runId: string, planRevision: number): Promise<void> {
  const { error } = await supabase.rpc('route_plan_apply_optimisation', { p_run_id: runId, p_plan_revision: planRevision });
  if (error) throw new Error(error.message);
}

export async function listCrewDayRoutes(planId: string): Promise<CrewDayRoute[]> {
  const cols = 'crew_day_id, leave_yard, back_at_yard, drive_minutes, distance_km, route_minutes';
  const query = (select: string) => supabase.from('route_plan_routes').select(select).eq('plan_id', planId);
  const first = await query(`${cols}, polyline`);
  // Before the driving-paths database update (20261209100000) there is no polyline column: routes without paths.
  const { data, error } = first.error && /polyline/.test(first.error.message) ? await query(cols) : first;
  if (error) throw new Error(`Failed to load route times: ${error.message}`);
  return ((data ?? []) as unknown as Record<string, unknown>[]).map(mapCrewDayRoute);
}

const t5 = (x: unknown) => (typeof x === 'string' ? x.slice(0, 5) : null);
/** A crew-day route row, from the table or from a saved version's copy of it. */
export function mapCrewDayRoute(r: Record<string, unknown>): CrewDayRoute {
  return {
    crewDayId: r.crew_day_id as string, leaveYard: t5(r.leave_yard), backAtYard: t5(r.back_at_yard), driveMinutes: (r.drive_minutes as number | null) ?? null,
    distanceKm: r.distance_km == null ? null : Number(r.distance_km), routeMinutes: (r.route_minutes as number | null) ?? null,
    polyline: typeof r.polyline === 'string' && r.polyline ? r.polyline : null,
  };
}

/** One saved version in full (its placements and crew-day routes), for viewing on the map. Read-only. */
export interface PlanRevisionDetail {
  id: string;
  snapshotNo: number;
  source: string;
  label: string | null;
  createdAt: string;
  stops: { stop_id: string; crew_day_id: string | null; sequence: number | null; locked?: boolean; planned_arrival?: string | null; planned_start?: string | null; planned_end?: string | null; travel_minutes?: number | null; travel_km?: number | null }[];
  routes: CrewDayRoute[];
}
export async function getPlanRevision(revisionId: string): Promise<PlanRevisionDetail> {
  const { data, error } = await supabase.from('route_plan_revisions').select('id, snapshot_no, source, label, created_at, stops, routes').eq('id', revisionId).single();
  if (error) throw new Error(`Failed to load the saved version: ${error.message}`);
  return {
    id: data.id, snapshotNo: data.snapshot_no, source: data.source, label: data.label, createdAt: data.created_at,
    stops: (data.stops as PlanRevisionDetail['stops']) ?? [],
    routes: ((data.routes as Record<string, unknown>[]) ?? []).map(mapCrewDayRoute),
  };
}

export interface PlanRevision {
  id: string;
  snapshotNo: number;
  source: 'before_optimisation' | 'optimiser' | 'before_restore' | 'restored' | 'before_grouping' | 'grouping';
  label: string | null;
  createdAt: string;
  createdBy: string | null;
  placed: number;
  /** Groups in the version, or null for versions saved before groups existed. */
  groups: number | null;
}
export async function listPlanRevisions(planId: string): Promise<PlanRevision[]> {
  const cols = 'id, snapshot_no, source, label, created_at, created_by, stops';
  const query = (select: string) => supabase.from('route_plan_revisions').select(select).eq('plan_id', planId).order('snapshot_no', { ascending: false }).limit(20);
  const first = await query(`${cols}, groups`);
  // Before the groups database update (20261207100200) there is no groups column.
  const { data, error } = first.error && /groups/.test(first.error.message) ? await query(cols) : first;
  if (error) throw new Error(`Failed to load saved versions: ${error.message}`);
  return ((data ?? []) as unknown as Record<string, unknown>[]).map((r) => ({
    id: r.id as string, snapshotNo: r.snapshot_no as number, source: r.source as PlanRevision['source'], label: (r.label as string | null) ?? null,
    createdAt: r.created_at as string, createdBy: (r.created_by as string | null) ?? null,
    placed: ((r.stops as { crew_day_id: string | null }[]) ?? []).filter((s) => s.crew_day_id).length,
    groups: Array.isArray(r.groups) ? r.groups.length : null,
  }));
}

export async function restorePlanRevision(revisionId: string, planRevision: number): Promise<void> {
  const { error } = await supabase.rpc('route_plan_restore_revision', { p_revision_id: revisionId, p_plan_revision: planRevision });
  if (error) throw new Error(error.message);
}

/** Locks a placed stop to its crew-day (kept there when re-optimising), or unlocks it. */
export async function setStopLocked(stopId: string, locked: boolean): Promise<void> {
  const { error } = await supabase.from('route_plan_stops').update({ locked }).eq('id', stopId);
  if (error) throw new Error(/route_plan_stops_lock_check/.test(error.message) ? 'Only a visit placed on a crew can be locked.' : error.message);
}
