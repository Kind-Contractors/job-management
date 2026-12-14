// Verifies a Supabase Auth access token without any secret: ES256 signature against the project's public JWKS, then issuer,
// audience, expiry, role and subject. Uses only WebCrypto (no libraries). HS256 / "none" / RS256 and anything else is refused.

export class AuthError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

export interface VerifiedClaims {
  sub: string;
  exp: number;
  email: string | null;
}

interface Jwk {
  kty?: string;
  crv?: string;
  alg?: string;
  use?: string;
  kid?: string;
  x?: string;
  y?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const B64URL = /^[A-Za-z0-9_-]+$/;
export const MAX_TOKEN_LENGTH = 8192;
const CLOCK_SKEW_SECONDS = 30;

function b64urlBytes(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '='));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
function b64urlJson(s: string): Record<string, unknown> {
  const v = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(b64urlBytes(s)));
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
  return v as Record<string, unknown>;
}

export interface JwtVerifierOptions {
  issuer: string;
  jwksUrl: string;
  audience?: string;
  fetchImpl: typeof fetch;
  now?: () => number;
  /** How long fetched keys are trusted before they are fetched again. */
  cacheMs?: number;
  /** A token with an unknown key id triggers at most one refetch per this interval. */
  minRefetchMs?: number;
  timeoutMs?: number;
}

export function createJwtVerifier(o: JwtVerifierOptions) {
  const now = o.now ?? Date.now;
  const audience = o.audience ?? 'authenticated';
  const cacheMs = o.cacheMs ?? 10 * 60_000;
  const minRefetchMs = o.minRefetchMs ?? 60_000;
  let keys = new Map<string, CryptoKey>();
  let fetchedAt = 0;
  let pending: Promise<void> | null = null;

  async function refresh(): Promise<void> {
    if (pending) return pending;
    pending = (async () => {
      const res = await o.fetchImpl(o.jwksUrl, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(o.timeoutMs ?? 5_000) });
      if (!res.ok) throw new AuthError('JWKS_UNAVAILABLE', `Could not load the signing keys (${res.status}).`);
      const body = (await res.json()) as { keys?: Jwk[] };
      const next = new Map<string, CryptoKey>();
      for (const k of body.keys ?? []) {
        if (k.kty !== 'EC' || k.crv !== 'P-256' || (k.alg && k.alg !== 'ES256') || (k.use && k.use !== 'sig') || !k.kid || !k.x || !k.y) continue;
        next.set(k.kid, await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: k.x, y: k.y, ext: true }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']));
      }
      keys = next;
      fetchedAt = now();
    })().finally(() => {
      pending = null;
    });
    return pending;
  }

  async function keyFor(kid: string): Promise<CryptoKey | undefined> {
    if (fetchedAt === 0 || now() - fetchedAt > cacheMs) await refresh();
    let key = keys.get(kid);
    if (!key && now() - fetchedAt > minRefetchMs) {
      await refresh();
      key = keys.get(kid);
    }
    return key;
  }

  return async function verify(token: string): Promise<VerifiedClaims> {
    if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH) throw new AuthError('BAD_TOKEN', 'Missing or oversized token.');
    const parts = token.split('.');
    if (parts.length !== 3 || !parts.every((p) => B64URL.test(p))) throw new AuthError('BAD_TOKEN', 'Malformed token.');
    let header: Record<string, unknown>;
    let claims: Record<string, unknown>;
    try {
      header = b64urlJson(parts[0]);
      claims = b64urlJson(parts[1]);
    } catch {
      throw new AuthError('BAD_TOKEN', 'Malformed token.');
    }
    if (header.alg !== 'ES256') throw new AuthError('BAD_TOKEN', 'Unsupported signing algorithm.');
    if (typeof header.kid !== 'string' || !header.kid) throw new AuthError('BAD_TOKEN', 'Token has no key id.');
    if (header.crit !== undefined) throw new AuthError('BAD_TOKEN', 'Unsupported token header.');
    const key = await keyFor(header.kid);
    if (!key) throw new AuthError('BAD_TOKEN', 'Token signed with an unknown key.');
    const signature = b64urlBytes(parts[2]);
    if (signature.length !== 64) throw new AuthError('BAD_TOKEN', 'Bad signature.');
    const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signature, new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
    if (!ok) throw new AuthError('BAD_TOKEN', 'Bad signature.');

    const t = now() / 1000;
    if (claims.iss !== o.issuer) throw new AuthError('BAD_TOKEN', 'Wrong issuer.');
    const aud = claims.aud;
    if (!(aud === audience || (Array.isArray(aud) && aud.includes(audience)))) throw new AuthError('BAD_TOKEN', 'Wrong audience.');
    if (typeof claims.exp !== 'number' || claims.exp <= t - CLOCK_SKEW_SECONDS) throw new AuthError('EXPIRED', 'The session has expired.');
    if (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || claims.nbf > t + CLOCK_SKEW_SECONDS)) throw new AuthError('BAD_TOKEN', 'Token not valid yet.');
    if (claims.iat !== undefined && (typeof claims.iat !== 'number' || claims.iat > t + CLOCK_SKEW_SECONDS)) throw new AuthError('BAD_TOKEN', 'Token issued in the future.');
    if (claims.role !== 'authenticated') throw new AuthError('BAD_TOKEN', 'Not a signed-in user token.');
    if (typeof claims.sub !== 'string' || !UUID.test(claims.sub)) throw new AuthError('BAD_TOKEN', 'Token has no user.');
    return { sub: claims.sub, exp: claims.exp, email: typeof claims.email === 'string' ? claims.email : null };
  };
}
