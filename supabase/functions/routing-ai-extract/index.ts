// routing-ai-extract - Routing Planner phase 3. Asks Gemini for a job's routing facts from its own ALLOWLISTED text and
// stores the checked answer as SUGGESTIONS for the manager to accept, edit or reject. Nothing is applied automatically.
//
// POST { action: 'extract', jobId, requestId }   (manager only)
//
// Safety, in order:
//   1. Active manager only (assertManager: the caller's own JWT; every read and write below runs under their RLS).
//   2. Kill switch: does nothing unless GEMINI_EXTRACTION_ENABLED is exactly "true". The key (GEMINI_API_KEY) is a function
//      secret; it is sent only in a request header to Google and never returned, logged or stored.
//   3. Test records only until approved: unless GEMINI_ALLOW_REAL_DATA is exactly "true", only jobs at ZZ test buildings are
//      sent (free-tier content may be used by Google to improve its products; Luke has not approved that for real data).
//   4. The payload is built from the allowlist in _shared/routingAiExtraction.ts and scrubbed; job notes only when
//      GEMINI_INCLUDE_JOB_NOTES is exactly "true".
//   5. Idempotent: the same requestId returns the same run; an unchanged job (same input hash, model and prompt version) is
//      not sent again. Gemini is retried only on rate limits / Google-side failures, a few times at most.
//   6. The answer is validated on the server; a value without a word-for-word quote is never stored as a suggestion.
import { corsHeaders } from 'npm:@supabase/supabase-js@2/cors';
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { assertManager, UnauthorizedError } from '../_shared/auth.ts';
import { callGeminiChain, GeminiError, geminiOnce, type AttemptLog } from '../_shared/geminiClient.ts';
import {
  ALLOWED_SOURCES, buildGeminiRequest, buildSources, DEFAULT_GEMINI_MODEL, DIAGNOSE_CAPABILITIES, DIAGNOSE_EXPECTED, DIAGNOSE_RECORD, FALLBACK_GEMINI_MODELS, geminiAnswerText, isPinnedModel, PROMPT_VERSION,
  validateExtraction, type CapabilityRef, type ExtractionRecord,
} from '../_shared/routingAiExtraction.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUGGESTION_SELECT = 'id, run_id, job_id, field, value, status, confidence, evidence, reason, review_state, accepted_value, reviewed_by, reviewed_at, created_at';

class HttpError extends Error {
  constructor(public status: number, public code: string, message: string, public retryable = false) {
    super(message);
  }
}

/** Key from the secret (trimmed: a pasted key can carry a stray newline) and the pinned model chain. */
function config(): { apiKey: string; models: string[] } {
  const apiKey = Deno.env.get('GEMINI_API_KEY')?.trim();
  const primary = Deno.env.get('GEMINI_MODEL') || DEFAULT_GEMINI_MODEL;
  const fallbacks = (Deno.env.get('GEMINI_FALLBACK_MODELS') ?? '').split(',').map((m) => m.trim()).filter(Boolean);
  const models = [...new Set([primary, ...(fallbacks.length ? fallbacks : FALLBACK_GEMINI_MODELS)])].slice(0, 4);
  if (!apiKey) throw new HttpError(500, 'NOT_CONFIGURED', 'AI suggestions are not set up (no Gemini key).');
  if (!models.every(isPinnedModel)) throw new HttpError(500, 'NOT_CONFIGURED', 'A configured Gemini model is not a pinned stable model.');
  return { apiKey, models };
}

const trailText = (trail: AttemptLog[]) => trail.map((t) => `${t.model} ${t.httpStatus ?? t.status} ${t.ms}ms`).join('; ');
/** One log line per extraction: the models tried, their status and timing. Never the key, the prompt or the job text. */
function logTrail(runId: string, outcome: string, trail: AttemptLog[]) {
  console.log(JSON.stringify({ fn: 'routing-ai-extract', runId, outcome, attempts: trail.map((t) => ({ model: t.model, http: t.httpStatus, status: t.status, ms: t.ms, quota: t.quota })) }));
}

/**
 * diagnose (manager only): which models this key can see, and the SAME extraction prompt and schema run on built-in
 * SYNTHETIC ZZ text against each candidate - status, time, Google's status/quota ids, and how many expected facts came back.
 * Nothing is stored; no database record is read.
 */
async function diagnose(body: Record<string, unknown>) {
  const { apiKey, models: chain } = config();
  const requested = Array.isArray(body.models) ? (body.models as unknown[]).filter((m): m is string => typeof m === 'string') : [];
  const models = [...new Set(requested.length ? requested : chain)].slice(0, 6);
  if (!models.every(isPinnedModel)) throw new HttpError(400, 'BAD_REQUEST', 'Only pinned stable model names can be tested.');
  const trials = Math.min(Math.max(Number(body.trials) || 1, 1), 3);
  const listed = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', { headers: { 'x-goog-api-key': apiKey } });
  const list = listed.ok ? ((await listed.json()) as { models?: { name: string; supportedGenerationMethods?: string[]; inputTokenLimit?: number }[] }).models ?? [] : [];
  const sources = buildSources(DIAGNOSE_RECORD, { includeJobNotes: false });
  const request = buildGeminiRequest(sources, DIAGNOSE_CAPABILITIES);
  const out = [];
  for (const model of models) {
    const info = list.find((m) => m.name === `models/${model}`);
    const runs = [];
    for (let i = 0; i < trials; i += 1) {
      if (i > 0) await new Promise((r) => setTimeout(r, 2000));
      const r = await geminiOnce({ apiKey, model, body: request, timeoutMs: 40_000 });
      let found: string[] = [];
      let invented: string[] = [];
      if (r.ok) {
        const text = geminiAnswerText(r.body);
        let parsed: unknown = null;
        try { parsed = text ? JSON.parse(text) : null; } catch { /* reported below */ }
        const sugg = parsed ? validateExtraction(parsed, sources, DIAGNOSE_CAPABILITIES.map((c) => c.code)) : [];
        const same = (a: unknown, b: unknown) => JSON.stringify(a, Object.keys((a ?? {}) as object).sort()) === JSON.stringify(b, Object.keys((b ?? {}) as object).sort());
        found = sugg.filter((s) => DIAGNOSE_EXPECTED[s.field] !== null && same(s.value, DIAGNOSE_EXPECTED[s.field])).map((s) => s.field);
        invented = sugg.filter((s) => DIAGNOSE_EXPECTED[s.field] === null && s.value !== null).map((s) => s.field);
        runs.push({ ...r.log, json: parsed !== null, found: `${found.length}/6`, invented });
      } else runs.push(r.log);
    }
    out.push({ model, listed: !!info, generateContent: info?.supportedGenerationMethods?.includes('generateContent') ?? null, inputTokenLimit: info?.inputTokenLimit ?? null, runs });
  }
  console.log(JSON.stringify({ fn: 'routing-ai-extract', action: 'diagnose', results: out.map((o) => ({ model: o.model, runs: o.runs.map((r) => [r.httpStatus, r.status, r.ms]) })) }));
  return { ok: true, listStatus: listed.status, chain, results: out };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const one = <T>(x: T | T[] | null | undefined): T | null => (Array.isArray(x) ? x[0] ?? null : x ?? null);

async function currentSuggestions(db: SupabaseClient, jobId: string) {
  const { data, error } = await db.from('routing_field_suggestions').select(SUGGESTION_SELECT).eq('job_id', jobId).eq('review_state', 'pending');
  if (error) throw new Error(`Could not read suggestions: ${error.message}`);
  return data ?? [];
}

async function runResult(db: SupabaseClient, run: { id: string; job_id: string; status: string; error_code: string | null; error: string | null }, outcome: string) {
  if (run.status === 'running') throw new HttpError(409, 'IN_PROGRESS', 'This request is still being processed. Try again in a moment.');
  if (run.status === 'failed') return { ok: false, outcome, runId: run.id, code: run.error_code, error: run.error };
  const { data, error } = await db.from('routing_field_suggestions').select(SUGGESTION_SELECT).eq('run_id', run.id);
  if (error) throw new Error(`Could not read suggestions: ${error.message}`);
  return { ok: true, outcome, runId: run.id, suggestions: data ?? [] };
}

async function extract(db: SupabaseClient, body: Record<string, unknown>) {
  const jobId = typeof body.jobId === 'string' ? body.jobId : '';
  const requestId = typeof body.requestId === 'string' ? body.requestId : '';
  if (!UUID.test(jobId) || !UUID.test(requestId)) throw new HttpError(400, 'BAD_REQUEST', 'jobId and requestId must be ids.');

  const { apiKey, models } = config();
  const model = models[0];

  // Replay: the same request id never makes a second call.
  const prior = await db.from('routing_ai_runs').select('id, job_id, status, error_code, error').eq('request_id', requestId).maybeSingle();
  if (prior.error) throw new Error(`Could not check the request: ${prior.error.message}`);
  if (prior.data) return runResult(db, prior.data, 'replayed');

  // Read ONLY the allowlisted columns (plus the building name, used for the test-record check and never sent).
  const { data: job, error: jobError } = await db
    .from('jobs')
    .select('id, building_id, job_summary, job_type, frequency_type, job_notes, lifecycle_status, buildings ( name, extra_requirements ), schedules ( notes )')
    .eq('id', jobId)
    .maybeSingle();
  if (jobError) throw new Error(`Could not read the job: ${jobError.message}`);
  if (!job) throw new HttpError(404, 'NOT_FOUND', 'That job does not exist.');
  const building = one(job.buildings as { name: string | null; extra_requirements: string | null } | null);
  if (Deno.env.get('GEMINI_ALLOW_REAL_DATA') !== 'true' && !/^ZZ/.test(building?.name ?? '')) {
    throw new HttpError(409, 'REAL_DATA_BLOCKED', 'AI suggestions are switched on for test records (ZZ buildings) only until sending real job text to Gemini has been approved.');
  }
  const { data: visits, error: visitsError } = await db
    .from('visits')
    .select('scheduled_date, reports!inner ( review_status, work_carried_out, technician_notes )')
    .eq('job_id', jobId)
    .eq('reports.review_status', 'approved')
    .order('scheduled_date', { ascending: false })
    .limit(5);
  if (visitsError) throw new Error(`Could not read reports: ${visitsError.message}`);
  // The building's routing notes only - never building_access (key safes, keyholders, parking) or anything else.
  const { data: routing, error: routingError } = await db.from('building_routing').select('notes').eq('building_id', job.building_id).maybeSingle();
  if (routingError) throw new Error(`Could not read the building's routing notes: ${routingError.message}`);
  const { data: caps, error: capsError } = await db.from('capabilities').select('code, label, kind').eq('is_active', true).order('code');
  if (capsError) throw new Error(`Could not read the equipment list: ${capsError.message}`);

  const record: ExtractionRecord = {
    job_summary: job.job_summary,
    job_type: job.job_type,
    frequency_type: job.frequency_type,
    job_notes: job.job_notes,
    schedule_notes: one(job.schedules as { notes: string | null } | null)?.notes ?? null,
    extra_requirements: building?.extra_requirements ?? null,
    building_routing_notes: (routing as { notes: string | null } | null)?.notes ?? null,
    reports: (visits ?? []).map((v) => one(v.reports as { work_carried_out: string | null; technician_notes: string | null } | null)).filter((r): r is NonNullable<typeof r> => !!r),
  };
  const sources = buildSources(record, { includeJobNotes: Deno.env.get('GEMINI_INCLUDE_JOB_NOTES') === 'true' });
  if (!sources.some((s) => s.source !== 'jobs.frequency_type' && s.source !== 'jobs.job_type')) {
    throw new HttpError(422, 'NO_TEXT', 'This job has no text to read routing details from.');
  }
  const capabilities = (caps ?? []) as CapabilityRef[];
  const requestBody = buildGeminiRequest(sources, capabilities);
  const inputHash = await sha256(JSON.stringify({ model, PROMPT_VERSION, sources, capabilities }));

  // Unchanged since the last successful run: return what is pending, no new call.
  const same = await db.from('routing_ai_runs').select('id').eq('job_id', jobId).eq('input_hash', inputHash).eq('status', 'succeeded').limit(1);
  if (same.error) throw new Error(`Could not check earlier runs: ${same.error.message}`);
  if ((same.data ?? []).length > 0) {
    return { ok: true, outcome: 'unchanged', runId: same.data![0].id, suggestions: await currentSuggestions(db, jobId) };
  }

  const { data: userData } = await db.auth.getUser();
  const inputFields = [...new Set(sources.map((s) => s.source.replace(/#\d+$/, '')))].filter((f) => (ALLOWED_SOURCES as readonly string[]).includes(f));
  const inserted = await db
    .from('routing_ai_runs')
    .insert({ request_id: requestId, job_id: jobId, model, prompt_version: PROMPT_VERSION, input_hash: inputHash, input_fields: inputFields, status: 'running', created_by: userData.user?.email ?? null })
    .select('id, job_id, status, error_code, error')
    .single();
  if (inserted.error) {
    if (inserted.error.code === '23505') {
      const again = await db.from('routing_ai_runs').select('id, job_id, status, error_code, error').eq('request_id', requestId).single();
      if (again.data) return runResult(db, again.data, 'replayed');
    }
    throw new Error(`Could not record the request: ${inserted.error.message}`);
  }
  const runId = inserted.data.id as string;
  const finish = (patch: Record<string, unknown>) =>
    db.from('routing_ai_runs').update({ ...patch, finished_at: new Date().toISOString() }).eq('id', runId);

  let answer: unknown;
  let attempts = 0;
  let usedModel = model;
  let trail: AttemptLog[] = [];
  try {
    const res = await callGeminiChain({ apiKey, models, body: requestBody, timeoutMs: 25_000, maxCalls: 4, budgetMs: 45_000 });
    trail = res.trail;
    attempts = trail.length;
    usedModel = res.model;
    const text = geminiAnswerText(res.body);
    if (!text) throw new GeminiError('GEMINI_EMPTY', 'Gemini returned no answer.', 200, attempts, trail);
    try {
      answer = JSON.parse(text);
    } catch {
      throw new GeminiError('GEMINI_BAD_RESPONSE', 'Gemini’s answer was not valid JSON.', 200, attempts, trail);
    }
  } catch (err) {
    const e = err instanceof GeminiError ? err : new GeminiError('GEMINI_UNKNOWN', 'Gemini call failed.', null, attempts, trail);
    logTrail(runId, 'failed', e.trail);
    await finish({ status: 'failed', error_code: e.code, error: `${e.message} [${trailText(e.trail)}]`.slice(0, 1000), attempts: e.trail.length || e.attempts, model: e.trail.at(-1)?.model ?? model });
    // Busy / rate-limited is temporary: 503 with retryable, so the screen says "try again" (the form is untouched).
    const busy = e.code === 'GEMINI_BUSY';
    throw new HttpError(busy ? 503 : 502, e.code, busy ? e.message : `${e.message} Nothing was changed - try again later.`, busy);
  }
  logTrail(runId, 'succeeded', trail);

  const suggestions = validateExtraction(answer, sources, capabilities.map((c) => c.code));
  // The new answer replaces whatever was still waiting for review for this job.
  const sup = await db.from('routing_field_suggestions').update({ review_state: 'superseded' }).eq('job_id', jobId).eq('review_state', 'pending');
  if (sup.error) {
    await finish({ status: 'failed', error_code: 'STORE_FAILED', error: sup.error.message.slice(0, 900), attempts });
    throw new Error(`Could not replace earlier suggestions: ${sup.error.message}`);
  }
  const rows = suggestions.map((s) => ({
    run_id: runId, job_id: jobId, field: s.field, value: s.value, status: s.status, confidence: s.confidence, evidence: s.evidence, reason: s.reason,
  }));
  const ins = await db.from('routing_field_suggestions').insert(rows).select(SUGGESTION_SELECT);
  if (ins.error) {
    await finish({ status: 'failed', error_code: 'STORE_FAILED', error: ins.error.message.slice(0, 900), attempts });
    throw new HttpError(409, 'STORE_FAILED', 'The suggestions could not be saved (another request for this job may have finished at the same time). Refresh and try again.');
  }
  await finish({
    status: 'succeeded', attempts, model: usedModel, suggestion_count: suggestions.filter((s) => s.status !== 'missing').length,
    validated_output: suggestions,
  });
  return { ok: true, outcome: 'extracted', runId, suggestions: ins.data ?? [] };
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
  if (Deno.env.get('GEMINI_EXTRACTION_ENABLED') !== 'true') {
    return json({ ok: false, code: 'DISABLED', error: 'AI suggestions are switched off.' }, 503);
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
    if (body.action === 'diagnose') return json(await diagnose(body), 200);
    if (body.action !== 'extract') return json({ ok: false, code: 'BAD_REQUEST', error: 'Unknown action.' }, 400);
    return json(await extract(db, body), 200);
  } catch (err) {
    if (err instanceof HttpError) return json({ ok: false, code: err.code, error: err.message, ...(err.retryable ? { retryable: true } : {}) }, err.status);
    // Never echo anything that could carry a secret; database messages are safe, but keep them short.
    const message = err instanceof Error ? err.message.slice(0, 300) : 'Unexpected error.';
    return json({ ok: false, code: 'INTERNAL', error: message }, 500);
  }
});
