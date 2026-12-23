// Planning assistant AI providers (routing-ai-plan). Two providers turn the SAME prompt (planningIntent.buildPlanningPrompt)
// into an answer object; the function then runs the SAME check (validatePlanningAnswer) whichever provider answered, so
// Gemini and Claude can only ever produce the same validated PlanningIntent. Neither provider changes a plan, stop, crew or
// visit - they only return text.
//
// Modes (PLANNING_AI_PROVIDER): 'gemini' | 'claude' | 'auto'. In 'auto', Gemini is tried first and Claude is used ONLY when
// Gemini failed for a TRANSIENT reason (busy, rate limited, unavailable, timed out). A permanent failure (the request or
// key refused, model not found, a refusal) or a malformed answer is reported as it is: falling back would hide a
// configuration problem or send the same bad request twice.
//
// Every failure is a ProviderError with a kind:
//   transient  - capacity / rate limit / server error / network: may fall back, and the manager may retry the same request;
//   permanent  - bad request, auth, model not found, refusal: no fallback;
//   malformed  - an answer arrived but is empty, cut off or not JSON: no fallback.
// Keys only ever go in request headers (Gemini: x-goog-api-key; Claude: set by the official SDK) - never logged or returned.
import Anthropic from 'npm:@anthropic-ai/sdk@1.21.0';
import { callGeminiChain, GeminiError, type AttemptLog } from './geminiClient.ts';
import { geminiAnswerText } from './routingAiExtraction.ts';
import { claudePlanningRequest, geminiPlanningRequest, type PlanningPrompt } from './planningIntent.ts';

export type ProviderName = 'gemini' | 'claude';
export type ProviderMode = ProviderName | 'auto';
export type FailureKind = 'transient' | 'permanent' | 'malformed';

export const PROVIDER_LABEL: Record<ProviderName, string> = { gemini: 'Gemini', claude: 'Claude' };

export class ProviderError extends Error {
  constructor(public provider: ProviderName | 'both', public kind: FailureKind, public code: string, message: string, public trail: AttemptLog[] = []) {
    super(message);
    this.name = 'ProviderError';
  }
}

export interface ProviderAnswer {
  provider: ProviderName;
  /** The model that actually answered. */
  model: string;
  /** The parsed (not yet validated) answer object. */
  answer: unknown;
  trail: AttemptLog[];
}

export interface PlanningProvider {
  name: ProviderName;
  ask(prompt: PlanningPrompt): Promise<ProviderAnswer>;
}

function parseAnswer(provider: ProviderName, text: string | null, trail: AttemptLog[]): unknown {
  const label = PROVIDER_LABEL[provider];
  const prefix = provider === 'gemini' ? 'GEMINI' : 'CLAUDE';
  if (!text?.trim()) throw new ProviderError(provider, 'malformed', `${prefix}_EMPTY`, `${label} returned no answer.`, trail);
  try {
    return JSON.parse(text);
  } catch {
    throw new ProviderError(provider, 'malformed', `${prefix}_BAD_RESPONSE`, `${label}’s answer was not valid JSON.`, trail);
  }
}

// ---- Gemini -------------------------------------------------------------------------------------------------------------

/** Gemini through the existing model chain (geminiClient.callGeminiChain: its own fallback models and retry policy). */
export function geminiProvider(opts: { apiKey: string; models: string[]; budgetMs: number; fetchImpl?: typeof fetch }): PlanningProvider {
  return {
    name: 'gemini',
    async ask(prompt) {
      let trail: AttemptLog[] = [];
      let res: Awaited<ReturnType<typeof callGeminiChain>>;
      try {
        res = await callGeminiChain({
          apiKey: opts.apiKey, models: opts.models, body: geminiPlanningRequest(prompt), timeoutMs: 25_000, maxCalls: 4, budgetMs: opts.budgetMs, fetchImpl: opts.fetchImpl,
        });
      } catch (err) {
        if (!(err instanceof GeminiError)) throw new ProviderError('gemini', 'permanent', 'GEMINI_UNKNOWN', 'Gemini call failed.', trail);
        trail = err.trail;
        const kind: FailureKind = err.code === 'GEMINI_BUSY' ? 'transient' : err.code === 'GEMINI_BAD_RESPONSE' ? 'malformed' : 'permanent';
        throw new ProviderError('gemini', kind, err.code, err.message, trail);
      }
      return { provider: 'gemini', model: res.model, answer: parseAnswer('gemini', geminiAnswerText(res.body), res.trail), trail: res.trail };
    },
  };
}

// ---- Claude -------------------------------------------------------------------------------------------------------------

/** How a Claude SDK error is treated. Retryable statuses (429, 5xx incl. 529 overloaded, 408/409, network) are transient. */
export function classifyClaudeError(err: unknown): { kind: FailureKind; code: string; httpStatus: number | null; message: string } {
  if (err instanceof Anthropic.APIConnectionTimeoutError) return { kind: 'transient', code: 'CLAUDE_TIMEOUT', httpStatus: null, message: 'Claude did not answer in time.' };
  if (err instanceof Anthropic.APIConnectionError) return { kind: 'transient', code: 'CLAUDE_NETWORK', httpStatus: null, message: 'Claude could not be reached.' };
  if (err instanceof Anthropic.RateLimitError) return { kind: 'transient', code: 'CLAUDE_RATE_LIMITED', httpStatus: 429, message: 'Claude’s rate limit has been reached for now.' };
  if (err instanceof Anthropic.InternalServerError) {
    const overloaded = err.status === 529;
    return { kind: 'transient', code: overloaded ? 'CLAUDE_OVERLOADED' : 'CLAUDE_SERVER_ERROR', httpStatus: err.status ?? null, message: overloaded ? 'Claude is overloaded right now.' : 'Claude had a server error.' };
  }
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
    return { kind: 'permanent', code: 'CLAUDE_AUTH', httpStatus: err.status ?? null, message: 'Claude refused the key (check ANTHROPIC_API_KEY).' };
  }
  if (err instanceof Anthropic.NotFoundError) return { kind: 'permanent', code: 'CLAUDE_MODEL_NOT_FOUND', httpStatus: 404, message: 'The configured Claude model was not found.' };
  if (err instanceof Anthropic.BadRequestError) return { kind: 'permanent', code: 'CLAUDE_BAD_REQUEST', httpStatus: 400, message: 'Claude refused the request.' };
  if (err instanceof Anthropic.APIError) {
    const s = err.status ?? null;
    if (s === 408 || s === 409) return { kind: 'transient', code: `CLAUDE_HTTP_${s}`, httpStatus: s, message: 'Claude could not take the request right now.' };
    return { kind: 'permanent', code: `CLAUDE_HTTP_${s ?? 'ERROR'}`, httpStatus: s, message: 'Claude refused the request.' };
  }
  return { kind: 'permanent', code: 'CLAUDE_UNKNOWN', httpStatus: null, message: 'Claude call failed.' };
}

/**
 * Claude through the official SDK (Messages API, structured JSON output with the planning schema). The SDK retries a
 * transient failure `maxRetries` times with backoff; `timeoutMs` bounds each attempt. `workspaceId` is needed only for a
 * key that is not scoped to a workspace: it is sent as the anthropic-workspace-id header on every request.
 */
export function claudeProvider(opts: { apiKey: string; model: string; timeoutMs: number; maxRetries: number; workspaceId?: string; now?: () => number }): PlanningProvider {
  const now = opts.now ?? Date.now;
  return {
    name: 'claude',
    async ask(prompt) {
      const client = new Anthropic({
        apiKey: opts.apiKey, maxRetries: opts.maxRetries, timeout: opts.timeoutMs,
        ...(opts.workspaceId ? { defaultHeaders: { 'anthropic-workspace-id': opts.workspaceId } } : {}),
      });
      const start = now();
      let msg: Anthropic.Messages.Message;
      try {
        msg = await client.messages.create(claudePlanningRequest(prompt, opts.model) as unknown as Anthropic.Messages.MessageCreateParamsNonStreaming);
      } catch (err) {
        const c = classifyClaudeError(err);
        const type = err instanceof Anthropic.APIError ? (err.type ?? undefined) : undefined;
        // Anthropic's own reason (never contains the key), like Gemini's "Gemini refused the request: <reason>".
        const raw = err instanceof Anthropic.APIError ? (err.error as { error?: { message?: unknown } } | undefined)?.error?.message : undefined;
        const detail = typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, 300) : undefined;
        const log: AttemptLog = { model: opts.model, httpStatus: c.httpStatus, status: type ?? c.code, ms: now() - start, message: detail };
        const message = detail && c.kind === 'permanent' ? `${c.message.replace(/\.$/, '')}: ${detail}${/[.!?]$/.test(detail) ? '' : '.'}` : c.message;
        throw new ProviderError('claude', c.kind, c.code, message, [log]);
      }
      const log: AttemptLog = { model: msg.model || opts.model, httpStatus: 200, status: msg.stop_reason ?? 'OK', ms: now() - start };
      if (msg.stop_reason === 'refusal') throw new ProviderError('claude', 'permanent', 'CLAUDE_REFUSED', 'Claude declined to answer that message.', [log]);
      if (msg.stop_reason === 'max_tokens') throw new ProviderError('claude', 'malformed', 'CLAUDE_BAD_RESPONSE', 'Claude’s answer was cut off.', [log]);
      const text = msg.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
      return { provider: 'claude', model: log.model, answer: parseAnswer('claude', text, [log]), trail: [log] };
    },
  };
}

// ---- mode -----------------------------------------------------------------------------------------------------------------

export interface PlanningRun extends ProviderAnswer {
  mode: ProviderMode;
  /** True when Automatic mode answered with Claude because Gemini failed transiently. */
  fellBack: boolean;
  /** Why the primary provider was not used (its error message), or null. */
  fallbackReason: string | null;
}

/**
 * Runs the configured mode. `providers` holds the providers that may be called: in 'auto', a missing `claude` means no
 * fallback is available (`noFallbackNote` says why, e.g. not approved for real client names).
 */
export async function runPlanningProviders(
  mode: ProviderMode,
  providers: { gemini?: PlanningProvider; claude?: PlanningProvider },
  prompt: PlanningPrompt,
  noFallbackNote?: string,
): Promise<PlanningRun> {
  const single = mode === 'auto' ? providers.gemini : providers[mode];
  if (!single) throw new ProviderError(mode === 'claude' ? 'claude' : 'gemini', 'permanent', 'NOT_CONFIGURED', 'The planning assistant’s provider is not set up.');
  try {
    return { ...(await single.ask(prompt)), mode, fellBack: false, fallbackReason: null };
  } catch (err) {
    if (mode !== 'auto' || !(err instanceof ProviderError) || err.kind !== 'transient') throw err;
    if (!providers.claude) {
      if (noFallbackNote) err.message = `${err.message} (${noFallbackNote})`;
      throw err;
    }
    try {
      return { ...(await providers.claude.ask(prompt)), mode, fellBack: true, fallbackReason: err.message };
    } catch (second) {
      const s = second instanceof ProviderError ? second : new ProviderError('claude', 'permanent', 'CLAUDE_UNKNOWN', 'Claude call failed.');
      throw new ProviderError(
        'both',
        s.kind === 'transient' ? 'transient' : s.kind,
        s.kind === 'transient' ? 'PLANNING_AI_BUSY' : s.code,
        `Neither AI provider could answer. Gemini: ${err.message} Claude: ${s.message}`,
        [...err.trail, ...s.trail],
      );
    }
  }
}
