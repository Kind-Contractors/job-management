import { useContext, useMemo, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { PlanningArea, RoutePlan } from '../../domain/routing';
import { DEFAULT_INTENT, intentSummary, MAX_MESSAGE_LENGTH, type PlanningIntent } from '../../../supabase/functions/_shared/planningIntent';
import { applyIntent, type AssistantPoint } from '../../lib/planningAssistant';
import type { GroupingDraft } from '../../lib/planningClusters';
import {
  failureState, providerLabel, saveProposal, sendPlanningMessage, startConversation, type PlanningMessage, type ProviderInfo, type StoredProposal,
} from '../../repository/planningAssistantRepository';
import { currentActor } from '../../repository/routingRepository';
import { AuthContext } from '../../auth/AuthProvider';
import {
  PROVIDER_CHOICES, readProviderChoice, saveProviderChoice, type PlanningProviderChoice,
} from '../../lib/planningProviderPreference';
import { isRoutingNotSetUp, routingKeys, useLatestConversation } from './routingQueries';

interface PlanningAssistantProps {
  plan: RoutePlan;
  /** The groups on screen now (saved, a proposal, or hand edits) - each instruction refines these. */
  current: GroupingDraft;
  points: AssistantPoint[];
  areas: PlanningArea[];
  /** The message whose proposal is on screen now, if any. */
  shownMessageId: string | null;
  onProposal: (draft: GroupingDraft, messageId: string) => void;
}

const btn = 'cursor-pointer border px-2.5 py-1 text-xs font-semibold disabled:cursor-default disabled:opacity-50';
const today = () => new Date().toISOString().slice(0, 10);
const EXAMPLES = ['Group by nearest location within 2 km', 'Keep each client together', 'No Fridays, and leave out the 12th', 'Earliest due first, at most 5 per group'];

/**
 * The planning assistant: Luke types what he wants in plain English; the AI provider (Gemini or Claude, via routing-ai-plan)
 * turns it into a checked instruction - or asks when a name or date is unclear - and JMS builds the proposal from it on top of the groups on
 * screen. Each turn shows what changed and what could not be placed, and is saved with the conversation. Nothing changes
 * on the plan until Save groups. Each answer says which provider and model gave it, and when Claude stood in for a busy
 * Gemini (Automatic mode).
 */
export default function PlanningAssistant({ plan, current, points, areas, shownMessageId, onProposal }: PlanningAssistantProps) {
  const queryClient = useQueryClient();
  const conv = useLatestConversation(plan.id);
  const [text, setText] = useState('');
  // The AI provider Luke chose (remembered per user in this browser; Gemini until he picks another). Sent with every request.
  const userId = useContext(AuthContext)?.session?.user.id ?? null;
  const [provider, setProvider] = useState<PlanningProviderChoice>(() => readProviderChoice(userId));
  const chooseProvider = (p: PlanningProviderChoice) => { setProvider(p); saveProviderChoice(userId, p); };
  // Kept while a message has not been answered, so "Try again" re-sends the SAME request (never two recorded turns).
  const [pendingRequestId, setPendingRequestId] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ message: string; retryable: boolean; conflict: boolean } | null>(null);
  // Provider details of answers given in this session (whether Claude stood in is only known for a live turn).
  const [liveProviders, setLiveProviders] = useState<Record<string, ProviderInfo>>({});
  const missing = !!conv.error && isRoutingNotSetUp(conv.error);
  const messages = useMemo(() => conv.data?.messages ?? [], [conv.data]);
  const latestIntent: PlanningIntent = [...messages].reverse().find((m) => m.intent)?.intent ?? DEFAULT_INTENT;
  const editable = plan.status === 'draft';

  const send = useMutation({
    // A retry starts clean: the earlier error goes while the request is being made again.
    onMutate: () => setFailure(null),
    mutationFn: async () => {
      const requestId = pendingRequestId ?? crypto.randomUUID();
      setPendingRequestId(requestId);
      const res = await sendPlanningMessage({
        planId: plan.id, conversationId: conv.data?.conversation.id ?? null, expectedCount: conv.data?.conversation.messageCount ?? 0,
        requestId, message: text, provider,
      });
      const answer = res.messages.find((m) => m.role === 'assistant') ?? null;
      if (answer?.intent && !answer.proposal) {
        // JMS builds the proposal from the checked instruction, on top of what is on screen now.
        const previous = [...messages].reverse().find((m) => m.intent)?.intent ?? null;
        const p = applyIntent({ current, previous, intent: answer.intent, points, areas, today: today(), newId: () => crypto.randomUUID() });
        const stored: StoredProposal = { groups: p.draft.groups, leftOut: p.leftOut, notes: p.notes, changes: p.changes, regrouped: p.regrouped };
        await saveProposal(answer.id, stored, plan.revision);
        onProposal(p.draft, answer.id);
      } else if (answer?.proposal) {
        onProposal({ groups: answer.proposal.groups }, answer.id);
      }
      return res;
    },
    onSuccess: (res) => {
      setText('');
      setPendingRequestId(null);
      setFailure(null);
      const answerId = res.messages.find((m) => m.role === 'assistant')?.id;
      if (answerId && res.provider) setLiveProviders((p) => ({ ...p, [answerId]: res.provider as ProviderInfo }));
      queryClient.invalidateQueries({ queryKey: routingKeys.conversation(plan.id) });
    },
    onError: (e) => {
      // The typed text stays. A conflict or permanent failure needs a fresh request; a busy one is retried as the same request.
      const f = failureState(e);
      if (!f.keepRequestId) setPendingRequestId(null);
      setFailure({ message: f.message, retryable: f.retryable, conflict: f.conflict });
    },
  });
  const restart = useMutation({
    mutationFn: async () => startConversation(plan.id, await currentActor()),
    onSuccess: () => { setFailure(null); setPendingRequestId(null); queryClient.invalidateQueries({ queryKey: routingKeys.conversation(plan.id) }); },
    onError: (e) => setFailure({ message: e instanceof Error ? e.message : 'Could not start a new conversation.', retryable: false, conflict: false }),
  });

  if (missing) {
    return (
      <section className="border border-due bg-due/10 px-3 py-2 text-[12px] text-due-fg" data-testid="assistant-missing">
        The planning assistant needs the conversations database update (20261208100000) applied.
      </section>
    );
  }

  const canSend = editable && text.trim().length > 0 && text.length <= MAX_MESSAGE_LENGTH && !send.isPending;
  return (
    <section className="flex flex-col border border-teal bg-white" data-testid="planning-assistant">
      <div className="flex flex-wrap items-center gap-2 border-b border-divider px-3 py-1.5">
        <h2 className="font-heading text-[12px] font-semibold tracking-[0.12em] text-teal-700 uppercase">Planning assistant</h2>
        <span className="text-[11px] text-neutral-500">The AI you choose reads your instruction; JMS does the grouping. Nothing changes until you Save groups.</span>
        {messages.length > 0 && (
          <button disabled={restart.isPending || send.isPending} onClick={() => restart.mutate()} className="ml-auto cursor-pointer text-[11px] text-teal-700 hover:underline">
            New conversation
          </button>
        )}
      </div>
      <ProviderSelector value={provider} onChange={chooseProvider} disabled={send.isPending} />
      <div className="flex flex-wrap gap-1 px-3 pt-1.5" data-testid="assistant-intent">
        {intentSummary(latestIntent).map((s) => <span key={s} className="border border-neutral-300 bg-neutral-50 px-1.5 py-0.5 text-[10.5px] text-neutral-700">{s}</span>)}
      </div>
      <ol className="flex max-h-[340px] flex-col gap-2 overflow-y-auto px-3 py-2" data-testid="assistant-messages">
        {messages.length === 0 && (
          <li className="text-[12px] text-neutral-600">
            Tell the assistant how to organise {plan.periodFrom.slice(0, 7)}, for example:
            <span className="mt-1 flex flex-wrap gap-1">
              {EXAMPLES.map((e) => <button key={e} type="button" onClick={() => setText(e)} className="cursor-pointer border border-neutral-300 px-1.5 py-0.5 text-[11px] hover:bg-neutral-100">{e}</button>)}
            </span>
          </li>
        )}
        {messages.map((m) => (
          <AssistantMessage key={m.id} m={m} provider={liveProviders[m.id] ?? null} shown={m.id === shownMessageId} onShow={(p) => onProposal({ groups: p.groups }, m.id)} />
        ))}
        {send.isPending && <li className="text-[12px] text-neutral-500" data-testid="assistant-thinking">Reading your instruction ({PROVIDER_CHOICES.find((c) => c.value === provider)?.label})…</li>}
      </ol>
      {failure && (
        <div role="alert" className="mx-3 mb-1.5 flex flex-wrap items-center gap-2 border border-missed bg-missed/10 px-2 py-1 text-[12px] text-missed-fg" data-testid="assistant-error">
          {failure.message}
          {!failure.conflict && <span className="text-neutral-700" data-testid="assistant-error-switch">You can also choose another AI provider above and send again.</span>}
          {failure.retryable &&<button disabled={send.isPending} onClick={() => send.mutate()} className={`${btn} ml-auto border-missed text-missed-fg`}>Try again</button>}
          {failure.conflict && (
            <button onClick={() => { setFailure(null); queryClient.invalidateQueries({ queryKey: routingKeys.conversation(plan.id) }); }} className={`${btn} ml-auto border-missed text-missed-fg`}>
              Reload the conversation
            </button>
          )}
        </div>
      )}
      <form
        className="flex items-end gap-2 border-t border-divider px-3 py-2"
        onSubmit={(e) => { e.preventDefault(); if (canSend) send.mutate(); }}
      >
        <textarea
          value={text}
          onChange={(e) => { setText(e.target.value); if (!send.isPending) setPendingRequestId(null); }}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && canSend) { e.preventDefault(); send.mutate(); } }}
          rows={2}
          maxLength={MAX_MESSAGE_LENGTH + 50}
          disabled={!editable}
          placeholder={editable ? 'e.g. "Group by nearest, keep ZZ Map Test Client B together, no Fridays"' : 'The plan is not a draft - reopen it to change groups'}
          aria-label="Message to the planning assistant"
          className="min-h-[44px] flex-1 resize-y border border-neutral-300 px-2 py-1 text-[12.5px] outline-none focus:border-teal"
        />
        <div className="flex flex-col items-end gap-1">
          <span className={`text-[10.5px] tabular-nums ${text.length > MAX_MESSAGE_LENGTH ? 'text-missed-fg' : 'text-neutral-500'}`}>{text.length}/{MAX_MESSAGE_LENGTH}</span>
          <button type="submit" disabled={!canSend} className={`${btn} border-teal bg-teal text-white`}>{send.isPending ? 'Sending…' : 'Send'}</button>
        </div>
      </form>
    </section>
  );
}

/** One message. An assistant answer names the provider and model that gave it, and says when Claude stood in for Gemini. */
export function AssistantMessage({ m, provider, shown, onShow }: { m: PlanningMessage; provider: ProviderInfo | null; shown: boolean; onShow: (p: StoredProposal) => void }) {
  if (m.role === 'manager') {
    return (
      <li className="self-end max-w-[85%] border border-neutral-300 bg-neutral-50 px-2 py-1 text-[12.5px] text-ink" data-testid="assistant-msg-manager">
        {m.text}
      </li>
    );
  }
  const p = m.proposal;
  return (
    <li className={`max-w-[95%] border px-2 py-1.5 text-[12.5px] ${shown ? 'border-teal bg-teal-100/40' : 'border-neutral-300 bg-white'}`} data-testid="assistant-msg" data-message-id={m.id}>
      <div className="text-ink">{m.text}</div>
      <ProviderLine m={m} provider={provider} />
      {m.clarification && <div className="mt-1 border-l-2 border-due pl-2 text-due-fg" data-testid="assistant-question">{m.clarification}</div>}
      {m.intentChanges.length > 0 && (
        <ul className="mt-1 list-disc pl-4 text-[11.5px] text-neutral-700" data-testid="assistant-instruction-changes">
          {m.intentChanges.map((c) => <li key={c}>{c}</li>)}
        </ul>
      )}
      {p && (
        <div className="mt-1 text-[11.5px]" data-testid="assistant-proposal">
          <div className="font-semibold text-ink">What changed</div>
          <ul className="list-disc pl-4 text-neutral-700" data-testid="assistant-proposal-changes">{p.changes.map((c) => <li key={c}>{c}</li>)}</ul>
          {p.notes.length > 0 && <ul className="list-disc pl-4 text-neutral-600" data-testid="assistant-proposal-notes">{p.notes.map((c) => <li key={c}>{c}</li>)}</ul>}
          {p.leftOut.length > 0 && (
            <details className="mt-0.5" data-testid="assistant-left-out">
              <summary className="cursor-pointer text-missed-fg">Not placed ({p.leftOut.length})</summary>
              <ul className="pl-3">{p.leftOut.map((l) => <li key={l.stopId}><span className="font-semibold">{l.buildingName}</span> - {l.reason}</li>)}</ul>
            </details>
          )}
          <div className="mt-1 flex items-center gap-2 text-[11px]">
            {m.appliedAt
              ? <span className="text-done-fg" data-testid="assistant-applied">Applied {new Date(m.appliedAt).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' })}</span>
              : shown
                ? <span className="text-teal-700" data-testid="assistant-shown">Shown on the map and list - not applied. Save groups to apply it.</span>
                : <button type="button" onClick={() => onShow(p)} className="cursor-pointer text-teal-700 hover:underline">Show this proposal</button>}
          </div>
        </div>
      )}
    </li>
  );
}

/**
 * Which AI handles the next message. A compact segmented control: the chosen one is filled. Changing it never clears the
 * typed instruction, so after a failure Luke can pick another provider and send again.
 */
export function ProviderSelector({ value, onChange, disabled }: { value: PlanningProviderChoice; onChange: (p: PlanningProviderChoice) => void; disabled?: boolean }) {
  const hint = PROVIDER_CHOICES.find((c) => c.value === value)?.hint;
  return (
    <div className="flex flex-wrap items-center gap-2 px-3 pt-1.5" data-testid="assistant-provider-choice">
      <span className="font-heading text-[10.5px] font-semibold tracking-[0.12em] text-neutral-600 uppercase" id="assistant-provider-label">AI provider</span>
      <div role="group" aria-labelledby="assistant-provider-label" className="inline-flex border border-teal">
        {PROVIDER_CHOICES.map((c) => (
          <button
            key={c.value}
            type="button"
            aria-pressed={value === c.value}
            disabled={disabled}
            title={c.hint}
            onClick={() => onChange(c.value)}
            data-testid={`assistant-provider-${c.value}`}
            className={`cursor-pointer border-l border-teal px-2.5 py-0.5 text-[11.5px] font-semibold first:border-l-0 disabled:cursor-default disabled:opacity-60 ${value === c.value ? 'bg-teal text-white' : 'bg-white text-teal-700 hover:bg-teal-100'}`}
          >
            {c.label}
          </button>
        ))}
      </div>
      <span className="text-[11px] text-neutral-500" data-testid="assistant-provider-hint">{hint}</span>
    </div>
  );
}

function ProviderLine({ m, provider }: { m: PlanningMessage; provider: ProviderInfo | null }) {
  const label = providerLabel(provider?.model ?? m.model);
  if (!label) return null;
  return (
    <div className="mt-0.5 text-[10.5px] text-neutral-500" data-testid="assistant-provider">
      Answered by {label}
      {provider?.mode === 'auto' && <span data-testid="assistant-mode-auto"> · Automatic</span>}
      {provider?.fellBack && (
        <span className="text-due-fg" data-testid="assistant-fallback">
          {' '}· used because Gemini was unavailable{provider.fallbackReason ? ` (${provider.fallbackReason})` : ''}
        </span>
      )}
    </div>
  );
}
