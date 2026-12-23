// Google access tokens for the service's ATTACHED identity (jms-route-optimizer-dev), from the Cloud Run metadata server. No key
// file, no stored token: the token is kept in memory only until shortly before it expires.

export const METADATA_TOKEN_URL = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';

export class GoogleAuthError extends Error {}

export function createMetadataTokenSource(o: { fetchImpl: typeof fetch; now?: () => number; timeoutMs?: number }) {
  const now = o.now ?? Date.now;
  let cached: { token: string; expiresAt: number } | null = null;
  let pending: Promise<string> | null = null;
  return async function accessToken(): Promise<string> {
    if (cached && cached.expiresAt - 60_000 > now()) return cached.token;
    if (pending) return pending;
    pending = (async () => {
      const res = await o.fetchImpl(METADATA_TOKEN_URL, { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(o.timeoutMs ?? 3_000) });
      if (!res.ok) throw new GoogleAuthError(`The service identity token could not be obtained (${res.status}).`);
      const body = (await res.json()) as { access_token?: string; expires_in?: number };
      if (typeof body.access_token !== 'string' || !body.access_token) throw new GoogleAuthError('The metadata server returned no token.');
      cached = { token: body.access_token, expiresAt: now() + Math.max(0, Number(body.expires_in ?? 0)) * 1000 };
      return body.access_token;
    })().finally(() => {
      pending = null;
    });
    return pending;
  };
}
