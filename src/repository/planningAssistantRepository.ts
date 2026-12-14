import { FunctionsHttpError } from '@supabase/supabase-js';
import { supabase } from '../lib/supabaseClient';
import { readIntent, type PlanningIntent } from '../../supabase/functions/_shared/planningIntent';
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
  createdAt: string;
}

export interface PlanningConversation {
  id: string;
  planId: string;
  messageCount: number;
  createdAt: string;
}

const MESSAGE_SELECT = 'id, conversation_id, seq, role, text, intent, intent_changes, clarification, unknown_names, proposal, proposal_plan_revision, applied_at, applied_by, created_at';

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

export interface TurnResult {
  outcome: 'instruction' | 'question' | 'replayed';
  conversationId: string;
  messageCount: number;
  messages: PlanningMessage[];
}

/**
 * Sends one message. The same requestId may be sent again after a lost answer or a "busy" failure: it never makes a second
 * Gemini call for a turn already recorded, and nothing is stored for a failed one (the text stays on screen).
 */
export async function sendPlanningMessage(input: {
  planId: string; conversationId: string | null; expectedCount: number; requestId: string; message: string;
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
