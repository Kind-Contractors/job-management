// optimoroute - Routing Planner phase 4. Optimises a DRAFT route plan with OptimoRoute and stores the answer as a PROPOSAL
// (optimisation_runs.result). It never changes the plan itself, never publishes anything and never sends routes to drivers:
// the manager applies a proposal with route_plan_apply_optimisation (which saves the plan as it was first).
//
// POST { action: 'probe' }                                  what this OptimoRoute account allows (key, weekly planning, drivers)
// POST { action: 'start', planId, revision, from, to, requestId }
// POST { action: 'poll', runId }                            status; when finished: routes -> proposal, then this run's orders deleted
// POST { action: 'cancel', runId }
//
// Safety: active manager only (caller's JWT; every database read/write under their RLS). Kill switch OPTIMOROUTE_ENABLED must be
// exactly "true". The key (OPTIMOROUTE_API_KEY) stays in function secrets and is never returned or stored. Test records only
// (ZZ buildings) unless OPTIMOROUTE_ALLOW_REAL_DATA is exactly "true". At most 250 orders per run (the trial's limit). Orders are
// numbered JMS-<run>-<n> and only those numbers are ever deleted - never delete_all_orders. One active run per plan.
//
// GOOGLE (DEV only, off unless ROUTE_OPTIMISER_PROVIDER is exactly "google"): the same actions and the same safeguards, but the plan
// is optimised by Google Route Optimization through the DEV Cloud Run relay (GOOGLE_RELAY_URL), which holds the only Google
// identity. The caller's own session is forwarded to the relay; the relay re-checks it. Kill switch
// GOOGLE_ROUTE_OPTIMISATION_ENABLED must be exactly "true"; test records only unless GOOGLE_ROUTE_OPTIMISATION_ALLOW_REAL_DATA is
// exactly "true"; at most 250 visits. Runs are marked sent_drivers.provider = 'google' and are only ever read back by this path.
import { corsHeaders } from 'npm:@supabase/supabase-js@2/cors';
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { assertManager, UnauthorizedError } from '../_shared/auth.ts';
import { createOptimoClient, OptimoError, type OptimoClient } from '../_shared/optimorouteClient.ts';
import {
  buildOptimisation, MappingError, parseRoutes, type BuildResult, type PlanInput, type ProfileRow, type RouteOut,
} from '../_shared/optimorouteMapping.ts';
import { buildGoogleModel, parseGoogleRoutes, type GoogleBuildResult, type GoogleVehicle, type SentShipment } from '../_shared/googleRouteMapping.ts';
import { createRelayClient, RelayError, type RelayClient } from '../_shared/routeOptimisationRelay.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const RUN_SELECT = 'id, plan_id, base_revision, status, mode, period_from, period_to, planning_ids, sent_orders, sent_drivers, excluded, result, orders_deleted, error_code, error, created_at, finished_at';
const PLANNING_TIMEOUT_MS = 15 * 60 * 1000;
/** A date far from any real work, used only by the probe. */
const PROBE_DATE = '2035-01-01';

class HttpError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
const one = <T>(x: T | T[] | null | undefined): T | null => (Array.isArray(x) ? x[0] ?? null : x ?? null);
const must = <T>(r: { data: T | null; error: { message: string } | null }, what: string): T => {
  if (r.error) throw new Error(`Could not read ${what}: ${r.error.message}`);
  return r.data as T;
};

// ---- load the plan's data (manager's own RLS) ----------------------------------------------------------------------------
async function loadPlanInput(db: SupabaseClient, plan: { id: string; period_from: string; period_to: string }): Promise<PlanInput> {
  const stops = must(await db.from('route_plan_stops').select('id, job_id, window_from, window_to, crew_day_id, sequence, locked, published_visit_id').eq('plan_id', plan.id), 'the plan');
  const jobIds = [...new Set((stops as { job_id: string }[]).map((s) => s.job_id))];
  const [crews, vans, caps, techCaps, techs, profiles, reqCaps, jobs, settings] = await Promise.all([
    db.from('crew_days').select('id, work_date, van_id, lead_technician_id, second_technician_id, starts_at, ends_at').gte('work_date', plan.period_from).lte('work_date', plan.period_to),
    db.from('vans').select('id, name, is_active, height_m, optimoroute_driver_external_id, van_capabilities ( capability_id )'),
    db.from('capabilities').select('id, code, kind'),
    db.from('technician_capabilities').select('technician_id, capability_id, expires_on'),
    db.from('technicians').select('id, is_active'),
    jobIds.length ? db.from('job_routing_profiles').select('job_id, status, min_crew, duration_1p_min, duration_2p_min, window_from, window_to, preferred_technician_id, preference_strength, planning_value').in('job_id', jobIds) : Promise.resolve({ data: [], error: null }),
    jobIds.length ? db.from('job_required_capabilities').select('job_id, capability_id').in('job_id', jobIds) : Promise.resolve({ data: [], error: null }),
    jobIds.length ? db.from('jobs').select('id, building_id, lifecycle_status, price_per_visit, buildings ( name )').in('id', jobIds) : Promise.resolve({ data: [], error: null }),
    db.from('app_settings').select('routing_yard_lat, routing_yard_lng, routing_first_arrival, routing_return_by').eq('id', true).single(),
  ]);
  const jobRows = must(jobs as never, 'jobs') as { id: string; building_id: string; lifecycle_status: string; price_per_visit: number | string | null; buildings: unknown }[];
  const buildingIds = [...new Set(jobRows.map((j) => j.building_id))];
  const br = buildingIds.length
    ? must(await db.from('building_routing').select('building_id, lat, lng, vehicle_height_limit_m, access_from, access_to').in('building_id', buildingIds), 'building details')
    : [];
  const req = must(reqCaps as never, 'job needs') as { job_id: string; capability_id: string }[];
  const s = must(settings as never, 'settings') as Record<string, unknown>;
  const num = (v: unknown) => (v == null ? null : Number(v));
  return {
    settings: { yard_lat: num(s.routing_yard_lat), yard_lng: num(s.routing_yard_lng), first_arrival: String(s.routing_first_arrival), return_by: String(s.routing_return_by) },
    stops: stops as PlanInput['stops'],
    crews: must(crews as never, 'crews'),
    vans: (must(vans as never, 'vans') as Record<string, unknown>[]).map((v) => ({
      id: v.id as string, name: v.name as string, is_active: v.is_active as boolean, height_m: num(v.height_m),
      optimoroute_driver_external_id: (v.optimoroute_driver_external_id as string | null) ?? null,
      capability_ids: ((v.van_capabilities as { capability_id: string }[] | null) ?? []).map((x) => x.capability_id),
    })),
    capabilities: must(caps as never, 'equipment'),
    techCaps: must(techCaps as never, 'tickets'),
    activeTechnicianIds: new Set((must(techs as never, 'technicians') as { id: string; is_active: boolean }[]).filter((t) => t.is_active).map((t) => t.id)),
    profiles: new Map((must(profiles as never, 'routing details') as (ProfileRow & { job_id: string })[]).map((p) => [p.job_id, {
      ...p, planning_value: num((p as { planning_value?: unknown }).planning_value), duration_1p_min: num(p.duration_1p_min), duration_2p_min: num(p.duration_2p_min), min_crew: num(p.min_crew),
      required_capability_ids: req.filter((r) => r.job_id === p.job_id).map((r) => r.capability_id),
    }])),
    jobs: new Map(jobRows.map((j) => [j.id, { building_id: j.building_id, lifecycle_status: j.lifecycle_status, price_per_visit: num(j.price_per_visit), building_name: one(j.buildings as { name: string | null } | null)?.name ?? null }])),
    buildingRouting: new Map((br as Record<string, unknown>[]).map((b) => [b.building_id as string, {
      lat: num(b.lat), lng: num(b.lng), vehicle_height_limit_m: num(b.vehicle_height_limit_m), access_from: (b.access_from as string | null) ?? null, access_to: (b.access_to as string | null) ?? null,
    }])),
  };
}

// ---- helpers ------------------------------------------------------------------------------------------------------------
async function deleteRunOrders(api: OptimoClient, db: SupabaseClient, run: { id: string; sent_orders: Record<string, unknown> }) {
  const nos = Object.keys(run.sent_orders ?? {});
  if (nos.length) {
    const results = await api.bulk('delete_orders', 'orders', nos.map((orderNo) => ({ orderNo })), { forceDelete: false });
    const bad = results.filter((r) => r.success === false && r.code !== 'ERR_ORD_NOT_FOUND');
    if (bad.length) throw new OptimoError('OPTIMO_DELETE_FAILED', `${bad.length} order(s) could not be removed from OptimoRoute yet (${bad[0].code}).`, null);
  }
  await db.from('optimisation_runs').update({ orders_deleted: true }).eq('id', run.id);
}

async function failRun(db: SupabaseClient, api: OptimoClient | null, run: { id: string; sent_orders: Record<string, unknown> }, code: string, message: string, status: 'failed' | 'cancelled' = 'failed') {
  await db.from('optimisation_runs').update({ status, error_code: code, error: message.slice(0, 900), finished_at: new Date().toISOString() }).eq('id', run.id);
  if (api) {
    try {
      await deleteRunOrders(api, db, run);
    } catch { /* left for the next poll/cancel to retry; orders_deleted stays false */ }
  }
}

function datesBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; ) {
    out.push(d);
    const [y, m, dd] = d.split('-').map(Number);
    d = new Date(Date.UTC(y, m - 1, dd + 1)).toISOString().slice(0, 10);
  }
  return out;
}

// ---- actions ------------------------------------------------------------------------------------------------------------
async function probe(api: OptimoClient, db: SupabaseClient) {
  const routes = await api.call('get_routes', { date: PROBE_DATE, includeRoutePolyline: true });
  const keyOk = routes.success !== false;
  const sp = await api.call('start_planning', { dateRange: { from: PROBE_DATE, to: '2035-01-05' }, useDrivers: [], startWith: 'EMPTY' });
  if (sp.success === true && typeof sp.planningId === 'number') await api.call('stop_planning', { planningId: sp.planningId });
  const weekly = sp.code === 'ERR_UNSUPPORTED_BY_PRICING_PLAN' ? 'not_available'
    : sp.code === 'ERR_OPT_NO_REQUESTS' || sp.code === 'ERR_OPT_NO_RESOURCES' || sp.success === true ? 'available' : `unknown (${String(sp.code ?? 'no code')})`;
  const vans = must(await db.from('vans').select('name, optimoroute_driver_external_id').eq('is_active', true), 'vans') as { name: string; optimoroute_driver_external_id: string | null }[];
  const withIds = vans.filter((v) => v.optimoroute_driver_external_id);
  // Disabling a driver on a far-future date changes nothing real and tells us whether OptimoRoute knows the driver.
  const res = withIds.length
    ? await api.bulk('update_drivers_parameters', 'updates', withIds.map((v) => ({ driver: { externalId: v.optimoroute_driver_external_id }, date: PROBE_DATE, enabled: false })))
    : [];
  return {
    ok: true, keyOk, weeklyPlanning: weekly,
    drivers: [
      ...withIds.map((v, i) => ({ van: v.name, externalId: v.optimoroute_driver_external_id, found: res[i]?.success === true, code: res[i]?.success === true ? null : (res[i]?.code ?? 'no answer') })),
      ...vans.filter((v) => !v.optimoroute_driver_external_id).map((v) => ({ van: v.name, externalId: null, found: false, code: 'NO_DRIVER_ID' })),
    ],
  };
}

async function start(api: OptimoClient, db: SupabaseClient, body: Record<string, unknown>) {
  const { planId, revision, from, to, requestId } = body as Record<string, string | number>;
  if (!UUID.test(String(planId)) || !UUID.test(String(requestId)) || !ISO.test(String(from)) || !ISO.test(String(to)) || typeof revision !== 'number') {
    throw new HttpError(400, 'BAD_REQUEST', 'planId, revision, from, to and requestId are required.');
  }
  if (String(to) < String(from) || datesBetween(String(from), String(to)).length > 14) throw new HttpError(400, 'BAD_RANGE', 'Optimise at most two weeks at a time.');
  const prior = await db.from('optimisation_runs').select(RUN_SELECT).eq('request_id', requestId).maybeSingle();
  if (prior.error) throw new Error(prior.error.message);
  if (prior.data) return { ok: true, replayed: true, run: prior.data };

  const plan = must(await db.from('route_plans').select('id, status, revision, period_from, period_to').eq('id', planId).maybeSingle(), 'the plan') as { id: string; status: string; revision: number; period_from: string; period_to: string } | null;
  if (!plan) throw new HttpError(404, 'NOT_FOUND', 'That plan does not exist.');
  if (plan.status !== 'draft') throw new HttpError(409, 'NOT_DRAFT', 'Only a draft plan can be optimised. Reopen it first.');
  if (plan.revision !== revision) throw new HttpError(409, 'STALE', 'The plan has changed since it was loaded. Refresh and try again.');
  if (String(from) < plan.period_from || String(to) > plan.period_to) throw new HttpError(400, 'BAD_RANGE', 'The dates must be inside the plan’s month.');

  const input = await loadPlanInput(db, plan);
  const runKey = String(requestId).replace(/-/g, '').slice(0, 10).toUpperCase();
  const allowRealData = Deno.env.get('OPTIMOROUTE_ALLOW_REAL_DATA') === 'true';
  const maxOrders = Math.min(Number(Deno.env.get('OPTIMOROUTE_MAX_ORDERS') || 250) || 250, 250);
  // 'daily' keeps every visit on the day it is placed and optimises each day across its crews (works without weekly
  // planning). The manager chooses it per run; OPTIMOROUTE_WEEKLY_PLANNING=false makes it the only mode.
  const preferDaily = Deno.env.get('OPTIMOROUTE_WEEKLY_PLANNING') === 'false' || body.mode === 'daily';
  const build = (mode: 'weekly' | 'daily') => buildOptimisation(input, { from: String(from), to: String(to), mode, runKey, allowRealData, maxOrders });
  let mode: 'weekly' | 'daily' = preferDaily ? 'daily' : 'weekly';
  let b: BuildResult;
  try {
    b = build(mode);
  } catch (err) {
    if (err instanceof MappingError) throw new HttpError(422, err.code, err.message);
    throw err;
  }
  const { data: userData } = await db.auth.getUser();
  const sentOrders = () => Object.fromEntries(Object.entries(b.sentOrders).map(([k, v]) => [k, { ...v, locked: input.stops.find((s) => s.id === v.stop_id)?.locked ?? false }]));
  const inserted = await db.from('optimisation_runs').insert({
    request_id: requestId, plan_id: plan.id, base_revision: plan.revision, status: 'sending', mode, period_from: from, period_to: to,
    sent_orders: sentOrders(), sent_drivers: { crew_by_driver_date: b.crewByDriverDate, driver_ids: b.useDrivers.map((d) => d.driverExternalId), warnings: b.warnings },
    excluded: b.excluded, created_by: userData.user?.email ?? null,
  }).select(RUN_SELECT).single();
  if (inserted.error) {
    if (inserted.error.code === '23505') throw new HttpError(409, 'RUN_ACTIVE', 'This plan is already being optimised. Wait for it to finish or cancel it.');
    throw new Error(`Could not record the optimisation: ${inserted.error.message}`);
  }
  let run = inserted.data as { id: string; sent_orders: Record<string, unknown> };
  if (b.orders.length === 0) {
    await failRun(db, null, run, 'NOTHING_TO_SEND', 'Nothing in these dates can be sent to OptimoRoute - see the reasons listed.');
    return { ok: false, code: 'NOTHING_TO_SEND', run: must(await db.from('optimisation_runs').select(RUN_SELECT).eq('id', run.id).single(), 'the run') };
  }

  try {
    // 1. Drivers (vans) for each day: crews on, everything else off. Refuse if OptimoRoute does not know a van.
    const dr = await api.bulk('update_drivers_parameters', 'updates', b.driverUpdates);
    const missing = [...new Set(dr.filter((r) => r.success === false).map((r) => `${(r.driver as { externalId?: string })?.externalId ?? '?'} (${r.code})`))];
    if (missing.length) {
      await failRun(db, null, run, 'DRIVER_NOT_SET_UP', `These van driver IDs are not set up in OptimoRoute (Administration > Drivers): ${missing.join(', ')}.`);
      throw new HttpError(422, 'DRIVER_NOT_SET_UP', `These van driver IDs are not set up in OptimoRoute: ${missing.join(', ')}.`);
    }
    // 2. Orders. Per-order refusals are recorded and those stops left out; the rest carry on.
    const sendOrders = async () => {
      const res = await api.bulk('create_or_update_orders', 'orders', b.orders);
      const refused: { stop_id: string; reason: string }[] = [];
      res.forEach((r, i) => {
        if (r.success === false) {
          const no = String((b.orders[i] as { orderNo: string }).orderNo);
          refused.push({ stop_id: b.sentOrders[no].stop_id, reason: `OptimoRoute refused it (${r.code}${r.message ? `: ${String(r.message).slice(0, 120)}` : ''}).` });
          delete b.sentOrders[no];
        }
      });
      return refused;
    };
    let refused = await sendOrders();
    await db.from('optimisation_runs').update({ sent_orders: sentOrders(), excluded: [...b.excluded, ...refused] }).eq('id', run.id);
    run = { ...run, sent_orders: sentOrders() };
    if (Object.keys(b.sentOrders).length === 0) {
      await failRun(db, api, run, 'ORDERS_REFUSED', 'OptimoRoute refused every visit - see the reasons listed.');
      return { ok: false, code: 'ORDERS_REFUSED', run: must(await db.from('optimisation_runs').select(RUN_SELECT).eq('id', run.id).single(), 'the run') };
    }
    // 3. Start planning: one week-long job, or (if weekly planning is not available) one job per day.
    const orderObjects = (date?: string) => Object.keys(b.sentOrders).filter((no) => !date || (b.orders.find((o) => o.orderNo === no) as { date: string }).date === date).map((orderNo) => ({ orderNo }));
    const startOne = (extra: Record<string, unknown>, date?: string) =>
      api.call('start_planning', { ...extra, useDrivers: b.useDrivers, useOrderObjects: orderObjects(date), startWith: 'EMPTY', clustering: true, includeScheduledOrders: false, balancing: 'OFF' });
    const planningIds: { planningId: number; date?: string; dateRange?: unknown }[] = [];
    if (mode === 'weekly') {
      const r = await startOne(b.planning[0] as Record<string, unknown>);
      if (r.success === true) planningIds.push({ planningId: Number(r.planningId), dateRange: (b.planning[0] as { dateRange: unknown }).dateRange });
      else if (r.code === 'ERR_UNSUPPORTED_BY_PRICING_PLAN' || r.code === 'ERR_DATE_RANGE_TOO_LONG') {
        // Fall back to day-by-day: remove the week's orders, rebuild them with fixed days, send again.
        await deleteRunOrders(api, db, run);
        mode = 'daily';
        b = build('daily');
        if (b.orders.length === 0) {
          await failRun(db, null, run, 'NOTHING_TO_SEND', 'Weekly planning is not available on this OptimoRoute account and nothing is placed on a day yet - put visits on days first.');
          return { ok: false, code: 'NOTHING_TO_SEND', run: must(await db.from('optimisation_runs').select(RUN_SELECT).eq('id', run.id).single(), 'the run') };
        }
        refused = await sendOrders();
        await db.from('optimisation_runs').update({ mode, orders_deleted: false, sent_orders: sentOrders(), excluded: [...b.excluded, ...refused], sent_drivers: { crew_by_driver_date: b.crewByDriverDate, driver_ids: b.useDrivers.map((d) => d.driverExternalId), warnings: b.warnings } }).eq('id', run.id);
        run = { ...run, sent_orders: sentOrders() };
      } else {
        await failRun(db, api, run, String(r.code ?? 'START_FAILED'), `OptimoRoute could not start planning (${r.code ?? 'no code'}).`);
        throw new HttpError(502, String(r.code ?? 'START_FAILED'), `OptimoRoute could not start planning (${r.code ?? 'no code'}).`);
      }
    }
    if (mode === 'daily') {
      for (const p of b.planning as { date: string }[]) {
        if (orderObjects(p.date).length === 0) continue;
        const r = await startOne({ date: p.date }, p.date);
        if (r.success !== true) {
          for (const done of planningIds) await api.call('stop_planning', { planningId: done.planningId }).catch(() => null);
          await failRun(db, api, run, String(r.code ?? 'START_FAILED'), `OptimoRoute could not start planning ${p.date} (${r.code ?? 'no code'}).`);
          throw new HttpError(502, String(r.code ?? 'START_FAILED'), `OptimoRoute could not start planning ${p.date} (${r.code ?? 'no code'}).`);
        }
        planningIds.push({ planningId: Number(r.planningId), date: p.date });
      }
    }
    await db.from('optimisation_runs').update({ status: 'planning', mode, planning_ids: planningIds }).eq('id', run.id);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    const e = err instanceof OptimoError ? err : new OptimoError('INTERNAL', err instanceof Error ? err.message.slice(0, 300) : 'Unexpected error.', null);
    await failRun(db, api, run, e.code, e.message);
    throw new HttpError(502, e.code, `${e.message} Nothing in the plan was changed.`);
  }
  return { ok: true, run: must(await db.from('optimisation_runs').select(RUN_SELECT).eq('id', run.id).single(), 'the run') };
}

async function poll(api: OptimoClient, db: SupabaseClient, body: Record<string, unknown>) {
  if (!UUID.test(String(body.runId))) throw new HttpError(400, 'BAD_REQUEST', 'runId is required.');
  const run = must(await db.from('optimisation_runs').select(RUN_SELECT).eq('id', body.runId).maybeSingle(), 'the run') as Record<string, any> | null;
  if (!run) throw new HttpError(404, 'NOT_FOUND', 'That optimisation does not exist.');
  if (isGoogleRun(run)) throw new HttpError(409, 'PROVIDER_MISMATCH', 'This optimisation was made with Google route optimisation, which is switched off now.');
  const reread = async () => must(await db.from('optimisation_runs').select(RUN_SELECT).eq('id', run.id).single(), 'the run');
  if (run.status !== 'planning') {
    // Finished one way or another: make sure its orders are gone from OptimoRoute.
    if (!run.orders_deleted && ['proposed', 'applied', 'discarded', 'failed', 'cancelled'].includes(run.status)) {
      try { await deleteRunOrders(api, db, run as never); } catch { /* retried next time */ }
    }
    return { ok: true, run: await reread() };
  }
  const ids = (run.planning_ids ?? []) as { planningId: number }[];
  if (Date.now() - Date.parse(run.created_at) > PLANNING_TIMEOUT_MS) {
    for (const p of ids) await api.call('stop_planning', { planningId: p.planningId }).catch(() => null);
    await failRun(db, api, run as never, 'TIMEOUT', 'OptimoRoute took too long, so the optimisation was stopped. Nothing in the plan was changed.');
    return { ok: true, run: await reread() };
  }
  const statuses = [];
  for (const p of ids) statuses.push(await api.call('get_planning_status', { planningId: p.planningId }));
  if (statuses.some((s) => s.status === 'E' || s.status === 'C' || s.success === false)) {
    const bad = statuses.find((s) => s.status === 'E' || s.status === 'C' || s.success === false)!;
    await failRun(db, api, run as never, 'PLANNING_FAILED', `OptimoRoute could not finish the optimisation (${bad.status ?? bad.code}). Nothing in the plan was changed.`);
    return { ok: true, run: await reread() };
  }
  if (!statuses.every((s) => s.status === 'F')) {
    const pct = Math.round(statuses.reduce((a, s) => a + Number(s.percentageComplete ?? 0), 0) / Math.max(1, statuses.length));
    return { ok: true, run, percentage: pct };
  }
  // Finished: read the routes of every day in the period, keep only our crews and orders.
  const drivers = run.sent_drivers as { crew_by_driver_date: Record<string, string> };
  const byDate: { date: string; routes: RouteOut[] }[] = [];
  for (const date of datesBetween(run.period_from, run.period_to)) {
    // includeRoutePolyline: OptimoRoute's driving path, kept with the proposal for the map (it cannot be fetched later -
    // the orders are deleted from OptimoRoute once read).
    const r = await api.call('get_routes', { date, includeRoutePolyline: true });
    if (r.success === false) {
      await failRun(db, api, run as never, String(r.code ?? 'ROUTES_FAILED'), `Could not read the routes for ${date} (${r.code}).`);
      return { ok: true, run: await reread() };
    }
    byDate.push({ date, routes: (r.routes as RouteOut[]) ?? [] });
  }
  const sent = run.sent_orders as Record<string, { stop_id: string; duration: number; locked?: boolean }>;
  const locked = new Set(Object.values(sent).filter((o) => o.locked).map((o) => o.stop_id));
  const proposal = parseRoutes(byDate, sent, drivers.crew_by_driver_date, locked);
  // OptimoRoute put something outside the dates JMS allows: those stops are refused (never applied). In weekly mode this
  // means the account is not honouring allowed dates (weekly planning not active) - say so, so the manager plans by day.
  const ignoredDates = (proposal.outside_dates ?? []).length > 0;
  await db.from('optimisation_runs').update({
    status: 'proposed', result: { ...proposal, weekly_dates_ignored: ignoredDates && run.mode === 'weekly' }, finished_at: new Date().toISOString(),
  }).eq('id', run.id);
  try {
    await deleteRunOrders(api, db, run as never);
  } catch { /* the proposal is kept; deletion is retried on the next poll */ }
  return { ok: true, run: await reread() };
}

async function cancel(api: OptimoClient, db: SupabaseClient, body: Record<string, unknown>) {
  if (!UUID.test(String(body.runId))) throw new HttpError(400, 'BAD_REQUEST', 'runId is required.');
  const run = must(await db.from('optimisation_runs').select(RUN_SELECT).eq('id', body.runId).maybeSingle(), 'the run') as Record<string, any> | null;
  if (!run) throw new HttpError(404, 'NOT_FOUND', 'That optimisation does not exist.');
  if (isGoogleRun(run)) throw new HttpError(409, 'PROVIDER_MISMATCH', 'This optimisation was made with Google route optimisation, which is switched off now.');
  if (run.status === 'sending' || run.status === 'planning') {
    for (const p of (run.planning_ids ?? []) as { planningId: number }[]) await api.call('stop_planning', { planningId: p.planningId }).catch(() => null);
    await failRun(db, api, run as never, 'CANCELLED', 'Cancelled by the manager.', 'cancelled');
  } else if (run.status === 'proposed') {
    await db.from('optimisation_runs').update({ status: 'discarded' }).eq('id', run.id);
    if (!run.orders_deleted) { try { await deleteRunOrders(api, db, run as never); } catch { /* retried later */ } }
  }
  return { ok: true, run: must(await db.from('optimisation_runs').select(RUN_SELECT).eq('id', run.id).single(), 'the run') };
}

// ---- Google route optimisation (DEV only) ---------------------------------------------------------------------------------
const isGoogleRun = (run: { sent_drivers?: unknown } | null) => (run?.sent_drivers as { provider?: string } | null)?.provider === 'google';

async function startGoogle(relay: RelayClient, db: SupabaseClient, body: Record<string, unknown>, authorization: string) {
  const { planId, revision, from, to, requestId } = body as Record<string, string | number>;
  if (!UUID.test(String(planId)) || !UUID.test(String(requestId)) || !ISO.test(String(from)) || !ISO.test(String(to)) || typeof revision !== 'number') {
    throw new HttpError(400, 'BAD_REQUEST', 'planId, revision, from, to and requestId are required.');
  }
  if (String(to) < String(from) || datesBetween(String(from), String(to)).length > 14) throw new HttpError(400, 'BAD_RANGE', 'Optimise at most two weeks at a time.');
  const prior = await db.from('optimisation_runs').select(RUN_SELECT).eq('request_id', requestId).maybeSingle();
  if (prior.error) throw new Error(prior.error.message);
  if (prior.data) return { ok: true, replayed: true, run: prior.data };

  const plan = must(await db.from('route_plans').select('id, status, revision, period_from, period_to').eq('id', planId).maybeSingle(), 'the plan') as { id: string; status: string; revision: number; period_from: string; period_to: string } | null;
  if (!plan) throw new HttpError(404, 'NOT_FOUND', 'That plan does not exist.');
  if (plan.status !== 'draft') throw new HttpError(409, 'NOT_DRAFT', 'Only a draft plan can be optimised. Reopen it first.');
  if (plan.revision !== revision) throw new HttpError(409, 'STALE', 'The plan has changed since it was loaded. Refresh and try again.');
  if (String(from) < plan.period_from || String(to) > plan.period_to) throw new HttpError(400, 'BAD_RANGE', 'The dates must be inside the plan’s month.');

  const input = await loadPlanInput(db, plan);
  // Every placed visit stays on its crew-day UNLESS the manager explicitly asked for day changes ("weekly"). A missing or unknown mode
  // means keep: the safe behaviour is the default.
  const keepPlacedCrewDay = body.mode !== 'weekly';
  const allowRealData = Deno.env.get('GOOGLE_ROUTE_OPTIMISATION_ALLOW_REAL_DATA') === 'true';
  const maxShipments = Math.min(Number(Deno.env.get('GOOGLE_ROUTE_OPTIMISATION_MAX_SHIPMENTS') || 250) || 250, 250);
  let b: GoogleBuildResult;
  try {
    b = buildGoogleModel(input, { from: String(from), to: String(to), allowRealData, maxShipments, keepPlacedCrewDay });
  } catch (err) {
    if (err instanceof MappingError) throw new HttpError(422, err.code, err.message);
    throw err;
  }
  const { data: userData } = await db.auth.getUser();
  const lockedIds = new Set(input.stops.filter((s) => s.locked).map((s) => s.id));
  const sent = Object.fromEntries(Object.entries(b.sentShipments).map(([k, v]) => [k, { ...v, locked: lockedIds.has(v.stop_id) }]));
  const inserted = await db.from('optimisation_runs').insert({
    request_id: requestId, plan_id: plan.id, base_revision: plan.revision, status: 'sending', mode: keepPlacedCrewDay ? 'daily' : 'weekly', period_from: from, period_to: to,
    sent_orders: sent, sent_drivers: { provider: 'google', vehicles: b.vehicles, shipment_labels: b.shipmentLabels, warnings: b.warnings },
    // Nothing is stored at Google that would need deleting afterwards.
    excluded: b.excluded, orders_deleted: true, created_by: userData.user?.email ?? null,
  }).select(RUN_SELECT).single();
  if (inserted.error) {
    if (inserted.error.code === '23505') throw new HttpError(409, 'RUN_ACTIVE', 'This plan is already being optimised. Wait for it to finish or cancel it.');
    throw new Error(`Could not record the optimisation: ${inserted.error.message}`);
  }
  const run = inserted.data as { id: string; sent_orders: Record<string, unknown> };
  if (b.model.shipments.length === 0) {
    await failRun(db, null, run, 'NOTHING_TO_SEND', 'Nothing in these dates can be optimised - see the reasons listed.');
    return { ok: false, code: 'NOTHING_TO_SEND', run: must(await db.from('optimisation_runs').select(RUN_SELECT).eq('id', run.id).single(), 'the run') };
  }
  try {
    const op = await relay.start(authorization, String(requestId), b.model);
    await db.from('optimisation_runs').update({ status: 'planning', planning_ids: [{ provider: 'google', operation: op.operationId }] }).eq('id', run.id);
  } catch (err) {
    const e = err instanceof RelayError ? err : new RelayError(500, 'INTERNAL', err instanceof Error ? err.message.slice(0, 300) : 'Unexpected error.');
    await failRun(db, null, run, e.code, e.message);
    throw new HttpError(e.status >= 500 || e.status === 429 ? 502 : e.status, e.code, `${e.message} Nothing in the plan was changed.`);
  }
  return { ok: true, run: must(await db.from('optimisation_runs').select(RUN_SELECT).eq('id', run.id).single(), 'the run') };
}

async function pollGoogle(relay: RelayClient, db: SupabaseClient, run: Record<string, any>, authorization: string) {
  const reread = async () => must(await db.from('optimisation_runs').select(RUN_SELECT).eq('id', run.id).single(), 'the run');
  if (run.status !== 'planning') return { ok: true, run };
  const operation = String(((run.planning_ids ?? []) as { operation?: string }[])[0]?.operation ?? '');
  if (!operation) {
    await failRun(db, null, run as never, 'NO_OPERATION', 'The optimisation was never started at Google. Nothing in the plan was changed.');
    return { ok: true, run: await reread() };
  }
  if (Date.now() - Date.parse(run.created_at) > PLANNING_TIMEOUT_MS) {
    await failRun(db, null, run as never, 'TIMEOUT', 'Google took too long, so the optimisation was stopped. Nothing in the plan was changed.');
    return { ok: true, run: await reread() };
  }
  let op;
  try {
    op = await relay.poll(authorization, operation);
  } catch (err) {
    if (err instanceof RelayError && err.transient) return { ok: true, run, percentage: null, retry: true, message: err.message };
    const e = err instanceof RelayError ? err : new RelayError(500, 'INTERNAL', 'Unexpected error.');
    await failRun(db, null, run as never, e.code, `${e.message} Nothing in the plan was changed.`);
    return { ok: true, run: await reread() };
  }
  if (!op.done) return { ok: true, run, percentage: null };
  if (op.error) {
    await failRun(db, null, run as never, 'PLANNING_FAILED', `Google could not finish the optimisation (${op.error.message || op.error.code}). Nothing in the plan was changed.`);
    return { ok: true, run: await reread() };
  }
  const drivers = run.sent_drivers as { vehicles: GoogleVehicle[]; shipment_labels: string[] };
  const sent = run.sent_orders as Record<string, SentShipment & { locked?: boolean }>;
  const locked = new Set(Object.values(sent).filter((o) => o.locked).map((o) => o.stop_id));
  const proposal = parseGoogleRoutes(op.response, { sentShipments: sent, shipmentLabels: drivers.shipment_labels, vehicles: drivers.vehicles }, locked);
  await db.from('optimisation_runs').update({ status: 'proposed', result: { ...proposal, provider: 'google', weekly_dates_ignored: false }, finished_at: new Date().toISOString() }).eq('id', run.id);
  return { ok: true, run: await reread() };
}

async function cancelGoogle(db: SupabaseClient, run: Record<string, any>) {
  // Google has nothing to undo: a long-running optimisation that is no longer wanted is simply never read.
  if (run.status === 'sending' || run.status === 'planning') await failRun(db, null, run as never, 'CANCELLED', 'Cancelled by the manager.', 'cancelled');
  else if (run.status === 'proposed') await db.from('optimisation_runs').update({ status: 'discarded' }).eq('id', run.id);
  return { ok: true, run: must(await db.from('optimisation_runs').select(RUN_SELECT).eq('id', run.id).single(), 'the run') };
}

async function handleGoogle(req: Request, db: SupabaseClient): Promise<Response> {
  if (Deno.env.get('GOOGLE_ROUTE_OPTIMISATION_ENABLED') !== 'true') return json({ ok: false, code: 'DISABLED', error: 'Route optimisation is switched off.' }, 503);
  let relay: RelayClient;
  try {
    relay = createRelayClient({ baseUrl: Deno.env.get('GOOGLE_RELAY_URL') ?? '' });
  } catch {
    return json({ ok: false, code: 'NOT_CONFIGURED', error: 'Route optimisation is not set up (no relay address).' }, 500);
  }
  const authorization = req.headers.get('Authorization') ?? '';
  let body: Record<string, unknown>;
  try {
    const parsed = await req.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    body = parsed as Record<string, unknown>;
  } catch {
    return json({ ok: false, code: 'BAD_REQUEST', error: 'The request body must be a JSON object.' }, 400);
  }
  const loadRun = async () => {
    if (!UUID.test(String(body.runId))) throw new HttpError(400, 'BAD_REQUEST', 'runId is required.');
    const run = must(await db.from('optimisation_runs').select(RUN_SELECT).eq('id', body.runId).maybeSingle(), 'the run') as Record<string, any> | null;
    if (!run) throw new HttpError(404, 'NOT_FOUND', 'That optimisation does not exist.');
    if (!isGoogleRun(run)) throw new HttpError(409, 'PROVIDER_MISMATCH', 'This optimisation was made with OptimoRoute, which is switched off now.');
    return run;
  };
  try {
    switch (body.action) {
      // Google needs no account checks (no driver ids, weekly planning always available, every answer still checked).
      case 'probe': return json({ ok: true, provider: 'google', keyOk: true, weeklyPlanning: 'available', drivers: [] });
      case 'start': return json(await startGoogle(relay, db, body, authorization));
      case 'poll': return json(await pollGoogle(relay, db, await loadRun(), authorization));
      case 'cancel': return json(await cancelGoogle(db, await loadRun()));
      default: return json({ ok: false, code: 'BAD_REQUEST', error: 'Unknown action.' }, 400);
    }
  } catch (err) {
    if (err instanceof HttpError) return json({ ok: false, code: err.code, error: err.message }, err.status);
    return json({ ok: false, code: 'INTERNAL', error: err instanceof Error ? err.message.slice(0, 300) : 'Unexpected error.' }, 500);
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });
  if (req.method !== 'POST') return json({ ok: false, error: 'Method not allowed. Use POST.' }, 405);
  let db: SupabaseClient;
  try {
    db = await assertManager(req);
  } catch (err) {
    if (err instanceof UnauthorizedError) return json({ ok: false, error: err.message }, 403);
    return json({ ok: false, error: 'Authorization check failed.' }, 500);
  }
  // Which optimiser is set up, answered before anything else: no key and no outside call, so the screen can use the right wording
  // whichever optimiser is switched on. Google Route Optimization is the optimiser: it is used unless ROUTE_OPTIMISER_PROVIDER is
  // exactly "optimoroute" (kept only for old OptimoRoute set-ups - nothing else, not even a differently spelt value, selects it).
  const optimoRouteSelected = Deno.env.get('ROUTE_OPTIMISER_PROVIDER') === 'optimoroute';
  const peek = (await req.clone().json().catch(() => null)) as { action?: unknown } | null;
  if (peek?.action === 'provider') {
    const enabled = optimoRouteSelected ? Deno.env.get('OPTIMOROUTE_ENABLED') === 'true' : Deno.env.get('GOOGLE_ROUTE_OPTIMISATION_ENABLED') === 'true';
    return json({ ok: true, provider: optimoRouteSelected ? 'optimoroute' : 'google', enabled });
  }
  if (!optimoRouteSelected) return handleGoogle(req, db);
  if (Deno.env.get('OPTIMOROUTE_ENABLED') !== 'true') return json({ ok: false, code: 'DISABLED', error: 'Route optimisation is switched off.' }, 503);
  const apiKey = Deno.env.get('OPTIMOROUTE_API_KEY')?.trim(); // a pasted key can carry a stray newline
  if (!apiKey) return json({ ok: false, code: 'NOT_CONFIGURED', error: 'Route optimisation is not set up (no OptimoRoute key).' }, 500);
  let body: Record<string, unknown>;
  try {
    const parsed = await req.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    body = parsed as Record<string, unknown>;
  } catch {
    return json({ ok: false, code: 'BAD_REQUEST', error: 'The request body must be a JSON object.' }, 400);
  }
  const api = createOptimoClient({ apiKey });
  try {
    switch (body.action) {
      case 'probe': return json(await probe(api, db));
      case 'start': return json(await start(api, db, body));
      case 'poll': return json(await poll(api, db, body));
      case 'cancel': return json(await cancel(api, db, body));
      default: return json({ ok: false, code: 'BAD_REQUEST', error: 'Unknown action.' }, 400);
    }
  } catch (err) {
    if (err instanceof HttpError) return json({ ok: false, code: err.code, error: err.message }, err.status);
    if (err instanceof OptimoError) return json({ ok: false, code: err.code, error: err.message }, 502);
    return json({ ok: false, code: 'INTERNAL', error: err instanceof Error ? err.message.slice(0, 300) : 'Unexpected error.' }, 500);
  }
});
