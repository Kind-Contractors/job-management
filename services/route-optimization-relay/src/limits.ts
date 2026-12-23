// In-memory rate limiting and idempotency. They hold per instance only, which is why the service runs with max-instances=1 on DEV;
// the durable idempotency is the Edge Function's own (optimisation_runs.request_id is unique).

export function createRateLimiter(now: () => number = Date.now) {
  const windows = new Map<string, { start: number; count: number }>();
  return function allow(key: string, limit: number, windowMs = 60_000): { ok: true } | { ok: false; retryAfterSeconds: number } {
    const t = now();
    if (windows.size > 10_000) for (const [k, w] of windows) if (t - w.start >= windowMs) windows.delete(k);
    const w = windows.get(key);
    if (!w || t - w.start >= windowMs) {
      windows.set(key, { start: t, count: 1 });
      return { ok: true };
    }
    if (w.count >= limit) return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((w.start + windowMs - t) / 1000)) };
    w.count += 1;
    return { ok: true };
  };
}

/**
 * A daily allowance of visits sent to Google (Google bills per shipment): caps what a stolen session or a bug can cost. Resets at
 * midnight UTC and when the instance restarts - the Google Cloud quota and budget alert are the outer limits.
 */
export function createDailyBudget(now: () => number = Date.now) {
  let day = '';
  let used = 0;
  const roll = () => {
    const d = new Date(now()).toISOString().slice(0, 10);
    if (d !== day) {
      day = d;
      used = 0;
    }
  };
  return {
    take(n: number, cap: number): boolean {
      roll();
      if (used + n > cap) return false;
      used += n;
      return true;
    },
    refund(n: number): void {
      roll();
      used = Math.max(0, used - n);
    },
  };
}

export type IdempotencyLookup<T> = { kind: 'new' } | { kind: 'replay'; result: Promise<T> } | { kind: 'conflict' };

export function createIdempotencyStore<T>(o: { now?: () => number; ttlMs?: number; maxEntries?: number } = {}) {
  const now = o.now ?? Date.now;
  const ttlMs = o.ttlMs ?? 60 * 60_000;
  const maxEntries = o.maxEntries ?? 500;
  const entries = new Map<string, { owner: string; hash: string; result: Promise<T>; at: number }>();
  const prune = () => {
    const t = now();
    for (const [k, e] of entries) if (t - e.at > ttlMs) entries.delete(k);
    while (entries.size >= maxEntries) entries.delete(entries.keys().next().value as string);
  };
  return {
    /** Same key, same caller and same body: the first answer again. A key reused for anything else is a conflict. */
    lookup(key: string, owner: string, hash: string): IdempotencyLookup<T> {
      const e = entries.get(key);
      if (!e || now() - e.at > ttlMs) return { kind: 'new' };
      return e.owner === owner && e.hash === hash ? { kind: 'replay', result: e.result } : { kind: 'conflict' };
    },
    /** Records a call in progress; a failed call is forgotten so it can be retried with the same key. */
    remember(key: string, owner: string, hash: string, result: Promise<T>): void {
      prune();
      entries.set(key, { owner, hash, result, at: now() });
      result.catch(() => {
        if (entries.get(key)?.result === result) entries.delete(key);
      });
    },
  };
}
