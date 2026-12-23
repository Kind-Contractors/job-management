import { FunctionsHttpError } from '@supabase/supabase-js';
import { supabase } from '../lib/supabaseClient';
import { providerOfModel, readIntent, type PlanningIntent } from '../../supabase/functions/_shared/planningIntent';
import type { DraftGroup } from '../lib/planningClusters';
import type { LeftOut } from '../lib/planningAssistant';

/**
 * Planning assistant data access (20261208100000_planning_conversations.sql + the routing-ai-plan Edge Function).
 * Messages are only ever added by the function (one transaction per turn); the app writes back the proposal it computed
 * (once per message) and marks a proposal applied after Save groups succeeded.
 */

export interface StoredProposal {
  groups: DraftGroup[];
  leftOut: LeftOut[];
  notes: string[];
  changes: string[];
  regrouped: boolean;
}

export interface PlanningMessage {
  id: string;
  conversationId: string;
  seq: number;
  role: 'manager' | 'assistant';
  text: string;
  intent: PlanningIntent | null;
  intentChanges: string[];
  clarification: string | null;
  unknownNames: string[];
  proposal: StoredProposal | null;
  proposalPlanRevision: number | null;
  appliedAt: string | null;
  appliedBy: string | null;
  /** The AI model that answered (assistant messages; the provider follows from it - see providerLabel). */
  model: string | null;
  createdAt: string;
}

export interface PlanningConversation {
  id: string;
  planId: string;
  messageCount: number;
  createdAt: string;
}

const MESSAGE_SELECT = 'id, conversation_id, seq, role, text, intent, intent_changes, clarification, unknown_names, model, proposal, proposal_plan_revision, applied_at, applied_by, created_at';

export function mapPlanningMessage(r: Record<string, unknown>): PlanningMessage {
  return {
    id: r.id as string,
    conversationId: r.conversation_id as string,
    seq: Number(r.seq),
    role: r.role === 'assistant' ? 'assistant' : 'manager',
    text: r.text as string,
    intent: r.intent ? readIntent(r.intent) : null,
    intentChanges: Array.isArray(r.intent_changes) ? (r.intent_changes as string[]) : [],
    clarification: (r.clarification as string | null) ?? null,
    unknownNames: (r.unknown_names as string[] | null) ?? [],
    proposal: (r.proposal as StoredProposal | null) ?? null,
    proposalPlanRevision: r.proposal_plan_revision == null ? null : Number(r.proposal_plan_revision),
    appliedAt: (r.applied_at as string | null) ?? null,
    appliedBy: (r.applied_by as string | null) ?? null,
    model: typeof r.model === 'string' && r.model ? r.model : null,
    createdAt: r.created_at as string,
  };
}

/** The plan's most recent conversation with its messages, or null when there is none yet. */
export async function getLatestConversation(planId: string): Promise<{ conversation: PlanningConversation; messages: PlanningMessage[] } | null> {
  const { data, error } = await supabase
    .from('planning_conversations').select('id, plan_id, message_count, created_at').eq('plan_id', planId).order('created_at', { ascending: false }).limit(1);
  if (error) throw new Error(`Failed to load the conversation: ${error.message}`);
  const c = data?.[0];
  if (!c) return null;
  const msgs = await supabase.from('planning_messages').select(MESSAGE_SELECT).eq('conversation_id', c.id).order('seq');
  if (msgs.error) throw new Error(`Failed to load the conversation: ${msgs.error.message}`);
  return {
    conversation: { id: c.id, planId: c.plan_id, messageCount: c.message_count, createdAt: c.created_at },
    messages: (msgs.data ?? []).map((m) => mapPlanningMessage(m as Record<string, unknown>)),
  };
}

/** Starts a new, empty conversation (the earlier ones are kept). */
export async function startConversation(planId: string, createdBy: string): Promise<PlanningConversation> {
  const { data, error } = await supabase.from('planning_conversations').insert({ plan_id: planId, created_by: createdBy }).select('id, plan_id, message_count, created_at').single();
  if (error) throw new Error(`Failed to start a conversation: ${error.message}`);
  return { id: data.id, planId: data.plan_id, messageCount: data.message_count, createdAt: data.created_at };
}

export class PlanningAssistantError extends Error {
  constructor(message: string, public code: string | null, public retryable: boolean) {
    super(message);
  }
}

/** Which AI provider answered a turn (routing-ai-plan returns it with every turn). */
export interface ProviderInfo {
  name: 'gemini' | 'claude' | null;
  model: string | null;
  /** The configured mode; null for a replayed turn. */
  mode: 'gemini' | 'claude' | 'auto' | null;
  /** True when Automatic mode answered with Claude because Gemini was busy or unavailable. */
  fellBack: boolean;
  fallbackReason: string | null;
}

export interface TurnResult {
  outcome: 'instruction' | 'question' | 'replayed';
  conversationId: string;
  messageCount: number;
  messages: PlanningMessage[];
  provider: ProviderInfo | null;
}

const PROVIDER_NAMES = { gemini: 'Gemini', claude: 'Claude' } as const;

/** "Claude · claude-opus-5-5", from a stored model name (null when unknown). */
export function providerLabel(model: string | null | undefined): string | null {
  if (!model) return null;
  const p = providerOfModel(model);
  return p ? `${PROVIDER_NAMES[p]} · ${model}` : model;
}

export function readProviderInfo(raw: unknown): ProviderInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const name = r.name === 'gemini' || r.name === 'claude' ? r.name : null;
  const mode = r.mode === 'gemini' || r.mode === 'claude' || r.mode === 'auto' ? r.mode : null;
  return {
    name, mode,
    model: typeof r.model === 'string' && r.model ? r.model : null,
    fellBack: r.fellBack === true,
    fallbackReason: typeof r.fallbackReason === 'string' && r.fallbackReason ? r.fallbackReason : null,
  };
}

/** Codes for a provider that was busy/unavailable: the same request may be sent again. */
const BUSY_CODES = new Set(['GEMINI_BUSY', 'CLAUDE_BUSY', 'PLANNING_AI_BUSY']);

/**
 * What a failed send means for the panel. The typed instruction is NEVER cleared on a failure (only a recorded turn
 * clears it). A busy/retryable failure keeps the request id, so "Try again" re-sends the SAME request and can never
 * record two turns; a conflict or a permanent failure drops it, so the next send is a fresh request.
 */
export function failureState(e: unknown): { message: string; retryable: boolean; conflict: boolean; keepRequestId: boolean } {
  const err = e instanceof PlanningAssistantError ? e : null;
  const conflict = err?.code === 'CONFLICT';
  const retryable = !!err?.retryable || (!!err?.code && BUSY_CODES.has(err.code));
  return {
    message: e instanceof Error ? e.message : 'The assistant did not answer.',
    retryable: retryable && !conflict,
    conflict,
    keepRequestId: !conflict && (retryable || !err),
  };
}

/**
 * Sends one message. The same requestId may be sent again after a lost answer or a "busy" failure: it never makes a second
 * provider call for a turn already recorded, and nothing is stored for a failed one (the text stays on screen).
 */
export async function sendPlanningMessage(input: {
  planId: string; conversationId: string | null; expectedCount: number; requestId: string; message: string;
  /** The AI provider the manager chose in the panel; the function uses exactly this one (Automatic = Gemini, then Claude). */
  provider: 'gemini' | 'claude' | 'auto';
}): Promise<TurnResult> {
  const { data, error } = await supabase.functions.invoke('routing-ai-plan', { body: { action: 'message', ...input } });
  if (error) {
    let body: { error?: string; code?: string; retryable?: boolean } | null = null;
    if (error instanceof FunctionsHttpError) {
      try { body = await error.context.json(); } catch { /* not JSON */ }
    }
    throw new PlanningAssistantError(body?.error || error.message, body?.code ?? null, !!body?.retryable);
  }
  if (!data?.ok) throw new PlanningAssistantError(data?.error || 'The planning assistant did not answer.', data?.code ?? null, false);
  return {
    outcome: data.outcome,
    conversationId: data.conversationId,
    messageCount: data.messageCount,
    messages: (data.messages ?? []).map((m: Record<string, unknown>) => mapPlanningMessage(m)),
    provider: readProviderInfo(data.provider),
  };
}

/** Stores the proposal JMS computed for an assistant message (once; a second write is refused by the database). */
export async function saveProposal(messageId: string, proposal: StoredProposal, planRevision: number): Promise<void> {
  const { error } = await supabase.from('planning_messages').update({ proposal, proposal_plan_revision: planRevision }).eq('id', messageId).is('proposal', null);
  if (error) throw new Error(`Failed to keep the proposal: ${error.message}`);
}

/** Marks a proposal as applied (after Save groups succeeded). */
export async function markProposalApplied(messageId: string, by: string, planRevision: number): Promise<void> {
  const { error } = await supabase
    .from('planning_messages')
    .update({ applied_at: new Date().toISOString(), applied_by: by, applied_plan_revision: planRevision })
    .eq('id', messageId)
    .is('applied_at', null);
  if (error) throw new Error(`Failed to mark the proposal applied: ${error.message}`);
}
