import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Capability } from '../../domain/routing';
import { listAiSuggestions, rejectAiSuggestion, requestAiSuggestions, type AiSuggestion } from '../../repository/routingAiRepository';
import { AI_FIELD_LABEL, formatAiValue, isUsable, SOURCE_LABEL, sourceLabel } from '../../lib/aiSuggestions';

interface AiSuggestionsPanelProps {
  jobId: string;
  capabilities: Capability[];
  actor: string;
  /** Suggestions already used in the form (not yet saved). */
  usedIds: Set<string>;
  onUse: (s: AiSuggestion, mode: 'accept' | 'edit') => void;
  /**
   * Show only the job's own facts or only the building's (height limit, opening hours). Default: all. Building Details shows
   * job facts in the job's Routing details and building facts in Edit building, so a value is never offered in two places.
   */
  only?: 'job' | 'building';
  /** The "Suggest from the job's text" button (default shown). */
  canAsk?: boolean;
  /** Render nothing when there is nothing pending to show (default false). */
  hideWhenEmpty?: boolean;
  /** A heading instead of "AI suggestions" (e.g. which job they came from). */
  title?: string;
}

export const aiKey = (jobId: string) => ['routing', 'ai', jobId] as const;

const CONFIDENCE_CLASS = { high: 'border-done text-done-fg', medium: 'border-due text-due-fg', low: 'border-neutral-400 text-neutral-600' } as const;

/**
 * AI suggestions for one job's routing details (Routing Planner phase 3). Each suggestion shows the words it came from;
 * the manager accepts it (fills the form), edits it (fills the form to change before saving) or rejects it. Nothing is
 * saved to the job's routing details until the form itself is saved.
 */
export default function AiSuggestionsPanel({ jobId, capabilities, actor, usedIds, onUse, only, canAsk = true, hideWhenEmpty = false, title }: AiSuggestionsPanelProps) {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const query = useQuery({ queryKey: aiKey(jobId), queryFn: () => listAiSuggestions(jobId), meta: { persist: false } });
  const refresh = () => queryClient.invalidateQueries({ queryKey: aiKey(jobId) });

  const ask = useMutation({
    mutationFn: () => requestAiSuggestions(jobId),
    onSuccess: (r) => {
      setError(null);
      setNotice(r.outcome === 'unchanged' ? 'Nothing has changed in this job’s text since it was last read - showing those suggestions.' : null);
      refresh();
    },
    onError: (e) => {
      setNotice(null);
      setError(e instanceof Error ? e.message : 'Could not get suggestions.');
      refresh();
    },
  });
  const reject = useMutation({
    mutationFn: (id: string) => rejectAiSuggestion(id, actor),
    onSuccess: refresh,
    onError: (e) => setError(e instanceof Error ? e.message : 'Could not reject it.'),
  });

  const BUILDING_FIELDS: AiSuggestion['field'][] = ['vehicle_height_limit_m', 'site_access_hours'];
  const inScope = (x: AiSuggestion) => !only || (only === 'building') === BUILDING_FIELDS.includes(x.field);
  const allPending = query.data?.pending ?? [];
  const pending = allPending.filter(inScope);
  /** Pending building-level suggestions left out of a job-only panel (reviewed in Edit building). */
  const elsewhere = only === 'job' ? allPending.filter((x) => !inScope(x) && isUsable(x)).length : 0;
  const usable = pending.filter(isUsable);
  const notFound = pending.filter((s) => !isUsable(s));
  const lastRun = query.data?.runs[0];
  /** Evidence only from past reports = what happened on earlier visits, not a requirement the job itself states. */
  const fromReportsOnly = (x: AiSuggestion) => x.evidence.length > 0 && x.evidence.every((e) => e.source.startsWith('reports.'));
  const groups = [
    { key: 'stated', title: 'From the job\u2019s own text', note: 'what the job description, schedule notes, site instructions or building routing notes say', items: usable.filter((x) => !fromReportsOnly(x)) },
    { key: 'observed', title: 'Seen in past reports', note: 'what happened on earlier visits - an observation, not a requirement', items: usable.filter(fromReportsOnly) },
  ].filter((g) => g.items.length > 0);
  const readLine = lastRun?.status === 'succeeded' ? lastRun.inputFields.map((f) => SOURCE_LABEL[f] ?? f).join(', ') || 'nothing' : null;

  if (hideWhenEmpty && usable.length === 0) return null;
  return (
    <section className="mb-4 border border-neutral-300 bg-neutral-50 p-2.5" data-testid="ai-suggestions" data-only={only ?? 'all'}>
      <div className="flex items-center gap-2">
        <h3 className="font-heading text-[11px] font-semibold tracking-[0.12em] text-neutral-700 uppercase">{title ?? 'AI suggestions'}</h3>
        {canAsk && <button
          type="button"
          disabled={ask.isPending}
          onClick={() => ask.mutate()}
          className="ml-auto cursor-pointer border border-teal px-2.5 py-1 text-[11.5px] font-semibold text-teal-700 hover:bg-teal-100 disabled:opacity-50"
        >
          {ask.isPending ? 'Reading the job’s text…' : pending.length ? 'Ask again' : 'Suggest from the job’s text'}
        </button>}
      </div>
      <div className="mt-1 text-[11px] text-neutral-500">
        Reads only the job description, schedule notes, site instructions, the building&apos;s routing notes and recent approved reports - never access codes, contacts, addresses or prices. Every suggestion quotes the words it came from.
      </div>
      {error && <div role="alert" className="mt-1.5 text-[11.5px] text-missed-fg">{error}</div>}
      {notice && !error && <div role="status" className="mt-1.5 text-[11.5px] text-neutral-700">{notice}</div>}
      {!error && lastRun?.status === 'failed' && pending.length === 0 && (
        <div className="mt-1.5 text-[11.5px] text-missed-fg">The last attempt failed ({lastRun.error ?? lastRun.errorCode}). Try again later.</div>
      )}

      {readLine && pending.length > 0 && (
        <div className="mt-1.5 text-[11px] text-neutral-600" data-testid="ai-read">Read: {readLine}.</div>
      )}
      {usable.length === 0 && notFound.length > 0 && lastRun?.status === 'succeeded' && (
        <div className="mt-1 text-[11.5px] text-neutral-700" data-testid="ai-nothing-found">
          None of it states routing details
          {lastRun.inputFields.every((f) => ['jobs.job_summary', 'jobs.job_type', 'jobs.frequency_type'].includes(f))
            ? ' - this job has no site instructions, schedule notes or approved reports yet. Add the details there (or fill them in below), then ask again.'
            : '. Fill them in below, or add them to the job and ask again.'}
        </div>
      )}
      {groups.map((g) => (
        <div key={g.key} className="mt-2" data-testid={`ai-group-${g.key}`}>
          <div className="text-[11px] font-semibold text-neutral-700">
            {g.title} <span className="font-normal text-neutral-500">- {g.note}</span>
          </div>
        <ul className="mt-1 flex flex-col gap-1.5">
          {g.items.map((s) => {
            const used = usedIds.has(s.id);
            return (
              <li key={s.id} data-testid="ai-suggestion" data-field={s.field} className="border border-neutral-300 bg-white px-2 py-1.5 text-[12px]">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-semibold text-ink">{AI_FIELD_LABEL[s.field]}:</span>
                  <span className="text-ink">{formatAiValue(s.field, s.value, capabilities)}</span>
                  <span className={`border px-1 text-[10px] ${CONFIDENCE_CLASS[s.confidence]}`}>{s.confidence} confidence</span>
                  <span className="text-[10.5px] text-neutral-500">{fromReportsOnly(s) ? 'seen in past reports' : s.status === 'explicit' ? 'stated' : 'worked out from the text'}</span>
                  <span className="ml-auto flex gap-1">
                    {used ? (
                      <span className="text-[11px] font-semibold text-done-fg">In the form - save to keep</span>
                    ) : (
                      <>
                        <button type="button" onClick={() => onUse(s, 'accept')} className="cursor-pointer border border-teal bg-teal px-2 py-0.5 text-[11px] font-semibold text-white">Accept</button>
                        <button type="button" onClick={() => onUse(s, 'edit')} className="cursor-pointer border border-neutral-300 px-2 py-0.5 text-[11px] text-ink hover:bg-neutral-100">Edit</button>
                        <button type="button" disabled={reject.isPending} onClick={() => reject.mutate(s.id)} className="cursor-pointer border border-neutral-300 px-2 py-0.5 text-[11px] text-neutral-700 hover:bg-neutral-100">Reject</button>
                      </>
                    )}
                  </span>
                </div>
                <ul className="mt-1 flex flex-col gap-0.5">
                  {s.evidence.map((e, i) => (
                    <li key={i} className="text-[11px] text-neutral-600">
                      <span className="text-neutral-500">{sourceLabel(e.source)}:</span> &ldquo;{e.quote}&rdquo;
                    </li>
                  ))}
                </ul>
                {s.reason && <div className="text-[10.5px] text-neutral-500">{s.reason}</div>}
              </li>
            );
          })}
        </ul>
        </div>
      ))}
      {notFound.length > 0 && (
        <details className="mt-1.5 text-[11px] text-neutral-600">
          <summary className="cursor-pointer">Not found in the text ({notFound.length})</summary>
          <ul className="mt-1 flex flex-col gap-0.5">
            {notFound.map((s) => (
              <li key={s.id}>
                <span className="font-semibold">{AI_FIELD_LABEL[s.field]}</span>
                {s.status === 'conflicting' ? ' - the text disagrees with itself' : ''}
                {s.reason ? `: ${s.reason}` : ''}
              </li>
            ))}
          </ul>
        </details>
      )}
      {elsewhere > 0 && (
        <div className="mt-1.5 text-[11px] text-neutral-600" data-testid="ai-building-elsewhere">
          {elsewhere} suggestion{elsewhere === 1 ? '' : 's'} for the building (height limit or opening hours) {elsewhere === 1 ? 'is' : 'are'} reviewed in Edit building.
        </div>
      )}
      {usedIds.size > 0 && <div className="mt-1.5 text-[11px] text-due-fg">Suggestions in the form are not saved until you press Save.</div>}
    </section>
  );
}
