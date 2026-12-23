import { supabase } from '../lib/supabaseClient';
import { describeInvokeError } from './invoicesRepository';

/**
 * Routing Planner phase 3: AI suggestions for a job's routing details. Asking goes through the routing-ai-extract Edge
 * Function (the Gemini key never reaches the browser); reading and reviewing suggestions is ordinary manager-only table
 * access (20261205100000_routing_ai.sql).
 */

export type AiField =
  | 'min_crew' | 'time_window' | 'flexibility' | 'required_capabilities' | 'duration_1p_min' | 'duration_2p_min'
  | 'vehicle_height_limit_m' | 'site_access_hours';

export interface AiSuggestion {
  id: string;
  runId: string;
  jobId: string;
  field: AiField;
  value: unknown | null;
  status: 'explicit' | 'inferred' | 'missing' | 'conflicting';
  confidence: 'high' | 'medium' | 'low';
  evidence: { source: string; quote: string }[];
  reason: string | null;
  reviewState: 'pending' | 'accepted' | 'edited' | 'rejected' | 'superseded';
  acceptedValue: unknown | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  createdAt: string;
}

export interface AiRun {
  id: string;
  status: 'running' | 'succeeded' | 'failed';
  model: string;
  errorCode: string | null;
  error: string | null;
  attempts: number;
  suggestionCount: number | null;
  createdAt: string;
  createdBy: string | null;
  /** Which allowlisted fields had text and were read (names only). */
  inputFields: string[];
}

export function mapSuggestion(r: Record<string, unknown>): AiSuggestion {
  return {
    id: r.id as string,
    runId: r.run_id as string,
    jobId: r.job_id as string,
    field: r.field as AiField,
    value: r.value ?? null,
    status: r.status as AiSuggestion['status'],
    confidence: r.confidence as AiSuggestion['confidence'],
    evidence: (r.evidence as AiSuggestion['evidence']) ?? [],
    reason: (r.reason as string | null) ?? null,
    reviewState: r.review_state as AiSuggestion['reviewState'],
    acceptedValue: r.accepted_value ?? null,
    reviewedBy: (r.reviewed_by as string | null) ?? null,
    reviewedAt: (r.reviewed_at as string | null) ?? null,
    createdAt: r.created_at as string,
  };
}

/** The suggestions still waiting for review for a job, and its latest few runs (to show failures). */
export async function listAiSuggestions(jobId: string): Promise<{ pending: AiSuggestion[]; runs: AiRun[] }> {
  const [s, r] = await Promise.all([
    supabase.from('routing_field_suggestions').select('*').eq('job_id', jobId).eq('review_state', 'pending'),
    supabase.from('routing_ai_runs').select('id, status, model, error_code, error, attempts, suggestion_count, created_at, created_by, input_fields').eq('job_id', jobId).order('created_at', { ascending: false }).limit(3),
  ]);
  if (s.error) throw new Error(`Failed to load suggestions: ${s.error.message}`);
  if (r.error) throw new Error(`Failed to load suggestion runs: ${r.error.message}`);
  return {
    pending: (s.data ?? []).map((x) => mapSuggestion(x as Record<string, unknown>)),
    runs: (r.data ?? []).map((x) => ({
      id: x.id, status: x.status, model: x.model, errorCode: x.error_code, error: x.error, attempts: x.attempts,
      suggestionCount: x.suggestion_count, createdAt: x.created_at, createdBy: x.created_by, inputFields: x.input_fields ?? [],
    })),
  };
}

export interface ExtractResult {
  ok: boolean;
  outcome: 'extracted' | 'unchanged' | 'replayed';
  error?: string;
}

/** Asks for suggestions. The request id makes a retried click (e.g. after a lost response) safe: it never calls Gemini twice. */
export async function requestAiSuggestions(jobId: string, requestId: string = crypto.randomUUID()): Promise<ExtractResult> {
  const { data, error } = await supabase.functions.invoke<ExtractResult>('routing-ai-extract', { body: { action: 'extract', jobId, requestId } });
  if (error) throw new Error(await describeInvokeError(error));
  if (!data) throw new Error('No answer from the suggestion service.');
  if (!data.ok) throw new Error(data.error || 'The suggestion request failed.');
  return data;
}

export async function rejectAiSuggestion(id: string, by: string): Promise<void> {
  const { error } = await supabase
    .from('routing_field_suggestions')
    .update({ review_state: 'rejected', reviewed_by: by, reviewed_at: new Date().toISOString() })
    .eq('id', id)
    .eq('review_state', 'pending');
  if (error) throw new Error(`Failed to reject the suggestion: ${error.message}`);
}

/** Records that suggestions were used - after the routing details holding their values were saved. */
export async function markAiSuggestionsUsed(items: { id: string; edited: boolean; value: unknown }[], by: string): Promise<void> {
  const at = new Date().toISOString();
  for (const i of items) {
    const { error } = await supabase
      .from('routing_field_suggestions')
      .update({ review_state: i.edited ? 'edited' : 'accepted', accepted_value: i.value, reviewed_by: by, reviewed_at: at })
      .eq('id', i.id)
      .eq('review_state', 'pending');
    if (error) throw new Error(`Saved, but could not record the accepted suggestion: ${error.message}`);
  }
}
