// The Edge Function's client for the DEV route-optimization-relay (Cloud Run). It forwards the CALLER's own Supabase session
// (the relay checks it and the caller's manager status itself) - never a service key, and nothing Google-specific: the relay holds
// the only Google identity. Two calls only: start an optimisation, and read it.

export class RelayError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
  /** Worth trying again later (the run is kept, not failed). */
  get transient(): boolean {
    return [429, 503, 504].includes(this.status) || ['GOOGLE_UNAVAILABLE', 'GOOGLE_RATE_LIMITED', 'GOOGLE_TIMEOUT', 'GOOGLE_UNREACHABLE', 'RELAY_UNREACHABLE'].includes(this.code);
  }
}

export interface RelayOperation {
  operationId: string;
  done: boolean;
  error: { code: number; message: string } | null;
  response: unknown;
}

export interface RelayClient {
  start(authorization: string, requestId: string, model: unknown, options?: { considerRoadTraffic?: boolean }): Promise<{ operationId: string; replayed: boolean }>;
  poll(authorization: string, operationId: string): Promise<RelayOperation>;
}

export function createRelayClient(o: { baseUrl: string; fetchImpl?: typeof fetch; timeoutMs?: number }): RelayClient {
  let base: URL;
  try {
    base = new URL(o.baseUrl);
  } catch {
    throw new RelayError(500, 'NOT_CONFIGURED', 'The route optimisation relay address is not valid.');
  }
  if (base.protocol !== 'https:' || (base.pathname !== '/' && base.pathname !== '') || base.search || base.username) {
    throw new RelayError(500, 'NOT_CONFIGURED', 'The route optimisation relay address must be a plain https:// address.');
  }
  const origin = base.origin;
  const f = o.fetchImpl ?? fetch;
  const timeoutMs = o.timeoutMs ?? 45_000;

  async function send(path: string, init: RequestInit): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await f(`${origin}${path}`, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      const timeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      throw new RelayError(timeout ? 504 : 502, 'RELAY_UNREACHABLE', timeout ? 'The route optimisation service did not answer in time.' : 'The route optimisation service could not be reached.');
    }
    let body: Record<string, unknown> = {};
    try {
      body = (await res.json()) as Record<string, unknown>;
    } catch {
      // not JSON
    }
    if (!res.ok || body.ok !== true) {
      throw new RelayError(res.ok ? 502 : res.status, String(body.code ?? 'RELAY_ERROR'), String(body.error ?? `The route optimisation service answered ${res.status}.`).slice(0, 300));
    }
    return body;
  }

  const bearer = (authorization: string) => {
    if (!/^Bearer [A-Za-z0-9_.-]+$/.test(authorization)) throw new RelayError(401, 'NO_SESSION', 'Sign in first.');
    return authorization;
  };

  return {
    async start(authorization, requestId, model, options = {}) {
      const body = await send('/v1/optimize', {
        method: 'POST',
        headers: { Authorization: bearer(authorization), 'Idempotency-Key': requestId.toLowerCase(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, options: { considerRoadTraffic: options.considerRoadTraffic === true } }),
      });
      if (typeof body.operationId !== 'string') throw new RelayError(502, 'RELAY_BAD_ANSWER', 'The route optimisation service gave no optimisation id.');
      return { operationId: body.operationId, replayed: body.replayed === true };
    },
    async poll(authorization, operationId) {
      const body = await send(`/v1/operations/${encodeURIComponent(operationId)}`, { method: 'GET', headers: { Authorization: bearer(authorization) } });
      return {
        operationId,
        done: body.done === true,
        error: (body.error as RelayOperation['error']) ?? null,
        response: body.response ?? null,
      };
    },
  };
}
