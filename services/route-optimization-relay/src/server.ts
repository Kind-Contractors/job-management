// Cloud Run entry point: a plain Node HTTP server in front of the relay handler. No dependencies.
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { loadConfig } from './config.ts';
import { createMetadataTokenSource } from './googleAuth.ts';
import { createJwtVerifier } from './jwt.ts';
import { createDailyBudget, createIdempotencyStore, createRateLimiter } from './limits.ts';
import { createRelay, type StartResult } from './relay.ts';

const cfg = loadConfig(process.env);
const handle = createRelay(cfg, {
  fetchImpl: fetch,
  verify: createJwtVerifier({ issuer: cfg.supabaseIssuer, jwksUrl: cfg.supabaseJwksUrl, fetchImpl: fetch, timeoutMs: cfg.supabaseTimeoutMs }),
  googleToken: createMetadataTokenSource({ fetchImpl: fetch }),
  allow: createRateLimiter(),
  budget: createDailyBudget(),
  idempotency: createIdempotencyStore<StartResult>(),
});

const server = createServer(async (req, res) => {
  try {
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
    const request = new Request(`http://relay${req.url ?? '/'}`, {
      method: req.method,
      headers,
      body: hasBody ? (Readable.toWeb(req) as ReadableStream) : undefined,
      // @ts-expect-error - required by Node's fetch for streamed bodies
      duplex: 'half',
    });
    const response = await handle(request);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(new Uint8Array(await response.arrayBuffer()));
  } catch {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end('{"ok":false,"code":"INTERNAL","error":"Unexpected relay error."}');
  }
});
// Slow clients cannot hold a connection open: headers within 10 s, the whole request within 60 s.
server.headersTimeout = 10_000;
server.requestTimeout = 60_000;
server.listen(Number(process.env.PORT ?? 8080));
process.on('SIGTERM', () => server.close(() => process.exit(0)));
