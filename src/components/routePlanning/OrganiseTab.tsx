import { lazy, Suspense, useMemo, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { BuildingRow } from '../../domain/types';
import type { RoutePlanningRow } from '../../lib/routePlanningRows';
import {
  byArea, byBuilding, ddmm, LOCATION_KINDS, NO_FILTERS, NOT_GROUPABLE_HEADINGS, organiseVisits, pickSelection, type NotGroupableKind, type OrganiseFilters, type OrganiseVisit,
} from '../../lib/organiseView';
import { monthPlanningSet, neededOccurrencesOf } from '../../lib/monthPlanningSet';
import { editBuildingHref } from '../../lib/routingForm';
import { Link } from 'react-router-dom';
import { googleMapsKey } from '../../lib/googleMapsConfig';
import {
  cleanDraft, commonWindow, createGroup, DEFAULT_SUGGEST, deleteGroup, dropEmptyGroups, mergeGroups, moveStops, renameGroup, sameGrouping,
  splitByDistance, splitOff, suggestGroups, withPreservedStops, type GroupablePoint, type GroupingDraft, type SuggestOptions,
} from '../../lib/planningClusters';
import { addRouteStops, createRoutePlan, getPlanForPeriod, saveRouteGroups } from '../../repository/routePlansRepository';
import { currentActor } from '../../repository/routingRepository';
import {
  isRoutingNotSetUp, routingKeys, useCrewDays, useLatestConversation, usePlanningAreas, usePostcodesNotFound, useRouteGroups, useRoutePlan,
  useRouteStops,
} from './routingQueries';
import { markProposalApplied } from '../../repository/planningAssistantRepository';
import type { AssistantPoint } from '../../lib/planningAssistant';
import PlanningAssistant from './PlanningAssistant';
import RoutesView from './RoutesView';
import OrganiseGroupsPanel, { type GroupView } from './OrganiseGroupsPanel';
import type { MapPlace } from './OrganiseMap';

// The Google map's drawing code is only downloaded when the Organise tab is opened.
const OrganiseMap = lazy(() => import('./OrganiseMap'));

/** Unsaved grouping edits for one plan, kept by the parent so switching tabs does not lose them. */
export interface GroupDraftState {
  planId: string;
  /** The plan revision the edits started from; saving is refused if the plan changed since. */
  baseRevision: number;
  draft: GroupingDraft;
  /** The planning-assistant message whose proposal this is (marked applied when it is saved), if any. */
  fromMessageId?: string | null;
}

interface OrganiseTabProps {
  rows: RoutePlanningRow[];
  buildings: Map<string, BuildingRow>;
  loading: boolean;
  monthLabel: string;
  range: { from: string; to: string };
  groupDraft: GroupDraftState | null;
  onGroupDraftChange: (d: GroupDraftState | null) => void;
  onOpenJob: (jobId: string) => void;
  technicians: { id: string; name: string }[];
  /** The restricted browser key for the Google map; the app's own configuration unless a test says otherwise. */
  mapsKey?: string | null;
  /**
   * Monthly Plan's working set (its Division and search): only these jobs are shown, suggested or sent to the assistant. Stops of
   * other jobs stay in the plan and keep their groups - they are only out of view. Null = everything.
   */
  scopeJobIds?: ReadonlySet<string> | null;
}

const READINESS_LABEL: Record<RoutePlanningRow['readiness'], string> = {
  ready: 'Ready', needs_review: 'Needs review', missing_data: 'Missing data', cannot_place: 'Can’t place', nothing_to_plan: 'Already booked',
};
const field = 'border border-neutral-300 px-2 py-1 text-[12px] text-ink';
const btn = 'cursor-pointer border px-2.5 py-1 text-xs font-semibold disabled:cursor-default disabled:opacity-50';
const NO_AREA = '#6B7280';
const UNGROUPED = '#FFFFFF';
const newId = () => crypto.randomUUID();
const toggle = (set: ReadonlySet<string>, key: string) => { const n = new Set(set); if (n.has(key)) n.delete(key); else n.add(key); return n; };
const earliest = (xs: string[]) => xs.reduce((a, b) => (b < a ? b : a));
const latest = (xs: string[]) => xs.reduce((a, b) => (b > a ? b : a));

/**
 * Organise (Routing Planner): the month's visits on a list and a map, put into geographic groups. Groups are suggested by
 * JMS (by planning area and/or real distance - never by Gemini), then renamed, merged, split and moved by hand. Every edit
 * stays on screen until "Save groups", which saves the whole grouping on the draft route plan as a new version (restorable
 * from Versions on the Plan tab). Grouping is geography only: it never changes a visit's date, crew, order or lock, and
 * nothing is approved or published from here. Every visit that cannot be grouped is listed with the reason.
 */
export default function OrganiseTab({ rows, buildings, loading, monthLabel, range, groupDraft, onGroupDraftChange, onOpenJob, technicians, mapsKey: mapsKeyProp, scopeJobIds = null }: OrganiseTabProps) {
  const mapsKey = mapsKeyProp === undefined ? googleMapsKey() : mapsKeyProp;
  const queryClient = useQueryClient();
  const areas = usePlanningAreas();
  const notFoundList = usePostcodesNotFound();
  const planQuery = useRoutePlan(range.from, range.to);
  const plan = planQuery.data ?? null;
  const stopsQuery = useRouteStops(plan?.id ?? null);
  const groupsQuery = useRouteGroups(plan?.id ?? null);
  const crews = useCrewDays(range.from, range.to);

  const [filters, setFilters] = useState<OrganiseFilters>(NO_FILTERS);
  const [suggest, setSuggest] = useState<SuggestOptions>(DEFAULT_SUGGEST);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [checkedGroups, setCheckedGroups] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  /** Groups (geographic organising) or Routes (the crews' routes on the map, read-only). */
  const [view, setView] = useState<'groups' | 'routes'>('groups');

  const areasMissing = !!areas.error && isRoutingNotSetUp(areas.error);
  const groupsMissing = !!groupsQuery.error && isRoutingNotSetUp(groupsQuery.error);
  const notFound = useMemo(() => new Set(notFoundList.data ?? []), [notFoundList.data]);
  const stops = plan ? (stopsQuery.data ?? null) : null;
  const editable = !!plan && plan.status === 'draft' && !groupsMissing && !!stopsQuery.data && !!groupsQuery.data;

  // Everything (unfiltered) for grouping; the filters only decide what is shown.
  // `all` is the whole plan (drafts, saved memberships and lookups are built from it); `shown` is what is in view - the working set
  // and this tab's own filters. A stop out of view is never dropped from the draft.
  const inScopeRows = useMemo(() => (scopeJobIds ? rows.filter((r) => scopeJobIds.has(r.job.id)) : rows), [rows, scopeJobIds]);
  const all = useMemo(() => organiseVisits(rows, buildings, areas.data ?? [], NO_FILTERS, notFound, stops), [rows, buildings, areas.data, notFound, stops]);
  const shown = useMemo(() => organiseVisits(inScopeRows, buildings, areas.data ?? [], filters, notFound, stops), [inScopeRows, buildings, areas.data, filters, notFound, stops]);
  const shownKeys = useMemo(() => new Set(shown.visits.map((v) => v.key)), [shown.visits]);
  const visitByKey = useMemo(() => new Map(all.visits.map((v) => [v.key, v])), [all.visits]);
  const liveStopIds = useMemo(() => new Set((stopsQuery.data ?? []).filter((s) => !s.publishedVisitId).map((s) => s.id)), [stopsQuery.data]);

  const saved: GroupingDraft = useMemo(() => {
    const members = new Map<string, string[]>();
    for (const s of stopsQuery.data ?? []) if (s.groupId) members.set(s.groupId, [...(members.get(s.groupId) ?? []), s.id]);
    return {
      groups: (groupsQuery.data ?? []).map((g) => ({
        id: g.id, name: g.name, colour: g.colour, areaId: g.areaId, source: g.source, basis: g.basis, stopIds: members.get(g.id) ?? [],
      })),
    };
  }, [groupsQuery.data, stopsQuery.data]);
  // The assistant's latest proposal that was neither applied nor discarded is shown again after a reload (unsaved).
  const conversation = useLatestConversation(plan?.id ?? null);
  const [dismissedProposal, setDismissedProposal] = useState<string | null>(null);
  const lastProposal = [...(conversation.data?.messages ?? [])].reverse().find((m) => m.proposal);
  const pendingProposal = plan && lastProposal && !lastProposal.appliedAt && lastProposal.id !== dismissedProposal ? lastProposal : null;
  const ownDraft: GroupDraftState | null = plan && groupDraft?.planId === plan.id
    ? groupDraft
    : plan && pendingProposal?.proposal
      ? { planId: plan.id, baseRevision: pendingProposal.proposalPlanRevision ?? plan.revision, draft: { groups: pendingProposal.proposal.groups }, fromMessageId: pendingProposal.id }
      : null;
  const current = ownDraft?.draft ?? saved;
  const dirty = !!ownDraft && !sameGrouping(cleanDraft(ownDraft.draft, liveStopIds), saved);

  const points = useMemo(() => new Map<string, GroupablePoint>(all.visits.filter((v) => v.stop).map((v) => [v.key, {
    stopId: v.key, jobId: v.jobId, buildingId: v.buildingId, buildingName: v.row.job.buildingName, lat: v.lat, lng: v.lng,
    postcode: v.row.postcode, area: v.area, windowFrom: v.windowFrom, windowTo: v.windowTo,
  }])), [all.visits]);
  // What Suggest groups and the assistant may re-group: the visits of the working set only. Every other stop keeps its group
  // (withPreservedStops) - out of view or not on the map is never a reason to lose one.
  const scopedPoints = useMemo(
    () => (scopeJobIds ? new Map([...points].filter(([, p]) => scopeJobIds.has(p.jobId))) : points),
    [points, scopeJobIds],
  );
  const notRegrouped = (stopId: string) => !scopedPoints.has(stopId);
  const assistantPoints: AssistantPoint[] = useMemo(
    () => [...scopedPoints.values()].map((p) => ({ ...p, clientName: visitByKey.get(p.stopId)?.row.job.clientName ?? '' })),
    [scopedPoints, visitByKey],
  );
  const groupOf = useMemo(() => {
    const m = new Map<string, string>();
    for (const g of current.groups) for (const s of g.stopIds) m.set(s, g.id);
    return m;
  }, [current]);
  const groupName = (key: string) => current.groups.find((x) => x.id === groupOf.get(key))?.name ?? null;
  const crewDate = (id: string) => {
    const c = (crews.data ?? []).find((x) => x.id === id);
    return c ? ddmm(c.workDate) : null;
  };

  const edit = (fn: (d: GroupingDraft) => GroupingDraft, done?: string) => {
    if (!plan) return;
    try {
      const { draft: next, removed } = dropEmptyGroups(fn(current));
      onGroupDraftChange({ planId: plan.id, baseRevision: ownDraft?.baseRevision ?? plan.revision, draft: next, fromMessageId: ownDraft?.fromMessageId ?? null });
      setError(null);
      const emptied = removed.length ? ` ${removed.join(', ')} ${removed.length === 1 ? 'is' : 'are'} now empty and removed.` : '';
      setNotice(done || emptied ? `${done ?? ''}${emptied}`.trim() : null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That change could not be made.');
    }
  };

  const refresh = () => queryClient.invalidateQueries({ queryKey: routingKeys.all });
  const save = useMutation({
    mutationFn: async () => {
      if (!plan || !ownDraft) throw new Error('Nothing to save.');
      const clean = cleanDraft(ownDraft.draft, liveStopIds);
      const fromAssistant = ownDraft.fromMessageId ?? null;
      const res = await saveRouteGroups(plan.id, ownDraft.baseRevision, clean, fromAssistant ? `Assistant proposal saved (${clean.groups.length} groups)` : `Groups saved (${clean.groups.length})`);
      if (fromAssistant) await markProposalApplied(fromAssistant, await currentActor(), res.revision);
      return res;
    },
    onSuccess: () => {
      onGroupDraftChange(null);
      setConflict(false);
      setError(null);
      setNotice('Groups saved on the draft plan as a new version (Versions, in step 2, can restore an earlier one). Nothing was booked or published.');
      setCheckedGroups(new Set());
      refresh();
    },
    onError: (e) => {
      const msg = e instanceof Error ? e.message : 'Saving failed.';
      setConflict(/changed since it was loaded/.test(msg));
      setError(msg);
    },
  });
  // After a refusal because the plan changed (e.g. a stop was placed on the Plan tab): keep these groups and base them on the
  // latest plan. Only on the manager's click, and the next save is still checked against that newer revision.
  const rebase = useMutation({
    mutationFn: async () => getPlanForPeriod(range.from, range.to),
    onSuccess: (newest) => {
      if (!newest || !ownDraft || newest.id !== ownDraft.planId) { setError('The plan is no longer open. Refresh the page.'); return; }
      onGroupDraftChange({ ...ownDraft, planId: ownDraft.planId, baseRevision: newest.revision });
      setConflict(false);
      setError(null);
      setNotice('Your groups are kept and now based on the latest plan. Check them, then save.');
      refresh();
    },
  });
  const run = useMutation({
    mutationFn: async (fn: () => Promise<string>) => fn(),
    onSuccess: (msg) => { setError(null); setNotice(msg); refresh(); },
    onError: (e) => setError(e instanceof Error ? e.message : 'That did not work.'),
  });

  const clients = useMemo(() => [...new Map(rows.map((r) => [r.job.clientId, r.job.clientName])).entries()].sort((a, b) => a[1].localeCompare(b[1])), [rows]);
  const divisions = useMemo(() => [...new Set(rows.map((r) => r.job.division).filter(Boolean))].sort((a, b) => a.localeCompare(b)), [rows]);
  const setFilter = <K extends keyof OrganiseFilters>(k: K, v: OrganiseFilters[K]) => setFilters((f) => ({ ...f, [k]: v }));

  const groupViews: GroupView[] = useMemo(() => current.groups.map((g) => {
    // Listed by due date, then building, whatever order the visits were added in (so the list reads the same after saving).
    const members = g.stopIds.map((s) => visitByKey.get(s)).filter((v): v is OrganiseVisit => !!v)
      .sort((a, b) => a.windowFrom.localeCompare(b.windowFrom) || a.row.job.buildingName.localeCompare(b.row.job.buildingName) || a.key.localeCompare(b.key));
    const pts = g.stopIds.map((s) => points.get(s)).filter((p): p is GroupablePoint => !!p);
    return {
      group: g,
      visits: members.filter((v) => shownKeys.has(v.key)),
      total: members.length,
      shared: commonWindow(pts),
      span: pts.length ? { from: earliest(pts.map((p) => p.windowFrom)), to: latest(pts.map((p) => p.windowTo)) } : null,
      placed: members.filter((v) => v.stop?.crewDayId).length,
      locked: members.filter((v) => v.stop?.locked).length,
    };
  }), [current, visitByKey, points, shownKeys]);
  const ungrouped = shown.visits.filter((v) => v.stop && !groupOf.has(v.key));

  const places: MapPlace[] = byBuilding(shown.visits).map((b) => {
    const first = b.items[0];
    const names = [...new Set(b.items.map((v) => groupName(v.key)).filter((n): n is string => !!n))];
    const firstGroup = current.groups.find((x) => x.id === b.items.map((v) => groupOf.get(v.key)).find(Boolean));
    return {
      buildingId: b.buildingId, buildingName: first.row.job.buildingName, lat: b.lat, lng: b.lng,
      fill: plan ? (firstGroup?.colour ?? UNGROUPED) : (first.area?.colour ?? NO_AREA),
      label: plan ? (names.join(' + ') || 'Not in a group') : (first.area?.name ?? 'No area'),
      approximate: b.items.every((v) => v.approximate),
      items: b.items.map((v) => ({
        key: v.key, jobId: v.jobId, title: v.row.job.jobSummary,
        detail: `due ${ddmm(v.windowFrom)}-${ddmm(v.windowTo)}${plan ? ` · ${groupName(v.key) ?? 'not in a group'}` : ''}`,
      })),
    };
  });

  if (loading) return <div className="py-10 text-center text-[13px] text-neutral-500">Loading {monthLabel}…</div>;

  const viewSwitch = (
    <div role="tablist" aria-label="Organise view" className="flex w-fit border border-neutral-300 bg-white" data-testid="organise-view-switch">
      {([['groups', 'Groups'], ['routes', 'Routes']] as const).map(([k, label]) => (
        <button key={k} role="tab" aria-selected={view === k} onClick={() => setView(k)}
          className={`cursor-pointer px-3 py-1 text-xs ${view === k ? 'bg-teal font-semibold text-white' : 'text-neutral-700 hover:bg-neutral-100'}`}>
          {label}
        </button>
      ))}
    </div>
  );
  if (view === 'routes') {
    return (
      <div className="flex flex-col gap-2" data-testid="route-organise">
        {viewSwitch}
        <RoutesView rows={rows} range={range} monthLabel={monthLabel} technicians={technicians} onOpenJob={onOpenJob} />
      </div>
    );
  }

  const pick = (keys: string[], additive: boolean) => setSelected((prev) => pickSelection(prev, keys, additive));
  const sel = [...selected].filter((k) => !!visitByKey.get(k)?.stop);
  const selGroups = [...new Set(sel.map((k) => groupOf.get(k) ?? null))];
  const oneGroup = selGroups.length === 1 && selGroups[0] ? current.groups.find((g) => g.id === selGroups[0]) ?? null : null;
  const checked = current.groups.filter((g) => checkedGroups.has(g.id));
  // The month's occurrences still to plan - the same shared rule the readiness line and the Plan board use.
  const neededOccurrences = neededOccurrencesOf(monthPlanningSet(inScopeRows));
  const byKind = (Object.keys(NOT_GROUPABLE_HEADINGS) as NotGroupableKind[])
    .map((kind) => ({ kind, items: shown.notGroupable.filter((n) => n.kind === kind) }))
    .filter((x) => x.items.length > 0);
  // Real visits of the month that cannot go on the map until their building has a location - kept in the month's count.
  const locationGroups = byKind.filter((g) => LOCATION_KINDS.has(g.kind));
  const needLocationCount = locationGroups.reduce((n, g) => n + g.items.length, 0);
  const notInPlanItems = byKind.find((g) => g.kind === 'not_in_plan')?.items ?? [];
  const showGroups = !!plan && !groupsMissing;
  const saveState = () => {
    if (!plan) return '';
    if (plan.status !== 'draft') return `Plan is ${plan.status} - reopen it in step 2 to change groups`;
    return dirty ? 'Unsaved changes' : `Saved · plan revision ${plan.revision}`;
  };

  return (
    <div className="flex flex-col gap-2" data-testid="route-organise">
      {viewSwitch}
      <div className="flex flex-wrap items-end gap-2 border border-neutral-300 bg-white px-3 py-2 text-[12px]" data-testid="organise-filters">
        <label className="flex flex-col gap-0.5">Client
          <select value={filters.clientId ?? ''} onChange={(e) => setFilter('clientId', e.target.value || null)} className={field} aria-label="Filter by client">
            <option value="">All clients</option>
            {clients.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-0.5">Division
          <select value={filters.division ?? ''} onChange={(e) => setFilter('division', e.target.value || null)} className={field} aria-label="Filter by division">
            <option value="">Both</option>
            {divisions.map((d) => <option key={d} value={d}>{d}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-0.5">Status
          <select value={filters.status ?? ''} onChange={(e) => setFilter('status', (e.target.value || null) as OrganiseFilters['status'])} className={field} aria-label="Filter by status">
            <option value="">All</option>
            {Object.entries(READINESS_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-0.5">From
          <input type="date" min={range.from} max={range.to} value={filters.from ?? ''} onChange={(e) => setFilter('from', e.target.value || null)} className={field} aria-label="Due from" />
        </label>
        <label className="flex flex-col gap-0.5">To
          <input type="date" min={range.from} max={range.to} value={filters.to ?? ''} onChange={(e) => setFilter('to', e.target.value || null)} className={field} aria-label="Due to" />
        </label>
        <button onClick={() => setFilters(NO_FILTERS)} className="cursor-pointer px-2 py-1 text-[11.5px] text-teal-700 hover:underline">Clear filters</button>
        <span className="ml-auto text-neutral-600 tabular-nums" data-testid="organise-counts">
          {shown.visits.length} on the map{needLocationCount > 0 && ` · ${needLocationCount} need${needLocationCount === 1 ? 's' : ''} a location`}
          {notInPlanItems.length > 0 && ` · ${notInPlanItems.length} not in the plan yet`}
        </span>
      </div>
      {areasMissing && <div role="alert" className="border border-due bg-due/10 px-3 py-1.5 text-[12px] text-due-fg">Areas need the planning-areas database update (20261206100000) applied; visits are shown without areas until then.</div>}

      {!plan && (
        <div className="flex flex-wrap items-center gap-2 border border-neutral-300 bg-white px-3 py-2 text-[12px]" data-testid="organise-no-plan">
          <span>Groups are saved on the month&apos;s draft route plan. Start it to group these visits - nothing is booked until a plan is published.</span>
          <button
            disabled={run.isPending || neededOccurrences.length === 0}
            onClick={() => run.mutate(async () => {
              const p = await createRoutePlan(range.from, range.to, await currentActor());
              const n = await addRouteStops(p.id, neededOccurrences);
              return `Plan started with ${n} visit${n === 1 ? '' : 's'}. Suggest groups, or make them by hand.`;
            })}
            className={`${btn} ml-auto border-teal bg-teal text-white`}
          >
            Start the plan for {monthLabel}
          </button>
        </div>
      )}
      {plan && groupsMissing && (
        <div role="alert" className="border border-due bg-due/10 px-3 py-1.5 text-[12px] text-due-fg" data-testid="organise-groups-missing">
          Groups need the route-plan groups database update (20261207100200) applied. The map and list still work.
        </div>
      )}
      {showGroups && plan && (
        <PlanningAssistant
          plan={plan}
          current={current}
          points={assistantPoints}
          areas={areas.data ?? []}
          shownMessageId={dirty ? ownDraft?.fromMessageId ?? null : null}
          onProposal={(draft, messageId) => {
            setDismissedProposal(null);
            setError(null);
            setNotice('The assistant\u2019s proposal is shown on the list and map - not applied. Check it, then Save groups (or Discard changes).');
            onGroupDraftChange({ planId: plan.id, baseRevision: ownDraft?.baseRevision ?? plan.revision, draft: withPreservedStops(draft, current, notRegrouped), fromMessageId: messageId });
          }}
        />
      )}
      {showGroups && (
        <div className="flex flex-wrap items-end gap-2 border border-neutral-300 bg-white px-3 py-2 text-[12px]" data-testid="organise-grouping-bar">
          <label className="flex flex-col gap-0.5">Suggest groups
            <select value={suggest.mode} onChange={(e) => setSuggest((s) => ({ ...s, mode: e.target.value as SuggestOptions['mode'] }))} className={field} aria-label="Grouping mode" disabled={!editable}>
              <option value="areas">By area, then distance</option>
              <option value="proximity">By distance only (crosses areas)</option>
            </select>
          </label>
          <label className="flex flex-col gap-0.5">Within (km)
            <input type="number" min={0.2} max={50} step={0.1} value={suggest.radiusKm} onChange={(e) => setSuggest((s) => ({ ...s, radiusKm: Math.max(0.2, Number(e.target.value) || 0.2) }))} className={`${field} w-20`} aria-label="Group radius in km" disabled={!editable} />
          </label>
          <label className="flex flex-col gap-0.5">Max visits
            <input type="number" min={1} max={40} step={1} value={suggest.maxPerGroup} onChange={(e) => setSuggest((s) => ({ ...s, maxPerGroup: Math.max(1, Math.round(Number(e.target.value) || 1)) }))} className={`${field} w-16`} aria-label="Maximum visits per group" disabled={!editable} />
          </label>
          <button
            disabled={!editable || scopedPoints.size === 0}
            onClick={() => edit((d) => withPreservedStops(suggestGroups([...scopedPoints.values()], suggest, newId), d, notRegrouped), 'Suggested groups shown - not saved yet. Edit them, then Save groups.')}
            className={`${btn} border-teal text-teal-700 hover:bg-teal-100`}
          >
            Suggest groups
          </button>
          <span className="ml-auto flex items-center gap-2">
            <span className="text-neutral-600" data-testid="organise-save-state">{saveState()}</span>
            {dirty && (
              <button
                onClick={() => {
                  if (ownDraft?.fromMessageId) setDismissedProposal(ownDraft.fromMessageId);
                  onGroupDraftChange(null); setError(null); setConflict(false); setNotice('Changes discarded.');
                }}
                className={`${btn} border-neutral-300 text-ink hover:bg-neutral-100`}
              >
                Discard changes
              </button>
            )}
            <button disabled={!dirty || !editable || save.isPending} onClick={() => save.mutate()} className={`${btn} border-teal bg-teal text-white`}>
              {save.isPending ? 'Saving…' : 'Save groups'}
            </button>
          </span>
        </div>
      )}
      {plan && editable && all.notInPlan.length > 0 && (
        <div className="flex items-center gap-2 border border-due bg-due/10 px-3 py-1.5 text-[12px] text-due-fg">
          {all.notInPlan.length} due visit{all.notInPlan.length === 1 ? ' is' : 's are'} not in the plan yet, so cannot be grouped.
          <button disabled={run.isPending} onClick={() => run.mutate(async () => { const n = await addRouteStops(plan.id, all.notInPlan); return `${n} visit${n === 1 ? '' : 's'} added to the plan.`; })} className={`${btn} ml-auto border-due text-due-fg`}>
            Add {all.notInPlan.length} to the plan
          </button>
        </div>
      )}
      {error && (
        <div role="alert" className="flex flex-wrap items-center gap-2 border border-missed bg-missed/10 px-3 py-1.5 text-[12px] text-missed-fg" data-testid="organise-error">
          {error}
          {conflict && <button disabled={rebase.isPending} onClick={() => rebase.mutate()} className={`${btn} ml-auto border-missed text-missed-fg`}>Keep my groups and use the latest plan</button>}
        </div>
      )}
      {notice && !error && <div role="status" className="border border-neutral-300 bg-neutral-50 px-3 py-1.5 text-[12px] text-ink" data-testid="organise-notice">{notice}</div>}

      {editable && (sel.length > 0 || checked.length >= 2) && (
        <div className="sticky top-0 z-10 flex flex-wrap items-center gap-2 border border-teal bg-teal-100 px-3 py-1.5 text-[12px]" data-testid="organise-actions">
          {sel.length > 0 && (
            <>
              <span className="font-semibold">{sel.length} selected</span>
              <label className="flex items-center gap-1">Move to
                <select
                  aria-label="Move selected to group"
                  value=""
                  onChange={(e) => {
                    const target = e.target.value;
                    if (target) edit((d) => moveStops(d, sel, target === '__none' ? null : target), `${sel.length} moved.`);
                  }}
                  className={field}
                >
                  <option value="">choose…</option>
                  {current.groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
                  <option value="__none">No group</option>
                </select>
              </label>
              <button onClick={() => edit((d) => createGroup(d, sel, newId(), 'New group'), 'New group made from the selection - rename it if you like.')} className={`${btn} border-teal bg-white text-teal-700`}>New group from selected</button>
              {oneGroup && sel.length < oneGroup.stopIds.length && (
                <button onClick={() => edit((d) => splitOff(d, oneGroup.id, sel, newId()), `Split off from ${oneGroup.name}.`)} className={`${btn} border-teal bg-white text-teal-700`}>Split off from {oneGroup.name}</button>
              )}
              <button onClick={() => setSelected(new Set())} className="cursor-pointer text-[11.5px] text-teal-700 hover:underline">Clear selection</button>
            </>
          )}
          {checked.length >= 2 && (
            <button
              onClick={() => { edit((d) => mergeGroups(d, checked.map((g) => g.id)), `Merged into ${checked[0].name}.`); setCheckedGroups(new Set()); }}
              className={`${btn} ml-auto border-teal bg-teal text-white`}
            >
              Merge {checked.length} groups into {checked[0].name}
            </button>
          )}
        </div>
      )}

      <div className="flex min-h-0 items-start gap-3">
        <div className="flex w-[460px] flex-none flex-col gap-2">
          {showGroups ? (
            <OrganiseGroupsPanel
              groups={groupViews}
              ungrouped={ungrouped}
              selected={selected}
              checkedGroups={checkedGroups}
              editable={editable}
              crewDate={crewDate}
              onToggleVisit={(k) => setSelected((s) => toggle(s, k))}
              onToggleGroup={(id) => setCheckedGroups((s) => toggle(s, id))}
              onSelectGroup={(id) => setSelected(new Set(current.groups.find((g) => g.id === id)?.stopIds ?? []))}
              onOpenJob={onOpenJob}
              onRename={(id, name) => {
                try {
                  const next = renameGroup(current, id, name);
                  edit(() => next, `Renamed to ${name.trim()}.`);
                  return null;
                } catch (e) {
                  return e instanceof Error ? e.message : 'Not renamed.';
                }
              }}
              onSplitInTwo={(id) => edit((d) => splitByDistance(d, id, points, newId()), 'Split in two by distance.')}
              onDelete={(id) => edit((d) => deleteGroup(d, id), 'Group removed - its visits are now in no group.')}
            />
          ) : (
            byArea(shown.visits).map((g) => (
              <section key={g.area?.id ?? 'none'} className="border border-neutral-300 bg-white" data-testid="organise-area">
                <div className="flex items-center gap-2 border-b border-divider px-2 py-1.5 text-[12px]">
                  <span className="inline-block h-3 w-3 border border-neutral-400" style={{ background: g.area?.colour ?? NO_AREA }} aria-hidden />
                  <span className="font-semibold text-ink">{g.area?.name ?? 'No area'}</span>
                  <span className="ml-auto text-neutral-500 tabular-nums">{g.items.length}</span>
                </div>
                <ul>
                  {g.items.map((v) => (
                    <li key={v.key}>
                      <button
                        type="button" data-testid="organise-visit" data-key={v.key} data-job-id={v.jobId} aria-pressed={selected.has(v.key)}
                        onClick={() => setSelected((s) => toggle(s, v.key))} onDoubleClick={() => onOpenJob(v.jobId)}
                        className={`w-full cursor-pointer px-2 py-1 text-left text-[12px] ${selected.has(v.key) ? 'bg-teal-100' : 'hover:bg-neutral-50'}`}
                      >
                        <span className="font-semibold text-ink">{v.row.job.buildingName}</span> · {v.row.job.jobSummary}<span className="text-neutral-500"> · {v.row.job.clientName}</span>
                        <span className="block text-[10.5px] text-neutral-500">{v.row.postcode ?? 'no postcode'}{v.approximate ? ' · postcode centre' : ''} · due {ddmm(v.windowFrom)}-{ddmm(v.windowTo)}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            ))
          )}
          {shown.visits.length === 0 && <div className="border border-neutral-300 bg-white p-3 text-[12px] text-neutral-600">No visits this month can go on the map yet - set building locations in Building Details &gt; Edit building (Planning settings &gt; Building locations lists the buildings without one).</div>}
          {needLocationCount > 0 && (
            <section className="border border-due/50 bg-white" data-testid="organise-needs-location">
              <div className="border-b border-divider px-2 py-1.5 text-[12px] font-semibold text-due-fg">Needs a location ({needLocationCount})</div>
              <div className="px-2 pt-1 text-[11px] text-neutral-600">Due this month and counted in the month&apos;s visits, but not on the map until the building has a location.</div>
              {locationGroups.map((g) => (
                <div key={g.kind} data-testid="organise-unmapped-group" data-problem={g.kind}>
                  <div className={`px-2 pt-1.5 text-[10.5px] font-semibold tracking-[0.08em] uppercase ${g.kind === 'invalid_coordinates' ? 'text-missed-fg' : 'text-neutral-600'}`}>
                    {NOT_GROUPABLE_HEADINGS[g.kind]} ({g.items.length})
                  </div>
                  <ul>
                    {g.items.map((u) => (
                      <li key={u.key} className="px-2 py-1 text-[12px]" data-testid="organise-unmapped-job" data-job-id={u.row.job.id}>
                        <span className="font-semibold text-ink">{u.row.job.buildingName}</span> · {u.row.job.jobSummary}<span className="text-neutral-500"> · {u.row.job.clientName}</span>
                        <span className="block text-[10.5px] text-due-fg">{u.reason}</span>
                        <Link to={editBuildingHref(u.row.job.buildingId)} className="text-[10.5px] font-semibold text-teal-700 hover:underline" data-testid="organise-edit-building">
                          Edit building ›
                        </Link>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </section>
          )}
          {notInPlanItems.length > 0 && (
            <section className="border border-neutral-300 bg-white" data-testid="organise-not-in-plan">
              <div className="border-b border-divider px-2 py-1.5 text-[12px] font-semibold text-ink">Not in the plan yet ({notInPlanItems.length})</div>
              <ul>
                {notInPlanItems.map((u) => (
                  <li key={u.key} className="px-2 py-1 text-[12px]" data-testid="organise-unmapped-job" data-job-id={u.row.job.id}>
                    <span className="font-semibold text-ink">{u.row.job.buildingName}</span> · {u.row.job.jobSummary}<span className="text-neutral-500"> · {u.row.job.clientName}</span>
                    <span className="block text-[10.5px] text-neutral-600">{u.reason}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
        <div className="sticky top-0 flex min-w-0 flex-1 flex-col border border-neutral-300 bg-white" data-testid="organise-map-slot">
          <div className="relative z-0 h-[600px]" data-testid="organise-map">
            <Suspense fallback={<div className="flex h-full items-center justify-center bg-neutral-50 text-[12px] text-neutral-500">Loading map…</div>}>
              <OrganiseMap places={places} selectedKeys={selected} onPick={pick} onOpenJob={onOpenJob} apiKey={mapsKey} />
            </Suspense>
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-divider px-2 py-1.5 text-[11px] text-neutral-600" data-testid="organise-legend">
            {showGroups
              ? (
                <>
                  {groupViews.map((g) => (
                    <span key={g.group.id} className="inline-flex items-center gap-1">
                      <span className="inline-block h-2.5 w-2.5 rounded-full" style={{ background: g.group.colour }} aria-hidden />{g.group.name} ({g.total})
                    </span>
                  ))}
                  <span className="inline-flex items-center gap-1"><span className="inline-block h-2.5 w-2.5 rounded-full border border-neutral-500 bg-white" aria-hidden />Not in a group ({ungrouped.length})</span>
                </>
              )
              : byArea(shown.visits).map((g) => (
                <span key={g.area?.id ?? 'none'} className="inline-flex items-center gap-1">
                  <span className="inline-block h-2.5 w-2.5 rounded-full" style={{ background: g.area?.colour ?? NO_AREA }} aria-hidden />{g.area?.name ?? 'No area'} ({g.items.length})
                </span>
              ))}
            <span className="ml-auto">Dashed outline = postcode centre. Click a marker to select its visits (Ctrl/Shift-click adds).</span>
          </div>
          <div className="border-t border-divider px-2 py-1 text-[11.5px]" data-testid="organise-selected">
            {selected.size > 0
              ? <>Selected: <span className="font-semibold text-ink">{[...new Set([...selected].map((k) => visitByKey.get(k)?.row.job.buildingName).filter(Boolean))].join(', ') || 'not on the map'}</span> ({selected.size})</>
              : <span className="text-neutral-500">Nothing selected - pick visits in the list or markers on the map.</span>}
          </div>
        </div>
      </div>
    </div>
  );
}
