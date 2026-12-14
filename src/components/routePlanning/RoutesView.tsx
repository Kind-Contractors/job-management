import { lazy, Suspense, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { RoutePlanningRow } from '../../lib/routePlanningRows';
import { validCoordinates } from '../../lib/geocode';
import { buildRouteDays, isGoogleResult, minutesText, planPlacements, routesMapKind, type CrewRouteView, type RouteSource, type StopFacts } from '../../lib/routeView';
import { googleMapsKey } from '../../lib/googleMapsConfig';
import { getPlanRevision } from '../../repository/routeOptimisationRepository';
import {
  useCrewDayRoutes, useCrewDays, useOptimisationRuns, usePlanHasGoogleRoutes, usePlanRevisions, useRoutePlan, useRouteStops, useRoutingSettings, useVans,
} from './routingQueries';

// The Google Maps drawing code is only downloaded when routes are shown. Every routes source is drawn on a Google map.
const GoogleRoutesMap = lazy(() => import('./GoogleRoutesMap'));

interface RoutesViewProps {
  rows: RoutePlanningRow[];
  range: { from: string; to: string };
  monthLabel: string;
  technicians: { id: string; name: string }[];
  onOpenJob: (jobId: string) => void;
  /** The restricted browser key for the Google map; the app's own configuration unless a test says otherwise. */
  mapsKey?: string | null;
}

const field = 'border border-neutral-300 px-2 py-1 text-[12px] text-ink';
const dayLabel = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: '2-digit', timeZone: 'UTC' });
const when = (iso: string) => new Date(iso).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' });

/**
 * Organise > Routes: the plan's crew routes on a Google map, read-only - the plan as it is (draft / approved / published), a
 * proposal that has not been applied, or a saved version. Shows each crew's van and people, the visit order, estimated times,
 * driving minutes and distance, and the driving path stored when an older plan was optimised with OptimoRoute. Every change
 * (apply, move, lock, restore, approve, publish) is made on the Plan tab; nothing here can change the plan.
 */
export default function RoutesView({ rows, range, monthLabel, technicians, onOpenJob, mapsKey: mapsKeyProp }: RoutesViewProps) {
  const planQuery = useRoutePlan(range.from, range.to);
  const plan = planQuery.data ?? null;
  const stops = useRouteStops(plan?.id ?? null);
  const routes = useCrewDayRoutes(plan?.id ?? null);
  const runs = useOptimisationRuns(plan?.id ?? null);
  const planHasGoogle = usePlanHasGoogleRoutes(plan?.id ?? null);
  const revisions = usePlanRevisions(plan?.id ?? null);
  const crews = useCrewDays(range.from, range.to);
  const vans = useVans();
  const settings = useRoutingSettings();
  const [sourceKey, setSourceKey] = useState('plan');
  const [day, setDay] = useState<string | null>(null);
  const [selectedStop, setSelectedStop] = useState<string | null>(null);

  const proposals = (runs.data ?? []).filter((r) => r.status === 'proposed' && r.result);
  const revisionId = sourceKey.startsWith('rev:') ? sourceKey.slice(4) : null;
  const revision = useQuery({ queryKey: ['routing', 'revision', revisionId], queryFn: () => getPlanRevision(revisionId!), enabled: !!revisionId, meta: { persist: false } });
  const run = sourceKey.startsWith('run:') ? proposals.find((r) => `run:${r.id}` === sourceKey) ?? null : null;

  const source: RouteSource | null = useMemo(() => {
    if (run?.result) {
      return {
        kind: 'proposal', placements: run.result.stops, period: { from: run.periodFrom, to: run.periodTo },
        routes: run.result.routes.map((r) => ({
          crewDayId: r.crew_day_id, leaveYard: r.leave_yard, backAtYard: r.back_at_yard, driveMinutes: r.drive_minutes,
          distanceKm: r.distance_km, routeMinutes: r.route_minutes, polyline: r.polyline ?? null,
        })),
      };
    }
    if (revisionId) return revision.data ? { kind: 'revision', placements: revision.data.stops, routes: revision.data.routes } : null;
    return stops.data ? { kind: 'plan', placements: planPlacements(stops.data), routes: routes.data ?? [] } : null;
  }, [run, revisionId, revision.data, stops.data, routes.data]);

  // What the map knows about each stop: from the plan's own stops (a proposal or version uses the same stop ids).
  const facts = useMemo(() => {
    const rowByJob = new Map(rows.map((r) => [r.job.id, r]));
    const m = new Map<string, StopFacts>();
    for (const s of stops.data ?? []) {
      const row = rowByJob.get(s.jobId);
      const br = row?.buildingRouting;
      const ok = !!br && validCoordinates(br.lat, br.lng);
      m.set(s.id, {
        jobId: s.jobId, buildingName: row?.job.buildingName ?? 'A visit', jobSummary: row?.job.jobSummary ?? '', clientName: row?.job.clientName ?? '',
        lat: ok ? Number(br!.lat) : null, lng: ok ? Number(br!.lng) : null, published: !!s.publishedVisitId,
      });
    }
    return m;
  }, [rows, stops.data]);

  const yard = settings.data?.yardLat != null && settings.data?.yardLng != null ? { lat: settings.data.yardLat, lng: settings.data.yardLng } : null;
  const firstTarget = settings.data?.firstArrival ?? '07:00';
  const backTarget = settings.data?.returnBy ?? '16:00';
  const days = useMemo(() => (source ? buildRouteDays({ source, crews: crews.data ?? [], vans: vans.data ?? [], technicians, facts, yard }) : new Map<string, CrewRouteView[]>()), [source, crews.data, vans.data, technicians, facts, yard]);
  const dayKeys = [...days.keys()];
  const shownDay = day && days.has(day) ? day : dayKeys[0] ?? null;
  const dayCrews = shownDay ? days.get(shownDay) ?? [] : [];
  // Every source is drawn on a Google map (with the restricted browser key); without the key there is no map, only the list.
  const mapsKey = mapsKeyProp === undefined ? googleMapsKey() : mapsKeyProp;
  const mapKind = routesMapKind({ googleMapsConfigured: !!mapsKey });
  const resultInput = source ? { sourceKind: source.kind, proposalProvider: run?.provider ?? null, planHasGoogle: planHasGoogle.isSuccess ? planHasGoogle.data : null } : null;
  const googleShown = resultInput ? isGoogleResult(resultInput) === true : false;
  const providerName = (r: { provider: 'google' | 'optimoroute' }) => (r.provider === 'google' ? 'Google' : 'OptimoRoute');
  // Who made the estimates on show: named only when it is known (a proposal says; a plan or version is Google's once a Google
  // optimisation was applied). Otherwise neutral - a hand-made plan has no optimiser, and an older one may be OptimoRoute's.
  const estimatesBy = run ? providerName(run) : googleShown ? 'Google' : null;

  if (!plan) {
    return <div className="border border-neutral-300 bg-white p-4 text-[13px] text-neutral-700" data-testid="routes-no-plan">No route plan for {monthLabel} yet - start one on the Plan tab (or Organise &gt; Groups). Routes appear here once visits are placed on crews.</div>;
  }

  const banner = (() => {
    if (run) {
      const stale = run.baseRevision !== plan.revision;
      return {
        tone: 'border-due bg-due/10 text-due-fg', testid: 'routes-banner-proposal',
        text: `${providerName(run)} proposal from ${when(run.createdAt)} - NOT applied. Nothing changes until you apply it on the Plan tab.${stale ? ' The plan has changed since it was optimised, so this proposal can no longer be applied as it is.' : ''}`,
      };
    }
    if (revisionId) {
      return { tone: 'border-neutral-400 bg-neutral-100 text-ink', testid: 'routes-banner-revision', text: `Saved version #${revision.data?.snapshotNo ?? ''}${revision.data?.label ? ` (${revision.data.label})` : ''} - read-only. Restore it from Versions on the Plan tab.` };
    }
    if (plan.status === 'published') return { tone: 'border-done bg-done/10 text-done-fg', testid: 'routes-banner-published', text: `Published ${plan.publishedAt ? when(plan.publishedAt) : ''} - these are booked visits. Change them on the Schedule.` };
    if (plan.status === 'approved') return { tone: 'border-teal bg-teal-100 text-teal-700', testid: 'routes-banner-approved', text: `Approved (revision ${plan.approvedRevision}) - not published yet. Reopen it on the Plan tab to change it.` };
    return { tone: 'border-neutral-400 bg-white text-ink', testid: 'routes-banner-draft', text: `The plan as it is now - draft, revision ${plan.revision} (not approved). Changes are made on the Plan tab.` };
  })();

  return (
    <div className="flex flex-col gap-2" data-testid="routes-view">
      <div className="flex flex-wrap items-end gap-3 border border-neutral-300 bg-white px-3 py-2 text-[12px]">
        <label className="flex flex-col gap-0.5">Show
          <select value={sourceKey} onChange={(e) => { setSourceKey(e.target.value); setSelectedStop(null); }} className={field} aria-label="Routes to show">
            <option value="plan">The plan as it is ({plan.status === 'draft' ? `draft, revision ${plan.revision}` : plan.status})</option>
            {proposals.map((r) => <option key={r.id} value={`run:${r.id}`}>{providerName(r)} proposal {when(r.createdAt)} (not applied)</option>)}
            {(revisions.data ?? []).map((r) => <option key={r.id} value={`rev:${r.id}`}>Saved version #{r.snapshotNo} - {r.label ?? r.source} ({when(r.createdAt)})</option>)}
          </select>
        </label>
        <div className="flex flex-col gap-0.5">Day
          <div className="flex flex-wrap gap-1" role="tablist" aria-label="Day">
            {dayKeys.length === 0 && <span className="py-1 text-neutral-500">No visits placed on crews here.</span>}
            {dayKeys.map((d) => (
              <button key={d} role="tab" aria-selected={d === shownDay} onClick={() => { setDay(d); setSelectedStop(null); }}
                className={`cursor-pointer border px-2 py-1 tabular-nums ${d === shownDay ? 'border-teal bg-teal text-white' : 'border-neutral-300 hover:bg-neutral-100'}`}>
                {dayLabel(d)} <span className="opacity-75">({days.get(d)!.reduce((n, c) => n + c.stops.length, 0)})</span>
              </button>
            ))}
          </div>
        </div>
      </div>
      <div role="status" className={`border px-3 py-1.5 text-[12px] ${banner.tone}`} data-testid={banner.testid}>{banner.text}</div>
      <div className="border border-neutral-300 bg-white px-3 py-1.5 text-[11.5px] text-neutral-700" data-testid="routes-depot">
        {yard
          ? <>Every route starts and ends at the yard: <span className="font-semibold text-ink">{settings.data?.yardAddress ?? 'address not set'}</span>. Targets: first site by {firstTarget}, back around {backTarget} (Setup).</>
          : <span className="text-missed-fg">No yard set - set it in Setup before optimising; routes cannot start or end anywhere yet.</span>}
        <span className="block text-[10.5px] text-neutral-500" data-testid="routes-estimates-note">
          {estimatesBy
            ? <>Times and distances are {estimatesBy}&apos;s estimates, made when the plan was optimised from typical road speeds - not live traffic.</>
            : <>Times and distances are estimates made when the plan was optimised, from typical road speeds - not live traffic. Days arranged by hand have no estimated times until they are optimised.</>}
          {' '}Live traffic and actual arrivals are not tracked here.
        </span>
      </div>

      <div className="flex min-h-0 items-start gap-3">
        <div className="flex w-[460px] flex-none flex-col gap-2" data-testid="routes-crews">
          {dayCrews.map((c) => (
            <section key={c.crewDayId} className="border border-neutral-300 bg-white" data-testid="route-crew" data-crew-day={c.crewDayId}>
              <div className="flex flex-wrap items-center gap-2 border-b border-divider px-2 py-1.5 text-[12px]">
                <span className="inline-block h-3 w-3 rounded-full" style={{ background: c.colour }} aria-hidden />
                <span className="font-semibold text-ink">{c.vanName}</span>
                <span className="text-neutral-600">{c.people.join(' + ') || 'no crew'}</span>
                <span className="ml-auto text-neutral-500 tabular-nums">{c.stops.length} visit{c.stops.length === 1 ? '' : 's'}</span>
              </div>
              <div className="px-2 pt-1 text-[11px] text-neutral-700 tabular-nums" data-testid="route-metrics">
                {c.leaveYard ? `Leaves yard ${c.leaveYard}` : 'Leaving time not known'}
                {c.firstArrival && <> · first site <span className={c.firstArrival > firstTarget ? 'font-semibold text-missed-fg' : ''} data-testid="route-first-arrival">{c.firstArrival}{c.firstArrival > firstTarget ? ` (after the ${firstTarget} target)` : ''}</span></>}
                {c.backAtYard && <> · back at yard <span className={c.backAtYard > backTarget ? 'font-semibold text-missed-fg' : ''} data-testid="route-back">{c.backAtYard}{c.backAtYard > backTarget ? ` (after ${backTarget})` : ''}</span></>}
                <span className="block" data-testid="route-totals">
                  {c.driveMinutes != null ? `Driving ${minutesText(c.driveMinutes)} in total` : 'Total driving not known'}{c.distanceKm != null ? ` · ${c.distanceKm} km` : ''}
                </span>
              </div>
              <div className="px-2 text-[10.5px] text-neutral-500" data-testid="route-path-kind">
                {mapKind !== 'google'
                  ? 'Not drawn: the Google map is not set up here.'
                  : c.pathKind === 'road'
                    ? 'Driving path stored from OptimoRoute when this day was optimised.'
                    : c.pathKind === 'straight'
                      ? googleShown ? 'Dashed: visits joined in order - not the road (Google road paths are not requested or stored).' : 'Dashed: visits joined in order - not the road (no driving path stored for this day).'
                      : 'Nothing to draw (fewer than two places with coordinates).'}
              </div>
              {c.timesOutOfDate && <div className="px-2 text-[10.5px] text-due-fg" data-testid="route-times-stale">No estimated times for some visits (changed by hand since optimising, or never optimised) - the order is shown, the times are not.</div>}
              <ol className="py-1">
                {c.stops.map((s) => (
                  <li key={s.stopId}>
                    <button
                      type="button" data-testid="route-stop" data-stop-id={s.stopId} aria-pressed={selectedStop === s.stopId}
                      onClick={() => setSelectedStop(selectedStop === s.stopId ? null : s.stopId)}
                      className={`flex w-full cursor-pointer items-start gap-2 px-2 py-1 text-left text-[12px] ${selectedStop === s.stopId ? 'bg-teal-100' : 'hover:bg-neutral-50'}`}
                    >
                      <span className="mt-0.5 flex h-5 w-5 flex-none items-center justify-center rounded-full text-[11px] font-semibold text-white" style={{ background: c.colour }}>{s.sequence}</span>
                      <span className="min-w-0 flex-1">
                        <span className="font-semibold text-ink">{s.facts?.buildingName ?? 'A visit'}</span>{s.facts?.jobSummary ? ` · ${s.facts.jobSummary}` : ''}
                        <span className="block text-[10.5px] text-neutral-600 tabular-nums">
                          {s.start ? `${s.arrival && s.arrival !== s.start ? `arrives ${s.arrival} · ` : ''}${s.start}-${s.end ?? '?'}` : 'no time'}
                          {s.travelMinutes != null ? ` · ${minutesText(s.travelMinutes)}${s.travelKm != null ? ` / ${s.travelKm} km` : ''} from ${s.sequence === 1 ? 'the yard' : 'the previous visit'}` : ''}
                          {s.locked && <span className="text-ink"> · locked</span>}
                          {s.facts?.published && <span className="text-done-fg"> · booked</span>}
                          {s.facts && s.facts.lat == null && <span className="text-missed-fg"> · no location - not on the map</span>}
                        </span>
                      </span>
                    </button>
                    {selectedStop === s.stopId && s.facts && (
                      <button type="button" onClick={() => onOpenJob(s.facts!.jobId)} className="ml-9 cursor-pointer text-[11px] text-teal-700 hover:underline">Routing details</button>
                    )}
                  </li>
                ))}
                <li className="flex items-start gap-2 px-2 py-1 text-[12px]" data-testid="route-return-leg">
                  <span className="mt-0.5 flex h-5 w-5 flex-none items-center justify-center bg-[#1C281C] text-[8px] font-semibold text-white">YARD</span>
                  <span className="min-w-0 flex-1">
                    <span className="font-semibold text-ink">Back to the yard</span>
                    <span className="block text-[10.5px] text-neutral-600 tabular-nums">
                      {c.returnLeg
                        ? `${c.returnLeg.minutes != null ? minutesText(c.returnLeg.minutes) : '?'}${c.returnLeg.km != null ? ` / ${c.returnLeg.km} km` : ''} from the last visit${c.backAtYard ? ` · arrives ${c.backAtYard}` : ''}`
                        : 'No estimate (no route figures for this day - optimise it to get one)'}
                    </span>
                  </span>
                </li>
              </ol>
            </section>
          ))}
          {dayCrews.length > 0 && <p className="text-[11px] text-neutral-500">Read-only. Move, reorder, lock, optimise, apply, approve and publish on the Plan tab.</p>}
        </div>
        <div className="sticky top-0 min-w-0 flex-1 border border-neutral-300 bg-white" data-testid="routes-map">
          {mapKind === 'google' && mapsKey && (
            <div className="relative z-0 h-[600px]" data-map="google">
              <Suspense fallback={<div className="flex h-full items-center justify-center bg-neutral-50 text-[12px] text-neutral-500">Loading Google Map…</div>}>
                <GoogleRoutesMap crews={dayCrews} yard={yard} yardLabel={settings.data?.yardAddress ?? null} selectedStopId={selectedStop} onSelectStop={(id) => setSelectedStop(id)} apiKey={mapsKey} />
              </Suspense>
            </div>
          )}
          {mapKind === 'hidden' && (
            <div className="flex h-[600px] items-center justify-center bg-neutral-50 px-6 text-center text-[12px] text-neutral-600" data-testid="routes-map-hidden" data-map="none">
              The map is not available: Google Maps is not set up here (no restricted browser key). The list on the left still shows every crew&apos;s visits, order and times.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
