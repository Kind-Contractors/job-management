// routing-ai-plan - Routing Planner planning assistant (Organise tab). Turns the manager's message into a CHECKED planning
// instruction and records the turn. It never changes the plan: the app computes the geographic proposal from the
// instruction (JMS does all distance/date work) and the manager applies it with Save groups.
//
// POST { action: 'message', planId, conversationId?, expectedCount, requestId, message }   (manager only)
//
// Safety, in order:
//   1. Active manager only (assertManager: the caller's own JWT; every read and write below runs under their RLS).
//   2. Kill switch: does nothing unless GEMINI_PLANNING_ENABLED is exactly "true". The key (GEMINI_API_KEY) is only ever
//      sent in a request header to Google - never returned, logged or stored.
//   3. Test records only until approved: unless GEMINI_ALLOW_REAL_DATA is exactly "true", only plans whose clients are all
//      ZZ test clients are sent (client and area names are what Gemini sees).
//   4. What is sent: the plan's area names, client names, period, the current instruction and the conversation (scrubbed of
//      codes, phone numbers and e-mail addresses). Never addresses, postcodes, coordinates, prices or job text.
//   5. The answer is validated against that vocabulary (_shared/planningIntent.ts): unknown names/dates -> a question, the
//      instruction unchanged. Gemini busy -> 503 retryable and NOTHING is stored (the manager's text stays on screen).
//   6. One transaction per turn (planning_record_turn): refused if the conversation moved on; the same requestId replays.
import { corsHeaders } from 'npm:@supabase/supabase-js@2/cors';
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { assertManager, UnauthorizedError } from '../_shared/auth.ts';
import { callGeminiChain, GeminiError, type AttemptLog } from '../_shared/geminiClient.ts';
import { DEFAULT_GEMINI_MODEL, FALLBACK_GEMINI_MODELS, geminiAnswerText, isPinnedModel, scrub } from '../_shared/routingAiExtraction.ts';
import {
  buildPlanningRequest, DEFAULT_INTENT, MAX_MESSAGE_LENGTH, readIntent, validatePlanningAnswer, type PlanningVocabulary,
} from '../_shared/planningIntent.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MESSAGE_SELECT = 'id, conversation_id, seq, role, text, intent, intent_changes, clarification, unknown_names, model, proposal, proposal_plan_revision, applied_at, applied_by, applied_plan_revision, created_at';

class HttpError extends Error {
  constructor(public status: number, public code: string, message: string, public retryable = false) {
    super(message);
  }
}

/**
 * The planning assistant's own fallback models (measured on DEV 2026-12-04: gemini-3.8-flash and gemini-4-hydrogen answered
 * 503 "high demand" for long stretches while gemini-3.6-flash and gemini-3.1-flash-lite answered every time). A short
 * conversational instruction suits the lighter models. GEMINI_PLANNING_FALLBACK_MODELS overrides the list.
 */
export const PLANNING_FALLBACK_MODELS = ['gemini-3.6-flash', 'gemini-3.1-flash-lite', ...FALLBACK_GEMINI_MODELS];

function config(): { apiKey: string; models: string[] } {
  const apiKey = Deno.env.get('GEMINI_API_KEY')?.trim();
  const primary = Deno.env.get('GEMINI_MODEL') || DEFAULT_GEMINI_MODEL;
  const fallbacks = (Deno.env.get('GEMINI_PLANNING_FALLBACK_MODELS') ?? '').split(',').map((m) => m.trim()).filter(Boolean);
  const models = [...new Set([primary, ...(fallbacks.length ? fallbacks : PLANNING_FALLBACK_MODELS)])].slice(0, 4);
  if (!apiKey) throw new HttpError(500, 'NOT_CONFIGURED', 'The planning assistant is not set up (no Gemini key).');
  if (!models.every(isPinnedModel)) throw new HttpError(500, 'NOT_CONFIGURED', 'A configured Gemini model is not a pinned stable model.');
  return { apiKey, models };
}

/** One log line per turn: outcome and the models tried. Never the key, the message or any name. */
function logTrail(outcome: string, trail: AttemptLog[]) {
  console.log(JSON.stringify({ fn: 'routing-ai-plan', outcome, attempts: trail.map((t) => ({ model: t.model, http: t.httpStatus, status: t.status, ms: t.ms, quota: t.quota })) }));
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
}

const one = <T>(x: T | T[] | null | undefined): T | null => (Array.isArray(x) ? x[0] ?? null : x ?? null);

async function turnResult(db: SupabaseClient, conversationId: string, ids: string[], outcome: string) {
  const { data, error } = await db.from('planning_messages').select(MESSAGE_SELECT).in('id', ids).order('seq');
  if (error) throw new Error(`Could not read the conversation: ${error.message}`);
  const conv = await db.from('planning_conversations').select('message_count').eq('id', conversationId).single();
  return { ok: true, outcome, conversationId, messageCount: conv.data?.message_count ?? null, messages: data ?? [] };
}

/** The plan's own vocabulary: active area names and the clients of its unpublished stops. */
async function vocabulary(db: SupabaseClient, plan: { id: string; period_from: string; period_to: string }): Promise<PlanningVocabulary> {
  const areas = await db.from('planning_areas').select('name').eq('is_active', true).order('sort_order').order('name');
  if (areas.error) throw new Error(`Could not read the areas: ${areas.error.message}`);
  const stops = await db.from('route_plan_stops').select('jobs ( buildings ( clients ( company_name ) ) )').eq('plan_id', plan.id).is('published_visit_id', null);
  if (stops.error) throw new Error(`Could not read the plan: ${stops.error.message}`);
  const clients = new Set<string>();
  for (const s of stops.data ?? []) {
    const job = one(s.jobs as unknown as { buildings: unknown } | null);
    const building = one(job?.buildings as { clients: unknown } | null);
    const client = one(building?.clients as { company_name: string | null } | null);
    if (client?.company_name?.trim()) clients.add(client.company_name.trim());
  }
  return {
    areas: (areas.data ?? []).map((a) => a.name as string),
    clients: [...clients].sort((a, b) => a.localeCompare(b)),
    periodFrom: plan.period_from, periodTo: plan.period_to,
  };
}

async function message(db: SupabaseClient, body: Record<string, unknown>) {
  const planId = typeof body.planId === 'string' ? body.planId : '';
  const requestId = typeof body.requestId === 'string' ? body.requestId : '';
  const conversationId = typeof body.conversationId === 'string' && body.conversationId ? body.conversationId : null;
  const expectedCount = Number.isInteger(body.expectedCount) ? (body.expectedCount as number) : -1;
  const text = typeof body.message === 'string' ? body.message.trim() : '';
  if (!UUID.test(planId) || !UUID.test(requestId) || (conversationId && !UUID.test(conversationId)) || expectedCount < 0) {
    throw new HttpError(400, 'BAD_REQUEST', 'planId, requestId and expectedCount are required.');
  }
  if (!text) throw new HttpError(400, 'BAD_REQUEST', 'Type a message first.');
  if (text.length > MAX_MESSAGE_LENGTH) throw new HttpError(400, 'BAD_REQUEST', `Keep a message under ${MAX_MESSAGE_LENGTH} characters.`);

  // Replay: the same request id never makes a second Gemini call.
  const prior = await db.from('planning_messages').select('id, conversation_id, seq').eq('request_id', requestId).maybeSingle();
  if (prior.error) throw new Error(`Could not check the request: ${prior.error.message}`);
  if (prior.data) {
    const answer = await db.from('planning_messages').select('id').eq('conversation_id', prior.data.conversation_id).eq('seq', prior.data.seq + 1).maybeSingle();
    return turnResult(db, prior.data.conversation_id, [prior.data.id, answer.data?.id].filter(Boolean) as string[], 'replayed');
  }

  const { data: plan, error: planError } = await db.from('route_plans').select('id, status, period_from, period_to').eq('id', planId).maybeSingle();
  if (planError) throw new Error(`Could not read the plan: ${planError.message}`);
  if (!plan) throw new HttpError(404, 'NOT_FOUND', 'That plan does not exist.');
  if (plan.status !== 'draft') throw new HttpError(409, 'NOT_DRAFT', `The assistant works on a draft plan only (this one is ${plan.status}). Reopen it first.`);

  let history: { role: 'manager' | 'assistant'; text: string; intent: unknown }[] = [];
  if (conversationId) {
    const conv = await db.from('planning_conversations').select('id, plan_id, message_count').eq('id', conversationId).maybeSingle();
    if (conv.error) throw new Error(`Could not read the conversation: ${conv.error.message}`);
    if (!conv.data || conv.data.plan_id !== planId) throw new HttpError(404, 'NOT_FOUND', 'That conversation is not about this plan.');
    if (conv.data.message_count !== expectedCount) {
      throw new HttpError(409, 'CONFLICT', 'The conversation has moved on since it was loaded (another window?). Reload to see the latest messages - your text is kept.');
    }
    const msgs = await db.from('planning_messages').select('role, text, intent').eq('conversation_id', conversationId).order('seq');
    if (msgs.error) throw new Error(`Could not read the conversation: ${msgs.error.message}`);
    history = (msgs.data ?? []) as typeof history;
  } else if (expectedCount !== 0) {
    throw new HttpError(409, 'CONFLICT', 'The conversation has moved on since it was loaded. Reload to see the latest messages - your text is kept.');
  }

  const vocab = await vocabulary(db, plan);
  if (Deno.env.get('GEMINI_ALLOW_REAL_DATA') !== 'true' && vocab.clients.some((c) => !/^ZZ/i.test(c))) {
    throw new HttpError(409, 'REAL_DATA_BLOCKED', 'The planning assistant is switched on for test plans (ZZ clients only) until sending client and area names to Gemini has been approved.');
  }
  const lastIntent = [...history].reverse().find((m) => m.role === 'assistant' && m.intent)?.intent;
  const current = lastIntent ? readIntent(lastIntent) : DEFAULT_INTENT;
  const clean = scrub(text);
  const request = buildPlanningRequest({ vocab, current, history: history.map((m) => ({ role: m.role, text: m.text })), message: clean });

  const { apiKey, models } = config();
  let answer: unknown;
  let model = models[0];
  let trail: AttemptLog[] = [];
  try {
    const res = await callGeminiChain({ apiKey, models, body: request, timeoutMs: 25_000, maxCalls: 4, budgetMs: 45_000 });
    trail = res.trail;
    model = res.model;
    const out = geminiAnswerText(res.body);
    if (!out) throw new GeminiError('GEMINI_EMPTY', 'Gemini returned no answer.', 200, trail.length, trail);
    try {
      answer = JSON.parse(out);
    } catch {
      throw new GeminiError('GEMINI_BAD_RESPONSE', 'Gemini’s answer was not valid JSON.', 200, trail.length, trail);
    }
  } catch (err) {
    const e = err instanceof GeminiError ? err : new GeminiError('GEMINI_UNKNOWN', 'Gemini call failed.', null, trail.length, trail);
    logTrail('failed', e.trail);
    const busy = e.code === 'GEMINI_BUSY';
    throw new HttpError(busy ? 503 : 502, e.code, busy ? e.message : `${e.message} Nothing was changed - your message is kept, try again.`, busy);
  }
  logTrail('answered', trail);

  const checked = validatePlanningAnswer(answer, vocab, current);
  let convId = conversationId;
  if (!convId) {
    const { data: userData } = await db.auth.getUser();
    const made = await db.from('planning_conversations').insert({ plan_id: planId, created_by: userData.user?.email ?? null }).select('id').single();
    if (made.error) throw new Error(`Could not start the conversation: ${made.error.message}`);
    convId = made.data.id as string;
  }
  const rec = await db.rpc('planning_record_turn', {
    p_conversation_id: convId,
    p_expected_count: expectedCount,
    p_request_id: requestId,
    p_manager_text: clean,
    p_assistant: {
      text: checked.reply,
      intent: checked.clarification ? null : checked.intent,
      intent_changes: checked.changes,
      clarification: checked.clarification,
      unknown_names: checked.unknownNames,
      model,
      attempts: trail.length,
    },
  });
  if (rec.error) {
    if (/moved on/.test(rec.error.message)) throw new HttpError(409, 'CONFLICT', `${rec.error.message} Your text is kept.`);
    throw new HttpError(409, 'STORE_FAILED', rec.error.message.slice(0, 300));
  }
  const r = rec.data as { manager_message_id: string; assistant_message_id: string; replayed: boolean };
  return turnResult(db, convId, [r.manager_message_id, r.assistant_message_id], r.replayed ? 'replayed' : checked.clarification ? 'question' : 'instruction');
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });
  if (req.method !== 'POST') return json({ ok: false, error: 'Method not allowed. Use POST.' }, 405);

  let db: SupabaseClient;
  try {
    db = await assertManager(req);
  } catch (err) {
    if (err instanceof UnauthorizedError) return json({ ok: false, error: err.message }, 403);
    return json({ ok: false, error: 'Authorization check failed.' }, 500);
  }
  if (Deno.env.get('GEMINI_PLANNING_ENABLED') !== 'true') {
    return json({ ok: false, code: 'DISABLED', error: 'The planning assistant is switched off.' }, 503);
  }
  let body: Record<string, unknown>;
  try {
    const parsed = await req.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    body = parsed as Record<string, unknown>;
  } catch {
    return json({ ok: false, code: 'BAD_REQUEST', error: 'The request body must be a JSON object.' }, 400);
  }
  try {
    if (body.action !== 'message') return json({ ok: false, code: 'BAD_REQUEST', error: 'Unknown action.' }, 400);
    return json(await message(db, body), 200);
  } catch (err) {
    if (err instanceof HttpError) return json({ ok: false, code: err.code, error: err.message, ...(err.retryable ? { retryable: true } : {}) }, err.status);
    const msg = err instanceof Error ? err.message.slice(0, 300) : 'Unexpected error.';
    return json({ ok: false, code: 'INTERNAL', error: msg }, 500);
  }
});
