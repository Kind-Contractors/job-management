// Relay configuration, read once at start-up from the Cloud Run environment. Nothing here is secret: the Supabase publishable (anon)
// key is public by design, and Google is reached with the service's attached identity (no keys). The relay refuses to start
// unless it is clearly pointed at DEV.

/** Supabase project refs the relay must never serve (production). */
export const FORBIDDEN_SUPABASE_REFS = ['rgcxybsnoqjnbywzycfx'];
/** The only Google Cloud projects the relay may call (DEV). */
export const ALLOWED_GOOGLE_PROJECTS = ['kc-route-optimization-dev'];

export interface RelayConfig {
  supabaseUrl: string;
  /** The `iss` every accepted token must carry: `${supabaseUrl}/auth/v1`. */
  supabaseIssuer: string;
  supabaseJwksUrl: string;
  supabasePublishableKey: string;
  googleProjectId: string;
  /** Largest request body accepted (bytes). */
  maxBodyBytes: number;
  /** The JMS cap: never more than 250 visits in one optimisation. */
  maxShipments: number;
  maxVehicles: number;
  /** Longest planning period one request may cover (days). */
  maxHorizonDays: number;
  startsPerMinutePerUser: number;
  /** Visits (shipments) sent to Google per UTC day, all managers together - Google bills per shipment. */
  maxShipmentsPerDay: number;
  pollsPerMinutePerUser: number;
  requestsPerMinuteTotal: number;
  /** How long Google may search for a solution (seconds). */
  solverTimeoutSeconds: number;
  googleTimeoutMs: number;
  supabaseTimeoutMs: number;
}

export class ConfigError extends Error {}

const int = (env: Record<string, string | undefined>, name: string, fallback: number, min: number, max: number) => {
  const raw = env[name];
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new ConfigError(`${name} must be a whole number between ${min} and ${max}.`);
  return n;
};

export function loadConfig(env: Record<string, string | undefined>): RelayConfig {
  const url = (env.SUPABASE_URL ?? '').trim().replace(/\/+$/, '');
  const m = /^https:\/\/([a-z0-9]{20})\.supabase\.co$/.exec(url);
  if (!m) throw new ConfigError('SUPABASE_URL must be https://<project-ref>.supabase.co.');
  const ref = m[1];
  if (FORBIDDEN_SUPABASE_REFS.includes(ref)) throw new ConfigError('This relay is DEV-only and refuses the production Supabase project.');
  if (env.EXPECTED_SUPABASE_REF !== ref) throw new ConfigError('EXPECTED_SUPABASE_REF must equal the project ref in SUPABASE_URL.');
  const key = (env.SUPABASE_PUBLISHABLE_KEY ?? '').trim();
  if (!key) throw new ConfigError('SUPABASE_PUBLISHABLE_KEY (the public anon / publishable key) is required.');
  const project = (env.GOOGLE_PROJECT_ID ?? '').trim();
  if (!ALLOWED_GOOGLE_PROJECTS.includes(project)) throw new ConfigError(`This relay is DEV-only: GOOGLE_PROJECT_ID must be ${ALLOWED_GOOGLE_PROJECTS.join(' or ')}.`);
  return {
    supabaseUrl: url,
    supabaseIssuer: `${url}/auth/v1`,
    supabaseJwksUrl: `${url}/auth/v1/.well-known/jwks.json`,
    supabasePublishableKey: key,
    googleProjectId: project,
    maxBodyBytes: int(env, 'MAX_BODY_BYTES', 2_000_000, 1_000, 8_000_000),
    maxShipments: int(env, 'MAX_SHIPMENTS', 250, 1, 250),
    maxVehicles: int(env, 'MAX_VEHICLES', 120, 1, 500),
    maxHorizonDays: int(env, 'MAX_HORIZON_DAYS', 16, 1, 31),
    startsPerMinutePerUser: int(env, 'STARTS_PER_MINUTE_PER_USER', 3, 1, 120),
    maxShipmentsPerDay: int(env, 'MAX_SHIPMENTS_PER_DAY', 2_000, 1, 100_000),
    pollsPerMinutePerUser: int(env, 'POLLS_PER_MINUTE_PER_USER', 120, 1, 1_000),
    requestsPerMinuteTotal: int(env, 'REQUESTS_PER_MINUTE_TOTAL', 600, 1, 10_000),
    solverTimeoutSeconds: int(env, 'SOLVER_TIMEOUT_SECONDS', 60, 1, 300),
    googleTimeoutMs: int(env, 'GOOGLE_TIMEOUT_MS', 30_000, 1_000, 120_000),
    supabaseTimeoutMs: int(env, 'SUPABASE_TIMEOUT_MS', 5_000, 500, 30_000),
  };
}
