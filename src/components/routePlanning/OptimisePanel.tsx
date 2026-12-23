import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { JobRow, Technician } from '../../domain/types';
import type { CrewDay, RoutePlan, RouteStop, Van } from '../../domain/routing';
import {
  applyOptimisation, cancelOptimisation, pollOptimisation, startOptimisation, type OptimisationRun,
} from '../../repository/routeOptimisationRepository';
import { formatMinutes, type PlanContext } from '../../lib/routePlanValidation';
import { KEEP_DAYS_LABEL, keepDaysByDefault, keepDaysMode, keepModeSkippedPlaced, providerCopy, reviewProposal, type OptimiserProvider } from '../../lib/optimiseReview';
import { KeepModeSkipBlock, NotSentGroups, PlacedSummaryLine, UnscheduledList, ValidationSummary } from './OptimiseReview';
import { routingKeys, useOptimiserProvider, useOptimisationRuns } from './routingQueries';

interface OptimisePanelProps {
  plan: RoutePlan;
  range: { from: string; to: string };
  crews: CrewDay[];
  vans: Van[];
  stops: RouteStop[];
  jobs: Map<string, JobRow>;
  technicians: Technician[];
  /** The plan as the plan checks see it now (used to show what they would say if a proposal were applied). */
  planContext: PlanContext;
  onClose: () => void;
  /**
   * Visits of the plan hidden by Monthly Plan's Division/search filter. Optimising is NOT limited by that filter - it covers the
   * whole plan for the chosen week - so the dialog says so plainly when any are hidden. Display only.
   */
  hiddenByFilter?: number;
}

const btn = 'cursor-pointer border px-3 py-1.5 text-xs font-semibold disabled:cursor-default disabled:opacity-50';
const dayLabel = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

/** Monday-Saturday weeks of the month that have at least one crew out. */
function crewWeeks(range: { from: string; to: string }, crews: CrewDay[]): { from: string; to: string }[] {
  const dates = [...new Set(crews.map((c) => c.workDate))].filter((d) => d >= range.from && d <= range.to).sort();
  const weeks = new Map<string, { from: string; to: string }>();
  for (const d of dates) {
    const day = new Date(`${d}T00:00:00Z`);
    const monday = new Date(day);
    monday.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
    const key = monday.toISOString().slice(0, 10);
    const w = weeks.get(key);
    weeks.set(key, w ? { from: w.from < d ? w.from : d, to: w.to > d ? w.to : d } : { from: d, to: d });
  }
  return [...weeks.values()];
}

/**
 * Optimise (Routing Planner phase 4): sends the draft plan's approved planning data for one week to Google Route Optimization and
 * shows what comes back as a PROPOSAL. OptimoRoute is no longer offered: if the server is still set to OptimoRoute nothing can be
 * started here, but earlier OptimoRoute proposals and results are still shown in their own words. Applying a proposal saves the plan
 * as it was first (restorable under Versions) and only replaces the route estimates of the days it covers; discarding it changes
 * nothing. Locked visits stay on their van and day. Nothing is published or sent to drivers.
 */
export default function OptimisePanel({ plan, range, crews, vans, stops, jobs, technicians, planContext, onClose, hiddenByFilter = 0 }: OptimisePanelProps) {
  const queryClient = useQueryClient();
  const weeks = useMemo(() => crewWeeks(range, crews), [range, crews]);
  const [week, setWeek] = useState(0);
  /** Keep each visit on its crew and day (Google: on until unticked). null = the default. */
  const [byDayChoice, setByDayChoice] = useState<boolean | null>(null);
  /** The proposal (run id) whose keep-mode skipped visits the manager has agreed to take off their crew-day. A new proposal needs its own yes. */
  const [skipsConfirmedFor, setSkipsConfirmedFor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const runs = useOptimisationRuns(plan.id);
  const providerInfo = useOptimiserProvider();
  const latest: OptimisationRun | undefined = runs.data?.[0];
  const active = latest && (latest.status === 'sending' || latest.status === 'planning') ? latest : null;
  // Which optimiser is in use is only ever what the server CONFIRMED (a strictly checked answer). Never a guess: until it is confirmed
  // the dialog says so, names no optimiser, and cannot start anything. A run already on screen keeps the wording of whoever made it.
  const confirmed = providerInfo.data ?? null;
  const keepDays = byDayChoice ?? (confirmed ? keepDaysByDefault(confirmed.provider) : false);
  const providerState: 'confirmed' | 'checking' | 'unknown' = confirmed ? 'confirmed' : providerInfo.isError ? 'unknown' : 'checking';
  const runOnScreen = active ?? (latest?.status === 'proposed' ? latest : null);
  const provider: OptimiserProvider | null = runOnScreen?.provider ?? confirmed?.provider ?? null;
  const copy = provider ? providerCopy(provider) : null;
  const optimiserOff = confirmed?.enabled === false;
  // OptimoRoute is retired: a server still set to it is confirmed (and said so) but cannot start anything from here.
  const optimoRouteRetired = confirmed?.provider === 'optimoroute';
  const canStart = !!confirmed && confirmed.enabled && !optimoRouteRetired;
  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['routing', 'optRuns', plan.id] });
    queryClient.invalidateQueries({ queryKey: routingKeys.all });
  };

  // While OptimoRoute is working: ask the function every few seconds; it stores the proposal when finished.
  const polling = useQuery({
    queryKey: ['routing', 'optPoll', active?.id],
    queryFn: async () => {
      const r = await pollOptimisation(active!.id);
      if (r.run.status !== 'planning') refresh();
      return r;
    },
    enabled: !!active,
    refetchInterval: 4000,
    meta: { persist: false },
  });

  const act = useMutation({
    mutationFn: async (fn: () => Promise<unknown>) => fn(),
    onSuccess: () => { setError(null); refresh(); },
    onError: (e) => { setError(e instanceof Error ? e.message : 'Something went wrong.'); refresh(); },
  });

  const vanName = (crewDayId: string) => vans.find((v) => v.id === crews.find((c) => c.id === crewDayId)?.vanId)?.name ?? 'Van';
  const crewOf = (crewDayId: string) => crews.find((c) => c.id === crewDayId);
  const people = (c: CrewDay | undefined) => (c ? [c.leadTechnicianId, c.secondTechnicianId].filter(Boolean).map((id) => technicians.find((t) => t.id === id)?.name ?? '?').join(' + ') : '');
  const jobName = (stopId: string) => {
    const j = jobs.get(stops.find((s) => s.id === stopId)?.jobId ?? '');
    return j ? `${j.buildingName} - ${j.jobSummary}` : 'Unknown visit';
  };
  const proposal = latest?.status === 'proposed' ? latest : null;
  const stale = proposal && proposal.baseRevision !== plan.revision;
  const lockedCount = stops.filter((s) => s.locked).length;
  const crewLabel = (crewDayId: string) => `${dayLabel(crewOf(crewDayId)?.workDate ?? '')} · ${vanName(crewDayId)}`;
  const review = useMemo(() => (proposal?.result && !stale ? reviewProposal(planContext, proposal.result) : null), [proposal, stale, planContext]);
  // Google keep mode: placed visits it could not fit. Using the route would unplace them, so it is blocked until the manager confirms.
  const keepSkips = useMemo(() => (proposal?.result ? keepModeSkippedPlaced(proposal, proposal.result, stops) : []), [proposal, stops]);
  const keepSkipsBlocked = keepSkips.length > 0 && skipsConfirmedFor !== proposal?.id;
  const shownRun = active ?? proposal;
  const switchedAway = shownRun && confirmed && shownRun.provider !== confirmed.provider ? shownRun.provider : null;

  return (
    <div role="dialog" aria-modal="true" aria-label="Optimise routes" className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4">
      <div className="flex max-h-[90vh] w-[760px] max-w-full flex-col border border-neutral-300 bg-white text-[13px]" data-testid="optimise-panel">
        <div className="flex items-center gap-2 border-b border-divider px-4 py-3">
          <h2 className="font-heading text-[16px] font-semibold">Optimise routes</h2>
          <span className="border border-neutral-300 px-1.5 py-0.5 text-[11px] text-neutral-700" data-testid="optimise-provider" data-provider={provider ?? providerState}>{copy ? copy.name : providerState === 'unknown' ? 'Unknown' : 'Checking…'}</span>
          <button onClick={onClose} aria-label="Close" className="ml-auto cursor-pointer px-2 py-1 text-[15px] text-neutral-600 hover:bg-neutral-100">×</button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {copy && !(optimoRouteRetired && !runOnScreen) && (
            <p className="text-[12px] text-neutral-600" data-testid="optimise-intro">
              {copy.intro}
              {' '}The result is a proposal: your plan only changes if you use it, and the version before is kept. {lockedCount > 0 && `${lockedCount} locked visit${lockedCount === 1 ? ' stays' : 's stay'} on its van and day.`}
            </p>
          )}
          {hiddenByFilter > 0 && (
            <div role="note" className="mt-2 border border-due bg-due/10 px-2 py-1.5 text-[12px] text-due-fg" data-testid="optimise-whole-plan">
              <span className="font-semibold">The Division/search filter does not limit optimising.</span> It covers the whole plan for the week you
              choose - including {hiddenByFilter} visit{hiddenByFilter === 1 ? '' : 's'} hidden by the filter, which may be moved or re-timed too.
              Clear the filter to see every visit before you use a route.
            </div>
          )}
          {providerState === 'unknown' && (
            <div role="alert" className="mt-2 border border-missed bg-missed/10 px-2 py-1.5 text-[12px] text-missed-fg" data-testid="optimise-provider-unknown">
              <div className="font-semibold">Unable to determine active optimiser</div>
              <div>The server did not say whether Google or OptimoRoute is in use{providerInfo.error instanceof Error && providerInfo.error.message ? ` (${providerInfo.error.message})` : ''}, so nothing can be started and nothing is shown about what would be sent. Nothing in the plan has changed.</div>
              <button onClick={() => providerInfo.refetch()} disabled={providerInfo.isFetching} className={`${btn} mt-1 border-neutral-300 text-ink hover:bg-neutral-100`} data-testid="optimise-provider-retry">{providerInfo.isFetching ? 'Checking…' : 'Try again'}</button>
            </div>
          )}
          {providerState === 'checking' && (
            <div className="mt-2 text-[12px] text-neutral-600" data-testid="optimise-provider-checking">Checking which optimiser is in use…</div>
          )}
          {error && <div role="alert" className="mt-2 border border-missed bg-missed/10 px-2 py-1 text-[12px] text-missed-fg">{error}</div>}
          {optimoRouteRetired && !active && !proposal && (
            <div role="alert" className="mt-2 border border-due bg-due/10 px-2 py-1.5 text-[12px] text-due-fg" data-testid="optimise-optimoroute-retired">
              OptimoRoute is no longer used for route optimisation, so nothing can be started here. Route optimisation now uses Google Route Optimization - ask for the server to be switched to it. Earlier OptimoRoute results and saved plans are kept.
            </div>
          )}
          {optimiserOff && !optimoRouteRetired && !active && !proposal && (
            <div className="mt-2 border border-due bg-due/10 px-2 py-1 text-[12px] text-due-fg" data-testid="optimise-off">Route optimisation with {confirmed ? providerCopy(confirmed.provider).name : 'the optimiser'} is switched off on the server, so nothing can be started here.</div>
          )}
          {switchedAway && (
            <div className="mt-2 border border-due bg-due/10 px-2 py-1 text-[12px] text-due-fg" data-testid="optimise-provider-changed">
              {switchedAway === 'optimoroute'
                ? 'This optimisation was made with OptimoRoute, which is no longer used. You can still use it (the plan is only checked and saved), but it cannot be cancelled or discarded here.'
                : `This optimisation was made with ${providerCopy(switchedAway).name}, but the server is now set to ${providerCopy(confirmed!.provider).name}. You can still use it (the plan is only checked and saved), but it cannot be cancelled or discarded here until ${providerCopy(switchedAway).name} is switched back on.`}
            </div>
          )}

          {!active && !proposal && (
            <div className="mt-3 flex flex-wrap items-end gap-2">
              <label className="flex flex-col gap-1 text-[12px]">
                Week
                <select value={week} onChange={(e) => setWeek(Number(e.target.value))} className="border border-neutral-300 px-2 py-1" aria-label="Week to optimise">
                  {weeks.map((w, i) => <option key={w.from} value={i}>{dayLabel(w.from)} - {dayLabel(w.to)}</option>)}
                </select>
              </label>
              <button
                disabled={act.isPending || weeks.length === 0 || plan.status !== 'draft' || !canStart}
                onClick={() => { if (!confirmed || !confirmed.enabled) return; act.mutate(() => startOptimisation(plan.id, plan.revision, weeks[week].from, weeks[week].to, keepDaysMode(keepDays))); }}
                className={`${btn} border-teal bg-teal text-white`}
              >
                {act.isPending ? 'Sending…' : 'Optimise this week'}
              </button>
              {confirmed?.provider === 'google' && (
                <label className="flex items-center gap-1.5 text-[12px]">
                  <input type="checkbox" checked={keepDays} onChange={(e) => setByDayChoice(e.target.checked)} /> {KEEP_DAYS_LABEL.google}
                </label>
              )}
              {weeks.length === 0 && <span className="text-[12px] text-due-fg">Add crews for this month first (Crews, step 2).</span>}
            </div>
          )}

          {active && (
            <div className="mt-3 border border-neutral-300 p-3" data-testid="optimise-running">
              <div className="font-semibold">{providerCopy(active.provider).working} {dayLabel(active.periodFrom)} - {dayLabel(active.periodTo)}…</div>
              <div className="mt-1 text-[12px] text-neutral-600">
                {active.sentCount} visits sent{polling.data?.percentage != null ? ` · ${polling.data.percentage}% done` : ''}. You can close this window; the result is kept.
              </div>
              <button disabled={act.isPending} onClick={() => act.mutate(() => cancelOptimisation(active.id))} className={`${btn} mt-2 border-neutral-300 text-ink hover:bg-neutral-100`}>Cancel</button>
            </div>
          )}

          {latest && (latest.status === 'failed' || latest.status === 'cancelled') && !active && (
            <div className="mt-3 border border-missed bg-missed/10 px-2 py-1.5 text-[12px] text-missed-fg">
              The last optimisation {latest.status === 'cancelled' ? 'was cancelled' : `failed: ${latest.error ?? latest.errorCode}`}. Nothing in the plan was changed.
            </div>
          )}

          {proposal && proposal.result && (
            <div className="mt-3" data-testid="optimise-proposal">
              <div className="font-semibold">Proposed routes for {dayLabel(proposal.periodFrom)} - {dayLabel(proposal.periodTo)}{proposal.mode === 'daily' ? ' (planned day by day)' : ''}</div>
              {stale && <div className="mt-1 text-[12px] text-missed-fg">The plan has been changed since this was optimised, so it cannot be used. Optimise again.</div>}
              <PlacedSummaryLine provider={proposal.provider} sentCount={proposal.sentCount} excluded={proposal.excluded} result={proposal.result} />
              {proposal.result.routes.length === 0 && <div className="mt-1 text-[12px] text-due-fg">{providerCopy(proposal.provider).placedNothing}</div>}
              {proposal.result.routes
                .slice()
                .sort((a, b) => (crewOf(a.crew_day_id)?.workDate ?? '').localeCompare(crewOf(b.crew_day_id)?.workDate ?? '') || vanName(a.crew_day_id).localeCompare(vanName(b.crew_day_id)))
                .map((r) => (
                  <div key={r.crew_day_id} className="mt-2 border border-neutral-300 p-2">
                    <div className="text-[12px] font-semibold">
                      {dayLabel(crewOf(r.crew_day_id)?.workDate ?? '')} · {vanName(r.crew_day_id)} · {people(crewOf(r.crew_day_id))}
                    </div>
                    <div className="text-[11.5px] text-neutral-600 tabular-nums">
                      Leave {r.leave_yard ?? '?'} · back {r.back_at_yard ?? '?'} · driving {r.drive_minutes != null ? formatMinutes(r.drive_minutes) : '?'} · {r.distance_km ?? '?'} km · working day {r.route_minutes != null ? formatMinutes(r.route_minutes) : '?'}
                    </div>
                    <ol className="mt-1 text-[12px]">
                      {proposal.result!.stops.filter((s) => s.crew_day_id === r.crew_day_id).sort((a, b) => a.sequence - b.sequence).map((s) => (
                        <li key={s.stop_id} className="tabular-nums">
                          {s.sequence}. {s.planned_start ?? '?'}-{s.planned_end ?? '?'} {jobName(s.stop_id)} <span className="text-neutral-500">({s.travel_minutes ?? '?'} min drive)</span>
                        </li>
                      ))}
                    </ol>
                  </div>
                ))}
              {(proposal.result.outside_dates ?? []).length > 0 && (
                <div className="mt-2 border border-missed bg-missed/10 px-2 py-1.5 text-[12px] text-missed-fg" data-testid="optimise-outside-dates">
                  {providerCopy(proposal.provider).outsideDates} {proposal.result.outside_dates!.length} visit{proposal.result.outside_dates!.length === 1 ? '' : 's'} outside the dates allowed (or moved a locked visit), so {proposal.result.outside_dates!.length === 1 ? 'it was' : 'they were'} left out:
                  <ul className="list-disc pl-5">{proposal.result.outside_dates!.map((o) => <li key={o.stop_id}>{jobName(o.stop_id)} (put on {dayLabel(o.scheduled_date)})</li>)}</ul>
                  {proposal.result.weekly_dates_ignored && <div className="mt-1 font-semibold">This OptimoRoute account is not keeping to allowed dates (weekly planning looks inactive). Place visits on days and use &ldquo;Keep each visit on its day&rdquo;.</div>}
                </div>
              )}
              <UnscheduledList provider={proposal.provider} jobName={jobName} result={proposal.result} />
              {!stale && <KeepModeSkipBlock jobName={jobName} stopIds={keepSkips} confirmed={!keepSkipsBlocked} onConfirm={(v) => setSkipsConfirmedFor(v ? proposal.id : null)} />}
              {review && <ValidationSummary review={review} crewLabel={crewLabel} />}
            </div>
          )}

          {latest && latest.excluded.length > 0 && (latest.status === 'proposed' || latest.status === 'planning' || latest.status === 'failed') && (
            <NotSentGroups provider={latest.provider} jobName={jobName} excluded={latest.excluded} open={latest.status === 'failed' || latest.status === 'proposed'} />
          )}
          {latest && latest.warnings.length > 0 && (
            <ul className="mt-1 text-[12px] text-due-fg">{latest.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
          )}
        </div>
        <div className="flex justify-end gap-2 border-t border-divider px-4 py-3">
          {proposal && (
            <>
              <button disabled={act.isPending} onClick={() => act.mutate(() => cancelOptimisation(proposal.id))} className={`${btn} border-neutral-300 text-ink hover:bg-neutral-100`}>Discard</button>
              <button
                disabled={act.isPending || !!stale || plan.status !== 'draft' || keepSkipsBlocked}
                onClick={() => act.mutate(async () => { await applyOptimisation(proposal.id, plan.revision); onClose(); })}
                className={`${btn} border-teal bg-teal text-white`}
              >
                Use this route
              </button>
            </>
          )}
          {!proposal && <button onClick={onClose} className={`${btn} border-neutral-300 text-ink hover:bg-neutral-100`}>Close</button>}
        </div>
      </div>
    </div>
  );
}
