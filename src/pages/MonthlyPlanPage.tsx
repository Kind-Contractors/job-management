// "These are all the jobs due in August" — the month Luke plans from, replacing the spreadsheet he copies due
// jobs into. A different question from the Month Matrix (a year of coverage) and from All Live Jobs (one status
// per job): this is one month's worklist.
//
// Everything here is DERIVED from the same cached `['jobRows']` query every other view uses, so a booking made
// here shows up on Schedule, the Month Matrix and the technician app immediately, and nothing needs generating,
// storing or regenerating. There is no plan to save: booking writes a real visit the moment it is pressed.
//
// LAYOUT follows the other operational screens exactly (All Live Jobs, Buildings, Month Matrix): a flex row whose
// first child is the page column and whose second is the single right-hand drawer slot; a 26px heading with its
// period switcher and live counts beneath it; filter chips on their own row; then one bordered white list.
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { listJobRows } from '../repository/jobsRepository';
import { listTechnicians } from '../repository/techniciansRepository';
import type { JobRow } from '../domain/types';
import { buildGridBlocks, collapseBlocks, type GroupBy } from '../lib/grouping';
import {
  buildMonthlyPlan,
  monthlyPlanCounts,
  visitsToBook,
  needsScheduleCount,
  parseMonthPrefix,
  shiftMonthPrefix,
  type MonthlyPlanEntry,
  type MonthlyPlanKind,
} from '../lib/monthlyPlan';
import MonthlyPlanRow, { MONTHLY_PLAN_COLUMNS } from '../components/monthlyPlan/MonthlyPlanRow';
import { useBuildingRouting, useCrewDays, useJobRoutingProfiles, useRoutePlan, useRouteStops } from '../components/routePlanning/routingQueries';
import { jobsInActivePlan } from '../lib/planningMembership';
import { readinessText, routingDetailsHref, routingReadiness } from '../lib/routingForm';
import JobInspectorDrawer from '../components/jobs/JobInspectorDrawer';
import JobCreator from '../components/jobs/JobCreator';
import BandToggle from '../components/shared/BandToggle';
import { matchesJobSearch } from '../lib/jobSearch';
import SetScheduleDialog from '../components/monthlyPlan/SetScheduleDialog';
import MonthPlanningWorkspace, { monthRange, type PlanningStep } from '../components/routePlanning/MonthPlanningWorkspace';

/**
 * Which planning step is open (`?plan=organise|schedule`), or null when the month is shown without the planning panel. An
 * old Route planning link (`?view=routes&rtab=...`) still lands in the right place: its tabs now live in the panel.
 */
export function planningStepFromParams(params: URLSearchParams): { step: PlanningStep; settings: boolean } | null {
  const plan = params.get('plan');
  if (plan === 'organise' || plan === 'schedule') return { step: plan, settings: false };
  if (params.get('view') !== 'routes') return null;
  const rtab = params.get('rtab');
  return { step: rtab === 'crews' || rtab === 'plan' ? 'schedule' : 'organise', settings: rtab === 'setup' };
}

function toISODate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function money(n: number): string {
  return `£${n.toLocaleString('en-GB')}`;
}

function monthLabel(monthPrefix: string): string {
  const { year, month } = parseMonthPrefix(monthPrefix);
  return new Date(year, month - 1, 1).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
}

/**
 * `match` rather than a bare kind because "Needs a schedule" is a property of the JOB, not of this month: a
 * recurring job with no schedule is worth finding even in a month where it happens to be booked.
 */
type FilterKey = MonthlyPlanKind | 'all' | 'needs_schedule';
const FILTERS: { key: FilterKey; label: string; match: (e: MonthlyPlanEntry) => boolean }[] = [
  // The DEFAULT view: what is actually in play this month - due, booked, overdue, and jobs whose schedule exists but
  // cannot be placed. Jobs with NO schedule are deliberately not here. A job with no schedule is not due in any
  // month, so listing it in every month buried the worklist the moment real data arrived (418 imported jobs have no
  // schedule yet). They stay one click away behind "Needs a schedule", with their count always on show.
  { key: 'all', label: 'This month', match: (e) => e.kind !== 'no_schedule' },
  { key: 'due_no_date', label: 'To book', match: (e) => e.kind === 'due_no_date' },
  { key: 'carried_over', label: 'Overdue', match: (e) => e.kind === 'carried_over' },
  { key: 'booked', label: 'Booked', match: (e) => e.kind === 'booked' },
  { key: 'not_determinable', label: 'Can’t tell', match: (e) => e.kind === 'not_determinable' },
  { key: 'needs_schedule', label: 'Needs a schedule', match: (e) => e.needsSchedule },
];

const NO_COLLAPSED_BANDS: ReadonlySet<string> = new Set();

export default function MonthlyPlanPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [filter, setFilter] = useState<FilterKey>('all');
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [presetVisitDate, setPresetVisitDate] = useState<string | undefined>(undefined);
  const [creatingOneOff, setCreatingOneOff] = useState(false);
  // Collapsed band ids — a view state only; every entry is still derived, counted and totalled.
  const [collapsedBands, setCollapsedBands] = useState<ReadonlySet<string>>(NO_COLLAPSED_BANDS);
  /** The job whose schedule is being set in the focused modal, or null. */
  const [schedulingJobId, setSchedulingJobId] = useState<string | null>(null);

  const todayISO = useMemo(() => toISODate(new Date()), []);
  // Luke plans ahead, so this opens on NEXT month; the stepper goes back to this one.
  const defaultMonth = shiftMonthPrefix(todayISO.slice(0, 7), 1);
  const monthPrefix = searchParams.get('month') ?? defaultMonth;

  const division = searchParams.get('division') ?? 'Both';
  // The global search box (TopBar) writes `?q=`; it filters jobs here exactly as it does on All Live Jobs.
  const q = (searchParams.get('q') ?? '').trim();
  const group: GroupBy = searchParams.get('group') === 'frequency' ? 'frequency' : 'client';

  const { data: allRows = [], isLoading, isError, error } = useQuery({ queryKey: ['jobRows'], queryFn: listJobRows });
  const { data: technicians = [] } = useQuery({ queryKey: ['technicians'], queryFn: listTechnicians });
  // Route-planning readiness for rows still to book: what the building or the job still needs before route planning can
  // use it, linking to Building Details › Routing & planning. Read-only, the same cached records Route planning reads; when
  // they cannot be loaded (route planning not set up) the rows simply show no hint.
  const routingProfiles = useJobRoutingProfiles();
  const buildingRouting = useBuildingRouting();
  const routingHint = (entry: MonthlyPlanEntry) => {
    if (!routingProfiles.isSuccess || !buildingRouting.isSuccess) return null;
    if (entry.kind !== 'due_no_date' && entry.kind !== 'carried_over') return null;
    const text = readinessText(routingReadiness(routingProfiles.data.get(entry.job.id), buildingRouting.data.get(entry.job.buildingId)));
    return text ? { text, href: routingDetailsHref(entry.job.buildingId, entry.job.id) } : null;
  };

  // Jobs already waiting in this month's ACTIVE route plan are booked by publishing it, so their rows offer "In planning" instead
  // of Book. The same cached queries the planning panel uses. While they load, Book waits; if route planning cannot be loaded
  // at all (not set up), rows book as before - the database still refuses to publish a plan over a visit booked by hand.
  const range = useMemo(() => monthRange(monthPrefix), [monthPrefix]);
  const routePlan = useRoutePlan(range.from, range.to);
  const planStops = useRouteStops(routePlan.data?.id ?? null);
  const planCrews = useCrewDays(range.from, range.to);
  const inPlanning = useMemo(
    () => jobsInActivePlan(routePlan.data ?? null, planStops.data ?? [], planCrews.data ?? []),
    [routePlan.data, planStops.data, planCrews.data],
  );
  const planningPending = routePlan.isLoading || (routePlan.data != null && planStops.isLoading);

  const rows = useMemo(
    () => allRows.filter((j) => (division === 'Both' || j.division === division) && matchesJobSearch(j, q)),
    [allRows, division, q],
  );
  const entries = useMemo(() => buildMonthlyPlan(rows, monthPrefix, todayISO), [rows, monthPrefix, todayISO]);
  // The planning panel works on the same working set as this list: the selected Division and search. Null when nothing narrows it.
  const planningScope = useMemo(() => (division !== 'Both' || q ? new Set(rows.map((j) => j.id)) : null), [rows, division, q]);
  const planningScopeLabel = [division !== 'Both' ? division : null, q ? `search “${q}”` : null].filter(Boolean).join(' · ') || null;
  const counts = useMemo(() => monthlyPlanCounts(entries), [entries]);
  // Jobs vs visits: a weekly job is one job with several visits this month. Shown only when the two differ.
  const toBookJobs = counts.due_no_date + counts.carried_over;
  const toBookVisits = useMemo(() => visitsToBook(entries), [entries]);
  const visitsNote = toBookVisits !== toBookJobs ? ` (${toBookVisits} visits)` : '';
  // "In planning" is a part of "to book" (those jobs are booked by publishing the plan), so it is said as such.
  const toBookInPlanning = useMemo(
    () => entries.filter((e) => (e.kind === 'due_no_date' || e.kind === 'carried_over') && inPlanning.has(e.job.id)).length,
    [entries, inPlanning],
  );
  const needsSchedule = useMemo(() => needsScheduleCount(entries), [entries]);
  // Planned value is the same derivation All Live Jobs uses: price x frequency, with variable-priced jobs
  // counted as excluded rather than guessed at (CLAUDE.md section 14.2).
  //
  // Over the same set the default view shows (everything except jobs with no schedule). A job with no schedule is not
  // part of this month's plan, so counting its yearly value here made an empty month read as a large planned one:
  // with 418 unscheduled jobs the tile would sit beside "0 to book" showing the whole book's annual value.
  const planned = useMemo(() => {
    const jobs = entries.filter((e) => e.kind !== 'no_schedule').map((e) => e.job);
    return {
      value: jobs.reduce((a, j) => a + (j.yearlyValue ?? 0), 0),
      variable: jobs.filter((j) => j.yearlyValue === null).length,
      clients: new Set(jobs.map((j) => j.clientId)).size,
    };
  }, [entries]);

  const shown = useMemo(() => {
    const match = FILTERS.find((f) => f.key === filter)?.match ?? (() => true);
    return entries.filter(match);
  }, [entries, filter]);
  const byJobId = useMemo(() => new Map<string, MonthlyPlanEntry>(shown.map((e) => [e.job.id, e])), [shown]);
  const blocks = useMemo(
    () => collapseBlocks(buildGridBlocks(shown.map((e) => e.job), group), collapsedBands),
    [shown, group, collapsedBands],
  );
  const toggleBand = (bandId: string) =>
    setCollapsedBands((prev) => {
      const next = new Set(prev);
      if (!next.delete(bandId)) next.add(bandId);
      return next;
    });

  const setParam = (key: string, value: string | null) => {
    const params = new URLSearchParams(searchParams);
    if (value === null) params.delete(key);
    else params.set(key, value);
    setSearchParams(params, { replace: true });
  };

  const stepMonth = (delta: number) => setParam('month', shiftMonthPrefix(monthPrefix, delta));
  const openJob = (jobId: string, presetDate?: string) => {
    setCreatingOneOff(false);
    setSelectedJobId(jobId);
    setPresetVisitDate(presetDate);
  };

  const selectedJob: JobRow | undefined = allRows.find((j) => j.id === selectedJobId);
  // Read from allRows, not from the entry that opened it, so the modal shows the job as it stands right now.
  const schedulingJob: JobRow | undefined = allRows.find((j) => j.id === schedulingJobId);

  // Planning happens HERE, in a panel above the month's job list - not on a separate page. The list below stays as it is.
  const planning = planningStepFromParams(searchParams);
  const setPlanning = (step: PlanningStep | null) => {
    const params = new URLSearchParams(searchParams);
    params.delete('view');
    params.delete('rtab');
    if (step) params.set('plan', step);
    else params.delete('plan');
    setSearchParams(params, { replace: true });
  };

  return (
    <div className="flex min-h-0 flex-1">
      {/* While planning, the whole column scrolls (panel, then the list); otherwise the list scrolls on its own as before. */}
      <div className={`flex min-w-0 flex-1 flex-col ${planning ? 'overflow-y-auto' : ''}`} data-testid="monthly-plan-page">
        <div className="flex flex-none items-end gap-3.5 px-5 pt-4 pb-3">
          <div>
            <h1 className="font-heading text-[26px] leading-none font-semibold">Monthly plan</h1>
            {/* The month stepper sits under the title, the way Month Matrix's year stepper does: a period
                switcher belongs to what the heading names, not among the page's actions. It is drawn as a real
                control - bordered buttons either side of a 17px label - because which month you are planning is
                the single most important fact on this screen, and as plain ‹ › glyphs it read as decoration. */}
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <div className="flex items-stretch border border-neutral-300 bg-white">
                <button
                  onClick={() => stepMonth(-1)}
                  aria-label="Previous month"
                  className="flex h-8 w-8 cursor-pointer items-center justify-center border-r border-neutral-300 text-[15px] leading-none text-ink hover:bg-neutral-100"
                >
                  ‹
                </button>
                <span className="flex min-w-[158px] items-center justify-center px-3 font-heading text-[17px] leading-none font-semibold text-ink tabular-nums">
                  {monthLabel(monthPrefix)}
                </span>
                <button
                  onClick={() => stepMonth(1)}
                  aria-label="Next month"
                  className="flex h-8 w-8 cursor-pointer items-center justify-center border-l border-neutral-300 text-[15px] leading-none text-ink hover:bg-neutral-100"
                >
                  ›
                </button>
              </div>
              {monthPrefix !== defaultMonth && (
                <button onClick={() => setParam('month', null)} className="cursor-pointer text-xs text-teal-700 hover:underline">
                  Back to next month
                </button>
              )}
              <span className="text-xs text-neutral-600 tabular-nums">
                {toBookJobs} job{toBookJobs === 1 ? '' : 's'} to book{visitsNote} · {counts.booked} booked
                {toBookInPlanning > 0 && ` · ${toBookInPlanning} of them in planning`}
                {counts.not_determinable > 0 && ` · ${counts.not_determinable} can’t tell`}
                {needsSchedule > 0 && ` · ${needsSchedule} need a schedule`}
              </span>
            </div>
          </div>
          <div className="ml-auto flex items-start gap-1.5">
            {!planning && (
              <button
                onClick={() => setPlanning('organise')}
                className="cursor-pointer border border-teal px-2.5 py-1.5 text-xs font-semibold text-teal-700 hover:bg-teal-100"
                data-testid="plan-this-month"
              >
                Plan this month
              </button>
            )}
            <button
              onClick={() => {
                // The old band ids mean nothing under the other grouping, so the collapse state goes with them
                // rather than silently hiding rows under bands the manager never shut.
                setCollapsedBands(NO_COLLAPSED_BANDS);
                setParam('group', group === 'client' ? 'frequency' : null);
              }}
              className="cursor-pointer border border-neutral-300 px-2.5 py-1.5 text-xs text-neutral-700 hover:bg-neutral-100"
            >
              Group: {group === 'client' ? 'Client' : 'Frequency'} ⇄
            </button>
            <button
              onClick={() => {
                setSelectedJobId(null);
                setPresetVisitDate(undefined);
                setCreatingOneOff(true);
              }}
              className="cursor-pointer bg-teal px-3 py-1.5 text-xs font-semibold text-white hover:opacity-90"
            >
              + One-off job
            </button>
          </div>
        </div>

        {/* Four facts about the month, in the house language: square, hairline, tabular figures. Only the two
            that mean WORK take a functional colour; the rest stay neutral (CLAUDE.md section 4). */}
        <div className="grid flex-none grid-cols-2 gap-px border-y border-neutral-300 bg-neutral-300 px-0 lg:grid-cols-4" data-testid="monthly-plan-summary">
          <SummaryTile
            label="To book"
            value={String(toBookJobs)}
            note={toBookVisits !== toBookJobs ? `jobs this month · ${toBookVisits} visits` : 'jobs this month'}
            valueClass="text-due-fg"
          />
          <SummaryTile label="Booked" value={String(counts.booked)} note={`of ${counts.booked + counts.due_no_date + counts.carried_over} due`} valueClass="text-teal-700" />
          <SummaryTile label="Need a schedule" value={String(needsSchedule)} note="won’t come due" valueClass="text-ink" />
          <SummaryTile
            label="Planned value"
            value={money(planned.value)}
            note={`per year · ${planned.clients} client${planned.clients === 1 ? '' : 's'}${planned.variable > 0 ? ` · ${planned.variable} variable, excluded` : ''}`}
            valueClass="text-ink"
          />
        </div>

        {planning && (
          <MonthPlanningWorkspace
            // A different month is a different plan: start its panel fresh (unsaved group edits belong to one plan).
            key={monthPrefix}
            monthPrefix={monthPrefix}
            monthLabel={monthLabel(monthPrefix)}
            step={planning.step}
            onStepChange={setPlanning}
            onClose={() => setPlanning(null)}
            initialSettingsOpen={planning.settings}
            onOpenJob={(jobId) => openJob(jobId)}
            todayISO={todayISO}
            scopeJobIds={planningScope}
            scopeLabel={planningScopeLabel}
          />
        )}

        {/* The month's job list (filters, banner, rows) is the plain Monthly Plan. While planning it is hidden: the panel's own
            readiness list covers the same jobs, and Close planning brings the list back. */}
        {!planning && (
        <>
        <div className="flex flex-none flex-wrap items-center gap-1.5 px-5 pt-3 pb-3">
          {FILTERS.map((f) => {
            const n = f.key === 'all' ? entries.filter(f.match).length : f.key === 'needs_schedule' ? needsSchedule : counts[f.key];
            return (
              <button
                key={f.key}
                onClick={() => setFilter(f.key)}
                className={[
                  'cursor-pointer border px-2.5 py-1 text-xs',
                  filter === f.key ? 'border-teal bg-teal-100 text-teal-700' : 'border-neutral-300 text-neutral-700 hover:bg-neutral-100',
                ].join(' ')}
              >
                {f.label} ({n})
              </button>
            );
          })}
        </div>

        {isLoading ? (
          <LoadingSkeleton month={monthLabel(monthPrefix)} />
        ) : isError ? (
          <ErrorState message={error instanceof Error ? error.message : 'Something went wrong.'} />
        ) : shown.length === 0 ? (
          <div className="p-5">
            <div className="border border-neutral-300 bg-white px-5 py-10 text-center" data-testid="monthly-plan-empty">
              <div className="font-heading text-[11px] font-semibold tracking-[0.13em] text-neutral-500 uppercase">
                {q
                  ? `Nothing matches “${q}” in ${monthLabel(monthPrefix)}`
                  : filter === 'all'
                    ? `Nothing is due in ${monthLabel(monthPrefix)}`
                    : `Nothing matches this filter for ${monthLabel(monthPrefix)}`}
              </div>
              {/* Say what IS there rather than leaving a blank screen: an empty month with unscheduled jobs
                  waiting is a different situation from a genuinely empty one, and the way out is one click. */}
              {filter === 'all' && !q && needsSchedule > 0 && (
                <div className="mt-1.5 text-[13px] text-neutral-600" data-testid="monthly-plan-empty-unscheduled">
                  {needsSchedule} job{needsSchedule === 1 ? ' has' : 's have'} no schedule yet, so {needsSchedule === 1 ? 'it' : 'they'} can’t come due in any month.
                </div>
              )}
              {filter === 'all' && needsSchedule > 0 && !q ? (
                <button onClick={() => setFilter('needs_schedule')} className="mt-2 cursor-pointer text-[13px] text-teal-700 hover:underline">
                  Review {needsSchedule} unscheduled job{needsSchedule === 1 ? '' : 's'}
                </button>
              ) : (
                filter !== 'all' && (
                  <button onClick={() => setFilter('all')} className="mt-1.5 cursor-pointer text-[13px] text-teal-700 hover:underline">
                    Back to this month
                  </button>
                )
              )}
            </div>
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-auto px-5 pb-5">
            {/* Said ONCE here instead of on every affected row: six jobs each repeating the same paragraph was
                what made this page read as loose strips. The row keeps a short version in its own columns. */}
            {needsSchedule > 0 && filter !== 'needs_schedule' && (
              <div
                className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 border border-due bg-due/10 px-3 py-2 text-[12px] text-due-fg"
                data-testid="needs-schedule-banner"
              >
                <span>
                  <strong className="font-semibold">
                    {needsSchedule} job{needsSchedule === 1 ? ' is' : 's are'} priced but ha{needsSchedule === 1 ? 's' : 've'} no schedule,
                  </strong>{' '}
                  so {needsSchedule === 1 ? 'it' : 'they'} never come due. Set one to start planning {needsSchedule === 1 ? 'it' : 'them'}.
                </span>
                <button
                  onClick={() => setFilter('needs_schedule')}
                  className="ml-auto cursor-pointer border border-due px-2 py-0.5 text-[11.5px] font-semibold text-due-fg hover:bg-due/10"
                >
                  Review {needsSchedule}
                </button>
              </div>
            )}
            {creatingOneOff && (
              <div className="mb-3 text-[11.5px] text-neutral-600">
                A one-off job has no schedule, so it never becomes due by itself — it appears here once you book it.
              </div>
            )}
            {/* One bordered white surface, like every other list on the site: the band rows and job rows supply
                their own separators so the whole thing reads as a single table rather than loose strips. */}
            <div className="border border-neutral-300 bg-white" data-testid="monthly-plan">
              {/* The same column header the Month Matrix grid has — without one a grouped list reads as loose
                  strips rather than a table. */}
              <div
                className={`grid ${MONTHLY_PLAN_COLUMNS} gap-4 border-b border-neutral-300 bg-neutral-200 px-3 py-2 font-heading text-[10px] font-semibold tracking-[0.13em] text-neutral-600 uppercase`}
              >
                <span>Job</span>
                <span>Repeats</span>
                <span>Status</span>
                <span>Date</span>
                <span>Technician</span>
                <span className="text-right">Action</span>
              </div>
              {blocks.map((block) =>
                block.kind === 'band' ? (
                  // The whole band toggles, so the hit target is the row rather than a 12px glyph; the caret is
                  // still a real button carrying aria-expanded and a spoken label.
                  <div
                    key={block.id}
                    onClick={() => toggleBand(block.id)}
                    data-testid="monthly-plan-band"
                    className="flex cursor-pointer items-center gap-2.5 border-b border-neutral-300 bg-neutral-200 px-3 py-1.5 hover:bg-neutral-300/70"
                  >
                    <BandToggle collapsed={block.collapsed === true} title={block.title} onToggle={() => toggleBand(block.id)} />
                    <span className="font-heading text-[12.5px] font-semibold tracking-[0.11em] uppercase">{block.title}</span>
                    {block.subtitle && <span className="text-[11.5px] text-neutral-600">{block.subtitle}</span>}
                    {block.collapsed && (
                      <span className="text-[11.5px] text-neutral-500 tabular-nums">
                        {block.rowCount} job{block.rowCount === 1 ? '' : 's'} hidden
                      </span>
                    )}
                    <span className="ml-auto text-[11.5px] text-neutral-700 tabular-nums">{block.rightLabel}</span>
                  </div>
                ) : (
                  byJobId.has(block.job.id) && (
                    <MonthlyPlanRow
                      // Keyed by job AND the date its schedule now suggests: the row seeds its date field once,
                      // at mount, so after a schedule is set (or changed) the newly derived suggestion would
                      // otherwise never reach the field and the row would read "To book" with an empty date.
                      // A date the manager typed is unaffected - the suggestion only moves when the schedule does.
                      key={`${block.job.id}:${byJobId.get(block.job.id)!.suggestedDate ?? 'none'}`}
                      entry={byJobId.get(block.job.id)!}
                      technicians={technicians}
                      onOpenJob={openJob}
                      onSetSchedule={setSchedulingJobId}
                      routingHint={routingHint(byJobId.get(block.job.id)!)}
                      inPlanning={inPlanning.get(block.job.id) ?? null}
                      planningPending={planningPending}
                      onOpenPlanning={() => setPlanning('schedule')}
                    />
                  )
                ),
              )}
            </div>
          </div>
        )}
        </>
        )}
      </div>

      {/* Set-a-schedule is a MODAL, not the drawer: the manager is planning a month, and the one thing in the way
          is this job's missing schedule. It writes only that schedule, then closes and the plan re-derives. */}
      {schedulingJob && <SetScheduleDialog job={schedulingJob} onClose={() => setSchedulingJobId(null)} />}

      {/* The one-off creator and the job inspector share the single right-hand drawer slot every other page
          uses, so only one is ever open and neither squeezes the list out of shape. */}
      {creatingOneOff ? (
        <JobCreator
          defaultFrequencyType="one_off"
          onCreated={(jobId) => {
            // Opens the booking form with NO date: a one-off job has no schedule, so there is no day to
            // suggest and the 1st would be as invented as any other. The manager picks it.
            openJob(jobId, '');
          }}
          onCancel={() => setCreatingOneOff(false)}
        />
      ) : (
        selectedJob && (
          <JobInspectorDrawer
            // Keyed by job AND preset date: the drawer reads its date initializer once at mount, so opening a
            // different month for the same job must remount it (same reasoning as MonthMatrixPage).
            key={`${selectedJob.id}:${presetVisitDate ?? 'none'}`}
            job={selectedJob}
            forceShowBooking={presetVisitDate != null}
            presetVisitDate={presetVisitDate}
            onClose={() => {
              setSelectedJobId(null);
              setPresetVisitDate(undefined);
            }}
          />
        )
      )}
    </div>
  );
}

function SummaryTile({ label, value, note, valueClass }: { label: string; value: string; note: string; valueClass: string }) {
  return (
    <div className="bg-white px-4 py-2.5">
      <div className="font-heading text-[10px] font-semibold tracking-[0.13em] text-neutral-600 uppercase">{label}</div>
      <div className="mt-0.5 flex flex-wrap items-baseline gap-x-2">
        <span className={`font-heading text-[22px] leading-none font-semibold tabular-nums ${valueClass}`}>{value}</span>
        <span className="text-[11.5px] text-neutral-600">{note}</span>
      </div>
    </div>
  );
}

function ErrorState({ message }: { message: string }) {
  return (
    <div className="p-5">
      <div className="border border-missed bg-missed/10 p-4">
        <div className="font-heading text-[11px] font-semibold tracking-[0.13em] text-missed-fg uppercase">
          Couldn’t load the monthly plan
        </div>
        <div className="mt-1.5 text-[13px] text-ink">{message}</div>
      </div>
    </div>
  );
}

function LoadingSkeleton({ month }: { month: string }) {
  const opacities = [1, 0.92, 0.84, 0.76, 0.68, 0.6, 0.52, 0.44, 0.36, 0.3];
  return (
    <div className="p-5">
      <div className="grid gap-1.5">
        {opacities.map((o, i) => (
          <div key={i} className="h-[30px] animate-shimmer bg-neutral-300" style={{ opacity: o }} />
        ))}
      </div>
      <div className="mt-4.5 font-heading text-[10px] font-semibold tracking-[0.16em] text-neutral-500 uppercase">
        Loading {month}…
      </div>
    </div>
  );
}
