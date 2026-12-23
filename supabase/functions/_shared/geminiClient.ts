// Gemini generateContent client for the routing extraction. The key goes in the x-goog-api-key header (never the URL,
// so it cannot appear in a logged URL) and never into an error message or log line.
//
// MODEL CHAIN (measured on DEV, 2026-12-03: the free-tier models answer 503 "high demand" for minutes at a time, and
// retrying the SAME busy model straight away only adds waiting). Policy:
//   * 503 overloaded / 429 rate- or quota-limited -> go straight to the next model (no same-model retry);
//   * 500 / 502 / 504 / network / timeout          -> one retry on the same model after 1 s, then the next model;
//   * 404 model not found                           -> next model (a configuration problem, recorded);
//   * 400 / 401 / 403                               -> stop: the request or the key is wrong, no model will do better.
//   At most `maxCalls` calls and `budgetMs` in total, then GEMINI_BUSY ("try again shortly") - nothing is changed.
// Every attempt is returned (model, status, Google's status, milliseconds, quota ids) for the log and the run record.

export class GeminiError extends Error {
  constructor(public code: string, message: string, public httpStatus: number | null, public attempts: number, public trail: AttemptLog[] = []) {
    super(message);
    this.name = 'GeminiError';
  }
}

export interface AttemptLog {
  model: string;
  httpStatus: number | null;
  /** Google's status string (UNAVAILABLE, RESOURCE_EXHAUSTED, ...) or TIMEOUT / NETWORK / OK. */
  status: string;
  ms: number;
  /** Quota ids from a 429's details, e.g. "GenerateRequestsPerDayPerProjectPerModel-FreeTier". */
  quota?: string[];
  message?: string;
}

export interface OnceResult {
  ok: boolean;
  log: AttemptLog;
  body: unknown;
}

const CODE_BY_STATUS: Record<number, string> = {
  400: 'GEMINI_BAD_REQUEST', 401: 'GEMINI_AUTH', 403: 'GEMINI_AUTH', 404: 'GEMINI_MODEL_NOT_FOUND',
  429: 'GEMINI_RATE_LIMITED', 500: 'GEMINI_SERVER_ERROR', 502: 'GEMINI_BAD_GATEWAY', 503: 'GEMINI_UNAVAILABLE', 504: 'GEMINI_TIMEOUT',
};
export const geminiCode = (log: AttemptLog) =>
  log.httpStatus == null ? (log.status === 'TIMEOUT' ? 'GEMINI_TIMEOUT' : 'GEMINI_NETWORK') : CODE_BY_STATUS[log.httpStatus] ?? `GEMINI_HTTP_${log.httpStatus}`;

/** One generateContent call. Never throws. */
export async function geminiOnce(opts: { apiKey: string; model: string; body: Record<string, unknown>; timeoutMs?: number; fetchImpl?: typeof fetch }): Promise<OnceResult> {
  const doFetch = opts.fetchImpl ?? fetch;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(opts.model)}:generateContent`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 30_000);
  const t0 = Date.now();
  try {
    const res = await doFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': opts.apiKey },
      body: JSON.stringify(opts.body),
      signal: controller.signal,
    });
    const text = await res.text();
    let body: unknown = null;
    try { body = JSON.parse(text); } catch { /* not JSON */ }
    const err = (body as { error?: { status?: string; message?: string; details?: { violations?: { quotaId?: string }[] }[] } } | null)?.error;
    const quota = (err?.details ?? []).flatMap((d) => (d.violations ?? []).map((v) => v.quotaId).filter((q): q is string => !!q));
    return {
      ok: res.ok && body !== null,
      body,
      log: {
        model: opts.model, httpStatus: res.status, status: res.ok ? (body !== null ? 'OK' : 'BAD_JSON') : err?.status ?? `HTTP_${res.status}`, ms: Date.now() - t0,
        ...(quota.length ? { quota } : {}), ...(err?.message ? { message: err.message.slice(0, 200) } : {}),
      },
    };
  } catch (e) {
    const aborted = (e as { name?: string })?.name === 'AbortError';
    return { ok: false, body: null, log: { model: opts.model, httpStatus: null, status: aborted ? 'TIMEOUT' : 'NETWORK', ms: Date.now() - t0 } };
  } finally {
    clearTimeout(timer);
  }
}

export interface ChainOptions {
  apiKey: string;
  models: string[];
  body: Record<string, unknown>;
  timeoutMs?: number;
  maxCalls?: number;
  budgetMs?: number;
  sleep?: (ms: number) => Promise<void>;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/** Tries the models in order under the policy above. Returns the first good answer and every attempt made. */
export async function callGeminiChain(opts: ChainOptions): Promise<{ body: unknown; model: string; trail: AttemptLog[] }> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const maxCalls = opts.maxCalls ?? 5;
  const budget = opts.budgetMs ?? 45_000;
  const start = now();
  const trail: AttemptLog[] = [];
  const outOfBudget = () => trail.length >= maxCalls || now() - start >= budget;
  for (const model of opts.models) {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (outOfBudget()) break;
      const timeoutMs = Math.max(5_000, Math.min(opts.timeoutMs ?? 30_000, budget - (now() - start)));
      const r = await geminiOnce({ apiKey: opts.apiKey, model, body: opts.body, timeoutMs, fetchImpl: opts.fetchImpl });
      trail.push(r.log);
      if (r.ok) return { body: r.body, model, trail };
      const s = r.log.httpStatus;
      if (s === 400 || s === 401 || s === 403) {
        throw new GeminiError(geminiCode(r.log), `Gemini refused the request${r.log.message ? `: ${r.log.message}` : ''}.`, s, trail.length, trail);
      }
      if (s === 200) throw new GeminiError('GEMINI_BAD_RESPONSE', 'Gemini returned something that is not JSON.', 200, trail.length, trail);
      const transient = s === 500 || s === 502 || s === 504 || s === null;
      if (transient && attempt === 1 && !outOfBudget()) { await sleep(1000); continue; }
      break; // 503 / 429 / 404, or a transient failure already retried: next model
    }
    if (outOfBudget()) break;
  }
  const last = trail[trail.length - 1];
  const tried = [...new Set(trail.map((t) => t.model))].join(', ');
  const allLimited = trail.length > 0 && trail.every((t) => t.httpStatus === 429);
  throw new GeminiError(
    'GEMINI_BUSY',
    allLimited
      ? `Gemini's free-tier limit has been reached for now (tried ${tried}). Nothing was changed - try again later.`
      : `Gemini's free service is busy right now (tried ${tried}). Nothing was changed and nothing you entered is lost - try again in a minute or two.`,
    last?.httpStatus ?? null, trail.length, trail,
  );
}
