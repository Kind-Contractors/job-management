// routing-ai-plan - Routing Planner planning assistant (Organise tab). Turns the manager's message into a CHECKED planning
// instruction and records the turn. It never changes the plan: the app computes the geographic proposal from the
// instruction (JMS does all distance/date work) and the manager applies it with Save groups.
//
// POST { action: 'message', planId, conversationId?, expectedCount, requestId, message, provider? }   (manager only)
//
// AI provider (_shared/planningProviders.ts): the manager's choice in the Organise panel, sent as `provider`
// ("gemini" | "claude" | "auto"). A request without one (an older app) uses PLANNING_AI_PROVIDER (unset = "gemini"); any
// other value is refused (400). The modes:
//   "gemini" (default when unset) - Gemini only (GEMINI_API_KEY, its model chain);
//   "claude"                      - Claude only (ANTHROPIC_API_KEY, CLAUDE_PLANNING_MODEL, default claude-opus-5-5;
//                                   ANTHROPIC_WORKSPACE_ID only for a key that is not scoped to a workspace);
//   "auto"                        - Gemini first; Claude only when Gemini failed TRANSIENTLY (busy, rate limited,
//                                   unavailable). Needs both keys. Never falls back on a bad request, auth error,
//                                   refusal or malformed answer.
// Both providers get the same prompt and their answers go through the same validation, so the result is the same checked
// PlanningIntent whichever answered. The response says which provider and model answered and whether it fell back.
//
// Safety, in order:
//   1. Active manager only (assertManager: the caller's own JWT; every read and write below runs under their RLS).
//   2. Kill switch: does nothing unless GEMINI_PLANNING_ENABLED is exactly "true" (the assistant's one switch, whichever
//      provider is used). Keys are only ever sent in a request header to the provider - never returned, logged or stored.
//   3. Test records only until approved, per provider: unless GEMINI_ALLOW_REAL_DATA / CLAUDE_ALLOW_REAL_DATA is exactly
//      "true", only plans whose clients are all ZZ test clients are sent to that provider (client and area names are what
//      it sees). In "auto", Claude is simply not used as the fallback for a real plan until it is approved.
//   4. What is sent: the plan's area names, client names, period, the current instruction and the conversation (scrubbed of
//      codes, phone numbers and e-mail addresses). Never addresses, postcodes, coordinates, prices or job text.
//   5. The answer is validated against that vocabulary (_shared/planningIntent.ts): unknown names/dates -> a question, the
//      instruction unchanged. Provider busy -> 503 retryable and NOTHING is stored (the manager's text stays on screen).
//   6. One transaction per turn (planning_record_turn): refused if the conversation moved on; the same requestId replays.
import { corsHeaders } from 'npm:@supabase/supabase-js@2/cors';
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { assertManager, UnauthorizedError } from '../_shared/auth.ts';
import type { AttemptLog } from '../_shared/geminiClient.ts';
import { DEFAULT_GEMINI_MODEL, FALLBACK_GEMINI_MODELS, isPinnedModel, scrub } from '../_shared/routingAiExtraction.ts';
import {
  buildPlanningPrompt, DEFAULT_INTENT, MAX_MESSAGE_LENGTH, providerOfModel, readIntent, validatePlanningAnswer, type PlanningVocabulary,
} from '../_shared/planningIntent.ts';
import {
  claudeProvider, geminiProvider, PROVIDER_LABEL, ProviderError, runPlanningProviders, type PlanningProvider, type PlanningRun,
  type ProviderMode, type ProviderName,
} from '../_shared/planningProviders.ts';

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

/** Claude's default planning model; CLAUDE_PLANNING_MODEL overrides it (a plain model id, e.g. claude-haiku-5-5). */
export const DEFAULT_CLAUDE_PLANNING_MODEL = 'claude-opus-5-5';
const CLAUDE_MODEL = /^claude-[a-z0-9][a-z0-9.-]*$/;

const isMode = (v: unknown): v is ProviderMode => v === 'gemini' || v === 'claude' || v === 'auto';

/**
 * The mode for this request: the manager's choice (`provider`, already checked) or, without one, PLANNING_AI_PROVIDER
 * (unset = 'gemini', the behaviour before Claude was added). The keys, real-data approvals and kill switch apply whichever
 * provider is chosen.
 */
function providerMode(requested: ProviderMode | null): ProviderMode {
  if (requested) return requested;
  const v = (Deno.env.get('PLANNING_AI_PROVIDER') ?? '').trim().toLowerCase();
  if (!v) return 'gemini';
  if (v === 'gemini' || v === 'claude' || v === 'auto') return v;
  throw new HttpError(500, 'NOT_CONFIGURED', 'PLANNING_AI_PROVIDER must be "gemini", "claude" or "auto".');
}

function gemini(budgetMs: number): PlanningProvider {
  const apiKey = Deno.env.get('GEMINI_API_KEY')?.trim();
  const primary = Deno.env.get('GEMINI_MODEL') || DEFAULT_GEMINI_MODEL;
  const fallbacks = (Deno.env.get('GEMINI_PLANNING_FALLBACK_MODELS') ?? '').split(',').map((m) => m.trim()).filter(Boolean);
  const models = [...new Set([primary, ...(fallbacks.length ? fallbacks : PLANNING_FALLBACK_MODELS)])].slice(0, 4);
  if (!apiKey) throw new HttpError(500, 'NOT_CONFIGURED', 'The planning assistant is not set up (no Gemini key).');
  if (!models.every(isPinnedModel)) throw new HttpError(500, 'NOT_CONFIGURED', 'A configured Gemini model is not a pinned stable model.');
  return geminiProvider({ apiKey, models, budgetMs });
}

function claude(): PlanningProvider {
  const apiKey = Deno.env.get('ANTHROPIC_API_KEY')?.trim();
  const model = (Deno.env.get('CLAUDE_PLANNING_MODEL') || DEFAULT_CLAUDE_PLANNING_MODEL).trim();
  if (!apiKey) throw new HttpError(500, 'NOT_CONFIGURED', 'The planning assistant is not set up for Claude (no Anthropic key).');
  if (!CLAUDE_MODEL.test(model)) throw new HttpError(500, 'NOT_CONFIGURED', 'The configured Claude model is not a valid model id.');
  // Only for a key not scoped to a workspace (Anthropic then requires the workspace id with every request).
  const workspaceId = Deno.env.get('ANTHROPIC_WORKSPACE_ID')?.trim() || undefined;
  return claudeProvider({ apiKey, model, timeoutMs: 40_000, maxRetries: 1, workspaceId });
}

/** Test plans only (all clients ZZ) unless sending real client names to this provider has been approved. */
const allowedFor = (p: ProviderName, vocab: PlanningVocabulary) =>
  Deno.env.get(p === 'gemini' ? 'GEMINI_ALLOW_REAL_DATA' : 'CLAUDE_ALLOW_REAL_DATA') === 'true' || vocab.clients.every((c) => /^ZZ/i.test(c));

/** One log line per turn: outcome, provider and the models tried. Never the key, the message or any name. */
function logTrail(outcome: string, provider: string, trail: AttemptLog[], fellBack = false) {
  console.log(JSON.stringify({ fn: 'routing-ai-plan', outcome, provider, fellBack, attempts: trail.map((t) => ({ model: t.model, http: t.httpStatus, status: t.status, ms: t.ms, quota: t.quota, ...(t.model.startsWith('claude-') && t.message ? { message: t.message } : {}) })) }));
}

/** Which provider answered a turn - returned with every turn so the app can show it. */
interface ProviderInfo {
  name: ProviderName | null;
  model: string | null;
  mode: ProviderMode | null;
  fellBack: boolean;
  fallbackReason: string | null;
}

/**
 * The HTTP error for a provider failure. Gemini's failures keep exactly their previous codes and wording (GEMINI_BUSY ->
 * 503 retryable with its own message; anything else -> 502 "... try again.").
 */
function providerFailure(e: ProviderError): HttpError {
  if (e.provider === 'gemini' && e.kind !== 'transient') return new HttpError(502, e.code, `${e.message} Nothing was changed - your message is kept, try again.`);
  if (e.kind === 'transient') {
    const code = e.provider === 'both' ? 'PLANNING_AI_BUSY' : e.provider === 'gemini' ? 'GEMINI_BUSY' : 'CLAUDE_BUSY';
    const tail = e.provider === 'gemini' ? '' : ' Nothing was changed and nothing you entered is lost - try again in a minute or two.';
    return new HttpError(503, code, `${e.message}${tail}`, true);
  }
  const tail = e.kind === 'malformed' ? ' Nothing was changed - your message is kept, try again.' : ' Nothing was changed - your message is kept.';
  return new HttpError(502, e.code, `${e.message}${tail}`);
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
}

const one = <T>(x: T | T[] | null | undefined): T | null => (Array.isArray(x) ? x[0] ?? null : x ?? null);

async function turnResult(db: SupabaseClient, conversationId: string, ids: string[], outcome: string, run?: PlanningRun) {
  const { data, error } = await db.from('planning_messages').select(MESSAGE_SELECT).in('id', ids).order('seq');
  if (error) throw new Error(`Could not read the conversation: ${error.message}`);
  const conv = await db.from('planning_conversations').select('message_count').eq('id', conversationId).single();
  // A replayed turn reports the provider from its stored model (whether it fell back is only known for a live turn).
  const storedModel = ((data ?? []).find((m) => m.role === 'assistant')?.model as string | null | undefined) ?? null;
  const provider: ProviderInfo = run
    ? { name: run.provider, model: run.model, mode: run.mode, fellBack: run.fellBack, fallbackReason: run.fallbackReason }
    : { name: providerOfModel(storedModel), model: storedModel, mode: null, fellBack: false, fallbackReason: null };
  return { ok: true, outcome, conversationId, messageCount: conv.data?.message_count ?? null, messages: data ?? [], provider };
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
  if (body.provider != null && !isMode(body.provider)) throw new HttpError(400, 'BAD_REQUEST', 'provider must be "gemini", "claude" or "auto".');
  const requested = isMode(body.provider) ? body.provider : null;
  if (text.length > MAX_MESSAGE_LENGTH) throw new HttpError(400, 'BAD_REQUEST', `Keep a message under ${MAX_MESSAGE_LENGTH} characters.`);

  // Replay: the same request id never makes a second provider call.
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
  const mode = providerMode(requested);
  const primary: ProviderName = mode === 'claude' ? 'claude' : 'gemini';
  if (!allowedFor(primary, vocab)) {
    throw new HttpError(409, 'REAL_DATA_BLOCKED', `The planning assistant is switched on for test plans (ZZ clients only) until sending client and area names to ${PROVIDER_LABEL[primary]} has been approved.`);
  }
  // Keys and models are checked before anything is sent; in "auto" both providers must be set up.
  const providers: { gemini?: PlanningProvider; claude?: PlanningProvider } = {};
  if (mode !== 'claude') providers.gemini = gemini(mode === 'auto' ? 30_000 : 45_000);
  let noFallbackNote: string | undefined;
  if (mode !== 'gemini') {
    const c = claude();
    if (mode === 'claude' || allowedFor('claude', vocab)) providers.claude = c;
    else noFallbackNote = 'Claude is not used as the fallback for real client names until that has been approved';
  }

  const lastIntent = [...history].reverse().find((m) => m.role === 'assistant' && m.intent)?.intent;
  const current = lastIntent ? readIntent(lastIntent) : DEFAULT_INTENT;
  const clean = scrub(text);
  const prompt = buildPlanningPrompt({ vocab, current, history: history.map((m) => ({ role: m.role, text: m.text })), message: clean });

  let run: PlanningRun;
  try {
    run = await runPlanningProviders(mode, providers, prompt, noFallbackNote);
  } catch (err) {
    const e = err instanceof ProviderError ? err : new ProviderError(primary, 'permanent', 'PLANNING_AI_UNKNOWN', 'The AI provider call failed.');
    logTrail('failed', e.provider, e.trail);
    throw providerFailure(e);
  }
  logTrail('answered', run.provider, run.trail, run.fellBack);

  // The same check whichever provider answered.
  const checked = validatePlanningAnswer(run.answer, vocab, current);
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
      model: run.model,
      attempts: run.trail.length,
    },
  });
  if (rec.error) {
    if (/moved on/.test(rec.error.message)) throw new HttpError(409, 'CONFLICT', `${rec.error.message} Your text is kept.`);
    throw new HttpError(409, 'STORE_FAILED', rec.error.message.slice(0, 300));
  }
  const r = rec.data as { manager_message_id: string; assistant_message_id: string; replayed: boolean };
  return turnResult(db, convId, [r.manager_message_id, r.assistant_message_id], r.replayed ? 'replayed' : checked.clarification ? 'question' : 'instruction', run);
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
