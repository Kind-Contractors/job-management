import { useMemo, useState, type DragEvent } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import type { BuildingRow, JobRow, Technician } from '../../domain/types';
import type { CrewDay, RouteStop } from '../../domain/routing';
import type { RoutePlanningRow } from '../../lib/routePlanningRows';
import { formatMinutes, stopMinutes, validateRoutePlan, type PlanContext, type PlanIssue } from '../../lib/routePlanValidation';
import {
  addRouteStops, approveRoutePlan, cancelRoutePlan, createRoutePlan, placeRouteStops, publishRoutePlan, reopenRoutePlan,
  type StopPlacement,
} from '../../repository/routePlansRepository';
import { useAuth } from '../../auth/AuthProvider';
import { workingDays } from './CrewsTab';
import {
  routingKeys, useBuildingRouting, useCapabilities, useCrewDayRoutes, useCrewDays, useJobRoutingProfiles, usePlanRevisions, useRoutePlan, useRouteStops,
  useRoutingSettings, useRoutingZones, useTechnicianCapabilities, useVans,
} from './routingQueries';
import { restorePlanRevision, setStopLocked } from '../../repository/routeOptimisationRepository';
import OptimisePanel from './OptimisePanel';
import { monthPlanningSet, neededOccurrencesOf } from '../../lib/monthPlanningSet';
import { stopNumberOnCrew } from '../../lib/planBoardDisplay';

interface PlanTabProps {
  range: { from: string; to: string };
  monthLabel: string;
  rows: RoutePlanningRow[];
  jobs: JobRow[];
  buildings: Map<string, BuildingRow>;
  technicians: Technician[];
  onEditJob: (jobId: string) => void;
  /**
   * Monthly Plan's working set (Division and search): only these jobs' visits are shown and moved here. Other stops stay in the plan
   * exactly where they are (moving a visible stop never jumps a hidden one out of its place); checks, approval and publishing still
   * cover the whole plan. Null = everything.
   */
  scopeJobIds?: ReadonlySet<string> | null;
}

const DRAG_TYPE = 'application/x-route-stop';
const dayLabel = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const ddmm = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
const btn = 'cursor-pointer border px-3 py-1.5 text-xs font-semibold disabled:cursor-default disabled:opacity-50';

/** Re-numbers a crew's stops 1..n in the given order and returns only the ones whose placement changed. */
function renumber(list: RouteStop[], crewDayId: string | null, changed: Map<string, StopPlacement>, original: Map<string, RouteStop>) {
  list.forEach((s, i) => {
    const sequence = crewDayId ? i + 1 : null;
    const before = original.get(s.id)!;
    if (before.crewDayId !== crewDayId || before.sequence !== sequence) changed.set(s.id, { stopId: s.id, crewDayId, sequence });
  });
}

/**
 * Plan (Routing Planner phase 2): the month's visits still to book, placed by hand on crews (drag and drop), checked as
 * they move, approved, then published to the Schedule as ordinary booked visits in one step. Until publishing nothing
 * here exists for technicians.
 */
export default function PlanTab({ range, monthLabel, rows, jobs, buildings, technicians, onEditJob, scopeJobIds = null }: PlanTabProps) {
  const queryClient = useQueryClient();
  const { session } = useAuth();
  const actor = session?.user.email ?? 'manager';
  const planQuery = useRoutePlan(range.from, range.to);
  const plan = planQuery.data ?? null;
  const stopsQuery = useRouteStops(plan?.id ?? null);
  const crewsQuery = useCrewDays(range.from, range.to);
  const vansQuery = useVans();
  const caps = useCapabilities();
  const techCaps = useTechnicianCapabilities();
  const zones = useRoutingZones();
  const settings = useRoutingSettings();
  const profiles = useJobRoutingProfiles();
  const buildingRouting = useBuildingRouting();
  const routesQuery = useCrewDayRoutes(plan?.id ?? null);
  const revisions = usePlanRevisions(plan?.id ?? null);

  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [dialog, setDialog] = useState<'approve' | 'publish' | 'cancel' | 'optimise' | 'versions' | null>(null);
  const [note, setNote] = useState('');
  const [dragOver, setDragOver] = useState<string | null>(null);
  const [showAllDays, setShowAllDays] = useState(false);

  const stops = useMemo(() => stopsQuery.data ?? [], [stopsQuery.data]);
  const crews = useMemo(() => crewsQuery.data ?? [], [crewsQuery.data]);
  const vans = useMemo(() => (vansQuery.data ?? []).filter((v) => v.isActive || crews.some((c) => c.vanId === v.id)), [vansQuery.data, crews]);
  const jobById = useMemo(() => new Map(jobs.map((j) => [j.id, j])), [jobs]);
  const postcodes = useMemo(() => new Map([...buildings.values()].map((b) => [b.id, b.postcode ?? null])), [buildings]);
  const allDays = useMemo(() => workingDays(range.from, range.to), [range]);
  // Days with nobody out cannot take a visit, so by default only days with at least one crew are listed.
  const days = useMemo(() => (showAllDays ? allDays : allDays.filter((d) => crews.some((c) => c.workDate === d))), [allDays, crews, showAllDays]);
  const editable = plan?.status === 'draft';

  // The plan as the plan checks see it; the Optimise dialog reuses it to show what they would say about a proposal.
  const planContext = useMemo<PlanContext>(
    () => ({
      stops, crews, vans: vansQuery.data ?? [], capabilities: caps.data ?? [], technicianCapabilities: techCaps.data ?? [], technicians,
      jobs: jobById, profiles: profiles.data ?? new Map(), buildingRouting: buildingRouting.data ?? new Map(), postcodes,
      zones: zones.data ?? [], settings: settings.data ?? null,
      routes: new Map((routesQuery.data ?? []).map((r) => [r.crewDayId, r])),
    }),
    [stops, crews, vansQuery.data, caps.data, techCaps.data, technicians, jobById, profiles.data, buildingRouting.data, postcodes, zones.data, settings.data, routesQuery.data],
  );
  const { issues, summaries } = useMemo(() => validateRoutePlan(planContext), [planContext]);
  const blocking = issues.filter((i) => i.severity === 'blocking');
  const warnings = issues.filter((i) => i.severity === 'warning');
  const issuesByStop = useMemo(() => {
    const m = new Map<string, PlanIssue[]>();
    for (const i of issues) if (i.stopId) m.set(i.stopId, [...(m.get(i.stopId) ?? []), i]);
    return m;
  }, [issues]);

  // The month's occurrences still to plan (the shared monthly set: no schedule problem, no visit yet); those not in the plan yet
  // are what "Add N new due visits" offers.
  const neededOccurrences = useMemo(() => neededOccurrencesOf(monthPlanningSet(rows)), [rows]);
  const inPlan = useMemo(() => new Set(stops.map((s) => `${s.jobId}|${s.occurrenceKey}`)), [stops]);
  const notYetInPlan = neededOccurrences.filter((o) => !inPlan.has(`${o.jobId}|${o.occurrenceKey}`));

  const refresh = () => queryClient.invalidateQueries({ queryKey: routingKeys.all });
  const run = useMutation({
    mutationFn: async (fn: () => Promise<string | void>) => fn(),
    onSuccess: (result) => {
      setError(null);
      setNotice(typeof result === 'string' ? result : null);
      setDialog(null);
      refresh();
    },
    onError: (e) => {
      setNotice(null);
      setError(e instanceof Error ? e.message : 'Something went wrong.');
      refresh();
    },
  });

  // ---- moving stops --------------------------------------------------------------------------------------------------
  const listFor = (crewDayId: string | null) =>
    stops.filter((s) => s.crewDayId === crewDayId && !s.publishedVisitId).sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0) || a.id.localeCompare(b.id));
  const inScope = (s: Pick<RouteStop, 'jobId'>) => !scopeJobIds || scopeJobIds.has(s.jobId);
  /** The stops of a list that are in view (the working set). Positions and numbers stay those of the full list. */
  const visibleFor = (crewDayId: string | null) => listFor(crewDayId).filter(inScope);

  /** Moves a stop to a crew (or back to "not placed") at a position, re-numbering both lists, saved in one call. */
  const move = (stopId: string, toCrewDayId: string | null, beforeStopId: string | null) => {
    const stop = stops.find((s) => s.id === stopId);
    if (!stop || !plan || !editable) return;
    const original = new Map(stops.map((s) => [s.id, s]));
    const changed = new Map<string, StopPlacement>();
    const source = listFor(stop.crewDayId).filter((s) => s.id !== stopId);
    const target = toCrewDayId === stop.crewDayId ? source : listFor(toCrewDayId).filter((s) => s.id !== stopId);
    const at = beforeStopId ? target.findIndex((s) => s.id === beforeStopId) : -1;
    target.splice(at === -1 ? target.length : at, 0, stop);
    if (toCrewDayId !== stop.crewDayId) renumber(source, stop.crewDayId, changed, original);
    renumber(target, toCrewDayId, changed, original);
    if (changed.size === 0) return;
    run.mutate(() => placeRouteStops(plan.id, [...changed.values()]));
  };
  // Up/down step over the next VISIBLE stop and land right next to it: a stop out of view keeps its place relative to the others.
  const nudge = (stop: RouteStop, delta: -1 | 1) => {
    const list = listFor(stop.crewDayId);
    const visible = list.filter(inScope);
    const j = visible.findIndex((s) => s.id === stop.id) + delta;
    if (j < 0 || j >= visible.length) return;
    const neighbour = list.findIndex((s) => s.id === visible[j].id);
    move(stop.id, stop.crewDayId, delta === -1 ? visible[j].id : list[neighbour + 1]?.id ?? null);
  };

  const onDragStart = (e: DragEvent, stopId: string) => {
    e.dataTransfer.setData(DRAG_TYPE, stopId);
    e.dataTransfer.effectAllowed = 'move';
  };
  const dropProps = (key: string, crewDayId: string | null, beforeStopId: string | null = null) => ({
    onDragOver: (e: DragEvent) => {
      if (!editable || !e.dataTransfer.types.includes(DRAG_TYPE)) return;
      e.preventDefault();
      e.stopPropagation();
      setDragOver(key);
    },
    onDragLeave: () => setDragOver((k) => (k === key ? null : k)),
    onDrop: (e: DragEvent) => {
      const id = e.dataTransfer.getData(DRAG_TYPE);
      e.preventDefault();
      e.stopPropagation();
      setDragOver(null);
      if (id) move(id, crewDayId, beforeStopId);
    },
  });

  // ---- render helpers ------------------------------------------------------------------------------------------------
  const crewAt = (date: string, vanId: string): CrewDay | undefined => crews.find((c) => c.workDate === date && c.vanId === vanId);
  const techName = (id: string | null) => technicians.find((t) => t.id === id)?.name ?? '';

  // A render function, not a component: a component defined in here would remount every card on each render and cancel
  // a drag in progress (the drag-over highlight re-renders the grid).
  const renderStop = (stop: RouteStop, crew: CrewDay | null) => {
    const job = jobById.get(stop.jobId);
    // The number on the card: its saved position among all the crew-day's visits (booked ones too), from 1.
    const number = crew ? stopNumberOnCrew(stops, stop) : null;
    const own = issuesByStop.get(stop.id) ?? [];
    const hard = own.filter((i) => i.severity === 'blocking');
    const mins = crew ? stopMinutes(profiles.data?.get(stop.jobId), crew) : profiles.data?.get(stop.jobId)?.duration1pMin ?? null;
    const list = crew ? listFor(crew.id) : [];
    const visible = list.filter(inScope);
    const visibleIndex = visible.findIndex((s) => s.id === stop.id);
    const published = !!stop.publishedVisitId;
    return (
      <div
        key={stop.id}
        data-testid="plan-stop"
        data-stop-id={stop.id}
        draggable={editable && !published}
        onDragStart={(e) => onDragStart(e, stop.id)}
        {...(crew ? dropProps(`stop:${stop.id}`, crew.id, stop.id) : dropProps(`stop:${stop.id}`, null, null))}
        title={own.map((i) => i.message).join('\n') || undefined}
        className={[
          'border bg-white px-2 py-1 text-[11.5px] leading-snug',
          editable && !published ? 'cursor-grab' : '',
          hard.length ? 'border-missed' : own.length ? 'border-due' : 'border-neutral-300',
          dragOver === `stop:${stop.id}` ? 'border-t-2 border-t-teal' : '',
        ].join(' ')}
      >
        <div className="flex items-start gap-1">
          {number != null && <span className="font-semibold tabular-nums text-neutral-500" data-testid="stop-number">{number}.</span>}
          <div className="min-w-0 flex-1">
            <div className="truncate font-semibold text-ink">{job?.buildingName ?? 'Unknown job'}</div>
            <div className="truncate text-neutral-600">{job?.jobSummary}</div>
            <div className="text-[10.5px] text-neutral-500 tabular-nums">
              {stop.nominalDate ? `Due ${ddmm(stop.nominalDate)}` : 'Any day'} · {ddmm(stop.windowFrom)}-{ddmm(stop.windowTo)}
              {mins != null ? ` · ${mins} min` : ''}
            </div>
            {crew && stop.plannedStart && (
              <div className="text-[10.5px] text-teal-700 tabular-nums" data-testid="stop-times">
                {stop.plannedStart}-{stop.plannedEnd ?? '?'}{stop.travelMinutes != null ? ` · ${stop.travelMinutes} min drive` : ''}
              </div>
            )}
            {stop.locked && <div className="text-[10.5px] font-semibold text-neutral-700">Locked to this van and day</div>}
            {published && <div className="text-[10.5px] font-semibold text-done-fg">Booked</div>}
            {hard.map((i) => (
              <div key={i.rule} className="text-[10.5px] text-missed-fg">{i.message}</div>
            ))}
          </div>
          {editable && (
            <div className="flex flex-none flex-col items-end gap-0.5">
              {crew && (
                <>
                  <button aria-label={`Move ${job?.buildingName} earlier`} disabled={visibleIndex <= 0 || run.isPending} onClick={() => nudge(stop, -1)} className="cursor-pointer px-1 text-[10px] text-neutral-600 hover:bg-neutral-100 disabled:opacity-30">▲</button>
                  <button aria-label={`Move ${job?.buildingName} later`} disabled={visibleIndex >= visible.length - 1 || run.isPending} onClick={() => nudge(stop, 1)} className="cursor-pointer px-1 text-[10px] text-neutral-600 hover:bg-neutral-100 disabled:opacity-30">▼</button>
                  <button aria-label={`Take ${job?.buildingName} off the crew`} disabled={run.isPending} onClick={() => move(stop.id, null, null)} className="cursor-pointer px-1 text-[10px] text-neutral-600 hover:bg-neutral-100">×</button>
                  <button
                    aria-label={`${stop.locked ? 'Unlock' : 'Lock'} ${job?.buildingName}`}
                    aria-pressed={stop.locked}
                    title={stop.locked ? 'Locked: re-optimising keeps it on this van and day' : 'Lock it to this van and day when re-optimising'}
                    disabled={run.isPending}
                    onClick={() => run.mutate(() => setStopLocked(stop.id, !stop.locked))}
                    className={`cursor-pointer px-1 text-[10px] hover:bg-neutral-100 ${stop.locked ? 'font-bold text-ink' : 'text-neutral-500'}`}
                  >
                    {stop.locked ? 'Unlock' : 'Lock'}
                  </button>
                </>
              )}
              {!crew && (
                <button aria-label={`Details for ${job?.buildingName}`} onClick={() => onEditJob(stop.jobId)} className="cursor-pointer px-1 text-[10px] text-teal-700 hover:underline">Details</button>
              )}
            </div>
          )}
        </div>
      </div>
    );
  };

  // ---- states ------------------------------------------------------------------------------------------------------------
  if (planQuery.isLoading || crewsQuery.isLoading || vansQuery.isLoading) {
    return <div className="py-10 text-center text-[13px] text-neutral-500">Loading the plan for {monthLabel}…</div>;
  }

  const banner = (
    <>
      {error && <div role="alert" className="border border-missed bg-missed/10 px-3 py-1.5 text-[12px] text-missed-fg">{error}</div>}
      {notice && !error && <div role="status" className="border border-done bg-done/10 px-3 py-1.5 text-[12px] text-done-fg">{notice}</div>}
    </>
  );

  if (!plan) {
    return (
      <div className="flex flex-col gap-2" data-testid="route-plan">
        {banner}
        <div className="border border-neutral-300 bg-white p-6 text-center text-[13px] text-neutral-700">
          <div>No route plan for {monthLabel} yet.</div>
          <div className="mt-1 text-[12px] text-neutral-500">
            {neededOccurrences.length} visit{neededOccurrences.length === 1 ? '' : 's'} still to book this month. A plan is a draft: nothing is booked or shown to technicians until you publish it.
          </div>
          <button
            disabled={run.isPending || neededOccurrences.length === 0}
            onClick={() => run.mutate(async () => {
              const p = await createRoutePlan(range.from, range.to, actor);
              const n = await addRouteStops(p.id, neededOccurrences);
              return `Plan started with ${n} visit${n === 1 ? '' : 's'} to place.`;
            })}
            className={`${btn} mt-3 border-teal bg-teal text-white`}
          >
            Start the plan for {monthLabel}
          </button>
        </div>
      </div>
    );
  }

  const unplaced = visibleFor(null);
  const placedCount = stops.filter((s) => s.crewDayId && inScope(s)).length;
  const publishedCount = stops.filter((s) => s.publishedVisitId && inScope(s)).length;
  // Stops of jobs outside the working set: still in the plan, untouched, just not shown.
  const outOfView = stops.filter((s) => !s.publishedVisitId && !inScope(s)).length;
  const outOfViewBlocking = blocking.filter((i) => i.stopId && !inScope(stops.find((x) => x.id === i.stopId) ?? { jobId: '' })).length;
  const statusLabel =
    plan.status === 'draft' ? `Draft · revision ${plan.revision}`
      : plan.status === 'approved' ? `Approved by ${plan.approvedBy ?? 'a manager'}`
        : plan.status === 'published' ? `Published ${plan.publishedAt ? new Date(plan.publishedAt).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }) : ''}`
          : 'Cancelled';

  return (
    <div className="flex flex-col gap-2" data-testid="route-plan">
      {/* Plan bar */}
      <div className="flex flex-wrap items-center gap-2 border border-neutral-300 bg-white px-3 py-2">
        <span
          data-testid="plan-status"
          className={`border px-2 py-0.5 text-[11px] font-semibold ${plan.status === 'published' ? 'border-done text-done-fg' : plan.status === 'approved' ? 'border-teal text-teal-700' : 'border-neutral-400 text-neutral-700'}`}
        >
          {statusLabel}
        </span>
        <span className="text-[12px] text-neutral-600 tabular-nums">
          {placedCount} placed · {unplaced.length} not placed
          {publishedCount > 0 && ` · ${publishedCount} booked`}
          {' · '}
          <span className={blocking.length ? 'font-semibold text-missed-fg' : ''}>{blocking.length} must fix</span>
          {' · '}
          <span className={warnings.length ? 'text-due-fg' : ''}>{warnings.length} to check</span>
          {outOfView > 0 && (
            <span className="text-neutral-500" data-testid="plan-out-of-view">
              {' · '}{outOfView} more outside the current Division/search - kept in the plan, not changed
            </span>
          )}
        </span>
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {editable && notYetInPlan.length > 0 && (
            <button
              disabled={run.isPending}
              onClick={() => run.mutate(async () => {
                const n = await addRouteStops(plan.id, notYetInPlan);
                return `${n} new visit${n === 1 ? '' : 's'} added to the plan.`;
              })}
              className={`${btn} border-neutral-300 text-ink hover:bg-neutral-100`}
            >
              Add {notYetInPlan.length} new due visit{notYetInPlan.length === 1 ? '' : 's'}
            </button>
          )}
          {editable && (
            <button
              disabled={run.isPending || placedCount + unplaced.length === 0}
              onClick={() => setDialog('optimise')}
              title={outOfView > 0 ? 'Optimising covers the whole plan for the chosen week, including visits hidden by the Division/search filter.' : undefined}
              className={`${btn} border-neutral-300 text-ink hover:bg-neutral-100`}
            >
              Optimise…{outOfView > 0 ? ' (whole plan)' : ''}
            </button>
          )}
          {(revisions.data?.length ?? 0) > 0 && (
            <button onClick={() => setDialog('versions')} className={`${btn} border-neutral-300 text-ink hover:bg-neutral-100`}>Versions</button>
          )}
          {plan.status === 'approved' && (
            <button disabled={run.isPending} onClick={() => run.mutate(async () => { await reopenRoutePlan(plan.id); return 'Plan reopened for changes. Approve it again before publishing.'; })} className={`${btn} border-neutral-300 text-ink hover:bg-neutral-100`}>
              Reopen to change
            </button>
          )}
          {(plan.status === 'draft' || plan.status === 'approved') && (
            <button disabled={run.isPending} onClick={() => setDialog('cancel')} className={`${btn} border-neutral-300 text-neutral-700 hover:bg-neutral-100`}>Cancel plan</button>
          )}
          {editable && (
            <button
              disabled={run.isPending || blocking.length > 0 || placedCount === 0}
              title={blocking.length ? 'Fix the items marked "must fix" first.' : placedCount === 0 ? 'Place at least one visit first.' : undefined}
              onClick={() => { setNote(''); setDialog('approve'); }}
              className={`${btn} border-teal text-teal-700 hover:bg-teal-100`}
            >
              Approve…
            </button>
          )}
          {plan.status === 'approved' && (
            <button disabled={run.isPending} onClick={() => setDialog('publish')} className={`${btn} border-teal bg-teal text-white`}>Publish to Schedule…</button>
          )}
        </div>
      </div>
      {banner}
      {plan.status === 'published' && (
        <div className="border border-done bg-done/10 px-3 py-2 text-[12px] text-done-fg" data-testid="plan-published">
          {plan.publishResult?.visits_created ?? publishedCount} visit{(plan.publishResult?.visits_created ?? publishedCount) === 1 ? '' : 's'} booked from this plan. They are on the Schedule and in the technicians&apos; apps.{' '}
          <Link to="/this-week" className="font-semibold underline">Open Schedule</Link>
        </div>
      )}

      {/* Issues */}
      {(blocking.length > 0 || warnings.length > 0) && plan.status !== 'published' && (
        <details className="border border-neutral-300 bg-white px-3 py-2 text-[12px]" open={blocking.length > 0} data-testid="plan-issues">
          <summary className="cursor-pointer font-semibold text-ink">Checks: {blocking.length} must fix, {warnings.length} to check</summary>
          <ul className="mt-1.5 flex flex-col gap-0.5">
            {outOfViewBlocking > 0 && (
              <li className="text-missed-fg" data-testid="plan-issues-out-of-view">
                <span className="font-semibold">Must fix</span>: {outOfViewBlocking} on visits outside the current Division/search - clear the filter to see {outOfViewBlocking === 1 ? 'it' : 'them'}. Approval covers the whole plan.
              </li>
            )}
            {[...blocking, ...warnings].filter((i) => !i.stopId || inScope(stops.find((x) => x.id === i.stopId) ?? { jobId: '' })).map((i, n) => {
              const job = i.stopId ? jobById.get(stops.find((s) => s.id === i.stopId)?.jobId ?? '') : undefined;
              return (
                <li key={n} className={i.severity === 'blocking' ? 'text-missed-fg' : 'text-due-fg'}>
                  <span className="font-semibold">{i.severity === 'blocking' ? 'Must fix' : 'Check'}</span>
                  {job ? ` · ${job.buildingName}` : ''}: {i.message}
                </li>
              );
            })}
          </ul>
        </details>
      )}

      <div className="flex min-h-0 items-start gap-3">
        {/* Not placed */}
        <section
          aria-label="Not placed"
          data-testid="plan-unplaced"
          {...dropProps('unplaced', null)}
          className={`sticky top-0 flex w-64 flex-none flex-col gap-1.5 border bg-neutral-50 p-2 ${dragOver === 'unplaced' ? 'border-teal' : 'border-neutral-300'}`}
        >
          <div className="font-heading text-[10.5px] font-semibold tracking-[0.12em] text-neutral-600 uppercase">Not placed ({unplaced.length})</div>
          {unplaced.length === 0 && <div className="text-[11.5px] text-neutral-500">Everything is placed.</div>}
          {unplaced.map((s) => renderStop(s, null))}
          {editable && <div className="text-[10.5px] text-neutral-500">Drag a visit onto a crew. Drag it back here to take it off.</div>}
        </section>

        {/* Days x vans */}
        <div className="min-w-0 flex-1 overflow-x-auto border border-neutral-300 bg-white">
          <label className="flex items-center gap-1.5 border-b border-neutral-200 px-2 py-1 text-[11.5px] text-neutral-600">
            <input type="checkbox" checked={showAllDays} onChange={(e) => setShowAllDays(e.target.checked)} /> Show days without a crew
            {!showAllDays && days.length === 0 && <span className="ml-2 text-due-fg">No crews set for {monthLabel} yet - add them under Crews above.</span>}
          </label>
          {vans.length === 0 ? (
            <div className="p-6 text-center text-[13px] text-neutral-600">Add vans in Planning settings and crews under Crews above first.</div>
          ) : (
            <table className="w-full border-collapse text-[12px]" data-testid="plan-grid">
              <thead>
                <tr className="bg-neutral-100 text-left">
                  <th className="sticky left-0 border-b border-neutral-300 bg-neutral-100 px-2 py-1.5 font-heading text-[10px] tracking-[0.12em] text-neutral-600 uppercase">Day</th>
                  {vans.map((v) => (
                    <th key={v.id} className="min-w-[210px] border-b border-l border-neutral-300 px-2 py-1.5 font-heading text-[10px] tracking-[0.12em] text-neutral-600 uppercase">{v.name}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {days.map((date) => (
                  <tr key={date} className="align-top">
                    <td className="sticky left-0 border-b border-neutral-200 bg-white px-2 py-1.5 whitespace-nowrap tabular-nums">{dayLabel(date)}</td>
                    {vans.map((v) => {
                      const crew = crewAt(date, v.id);
                      if (!crew) {
                        return <td key={v.id} className="border-b border-l border-neutral-200 bg-neutral-50 px-2 py-1.5 text-[11px] text-neutral-400">No crew</td>;
                      }
                      const sum = summaries.get(crew.id);
                      const list = stops.filter((s) => s.crewDayId === crew.id && inScope(s)).sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0));
                      const over = sum && sum.minutes > sum.capacityMinutes;
                      return (
                        <td
                          key={v.id}
                          data-testid="plan-cell"
                          data-crew-day-id={crew.id}
                          aria-label={`${v.name}, ${date}`}
                          {...dropProps(`crew:${crew.id}`, crew.id)}
                          className={`border-b border-l border-neutral-200 px-2 py-1.5 ${dragOver === `crew:${crew.id}` ? 'bg-teal-100/50' : ''}`}
                        >
                          <div className="mb-1 text-[11px] text-neutral-700">
                            {techName(crew.leadTechnicianId)}{crew.secondTechnicianId ? ` + ${techName(crew.secondTechnicianId)}` : ''}
                          </div>
                          {sum && (
                            <div className="mb-1 text-[10.5px] text-neutral-500 tabular-nums">
                              <span className={over ? 'font-semibold text-due-fg' : ''}>{formatMinutes(sum.minutes)} / {formatMinutes(sum.capacityMinutes)}</span>
                              {' · '}
                              <span className={sum.revenue < sum.minRevenue ? 'text-due-fg' : ''}>£{sum.revenue.toFixed(0)}</span>
                              {sum.zones.length > 0 && ` · ${sum.zones.map((z) => z.name).join(', ')}`}
                            </div>
                          )}
                          {sum?.route && (
                            <div className="mb-1 text-[10.5px] text-teal-700 tabular-nums" data-testid="crew-route">
                              Leave {sum.route.leaveYard ?? '?'} · back {sum.route.backAtYard ?? '?'} · driving {sum.route.driveMinutes != null ? formatMinutes(sum.route.driveMinutes) : '?'} · day {sum.route.routeMinutes != null ? formatMinutes(sum.route.routeMinutes) : '?'}
                            </div>
                          )}
                          <div className="flex min-h-[28px] flex-col gap-1">
                            {list.map((s) => renderStop(s, crew))}
                          </div>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {/* Dialogs */}
      {dialog === 'optimise' && (
        <OptimisePanel plan={plan} range={range} crews={crews} vans={vansQuery.data ?? []} stops={stops} jobs={jobById} technicians={technicians} planContext={planContext} hiddenByFilter={outOfView} onClose={() => { setDialog(null); refresh(); }} />
      )}
      {dialog === 'versions' && (
        <div role="dialog" aria-modal="true" aria-label="Saved versions" className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4">
          <div className="w-[520px] max-w-full border border-neutral-300 bg-white p-4 text-[13px]" data-testid="plan-versions">
            <h2 className="font-heading text-[16px] font-semibold">Saved versions of this plan</h2>
            <p className="mt-1 text-[12px] text-neutral-600">Saved automatically before and after every optimisation, grouping change and restore. Restoring saves the current version first.</p>
            <ul className="mt-2 flex max-h-72 flex-col overflow-y-auto">
              {(revisions.data ?? []).map((r) => (
                <li key={r.id} className="flex items-center gap-2 border-b border-divider py-1.5 text-[12px] last:border-b-0">
                  <span className="font-semibold tabular-nums">#{r.snapshotNo}</span>
                  <span>{r.label ?? r.source}</span>
                  <span className="text-neutral-500">{new Date(r.createdAt).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' })} · {r.placed} placed{r.groups != null && ` · ${r.groups} group${r.groups === 1 ? "" : "s"}`}</span>
                  {editable && (
                    <button disabled={run.isPending} onClick={() => run.mutate(async () => { await restorePlanRevision(r.id, plan.revision); return `Version #${r.snapshotNo} restored. The version before it was saved.`; })} className="ml-auto cursor-pointer text-[11.5px] text-teal-700 hover:underline">
                      Restore
                    </button>
                  )}
                </li>
              ))}
            </ul>
            {!editable && <p className="mt-2 text-[11.5px] text-neutral-500">Reopen the plan to restore a version.</p>}
            <div className="mt-3 flex justify-end"><button onClick={() => setDialog(null)} className={`${btn} border-neutral-300 text-ink hover:bg-neutral-100`}>Close</button></div>
          </div>
        </div>
      )}
      {dialog && dialog !== 'optimise' && dialog !== 'versions' && (
        <div role="dialog" aria-modal="true" aria-label={dialog === 'approve' ? 'Approve plan' : dialog === 'publish' ? 'Publish plan' : 'Cancel plan'} className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4">
          <div className="w-[520px] max-w-full border border-neutral-300 bg-white p-4 text-[13px]">
            {dialog === 'approve' && (
              <>
                <h2 className="font-heading text-[16px] font-semibold">Approve the plan for {monthLabel}</h2>
                <p className="mt-1 text-neutral-700">{placedCount} visit{placedCount === 1 ? '' : 's'} placed{unplaced.length ? `, ${unplaced.length} left unplaced (not booked)` : ''}.</p>
                {warnings.length > 0 ? (
                  <>
                    <p className="mt-2 font-semibold text-due-fg">You are approving it with {warnings.length} thing{warnings.length === 1 ? '' : 's'} to check:</p>
                    <ul className="mt-1 max-h-48 list-disc overflow-y-auto pl-5 text-[12px] text-neutral-700">
                      {warnings.map((w, i) => <li key={i}>{w.message}</li>)}
                    </ul>
                  </>
                ) : (
                  <p className="mt-2 text-done-fg">No warnings.</p>
                )}
                <label className="mt-3 flex flex-col gap-1 text-[12px]">
                  Note (optional{warnings.length ? ' - e.g. why the warnings are fine' : ''})
                  <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} className="border border-neutral-300 px-2 py-1" />
                </label>
                <p className="mt-2 text-[11.5px] text-neutral-500">Approving does not book anything. Any change after this takes the approval back.</p>
              </>
            )}
            {dialog === 'publish' && (
              <>
                <h2 className="font-heading text-[16px] font-semibold">Publish to the Schedule?</h2>
                <p className="mt-1 text-neutral-700">
                  This books {placedCount} visit{placedCount === 1 ? '' : 's'} on the Schedule, with their technicians, in the order planned. Technicians will see them in their app straight away.
                </p>
                <p className="mt-1 text-[12px] text-neutral-600">It happens all at once: if anything has changed since approval (for example a visit was booked by hand), nothing is booked and you are told why.</p>
              </>
            )}
            {dialog === 'cancel' && (
              <>
                <h2 className="font-heading text-[16px] font-semibold">Cancel this plan?</h2>
                <p className="mt-1 text-neutral-700">The plan is kept as cancelled. Nothing is booked. You can start a new plan for {monthLabel} afterwards.</p>
              </>
            )}
            {error && <div role="alert" className="mt-2 text-[12px] text-missed-fg">{error}</div>}
            <div className="mt-4 flex justify-end gap-2">
              <button onClick={() => { setDialog(null); setError(null); }} className={`${btn} border-neutral-300 text-ink hover:bg-neutral-100`}>Back</button>
              {dialog === 'approve' && (
                <button disabled={run.isPending} onClick={() => run.mutate(async () => { await approveRoutePlan(plan.id, plan.revision, note.trim() || null); return 'Plan approved. Publish it to book the visits.'; })} className={`${btn} border-teal bg-teal text-white`}>
                  {run.isPending ? 'Approving…' : 'Approve'}
                </button>
              )}
              {dialog === 'publish' && (
                <button
                  disabled={run.isPending}
                  onClick={() => run.mutate(async () => {
                    const r = await publishRoutePlan(plan.id, plan.revision);
                    queryClient.invalidateQueries({ queryKey: ['jobRows'] });
                    return r.alreadyPublished ? 'This plan was already published - nothing new was booked.' : `Published: ${r.visitsCreated} visit${r.visitsCreated === 1 ? '' : 's'} booked.`;
                  })}
                  className={`${btn} border-teal bg-teal text-white`}
                >
                  {run.isPending ? 'Publishing…' : 'Publish'}
                </button>
              )}
              {dialog === 'cancel' && (
                <button disabled={run.isPending} onClick={() => run.mutate(async () => { await cancelRoutePlan(plan.id); return 'Plan cancelled.'; })} className={`${btn} border-missed text-missed-fg hover:bg-missed/10`}>
                  Cancel plan
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
