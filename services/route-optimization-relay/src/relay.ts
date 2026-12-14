// route-optimization-relay - the ONLY place JMS reaches Google's Route Optimization API (DEV). A thin, fixed-purpose relay:
//   POST /v1/optimize                 start one long-running optimisation   (header Idempotency-Key: <uuid>)
//   GET  /v1/operations/{operationId} read that optimisation's state / result
// Google (REST reference, v1): POST /v1/{parent=projects/*/locations/*}:optimizeToursLongRunning with parent
// projects/{project}/locations/- ("Regional {location-id} values are not supported"); it returns an Operation named
// <parent>/operations/<id>, read with GET /v1/{name=projects/*/locations/*/operations/*}. The relay polls exactly the location and
// id Google returned - always in its own configured project. The operationId it hands out is "<location>~<id>".
// No road paths are requested (populatePolylines false): Google's results are not drawn on JMS's OpenStreetMap map.
// Nothing else: no other path, method, Google API, project or location can be reached through it, and it holds no JMS logic
// (the Edge Function builds the model, keeps the safeguards and checks the answer).
//
// Every request: a Supabase access token (Authorization: Bearer) verified here - ES256 signature against the project's public
// keys, issuer, audience, expiry - and then the caller's CURRENT active-manager status read from Supabase with the caller's own
// token (the same check as the Edge Functions' assertManager, under the same RLS). Then rate limits, size and shape checks.
// Google is called with the service's attached identity from the metadata server, with X-Goog-User-Project set. Tokens, request
// bodies and Google's answers are never logged.
import type { RelayConfig } from './config.ts';
import { AuthError, type VerifiedClaims } from './jwt.ts';
import type { IdempotencyLookup } from './limits.ts';
import { validateOptimizeBody, ValidationError } from './validate.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** "<location>~<operation id>", as handed out by start. */
const OPERATION_ID = /^(-|[a-z0-9-]{1,40})~([A-Za-z0-9_-]{1,128})$/;
export const GOOGLE_API = 'https://routeoptimization.googleapis.com/v1';

export interface StartResult {
  operationId: string;
  done: boolean;
}

export interface RelayDeps {
  fetchImpl: typeof fetch;
  verify: (token: string) => Promise<VerifiedClaims>;
  googleToken: () => Promise<string>;
  allow: (key: string, limit: number, windowMs?: number) => { ok: true } | { ok: false; retryAfterSeconds: number };
  budget: { take: (n: number, cap: number) => boolean; refund: (n: number) => void };
  idempotency: {
    lookup: (key: string, owner: string, hash: string) => IdempotencyLookup<StartResult>;
    remember: (key: string, owner: string, hash: string, result: Promise<StartResult>) => void;
  };
  log?: (entry: Record<string, unknown>) => void;
}

class RelayHttpError extends Error {
  constructor(public status: number, public code: string, message: string, public retryAfterSeconds?: number) {
    super(message);
  }
}

const reply = (status: number, body: unknown, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra } });

async function sha256(text: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Reads the body, refusing it as soon as it is larger than the limit (whatever Content-Length says). */
async function readLimited(req: Request, max: number): Promise<string> {
  const declared = Number(req.headers.get('content-length') ?? NaN);
  if (Number.isFinite(declared) && declared > max) throw new RelayHttpError(413, 'TOO_LARGE', `The request is larger than ${max} bytes.`);
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw new RelayHttpError(413, 'TOO_LARGE', `The request is larger than ${max} bytes.`);
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(all);
}

/** Google's error -> a relay error. Google's own message is kept short; nothing about the relay's credentials is ever included. */
async function googleError(res: Response): Promise<RelayHttpError> {
  let status = '';
  let message = '';
  try {
    const b = (await res.json()) as { error?: { status?: string; message?: string } };
    status = b.error?.status ?? '';
    message = String(b.error?.message ?? '').slice(0, 300);
  } catch {
    // no JSON body
  }
  if (res.status === 403 && /serviceusage|quota project|USER_PROJECT_DENIED/i.test(`${status} ${message}`)) {
    return new RelayHttpError(502, 'QUOTA_PROJECT_PERMISSION', 'The relay’s service account may not use the billing project (it needs roles/serviceusage.serviceUsageConsumer).');
  }
  if (res.status === 401 || res.status === 403) return new RelayHttpError(502, 'GOOGLE_PERMISSION', `Google refused the relay’s identity (${status || res.status}).`);
  if (res.status === 404) return new RelayHttpError(404, 'NOT_FOUND', 'That optimisation does not exist.');
  if (res.status === 429) return new RelayHttpError(503, 'GOOGLE_RATE_LIMITED', 'Google is limiting requests just now. Try again shortly.', Number(res.headers.get('retry-after')) || 30);
  if (res.status >= 500) return new RelayHttpError(502, 'GOOGLE_UNAVAILABLE', `Google could not answer just now (${res.status}).`);
  return new RelayHttpError(502, 'GOOGLE_REJECTED', `Google rejected the optimisation request${message ? `: ${message}` : ''}.`);
}

export function createRelay(cfg: RelayConfig, deps: RelayDeps) {
  const log = deps.log ?? ((e) => console.log(JSON.stringify(e)));
  const parent = `projects/${cfg.googleProjectId}/locations/-`;
  const opName = /^projects\/[^/]+\/locations\/(-|[a-z0-9-]{1,40})\/operations\/([A-Za-z0-9_-]{1,128})$/;

  async function callGoogle(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Record<string, unknown>> {
    let token: string;
    try {
      token = await deps.googleToken();
    } catch {
      throw new RelayHttpError(503, 'GOOGLE_IDENTITY_UNAVAILABLE', 'The relay could not obtain its Google identity just now.');
    }
    let res: Response;
    try {
      res = await deps.fetchImpl(`${GOOGLE_API}/${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'X-Goog-User-Project': cfg.googleProjectId, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(cfg.googleTimeoutMs),
      });
    } catch (err) {
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) throw new RelayHttpError(504, 'GOOGLE_TIMEOUT', 'Google did not answer in time.');
      throw new RelayHttpError(502, 'GOOGLE_UNREACHABLE', 'Google could not be reached.');
    }
    if (!res.ok) throw await googleError(res);
    const out = (await res.json()) as unknown;
    if (!out || typeof out !== 'object') throw new RelayHttpError(502, 'GOOGLE_BAD_ANSWER', 'Google returned an unexpected answer.');
    return out as Record<string, unknown>;
  }

  /** The caller must be an active manager RIGHT NOW: read through Supabase with the caller's own token (RLS applies). */
  async function assertActiveManager(token: string, sub: string): Promise<void> {
    let res: Response;
    try {
      res = await deps.fetchImpl(`${cfg.supabaseUrl}/rest/v1/app_users?select=role,is_active&id=eq.${sub}`, {
        headers: { apikey: cfg.supabasePublishableKey, Authorization: `Bearer ${token}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(cfg.supabaseTimeoutMs),
      });
    } catch {
      throw new RelayHttpError(503, 'PERMISSION_CHECK_UNAVAILABLE', 'Your permissions could not be checked just now.');
    }
    if (res.status === 401) throw new RelayHttpError(401, 'SESSION_REJECTED', 'Your session is no longer valid. Sign in again.');
    if (!res.ok) throw new RelayHttpError(503, 'PERMISSION_CHECK_UNAVAILABLE', 'Your permissions could not be checked just now.');
    const rows = (await res.json()) as { role?: string; is_active?: boolean }[];
    if (!Array.isArray(rows) || rows.length !== 1 || rows[0].role !== 'manager' || rows[0].is_active !== true) {
      throw new RelayHttpError(403, 'NOT_AUTHORIZED', 'Only an active manager can optimise routes.');
    }
  }

  async function start(req: Request, caller: VerifiedClaims): Promise<Response> {
    const key = req.headers.get('idempotency-key') ?? '';
    if (!UUID.test(key)) throw new RelayHttpError(400, 'BAD_REQUEST', 'Idempotency-Key must be a lower-case UUID.');
    if (!/^application\/json(;|$)/i.test(req.headers.get('content-type') ?? '')) throw new RelayHttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send JSON.');
    const text = await readLimited(req, cfg.maxBodyBytes);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new RelayHttpError(400, 'BAD_REQUEST', 'The body must be JSON.');
    }
    let valid;
    try {
      valid = validateOptimizeBody(parsed, cfg);
    } catch (err) {
      if (err instanceof ValidationError) throw new RelayHttpError(400, 'INVALID_MODEL', err.message);
      throw err;
    }
    const hash = await sha256(text);
    const seen = deps.idempotency.lookup(key, caller.sub, hash);
    if (seen.kind === 'conflict') throw new RelayHttpError(409, 'IDEMPOTENCY_KEY_REUSED', 'That request id was already used for a different optimisation.');
    if (seen.kind === 'replay') return reply(200, { ok: true, replayed: true, ...(await seen.result) });

    const shipments = (valid.model.shipments as unknown[]).length;
    if (!deps.budget.take(shipments, cfg.maxShipmentsPerDay)) {
      throw new RelayHttpError(429, 'DAILY_LIMIT', `Today’s optimisation allowance (${cfg.maxShipmentsPerDay} visits) is used up. Try again tomorrow.`, 3600);
    }
    const result = (async (): Promise<StartResult> => {
      const op = await callGoogle('POST', `${parent}:optimizeToursLongRunning`, {
        model: valid.model,
        timeout: `${cfg.solverTimeoutSeconds}s`,
        searchMode: 'RETURN_FAST',
        considerRoadTraffic: valid.options.considerRoadTraffic,
        // Never Google's road paths: they would only be drawn on a non-Google map (see the README, "Displaying routes").
        populatePolylines: false,
        label: `jms-${key}`,
      });
      const m = opName.exec(String(op.name ?? ''));
      if (!m) throw new RelayHttpError(502, 'GOOGLE_BAD_ANSWER', 'Google did not return an operation for the optimisation.');
      return { operationId: `${m[1]}~${m[2]}`, done: op.done === true };
    })();
    // A start Google did not accept costs nothing: give the allowance back.
    result.catch(() => deps.budget.refund(shipments));
    deps.idempotency.remember(key, caller.sub, hash, result);
    return reply(202, { ok: true, replayed: false, ...(await result) });
  }

  async function poll(operationId: string): Promise<Response> {
    const m = OPERATION_ID.exec(operationId);
    if (!m) throw new RelayHttpError(400, 'BAD_REQUEST', 'That is not an optimisation id.');
    // Always this relay's own project: only the location and id Google gave come from the caller, both strictly checked.
    const op = await callGoogle('GET', `projects/${cfg.googleProjectId}/locations/${m[1]}/operations/${m[2]}`);
    const err = op.error as { code?: number; message?: string } | undefined;
    return reply(200, {
      ok: true,
      operationId,
      done: op.done === true,
      error: err ? { code: Number(err.code ?? 0), message: String(err.message ?? '').slice(0, 300) } : null,
      response: op.done === true && !err ? (op.response ?? null) : null,
    });
  }

  return async function handle(req: Request): Promise<Response> {
    const started = Date.now();
    const url = new URL(req.url);
    let route: 'start' | 'poll' | null = null;
    let operationId = '';
    if (url.pathname === '/v1/optimize') route = 'start';
    else if (url.pathname.startsWith('/v1/operations/')) {
      route = 'poll';
      operationId = url.pathname.slice('/v1/operations/'.length);
    }
    let sub: string | null = null;
    let status = 500;
    let code = '';
    try {
      if (!route) throw new RelayHttpError(404, 'NOT_FOUND', 'Not found.');
      const expected = route === 'start' ? 'POST' : 'GET';
      if (req.method !== expected) throw new RelayHttpError(405, 'METHOD_NOT_ALLOWED', `Use ${expected}.`);
      if (url.search) throw new RelayHttpError(400, 'BAD_REQUEST', 'No query parameters are accepted.');

      const auth = req.headers.get('authorization') ?? '';
      const m = /^Bearer ([A-Za-z0-9_.-]+)$/.exec(auth);
      if (!m) throw new RelayHttpError(401, 'NO_SESSION', 'Sign in first.');
      let caller: VerifiedClaims;
      try {
        caller = await deps.verify(m[1]);
      } catch (err) {
        if (err instanceof AuthError && err.code === 'JWKS_UNAVAILABLE') throw new RelayHttpError(503, 'PERMISSION_CHECK_UNAVAILABLE', 'Your session could not be checked just now.');
        if (err instanceof AuthError) throw new RelayHttpError(401, err.code === 'EXPIRED' ? 'SESSION_EXPIRED' : 'BAD_SESSION', err.message);
        throw new RelayHttpError(503, 'PERMISSION_CHECK_UNAVAILABLE', 'Your session could not be checked just now.');
      }
      sub = caller.sub;
      await assertActiveManager(m[1], caller.sub);

      const total = deps.allow('total', cfg.requestsPerMinuteTotal);
      const mine = deps.allow(`${route}:${caller.sub}`, route === 'start' ? cfg.startsPerMinutePerUser : cfg.pollsPerMinutePerUser);
      const limited = !total.ok ? total : !mine.ok ? mine : null;
      if (limited && !limited.ok) throw new RelayHttpError(429, 'RATE_LIMITED', 'Too many requests. Wait a moment.', limited.retryAfterSeconds);

      const res = route === 'start' ? await start(req, caller) : await poll(decodeURIComponent(operationId));
      status = res.status;
      return res;
    } catch (err) {
      const e = err instanceof RelayHttpError ? err : new RelayHttpError(500, 'INTERNAL', 'Unexpected relay error.');
      status = e.status;
      code = e.code;
      return reply(e.status, { ok: false, code: e.code, error: e.message }, e.retryAfterSeconds ? { 'Retry-After': String(e.retryAfterSeconds) } : {});
    } finally {
      log({ severity: status >= 500 ? 'ERROR' : status >= 400 ? 'WARNING' : 'INFO', route: route ?? 'unknown', method: req.method, status, code: code || undefined, user: sub ?? undefined, ms: Date.now() - started });
    }
  };
}
