import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { BuildingRow, JobRow, Technician } from '../../domain/types';
import { listJobHistory } from '../../repository/routingDurationsRepository';
import HistoryPanel from './HistoryPanel';
import { emptyJobRoutingProfile } from '../../repository/routingRepository';
import { useAuth } from '../../auth/AuthProvider';
import { routingKeys, useBuildingRouting, useCapabilities, useJobRoutingProfiles, useRoutingSettings } from './routingQueries';
import AiSuggestionsPanel, { aiKey } from './AiSuggestionsPanel';
import type { AiSuggestion } from '../../repository/routingAiRepository';
import {
  aiSuggestionOutcomes, APPROVAL_RESET_NOTICE, emptyBuildingRouting, readinessText, routingDetailsHref, routingReadiness, savedProfileStatus,
  validateJobProfileDraft,
} from '../../lib/routingForm';
import { BuildingRoutingReference, focusAiField, JobRoutingForm, useJobRoutingDraft } from './routingForms';
import { persistJobRouting, recordAiOutcomes } from './routingSave';

interface RoutingProfileEditorProps {
  job: JobRow;
  /** The job's building (kept for callers; its routing facts are read from building_routing and shown read-only). */
  building: BuildingRow | null;
  technicians: Technician[];
  onClose: () => void;
}

const block = 'mb-1.5 border-b border-divider pb-1 font-heading text-[10.5px] font-semibold tracking-[0.14em] text-neutral-600 uppercase';

/**
 * Route Planning's "Routing details" drawer for one job. The JOB's facts are edited here with the same form and save as the job's
 * Routing details dialog on Building Details (routingForms.tsx / routingSave.ts). The BUILDING's shared facts are shown read-only:
 * they are edited in one place only, Building Details › Edit building (the links lead there).
 */
export default function RoutingProfileEditor({ job, technicians, onClose }: RoutingProfileEditorProps) {
  const queryClient = useQueryClient();
  const { session } = useAuth();
  const actor = session?.user.email ?? 'manager';
  const profiles = useJobRoutingProfiles();
  const buildingRoutingQuery = useBuildingRouting();
  const capabilities = useCapabilities();
  const settings = useRoutingSettings();
  const history = useQuery({ queryKey: ['routing', 'history', job.id], queryFn: () => listJobHistory(job.id), meta: { persist: false } });

  const savedProfile = profiles.data?.get(job.id);
  const initialProfile = savedProfile ?? emptyJobRoutingProfile(job.id);
  const savedRouting = buildingRoutingQuery.data?.get(job.buildingId) ?? null;
  const readiness = routingReadiness(savedProfile, savedRouting);
  const jd = useJobRoutingDraft(initialProfile, actor);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const caps = capabilities.data ?? [];

  const takeSuggestion = (s: AiSuggestion, mode: 'accept' | 'edit') => {
    jd.takeSuggestion(s, caps);
    setSaved(null);
    if (mode === 'edit') focusAiField('[data-testid="routing-profile-editor"]', s.field);
  };

  const save = useMutation({
    mutationFn: async (approve: boolean) => {
      setError(null);
      const problem = validateJobProfileDraft(jd.p);
      if (problem) throw new Error(problem);
      await persistJobRouting(jd.p, initialProfile.requiredCapabilityIds, approve, actor);
      await recordAiOutcomes(aiSuggestionOutcomes([...jd.used.values()], jd.p, emptyBuildingRouting(job.buildingId), caps), actor);
    },
    onSuccess: (_d, approve) => {
      jd.clearUsed();
      jd.markSaved();
      queryClient.invalidateQueries({ queryKey: aiKey(job.id) });
      setSaved(approve ? 'Saved and approved.' : 'Saved as draft.');
      queryClient.invalidateQueries({ queryKey: routingKeys.all });
      queryClient.invalidateQueries({ queryKey: ['buildingRows'] });
      queryClient.invalidateQueries({ queryKey: ['jobRows'] });
    },
    onError: (e) => setError(e instanceof Error ? e.message : 'Could not save.'),
  });

  return (
    <aside className="fixed inset-y-0 right-0 z-50 flex w-[460px] max-w-full flex-col border-l border-neutral-300 bg-white shadow-xl" aria-label="Routing details" data-testid="routing-profile-editor">
      <div className="flex flex-none items-start gap-2 border-b border-divider px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="font-heading text-[10px] font-semibold tracking-[0.16em] text-neutral-600 uppercase">Routing details</div>
          <div className="truncate text-[14px] font-semibold text-ink">{job.buildingName} · {job.jobSummary}</div>
          <div className="text-[11.5px] text-neutral-600">
            {job.clientName} · {job.frequency} · {savedProfileStatus(savedProfile)}
          </div>
          <div className="text-[11.5px] font-semibold text-neutral-700" data-testid="drawer-readiness">{readinessText(readiness) ?? 'Ready for route planning'}</div>
          <Link to={routingDetailsHref(job.buildingId, job.id)} className="text-[11.5px] font-semibold text-teal-700 hover:underline" data-testid="open-building-routing">
            Open building ›
          </Link>
        </div>
        <button onClick={onClose} aria-label="Close" className="cursor-pointer px-2 py-1 text-[15px] leading-none text-neutral-600 hover:bg-neutral-100">×</button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3 text-[12.5px]">
        <BuildingRoutingReference
          routing={savedRouting}
          testId="drawer-building-reference"
          action={(
            <Link to={routingDetailsHref(job.buildingId)} className="font-semibold text-teal-700 hover:underline" data-testid="drawer-edit-building">
              Edit in Building Details ›
            </Link>
          )}
        />
        <AiSuggestionsPanel jobId={job.id} capabilities={caps} actor={actor} usedIds={new Set(jd.used.keys())} onUse={takeSuggestion} only="job" />
        <HistoryPanel
          history={history.data}
          loading={history.isLoading}
          capabilities={caps}
          profile={jd.p}
          onUseDuration={(key, minutes, basis) => jd.setJob(key, minutes, 'history', basis)}
          onUseCrew={(people, basis) => jd.setJob('minCrew', people, 'history', basis)}
          onUseCapability={(id, basis) => jd.setJob('requiredCapabilityIds', [...new Set([...jd.p.requiredCapabilityIds, id])], 'history', basis)}
        />

        <div className={`${block} mt-2`} data-testid="routing-job-block">This job</div>
        <JobRoutingForm draft={jd} job={job} technicians={technicians} capabilities={caps} settings={settings.data ?? null} />
      </div>

      <div className="flex flex-none flex-wrap items-center gap-2 border-t border-divider px-4 py-3">
        {savedProfile?.status === 'approved' && !saved && <div className="w-full text-[11px] text-due-fg" data-testid="approval-reset-notice">{APPROVAL_RESET_NOTICE}</div>}
        {error && <div role="alert" className="w-full text-[11.5px] text-missed-fg">{error}</div>}
        {saved && !error && <div role="status" className="w-full text-[11.5px] text-done-fg">{saved}</div>}
        <button onClick={() => save.mutate(false)} disabled={save.isPending} className="cursor-pointer border border-neutral-300 px-3 py-1.5 text-xs font-semibold text-ink hover:bg-neutral-100 disabled:opacity-60">
          Save draft
        </button>
        <button onClick={() => save.mutate(true)} disabled={save.isPending} className="cursor-pointer bg-teal px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-60">
          {save.isPending ? 'Saving…' : 'Save and approve'}
        </button>
        <span className="text-[11px] text-neutral-500">Only approved details are used for planning.</span>
      </div>
    </aside>
  );
}
