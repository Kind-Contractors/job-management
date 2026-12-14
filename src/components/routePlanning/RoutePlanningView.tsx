import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { listJobRows } from '../../repository/jobsRepository';
import { listBuildingRows } from '../../repository/buildingsRepository';
import { listTechnicians } from '../../repository/techniciansRepository';
import type { JobRow } from '../../domain/types';
import { buildRoutePlanningRows } from '../../lib/routePlanningRows';
import { isRoutingNotSetUp, useBuildingRouting, useJobRoutingProfiles, useRoutingSettings } from './routingQueries';
import OccurrencesTab from './OccurrencesTab';
import CrewsTab from './CrewsTab';
import SetupTab from './SetupTab';
import OrganiseTab, { type GroupDraftState } from './OrganiseTab';
import PlanTab from './PlanTab';
import RoutingProfileEditor from './RoutingProfileEditor';

export type RoutePlanningTab = 'occurrences' | 'organise' | 'crews' | 'plan' | 'setup';

interface RoutePlanningViewProps {
  monthPrefix: string;
  monthLabel: string;
  tab: RoutePlanningTab;
  onTabChange: (tab: RoutePlanningTab) => void;
  onStepMonth: (delta: number) => void;
  onBackToPlan: () => void;
}

function monthRange(monthPrefix: string): { from: string; to: string } {
  const [y, m] = monthPrefix.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${monthPrefix}-01`, to: `${monthPrefix}-${String(last).padStart(2, '0')}` };
}

/**
 * Monthly Plan's "Route planning" view (Routing Planner phase 1): the month's job occurrences and what each still needs,
 * the crews (van + people) per working day, and the planning setup. Nothing here is visible to technicians, and nothing
 * here books a visit - publishing a plan is a later phase.
 */
export default function RoutePlanningView({ monthPrefix, monthLabel, tab, onTabChange, onStepMonth, onBackToPlan }: RoutePlanningViewProps) {
  const range = useMemo(() => monthRange(monthPrefix), [monthPrefix]);
  const [editingJobId, setEditingJobId] = useState<string | null>(null);
  /** Unsaved grouping edits on the Organise tab - kept here so switching tabs does not lose them (they are never saved
   * until the manager presses Save groups). */
  const [groupDraft, setGroupDraft] = useState<GroupDraftState | null>(null);

  const jobsQuery = useQuery({ queryKey: ['jobRows'], queryFn: listJobRows });
  const buildingsQuery = useQuery({ queryKey: ['buildingRows'], queryFn: listBuildingRows });
  const techniciansQuery = useQuery({ queryKey: ['technicians'], queryFn: listTechnicians });
  const settingsQuery = useRoutingSettings();
  const profilesQuery = useJobRoutingProfiles();
  const buildingRoutingQuery = useBuildingRouting();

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

  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex flex-none flex-wrap items-end gap-3.5 px-5 pt-4 pb-3">
          <div>
            <div className="flex items-baseline gap-3">
              <h1 className="font-heading text-[26px] leading-none font-semibold">Route planning</h1>
              <button onClick={onBackToPlan} className="cursor-pointer text-xs text-teal-700 hover:underline">
                ← Monthly plan
              </button>
            </div>
            <div className="mt-2 flex items-stretch border border-neutral-300 bg-white" style={{ width: 'fit-content' }}>
              <button onClick={() => onStepMonth(-1)} aria-label="Previous month" className="flex h-8 w-8 cursor-pointer items-center justify-center border-r border-neutral-300 text-[15px] text-ink hover:bg-neutral-100">
                ‹
              </button>
              <span className="flex min-w-[158px] items-center justify-center px-3 font-heading text-[17px] leading-none font-semibold text-ink tabular-nums">{monthLabel}</span>
              <button onClick={() => onStepMonth(1)} aria-label="Next month" className="flex h-8 w-8 cursor-pointer items-center justify-center border-l border-neutral-300 text-[15px] text-ink hover:bg-neutral-100">
                ›
              </button>
            </div>
          </div>
          <div role="tablist" aria-label="Route planning" className="ml-auto flex border border-neutral-300 bg-white">
            {(
              [
                ['occurrences', 'Occurrences'],
                ['organise', 'Organise'],
                ['crews', 'Crews'],
                ['plan', 'Plan'],
                ['setup', 'Setup'],
              ] as [RoutePlanningTab, string][]
            ).map(([key, label]) => (
              <button
                key={key}
                role="tab"
                aria-selected={tab === key}
                onClick={() => onTabChange(key)}
                className={`cursor-pointer px-3 py-1.5 text-xs ${tab === key ? 'bg-teal font-semibold text-white' : 'text-neutral-700 hover:bg-neutral-100'}`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <div className="mx-5 mb-2 border border-neutral-300 bg-neutral-50 px-3 py-1.5 text-[11.5px] text-neutral-600">
          Planning only - nothing here books a visit or is shown to technicians until a plan is published.
        </div>

        {notSetUp ? (
          <div role="alert" data-testid="routing-not-set-up" className="mx-5 border border-due bg-due/10 p-4 text-[13px] text-due-fg">
            Route planning isn&apos;t set up in this database yet (the routing tables are missing). Apply the routing migration first.
          </div>
        ) : routingError ? (
          <div role="alert" className="mx-5 border border-missed bg-missed/10 p-4 text-[13px] text-missed-fg">
            {routingError instanceof Error ? routingError.message : 'Could not load route planning data.'}
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-6">
            {tab === 'occurrences' && <OccurrencesTab rows={rows} loading={loading} monthLabel={monthLabel} onEdit={setEditingJobId} />}
            {tab === 'organise' && (
              <OrganiseTab
                rows={rows}
                buildings={buildings}
                loading={loading}
                monthLabel={monthLabel}
                range={range}
                groupDraft={groupDraft}
                onGroupDraftChange={setGroupDraft}
                onOpenJob={setEditingJobId}
                technicians={techniciansQuery.data ?? []}
              />
            )}
            {tab === 'crews' && <CrewsTab range={range} technicians={techniciansQuery.data ?? []} />}
            {tab === 'plan' && (
              <PlanTab
                range={range}
                monthLabel={monthLabel}
                rows={rows}
                jobs={jobsQuery.data ?? []}
                buildings={buildings}
                technicians={techniciansQuery.data ?? []}
                onEditJob={setEditingJobId}
              />
            )}
            {tab === 'setup' && <SetupTab technicians={techniciansQuery.data ?? []} />}
          </div>
        )}
      </div>
      {editingJob && !notSetUp && (
        <RoutingProfileEditor
          key={editingJob.id}
          job={editingJob}
          building={buildings.get(editingJob.buildingId) ?? null}
          technicians={techniciansQuery.data ?? []}
          onClose={() => setEditingJobId(null)}
        />
      )}
    </div>
  );
}
