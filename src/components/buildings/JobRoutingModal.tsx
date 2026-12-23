import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { JobRow, Technician } from '../../domain/types';
import type { BuildingRouting, Capability, JobRoutingProfile, RoutingSettings } from '../../domain/routing';
import { emptyJobRoutingProfile } from '../../repository/routingRepository';
import { listJobHistory } from '../../repository/routingDurationsRepository';
import type { AiSuggestion } from '../../repository/routingAiRepository';
import {
  aiSuggestionOutcomes, APPROVAL_RESET_NOTICE, emptyBuildingRouting, readinessText, routingReadiness, savedProfileStatus, validateJobProfileDraft,
} from '../../lib/routingForm';
import { routingKeys } from '../routePlanning/routingQueries';
import AiSuggestionsPanel from '../routePlanning/AiSuggestionsPanel';
import HistoryPanel from '../routePlanning/HistoryPanel';
import { BuildingRoutingReference, focusAiField, JobRoutingForm, useJobRoutingDraft } from '../routePlanning/routingForms';
import { persistJobRouting, recordAiOutcomes } from '../routePlanning/routingSave';

interface JobRoutingModalProps {
  job: JobRow;
  /** The job's SAVED routing profile (null when none yet). */
  saved: JobRoutingProfile | null;
  /** The building's SAVED routing facts - shown read-only here (edited in Edit building). */
  savedRouting: BuildingRouting | null;
  technicians: Technician[];
  caps: Capability[];
  settings: RoutingSettings | null;
  actor: string;
  onClose: () => void;
  /** Leave this job and open Edit building (where the building's shared facts are changed). */
  onEditBuilding: () => void;
}

export const READY_CLASS = { ready: 'border-done text-done-fg bg-done/10', missing: 'border-missed text-missed-fg bg-missed/10', review: 'border-due text-due-fg bg-due/10' } as const;
export const readinessTone = (r: ReturnType<typeof routingReadiness>): keyof typeof READY_CLASS => (r.ready ? 'ready' : r.building.length || r.job.length ? 'missing' : 'review');

/**
 * One job's routing details, in a dialog over Building Details (opened by "Routing details" on the job's row). Only the JOB's
 * facts are edited here; the building's shared facts are shown read-only with a way to Edit building. Closed only deliberately
 * (Close, the × or Escape - never a click outside, never mid-save), and unsaved changes are never dropped without asking.
 */
export default function JobRoutingModal({ job, saved, savedRouting, technicians, caps, settings, actor, onClose, onEditBuilding }: JobRoutingModalProps) {
  const queryClient = useQueryClient();
  const jd = useJobRoutingDraft(saved ?? emptyJobRoutingProfile(job.id), actor);
  const [error, setError] = useState<string | null>(null);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  /** Where to go once the manager confirms discarding unsaved changes (close, or Edit building). */
  const [confirmLeave, setConfirmLeave] = useState<(() => void) | null>(null);
  const history = useQuery({ queryKey: ['routing', 'history', job.id], queryFn: () => listJobHistory(job.id), meta: { persist: false } });
  const readiness = routingReadiness(saved, savedRouting);
  const text = readinessText(readiness);
  const scope = `[data-testid="job-routing-modal"][data-job-id="${job.id}"]`;

  const save = useMutation({
    mutationFn: async (approve: boolean) => {
      setError(null);
      const problem = validateJobProfileDraft(jd.p);
      if (problem) throw new Error(problem);
      await persistJobRouting(jd.p, saved?.requiredCapabilityIds ?? [], approve, actor);
      await recordAiOutcomes(aiSuggestionOutcomes([...jd.used.values()], jd.p, emptyBuildingRouting(job.buildingId), caps), actor);
    },
    onSuccess: (_d, approve) => {
      jd.clearUsed();
      jd.markSaved();
      setConfirmLeave(null);
      setSavedMsg(approve ? 'Saved and approved - route planning uses these details.' : 'Saved as draft - not used for planning until approved.');
      queryClient.invalidateQueries({ queryKey: routingKeys.all });
      queryClient.invalidateQueries({ queryKey: ['jobRows'] });
    },
    onError: (e) => setError(e instanceof Error ? e.message : 'Could not save.'),
  });

  /** Leave the dialog (close, or go to Edit building) - asking first when there are unsaved changes. Never mid-save. */
  const leave = (then: () => void) => {
    if (save.isPending) return;
    if (jd.dirty || jd.used.size > 0) setConfirmLeave(() => then);
    else then();
  };
  const takeSuggestion = (s: AiSuggestion, mode: 'accept' | 'edit') => {
    setSavedMsg(null);
    jd.takeSuggestion(s, caps);
    if (mode === 'edit') focusAiField(scope, s.field);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-ink/30 p-2 sm:p-4" data-testid="job-routing-modal-backdrop"
      // A click on the backdrop does nothing (unsaved edits are kept) - and keeps focus in the dialog, so Escape still works.
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) e.preventDefault();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Routing details: ${job.jobSummary || 'job'}`}
        data-testid="job-routing-modal"
        data-job-id={job.id}
        onKeyDown={(e) => {
          if (e.key === 'Escape') leave(onClose);
        }}
        className="flex max-h-[92vh] w-[min(760px,100%)] flex-col border border-neutral-300 bg-white"
      >
        <div className="flex flex-none items-start gap-2 border-b border-divider px-4 py-2.5">
          <div className="min-w-0 flex-1">
            <div className="font-heading text-[10px] font-semibold tracking-[0.16em] text-neutral-600 uppercase">Routing details · this job</div>
            <div className="truncate text-[13px] font-semibold text-ink">{job.buildingName} · {job.jobSummary}</div>
            <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11.5px] text-neutral-600">
              <span>{job.frequency}</span>
              <span className={`border px-1.5 py-0.5 text-[10.5px] font-semibold ${READY_CLASS[readinessTone(readiness)]}`} data-testid="job-routing-readiness">{text ?? 'Ready for route planning'}</span>
              <span data-testid="job-routing-status">{savedProfileStatus(saved)}</span>
            </div>
          </div>
          <button onClick={() => leave(onClose)} aria-label="Close" className="flex-none cursor-pointer px-2 py-1 text-[15px] leading-none text-neutral-600 hover:bg-neutral-100">×</button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3 text-[12.5px]">
          {/* The building's shared facts, read-only here: they are changed in Edit building. */}
          <BuildingRoutingReference
            routing={savedRouting}
            testId="job-modal-building-reference"
            action={(
              <button type="button" onClick={() => leave(onEditBuilding)} className="cursor-pointer font-semibold text-teal-700 hover:underline" data-testid="job-modal-edit-building">
                Edit building
              </button>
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
          <JobRoutingForm draft={jd} job={job} technicians={technicians} capabilities={caps} settings={settings} />
        </div>

        <div className="flex flex-none flex-wrap items-center gap-2 border-t border-divider px-4 py-3">
          {confirmLeave ? (
            <div role="alertdialog" aria-label="Unsaved changes" className="flex w-full flex-wrap items-center gap-2 border border-due bg-due/10 px-2 py-1.5 text-[11.5px] text-ink" data-testid="job-modal-confirm-discard">
              <span className="flex-1">This job has unsaved changes. Leave without saving them?</span>
              <button onClick={() => { const go = confirmLeave; setConfirmLeave(null); go(); }} className="cursor-pointer border border-missed px-2 py-0.5 font-semibold text-missed-fg hover:bg-missed/10">Discard changes</button>
              <button onClick={() => setConfirmLeave(null)} autoFocus className="cursor-pointer bg-teal px-2 py-0.5 font-semibold text-white">Keep editing</button>
            </div>
          ) : (
            <>
              {saved?.status === 'approved' && !savedMsg && <div className="w-full text-[11px] text-due-fg" data-testid="approval-reset-notice">{APPROVAL_RESET_NOTICE}</div>}
              {jd.dirty && <div className="w-full text-[11px] text-due-fg" data-testid="job-modal-unsaved">Unsaved changes</div>}
              {error && <div role="alert" className="w-full text-[11.5px] text-missed-fg">{error}</div>}
              {savedMsg && !error && !jd.dirty && <div role="status" className="w-full text-[11.5px] text-done-fg">{savedMsg}</div>}
            </>
          )}
          <button onClick={() => save.mutate(false)} disabled={save.isPending} className="cursor-pointer border border-neutral-300 px-3 py-1.5 text-xs font-semibold text-ink hover:bg-neutral-100 disabled:opacity-60">
            Save draft
          </button>
          <button onClick={() => save.mutate(true)} disabled={save.isPending} className="cursor-pointer bg-teal px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-60">
            {save.isPending ? 'Saving…' : 'Save and approve'}
          </button>
          <button onClick={() => leave(onClose)} disabled={save.isPending} className="cursor-pointer border border-neutral-300 px-3 py-1.5 text-xs text-neutral-700 hover:bg-neutral-100 disabled:opacity-60" data-testid="job-modal-close">
            Close
          </button>
          <span className="text-[11px] text-neutral-500">Only approved details are used for planning.</span>
        </div>
      </div>
    </div>
  );
}
