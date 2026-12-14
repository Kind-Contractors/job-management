// Minimal OptimoRoute Web Service API client (https://optimoroute.com/api/, v1). The API key is the documented `key` query
// parameter, so the request URL contains it: the URL is never put in an error, a log or a stored record.
//
// Only the endpoints the planner needs exist here. In particular there is NO delete_all_orders (it removes every order and
// route for a date, or for the whole account when no date is given) - orders are only ever deleted by their own numbers.
//
// Retries: a request refused for concurrency (ERR_TOO_MANY_CONNECTIONS; the documented limit is 5 at once), a 5xx or a
// network failure/timeout is tried again at most once more after a pause. Every endpoint used here is safe to repeat
// (SYNC orders, driver parameters, status/route reads, deletes by number); start_planning repeats return the running job.

export class OptimoError extends Error {
  constructor(public code: string, message: string, public httpStatus: number | null) {
    super(message);
    this.name = 'OptimoError';
  }
}

export interface OptimoClientOptions {
  apiKey: string;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  fetchImpl?: typeof fetch;
}

type Method = 'create_or_update_orders' | 'update_drivers_parameters' | 'start_planning' | 'get_planning_status' | 'stop_planning' | 'get_routes' | 'delete_orders';
const GETS = new Set<Method>(['get_planning_status', 'get_routes']);

export function createOptimoClient(opts: OptimoClientOptions) {
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const doFetch = opts.fetchImpl ?? fetch;

  async function call<T = Record<string, unknown>>(method: Method, payload: Record<string, unknown>): Promise<T> {
    const url = new URL(`https://api.optimoroute.com/v1/${method}`);
    url.searchParams.set('key', opts.apiKey);
    const isGet = GETS.has(method);
    if (isGet) for (const [k, v] of Object.entries(payload)) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    let lastError: OptimoError | null = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 30_000);
      try {
        const res = await doFetch(url.toString(), {
          method: isGet ? 'GET' : 'POST',
          headers: isGet ? {} : { 'Content-Type': 'application/json' },
          body: isGet ? undefined : JSON.stringify(payload),
          signal: controller.signal,
        });
        const text = await res.text();
        let body: Record<string, unknown> = {};
        try {
          body = text ? JSON.parse(text) : {};
        } catch {
          lastError = new OptimoError('OPTIMO_BAD_RESPONSE', `OptimoRoute ${method} returned something that is not JSON (${res.status}).`, res.status);
          if (res.status >= 500 && attempt < 2) { await sleep(1500); continue; }
          throw lastError;
        }
        if (res.status >= 500 || body.code === 'ERR_TOO_MANY_CONNECTIONS') {
          lastError = new OptimoError(String(body.code ?? `HTTP_${res.status}`), `OptimoRoute ${method} is busy or failing (${body.code ?? res.status}).`, res.status);
          if (attempt < 2) { await sleep(1500); continue; }
          throw lastError;
        }
        if (body.code === 'AUTH_KEY_UNKNOWN' || body.code === 'AUTH_KEY_MISSING') {
          throw new OptimoError(String(body.code), 'OptimoRoute did not accept the API key.', res.status);
        }
        // Whole-request failures come back as success:false with a code; callers decide (some codes are expected).
        return body as T;
      } catch (err) {
        if (err instanceof OptimoError) throw err;
        const aborted = (err as { name?: string })?.name === 'AbortError';
        lastError = new OptimoError(aborted ? 'OPTIMO_TIMEOUT' : 'OPTIMO_NETWORK', aborted ? `OptimoRoute ${method} did not answer in time.` : `Could not reach OptimoRoute (${method}).`, null);
        if (attempt < 2) { await sleep(1500); continue; }
        throw lastError;
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastError ?? new OptimoError('OPTIMO_UNKNOWN', `OptimoRoute ${method} failed.`, null);
  }

  /** Sends items in chunks of at most 500 (the documented bulk limit) and returns the per-item results in order. */
  async function bulk(method: 'create_or_update_orders' | 'update_drivers_parameters' | 'delete_orders', field: 'orders' | 'updates', items: Record<string, unknown>[], extra: Record<string, unknown> = {}) {
    const out: Record<string, unknown>[] = [];
    for (let i = 0; i < items.length; i += 500) {
      const res = await call<Record<string, unknown>>(method, { [field]: items.slice(i, i + 500), ...extra });
      const list = (res[field] as Record<string, unknown>[] | undefined) ?? [];
      if (list.length === 0 && res.success === false) {
        throw new OptimoError(String(res.code ?? 'OPTIMO_FAILED'), `OptimoRoute ${method} refused the request (${res.code ?? 'no code'}${res.message ? `: ${String(res.message).slice(0, 200)}` : ''}).`, null);
      }
      out.push(...list);
    }
    return out;
  }

  return { call, bulk };
}
export type OptimoClient = ReturnType<typeof createOptimoClient>;
