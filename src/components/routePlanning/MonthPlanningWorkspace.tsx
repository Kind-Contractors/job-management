import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { listJobRows } from '../../repository/jobsRepository';
import { listBuildingRows } from '../../repository/buildingsRepository';
import { listTechnicians } from '../../repository/techniciansRepository';
import type { JobRow } from '../../domain/types';
import { buildRoutePlanningRows } from '../../lib/routePlanningRows';
import { ATTENTION_LABEL, monthPlanningSet } from '../../lib/monthPlanningSet';
import { buildMonthlyPlan, carriedOverLabel } from '../../lib/monthlyPlan';
import { planningProgress } from '../../lib/planningProgress';
import { crewsSectionState, type CrewsSectionState } from '../../lib/planBoardDisplay';
import {
  isRoutingNotSetUp, useBuildingRouting, useCrewDays, useJobRoutingProfiles, useRouteGroups, useRoutePlan, useRouteStops, useRoutingSettings,
} from './routingQueries';
import OccurrencesTab from './OccurrencesTab';
import CrewsTab from './CrewsTab';
import SetupTab from './SetupTab';
import OrganiseTab, { type GroupDraftState } from './OrganiseTab';
import PlanTab from './PlanTab';
import RoutingProfileEditor from './RoutingProfileEditor';

/** The two steps of planning a month. Organising is optional; scheduling holds crews, placing, optimising, approval and publishing. */
export type PlanningStep = 'organise' | 'schedule';

interface MonthPlanningWorkspaceProps {
  monthPrefix: string;
  monthLabel: string;
  step: PlanningStep;
  onStepChange: (step: PlanningStep) => void;
  onClose: () => void;
  /** Open the planning settings straight away (an old `?rtab=setup` link). */
  initialSettingsOpen?: boolean;
  /** Opens a job in the page's job drawer (where it can be booked or its schedule fixed) - used by Needs attention and Overdue. */
  onOpenJob?: (jobId: string) => void;
  /** Today as 'YYYY-MM-DD' (for overdue months); defaults to the device's date. */
  todayISO?: string;
  /**
   * Monthly Plan's working set - the jobs its Division and search leave in view - or null for everything. Counts, Needs attention,
   * Overdue, Organise and the Plan board show only these jobs; other stops stay in the plan untouched (checks, approval and
   * publishing still cover the whole plan).
   */
  scopeJobIds?: ReadonlySet<string> | null;
  /** How the working set is narrowed, for the header (e.g. "General · search “flair”"). */
  scopeLabel?: string | null;
}

function localISODate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function monthRange(monthPrefix: string): { from: string; to: string } {
  const [y, m] = monthPrefix.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${monthPrefix}-01`, to: `${monthPrefix}-${String(last).padStart(2, '0')}` };
}

const STEPS: { key: PlanningStep; n: number; label: string; hint: string }[] = [
  { key: 'organise', n: 1, label: 'Organise with AI', hint: 'Group the month’s visits by area on the map; ask the assistant in plain words.' },
  { key: 'schedule', n: 2, label: 'Schedule, optimise & publish', hint: 'Crews per day, place and order visits, optimise routes, approve, publish.' },
];
const PROGRESS_TONE = { done: 'border-done text-done-fg', current: 'border-teal text-teal-700 font-semibold', todo: 'border-neutral-300 text-neutral-500' } as const;
const btn = 'cursor-pointer border px-2.5 py-1 text-xs font-semibold disabled:cursor-default disabled:opacity-50';

/**
 * Monthly Plan's planning workspace: one panel on the Monthly Plan page (in place of the month's job list while it is open) instead
 * of a separate page with five tabs. It
 * reuses the existing parts unchanged - Organise (groups, map, planning assistant), Crews, the Plan board (placing, locking,
 * Optimise, versions, approve, publish) and Setup - and only arranges them as one flow:
 *   readiness -> 1 Organise with AI -> 2 Schedule, optimise & publish,   with the settings behind a button.
 * Every rule, check and write is still the one in those parts and the database; nothing here books a visit except the Plan
 * board's Publish, with its own approval and database checks.
 */
export default function MonthPlanningWorkspace({ monthPrefix, monthLabel, step, onStepChange, onClose, initialSettingsOpen = false, onOpenJob, todayISO, scopeJobIds = null, scopeLabel = null }: MonthPlanningWorkspaceProps) {
  const range = useMemo(() => monthRange(monthPrefix), [monthPrefix]);
  const [editingJobId, setEditingJobId] = useState<string | null>(null);
  /** Unsaved grouping edits - kept here so moving between the steps does not lose them (saved only by Save groups). */
  const [groupDraft, setGroupDraft] = useState<GroupDraftState | null>(null);
  const [showReadiness, setShowReadiness] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(initialSettingsOpen);

  const jobsQuery = useQuery({ queryKey: ['jobRows'], queryFn: listJobRows });
  const buildingsQuery = useQuery({ queryKey: ['buildingRows'], queryFn: listBuildingRows });
  const techniciansQuery = useQuery({ queryKey: ['technicians'], queryFn: listTechnicians });
  const settingsQuery = useRoutingSettings();
  const profilesQuery = useJobRoutingProfiles();
  const buildingRoutingQuery = useBuildingRouting();
  // The same cached queries the Plan board and Organise use - read here only for the one progress line.
  const planQuery = useRoutePlan(range.from, range.to);
  const plan = planQuery.data ?? null;
  const stopsQuery = useRouteStops(plan?.id ?? null);
  const crewsQuery = useCrewDays(range.from, range.to);
  const groupsQuery = useRouteGroups(plan?.id ?? null);

  const routingError = settingsQuery.error ?? profilesQuery.error ?? buildingRoutingQuery.error;
  const notSetUp = routingError != null && isRoutingNotSetUp(routingError);

  const buildings = useMemo(() => new Map((buildingsQuery.data ?? []).map((b) => [b.id, b])), [buildingsQuery.data]);
  const rows = useMemo(
    () =>
      jobsQuery.data && profilesQuery.data && buildingRoutingQuery.data
        ? buildRoutePlanningRows(jobsQuery.data, buildings, profilesQuery.data, buildingRoutingQuery.data, settingsQuery.data ?? null, range)
        : [],
    [jobsQuery.data, buildings, profilesQuery.data, buildingRoutingQuery.data, settingsQuery.data, range],
  );
  const editingJob: JobRow | undefined = jobsQuery.data?.find((j) => j.id === editingJobId);
  const loading = jobsQuery.isLoading || profilesQuery.isLoading || buildingRoutingQuery.isLoading || settingsQuery.isLoading;
  // The month's workload by the shared rules (monthPlanningSet): only real occurrences of this month count. Jobs with no trusted
  // occurrence are listed apart under Needs attention; booked visits are counted, not planned.
  const scopedRows = useMemo(() => (scopeJobIds ? rows.filter((r) => scopeJobIds.has(r.job.id)) : rows), [rows, scopeJobIds]);
  const set = useMemo(() => monthPlanningSet(scopedRows), [scopedRows]);
  const counts = set.counts;
  const monthRows = useMemo(() => [...set.toPlan, ...set.booked], [set]);
  // Overdue from earlier months, by Monthly Plan's own rule - shown for review only, never added to the route plan.
  const today = todayISO ?? localISODate(new Date());
  const overdue = useMemo(
    () => buildMonthlyPlan((jobsQuery.data ?? []).filter((j) => !scopeJobIds || scopeJobIds.has(j.id)), monthPrefix, today).filter((e) => e.dueFromMonth != null),
    [jobsQuery.data, monthPrefix, today, scopeJobIds],
  );
  const toPlanIds = useMemo(() => new Set(set.toPlan.map((r) => r.job.id)), [set]);
  const progress = planningProgress({
    plan,
    stops: stopsQuery.data ?? [],
    crewDayCount: crewsQuery.data?.length ?? 0,
    groupCount: groupsQuery.data?.length ?? 0,
  });
  const technicians = techniciansQuery.data ?? [];
  const crewCount = crewsQuery.data?.length ?? 0;
  // Crews section: open by default when the month's crews have loaded and nobody is out yet, then left as the manager leaves
  // it - choosing the first lead creates a crew-day, which must not close the section mid-entry. Decided once, during render.
  const [crewsSection, setCrewsSection] = useState<CrewsSectionState>(() => crewsSectionState({ open: false, decided: false }, crewsQuery.isSuccess, crewCount));
  const nextCrewsSection = crewsSectionState(crewsSection, crewsQuery.isSuccess, crewCount);
  if (nextCrewsSection !== crewsSection) setCrewsSection(nextCrewsSection);

  return (
    <section className="mx-5 mt-3 mb-5 border border-teal bg-white" aria-label={`Plan ${monthLabel}`} data-testid="planning-workspace">
      {/* Header: what this is, where it stands, and the two ways out (settings, close). */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-neutral-300 bg-teal-100/40 px-3 py-2">
        <h2 className="font-heading text-[15px] font-semibold text-ink">Plan {monthLabel}</h2>
        {scopeLabel && (
          <span className="border border-teal px-1.5 py-0.5 text-[11px] text-teal-700" data-testid="planning-scope" title="Monthly Plan's Division and search. Other visits stay in the plan, untouched.">
            Showing {scopeLabel}
          </span>
        )}
        {!notSetUp && !routingError && (
          <ol className="flex flex-wrap items-center gap-1 text-[11px]" aria-label="Planning progress" data-testid="planning-progress">
            {progress.map((p, i) => (
              <li key={p.key} className="flex items-center gap-1" data-state={p.state} data-step={p.key}>
                {i > 0 && <span aria-hidden className="text-neutral-400">›</span>}
                <span className={`border px-1.5 py-0.5 ${PROGRESS_TONE[p.state]}`} title={p.detail}>
                  {p.state === 'done' ? '✓ ' : ''}{p.label}
                  <span className="font-normal text-neutral-500"> · {p.detail}</span>
                </span>
              </li>
            ))}
          </ol>
        )}
        <div className="ml-auto flex items-center gap-1.5">
          <button onClick={() => setSettingsOpen(true)} className={`${btn} border-neutral-300 text-neutral-700 hover:bg-neutral-100`} data-testid="planning-settings-open">
            Planning settings
          </button>
          <button onClick={onClose} className={`${btn} border-neutral-300 text-neutral-700 hover:bg-neutral-100`} data-testid="planning-close">
            Close planning
          </button>
        </div>
      </div>

      <div className="flex flex-col gap-2 px-3 py-2.5">
        <div className="text-[11.5px] text-neutral-600">
          Planning only - nothing here books a visit or is shown to technicians until the plan is approved and published.
        </div>

        {notSetUp ? (
          <div role="alert" data-testid="routing-not-set-up" className="border border-due bg-due/10 p-4 text-[13px] text-due-fg">
            Route planning isn&apos;t set up in this database yet (the routing tables are missing). Apply the routing migration first.
          </div>
        ) : routingError ? (
          <div role="alert" className="border border-missed bg-missed/10 p-4 text-[13px] text-missed-fg">
            {routingError instanceof Error ? routingError.message : 'Could not load route planning data.'}
          </div>
        ) : (
          <>
            {/* Readiness: the month's visits still to place, and which jobs are missing routing facts. The full per-job list
                (with each job's occurrences and an editor link) opens below on demand instead of being a tab. */}
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border border-neutral-300 bg-neutral-50 px-3 py-1.5 text-[12px]" data-testid="planning-readiness">
              {loading ? (
                <span className="text-neutral-500">Checking the month…</span>
              ) : (
                <>
                  <span className="text-ink tabular-nums" data-testid="readiness-to-plan">
                    <strong className="font-semibold">{counts.visitsToPlan}</strong> visit{counts.visitsToPlan === 1 ? '' : 's'} to plan
                    {counts.visitsToPlan !== counts.jobsToPlan && (
                      <span className="text-neutral-600"> ({counts.jobsToPlan} job{counts.jobsToPlan === 1 ? '' : 's'})</span>
                    )}
                  </span>
                  <span className="text-done-fg tabular-nums">{counts.ready} job{counts.ready === 1 ? '' : 's'} ready</span>
                  {counts.needDetails > 0 && (
                    <span className="text-due-fg tabular-nums" data-testid="planning-readiness-needs">
                      {counts.needDetails} need{counts.needDetails === 1 ? 's' : ''} routing details
                    </span>
                  )}
                  {counts.needLocation > 0 && (
                    <span className="text-due-fg tabular-nums" data-testid="readiness-need-location">
                      {counts.needLocation} need{counts.needLocation === 1 ? 's' : ''} a location
                    </span>
                  )}
                  <span className="text-neutral-600 tabular-nums" data-testid="readiness-booked">
                    {counts.bookedVisits} already booked
                  </span>
                  <button
                    onClick={() => setShowReadiness((v) => !v)}
                    aria-expanded={showReadiness}
                    className="ml-auto cursor-pointer text-[11.5px] font-semibold text-teal-700 hover:underline"
                    data-testid="planning-readiness-toggle"
                  >
                    {showReadiness ? 'Hide details' : 'Check readiness'}
                  </button>
                </>
              )}
            </div>
            {showReadiness && (
              <div className="max-h-[420px] overflow-y-auto border border-neutral-300 p-2" data-testid="planning-readiness-details">
                <OccurrencesTab rows={monthRows} loading={loading} monthLabel={monthLabel} onEdit={setEditingJobId} />
              </div>
            )}

            {/* Kept apart from the month's visits, collapsed: jobs with no confirmed occurrence this month that need fixing. */}
            {!loading && set.attention.length > 0 && (
              <details className="border border-due/50 bg-white" data-testid="planning-attention">
                <summary className="cursor-pointer px-3 py-1.5 text-[12px] font-semibold text-due-fg">
                  Needs attention ({set.attention.length}) - not counted in {monthLabel}&apos;s visits
                </summary>
                <div className="px-3 pb-2 text-[11.5px] text-neutral-600">
                  These jobs have no visit this month that can be trusted: fix the schedule (or the frequency) and they plan like any other.
                </div>
                <ul className="px-3 pb-2">
                  {set.attention.map(({ row, reason }) => (
                    <li key={row.job.id} className="flex flex-wrap items-baseline gap-x-2 border-t border-divider py-1 text-[12px]" data-testid="attention-item" data-reason={reason}>
                      <span className="font-semibold text-ink">{row.job.buildingName}</span>
                      <span className="text-neutral-600">{row.job.jobSummary} · {row.job.frequencyRaw}</span>
                      <span className="text-due-fg">{ATTENTION_LABEL[reason]}</span>
                      {onOpenJob && (
                        <button onClick={() => onOpenJob(row.job.id)} className="ml-auto cursor-pointer text-[11.5px] text-teal-700 hover:underline">Open job</button>
                      )}
                    </li>
                  ))}
                </ul>
              </details>
            )}

            {/* Overdue work from earlier months: never added to the route plan automatically - reviewed here, booked from the job. */}
            {!loading && overdue.length > 0 && (
              <details className="border border-missed/40 bg-white" data-testid="planning-overdue">
                <summary className="cursor-pointer px-3 py-1.5 text-[12px] font-semibold text-missed-fg">
                  Overdue from earlier months ({overdue.length}) - review, not added to the plan
                </summary>
                <div className="px-3 pb-2 text-[11.5px] text-neutral-600">
                  An earlier month was due and never booked. The route plan only holds {monthLabel}&apos;s own visits; book a catch-up visit from the job if it is still needed.
                </div>
                <ul className="px-3 pb-2">
                  {overdue.map((e) => (
                    <li key={e.job.id} className="flex flex-wrap items-baseline gap-x-2 border-t border-divider py-1 text-[12px]" data-testid="overdue-item">
                      <span className="font-semibold text-ink">{e.job.buildingName}</span>
                      <span className="text-neutral-600">{e.job.jobSummary}</span>
                      <span className="text-missed-fg">{carriedOverLabel(e)}</span>
                      <span className="text-neutral-500">{toPlanIds.has(e.job.id) ? `also due in ${monthLabel} (in the visits to plan)` : `not due in ${monthLabel}`}</span>
                      {onOpenJob && (
                        <button onClick={() => onOpenJob(e.job.id)} className="ml-auto cursor-pointer text-[11.5px] text-teal-700 hover:underline">Open job</button>
                      )}
                    </li>
                  ))}
                </ul>
              </details>
            )}

            {/* The two steps. Not separate pages: one panel, the step's content below it. */}
            <div className="grid gap-px border border-neutral-300 bg-neutral-300 sm:grid-cols-2" data-testid="planning-steps">
              {STEPS.map((s) => (
                <button
                  key={s.key}
                  onClick={() => onStepChange(s.key)}
                  aria-current={step === s.key ? 'step' : undefined}
                  data-testid={`planning-step-${s.key}`}
                  className={`flex cursor-pointer items-start gap-2 px-3 py-2 text-left ${step === s.key ? 'bg-teal text-white' : 'bg-white text-ink hover:bg-neutral-100'}`}
                >
                  <span className={`flex h-5 w-5 flex-none items-center justify-center border text-[11px] font-semibold ${step === s.key ? 'border-white' : 'border-neutral-400'}`}>{s.n}</span>
                  <span>
                    <span className="block text-[12.5px] font-semibold">{s.label}</span>
                    <span className={`block text-[11px] ${step === s.key ? 'text-white/85' : 'text-neutral-500'}`}>{s.hint}</span>
                  </span>
                </button>
              ))}
            </div>

            {step === 'organise' && (
              <div data-testid="planning-organise">
                <OrganiseTab
                  rows={rows}
                  buildings={buildings}
                  loading={loading}
                  monthLabel={monthLabel}
                  range={range}
                  groupDraft={groupDraft}
                  onGroupDraftChange={setGroupDraft}
                  onOpenJob={setEditingJobId}
                  technicians={technicians}
                  scopeJobIds={scopeJobIds}
                />
                <div className="mt-2 flex justify-end">
                  <button onClick={() => onStepChange('schedule')} className={`${btn} border-teal text-teal-700 hover:bg-teal-100`} data-testid="planning-next">
                    Next: schedule, optimise & publish ›
                  </button>
                </div>
              </div>
            )}

            {step === 'schedule' && (
              <div className="flex flex-col gap-2" data-testid="planning-schedule">
                {/* Crews first - a visit can only be placed on a day someone is out. Open while there are none. */}
                <details
                  className="border border-neutral-300"
                  open={nextCrewsSection.open}
                  onToggle={(e) => { const open = e.currentTarget.open; setCrewsSection((s) => (s.open === open ? s : { open, decided: true })); }}
                  data-testid="planning-crews"
                >
                  <summary className="cursor-pointer px-3 py-1.5 text-[12px] font-semibold text-ink">
                    Crews · {crewCount === 0 ? 'nobody is out yet this month - choose who is on each van' : `${crewCount} crew-day${crewCount === 1 ? '' : 's'} this month`}
                  </summary>
                  <div className="px-2 pb-2">
                    <CrewsTab range={range} technicians={technicians} />
                  </div>
                </details>
                <PlanTab
                  range={range}
                  monthLabel={monthLabel}
                  rows={scopedRows}
                  scopeJobIds={scopeJobIds}
                  jobs={jobsQuery.data ?? []}
                  buildings={buildings}
                  technicians={technicians}
                  onEditJob={setEditingJobId}
                />
              </div>
            )}
          </>
        )}
      </div>

      {settingsOpen && (
        // A settings dialog full of forms: like Edit building it never closes on the backdrop (a stray press would lose typing) -
        // only the close button or Escape.
        <div
          className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-ink/30 p-6"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) e.preventDefault();
          }}
          data-testid="planning-settings"
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Planning settings"
            tabIndex={-1}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setSettingsOpen(false);
            }}
            className="w-[min(1100px,100%)] border border-neutral-300 bg-neutral-50 p-4"
          >
            <div className="mb-3 flex items-center gap-2 border-b border-divider pb-2">
              <div>
                <div className="font-heading text-[10px] font-semibold tracking-[0.16em] text-neutral-600 uppercase">Route planning</div>
                <h2 className="font-heading text-lg font-semibold">Planning settings</h2>
                <div className="text-[11.5px] text-neutral-600">Rules, areas, vans, equipment, tickets and charging zones - set up once, used every month.</div>
              </div>
              <button onClick={() => setSettingsOpen(false)} aria-label="Close" className="ml-auto cursor-pointer px-2 py-1 text-[15px] leading-none text-neutral-600 hover:bg-neutral-100" data-testid="planning-settings-close">
                ×
              </button>
            </div>
            <SetupTab technicians={technicians} />
          </div>
        </div>
      )}

      {editingJob && !notSetUp && (
        <RoutingProfileEditor
          key={editingJob.id}
          job={editingJob}
          building={buildings.get(editingJob.buildingId) ?? null}
          technicians={technicians}
          onClose={() => setEditingJobId(null)}
        />
      )}
    </section>
  );
}
