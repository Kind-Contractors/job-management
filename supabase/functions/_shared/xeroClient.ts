// Minimal Xero Custom Connection client (OAuth2 client_credentials grant).
//
// Request shape confirmed directly from the official xero-node SDK's own
// source (XeroClient.ts: getClientCredentialsToken -> tokenRequest) rather
// than assumed: POST https://identity.xero.com/connect/token, HTTP Basic
// auth (base64 client_id:client_secret), body `grant_type=client_credentials`,
// application/x-www-form-urlencoded. A Custom Connection is bound to exactly
// one Xero organisation, so — unlike the standard OAuth2 authorization-code
// flow — no Xero-tenant-id header and no /connections lookup is needed.
//
// XERO_CLIENT_ID / XERO_CLIENT_SECRET are read ONLY from this Edge
// Function's own environment (Supabase Edge Function secrets). Never log,
// return, or otherwise surface either value, or the raw access token, from
// any function that imports this module.
//
// Xero allows each organisation 60 API calls a minute, 5,000 a day and 5 at a time. So that every action does not spend a
// token request and a GET /Organisation before its real call, the token and the verified organisation are kept while this
// function instance stays loaded (see "connection cache" below). Nothing is ever retried automatically: a 429 is reported
// with Xero's own Retry-After and X-Rate-Limit-Problem, and the caller decides.

const TOKEN_URL = 'https://identity.xero.com/connect/token';
const API_BASE = 'https://api.xero.com/api.xro/2.0';

interface XeroTokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
}

/** Xero's own rate-limit details from a 429 response, or null when it sent none (or sent something unreadable). */
export interface XeroRateLimit {
  /** Seconds Xero asked us to wait (Retry-After, as seconds or an HTTP date), or null. */
  retryAfterSeconds: number | null;
  /** Which limit was hit (X-Rate-Limit-Problem: for example "minute", "day", "concurrent", "appminute"), or null. */
  problem: string | null;
}

function parseRetryAfter(value: string | null): number | null {
  const v = (value ?? '').trim();
  if (v === '') return null;
  if (/^\d+$/.test(v)) return Number(v);
  const when = Date.parse(v);
  return Number.isNaN(when) ? null : Math.max(0, Math.ceil((when - clock()) / 1000));
}

/** Only a short word is kept: the header is Xero's, so anything else is not echoed into logs or messages. */
function parseProblem(value: string | null): string | null {
  const v = (value ?? '').trim().toLowerCase();
  return /^[a-z]{1,32}$/.test(v) ? v : null;
}

export function readRateLimit(headers: Headers): XeroRateLimit {
  return { retryAfterSeconds: parseRetryAfter(headers.get('retry-after')), problem: parseProblem(headers.get('x-rate-limit-problem')) };
}

/** The endpoint for a log line: no query string (a search term can be an email address) and no ids. */
function endpointForLog(path: string): string {
  return path.split('?')[0].replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id');
}

/** One structured line per 429: the endpoint and Xero's limit details only - never a token, secret, body, id or search term. */
function logRateLimited(endpoint: string, rateLimit: XeroRateLimit): void {
  console.warn(
    JSON.stringify({ event: 'xero_rate_limited', endpoint: endpointForLog(endpoint), status: 429, retryAfterSeconds: rateLimit.retryAfterSeconds, rateLimitProblem: rateLimit.problem }),
  );
}

/**
 * Exchanges the Edge Function's own client_id/secret for an access token (one request, no cache; see getXeroAccessToken).
 * Throws with only the HTTP status and Xero's own (non-secret) error payload - never the credentials themselves. A 429 is a
 * XeroHttpError carrying Xero's rate-limit details.
 */
async function requestXeroToken(clientId: string, clientSecret: string): Promise<{ token: string; expiresInSeconds: number | null }> {
  const basicAuth = btoa(`${clientId}:${clientSecret}`);

  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basicAuth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });

  if (response.status === 429) {
    const rateLimit = readRateLimit(response.headers);
    logRateLimited('identity/connect/token', rateLimit);
    throw new XeroHttpError(429, 'Xero token request failed (HTTP 429).', rateLimit);
  }
  if (!response.ok) {
    // Xero's own token-error body is a standard OAuth2 error shape (e.g.
    // {"error":"invalid_client"}) — safe to relay, it never echoes the
    // secret back.
    const body = await response.text();
    throw new Error(`Xero token request failed (HTTP ${response.status}): ${body}`);
  }

  const token = (await response.json()) as XeroTokenResponse;
  const expiresIn = typeof token.expires_in === 'number' && Number.isFinite(token.expires_in) ? token.expires_in : null;
  return { token: token.access_token, expiresInSeconds: expiresIn };
}

// ---- connection cache ---------------------------------------------------------------------------------------------------------
// Kept in this module, so for as long as one Edge Function instance stays loaded. Both entries belong to ONE set of
// credentials, identified by the client id and a SHA-256 hash of the secret (the secret itself is never stored here). Different
// credentials - a swapped secret - never reuse either entry: they get their own token and their own organisation check.

/** A token is not reused in its last minute, so it cannot expire between being handed out and being used. */
export const TOKEN_REFRESH_MARGIN_MS = 60_000;
/** How long a verified organisation is trusted before GET /Organisation is asked again (and never longer than its token). */
export const ORGANISATION_VERIFICATION_TTL_MS = 10 * 60_000;

let clock: () => number = () => Date.now();

interface CachedToken {
  fingerprint: string;
  token: string;
  expiresAt: number;
}
interface CachedOrganisation {
  fingerprint: string;
  token: string;
  organisationId: string;
  expiresAt: number;
}

let cachedToken: CachedToken | null = null;
let tokenRequest: { fingerprint: string; promise: Promise<string> } | null = null;
let cachedOrganisation: CachedOrganisation | null = null;
let organisationRequest: { fingerprint: string; token: string; promise: Promise<string> } | null = null;

async function credentialFingerprint(clientId: string, clientSecret: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(clientSecret));
  const hash = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `${clientId}:${hash}`;
}

/** Forgets the cached token and organisation (for example after a 401). */
export function forgetXeroConnection(): void {
  cachedToken = null;
  tokenRequest = null;
  cachedOrganisation = null;
  organisationRequest = null;
}

/** Forgets only the verified organisation, so the next check asks Xero again (after a failed or refused verification). */
export function forgetOrganisationVerification(): void {
  cachedOrganisation = null;
  organisationRequest = null;
}

/** Tests only: an empty cache and, optionally, a fake clock. */
export function resetXeroConnectionCache(now?: () => number): void {
  forgetXeroConnection();
  clock = now ?? (() => Date.now());
}

/**
 * An access token for this Edge Function's own credentials. A token is reused until TOKEN_REFRESH_MARGIN_MS before it
 * expires; requests that need one at the same moment share a single token request. A token Xero gave no lifetime for is used
 * once and not kept. A failed request leaves nothing cached.
 */
export async function getXeroAccessToken(): Promise<string> {
  const clientId = Deno.env.get('XERO_CLIENT_ID');
  const clientSecret = Deno.env.get('XERO_CLIENT_SECRET');
  if (!clientId || !clientSecret) {
    throw new Error('XERO_CLIENT_ID/XERO_CLIENT_SECRET are not configured in this Edge Function\'s secrets.');
  }
  const fingerprint = await credentialFingerprint(clientId, clientSecret);

  if (cachedToken && cachedToken.fingerprint !== fingerprint) forgetXeroConnection(); // the credentials changed
  if (cachedToken && clock() < cachedToken.expiresAt) return cachedToken.token;
  if (tokenRequest && tokenRequest.fingerprint === fingerprint) return tokenRequest.promise;

  const promise = (async () => {
    const { token, expiresInSeconds } = await requestXeroToken(clientId, clientSecret);
    const expiresAt = expiresInSeconds === null ? 0 : clock() + expiresInSeconds * 1000 - TOKEN_REFRESH_MARGIN_MS;
    if (expiresAt > clock()) cachedToken = { fingerprint, token, expiresAt };
    return token;
  })();
  const request = { fingerprint, promise };
  tokenRequest = request;
  try {
    return await promise;
  } finally {
    if (tokenRequest === request) tokenRequest = null;
  }
}

/**
 * The id of the organisation this connection is bound to, verified with GET /Organisation at most once per
 * ORGANISATION_VERIFICATION_TTL_MS for the same credentials and token; concurrent checks share one request. A token that is
 * not the cached one (for example one Xero gave no lifetime for) is always checked live. A failed lookup is never cached.
 */
export async function getVerifiedOrganisationId(accessToken: string): Promise<string> {
  const owner = cachedToken && cachedToken.token === accessToken ? cachedToken : null;
  if (!owner) return getConnectedOrganisationId(accessToken);
  const { fingerprint } = owner;

  if (cachedOrganisation && (cachedOrganisation.fingerprint !== fingerprint || cachedOrganisation.token !== accessToken)) cachedOrganisation = null;
  if (cachedOrganisation && clock() < cachedOrganisation.expiresAt) return cachedOrganisation.organisationId;
  if (organisationRequest && organisationRequest.fingerprint === fingerprint && organisationRequest.token === accessToken) return organisationRequest.promise;

  const promise = (async () => {
    const organisationId = await getConnectedOrganisationId(accessToken);
    // Only kept while the same credentials and token are still the cached ones.
    if (cachedToken && cachedToken.fingerprint === fingerprint && cachedToken.token === accessToken) {
      cachedOrganisation = { fingerprint, token: accessToken, organisationId, expiresAt: Math.min(clock() + ORGANISATION_VERIFICATION_TTL_MS, cachedToken.expiresAt) };
    }
    return organisationId;
  })();
  const request = { fingerprint, token: accessToken, promise };
  organisationRequest = request;
  try {
    return await promise;
  } catch (err) {
    forgetOrganisationVerification();
    throw err;
  } finally {
    if (organisationRequest === request) organisationRequest = null;
  }
}

/** Called on a non-2xx Accounting API answer: a 401 means the token is no longer good, so it (and its verification) is dropped. */
async function failedResponse(response: Response, accessToken: string, path: string): Promise<XeroHttpError> {
  if (response.status === 401 && cachedToken?.token === accessToken) forgetXeroConnection();
  if (response.status === 429) {
    const rateLimit = readRateLimit(response.headers);
    logRateLimited(path, rateLimit);
    // The body is not kept for a 429: it says nothing the headers do not, and the message must stay free of response data.
    return new XeroHttpError(429, `Xero API request to ${endpointForLog(path)} failed (HTTP 429).`, rateLimit);
  }
  const body = await response.text();
  return new XeroHttpError(response.status, `Xero API request to ${path} failed (HTTP ${response.status}): ${body}`);
}

/**
 * A Xero Accounting API request that came back non-2xx. Carries the HTTP status so a caller can tell "not found" (404)
 * apart from every other failure without parsing the message. The message text is unchanged from before.
 */
export class XeroHttpError extends Error {
  readonly status: number;
  /** Set on a 429: Xero's Retry-After and X-Rate-Limit-Problem. */
  readonly rateLimit: XeroRateLimit | null;
  constructor(status: number, message: string, rateLimit: XeroRateLimit | null = null) {
    super(message);
    this.name = 'XeroHttpError';
    this.status = status;
    this.rateLimit = rateLimit;
  }
}

/** True for a Xero 429 (token or Accounting API). */
export function isXeroRateLimited(err: unknown): err is XeroHttpError {
  return err instanceof XeroHttpError && err.status === 429;
}

const PROBLEM_TEXT: Record<string, string> = {
  minute: 'its per-minute limit',
  day: 'its daily limit',
  concurrent: 'its limit on requests at the same time',
  appminute: 'its app-wide per-minute limit',
};

function waitText(seconds: number | null): string {
  if (seconds === null) return 'in a minute or two';
  if (seconds < 90) return `in about ${Math.max(1, seconds)} second${seconds === 1 ? '' : 's'}`;
  if (seconds < 90 * 60) return `in about ${Math.round(seconds / 60)} minutes`;
  return `in about ${Math.round(seconds / 3600)} hours`;
}

/** What a manager is told about a 429: that Xero is limiting requests, which limit, and when to try again. */
export function describeXeroRateLimit(rateLimit: XeroRateLimit | null, outcome = 'Nothing was changed.'): string {
  const which = rateLimit?.problem ? PROBLEM_TEXT[rateLimit.problem] ?? `its "${rateLimit.problem}" limit` : 'its request limit';
  return `Xero is temporarily refusing requests from this app because it reached ${which} (HTTP 429). Try again ${waitText(rateLimit?.retryAfterSeconds ?? null)}. ${outcome}`;
}

/** A read-only GET against the Xero Accounting API, using an already-obtained access token. */
export async function xeroGet<T>(accessToken: string, path: string): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
      // No Xero-tenant-id header — a Custom Connection is scoped to one org.
    },
  });

  if (!response.ok) throw await failedResponse(response, accessToken, path);

  return (await response.json()) as T;
}

/**
 * A write against the Xero Accounting API. `idempotencyKey`, when given, is
 * sent as Xero's own documented Idempotency-Key header — passing the SAME
 * key on a retry makes Xero return the original result instead of creating
 * a duplicate (confirmed via the Xero Node SDK's own createInvoices
 * signature, which accepts this same parameter).
 */
export async function xeroPost<T>(
  accessToken: string,
  path: string,
  body: unknown,
  idempotencyKey?: string,
): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    body: JSON.stringify(body),
  });

  // Never retried here: a write (invoice create/update, email) is only ever repeated by a person, with its idempotency key.
  if (!response.ok) throw await failedResponse(response, accessToken, path);

  // Some successful Xero responses (e.g. POST /Invoices/{id}/Email) return an
  // empty body — response.json() throws "Unexpected end of JSON input" on
  // that, even though the request genuinely succeeded. Callers that don't
  // need a return value (emailInvoice) never see this; callers that do
  // (createAuthorisedInvoice) already have their own check for a missing
  // expected field.
  const responseText = await response.text();
  return (responseText ? JSON.parse(responseText) : {}) as T;
}

// Contacts: read by id and a read-only search, nothing else. There is no create and no update: the app never creates or changes a
// Xero contact. A manager links each local contact to an EXISTING Xero contact explicitly (xero-link-contact).

const XERO_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True only for a well-formed Xero GUID. Checked before an ID is placed in a URL path, so a stored value can never alter the request. */
export function isXeroId(value: unknown): value is string {
  return typeof value === 'string' && XERO_ID_PATTERN.test(value);
}

/**
 * The id of the Xero organisation this connection is actually bound to, read from Xero itself (GET /Organisation), every time.
 * The credentials alone do not say which organisation they belong to, so the id is asked for rather than assumed. The safeguard
 * uses getVerifiedOrganisationId, which caches this per credentials and token.
 */
export async function getConnectedOrganisationId(accessToken: string): Promise<string> {
  const result = await xeroGet<{ Organisations?: { OrganisationID?: string }[] }>(accessToken, '/Organisation');
  const id = result.Organisations?.[0]?.OrganisationID;
  if (typeof id !== 'string' || id.trim() === '') throw new Error('Xero did not return an organisation id.');
  return id.trim();
}

export type XeroLookup<T> = { outcome: 'found'; value: T } | { outcome: 'not_found' };

async function lookupById<T>(accessToken: string, path: string, pick: (body: any) => T | undefined): Promise<XeroLookup<T>> {
  try {
    const found = pick(await xeroGet<unknown>(accessToken, path));
    return found === undefined ? { outcome: 'not_found' } : { outcome: 'found', value: found };
  } catch (err) {
    if (err instanceof XeroHttpError && err.status === 404) return { outcome: 'not_found' };
    throw err;
  }
}

/** Reads one contact BY ID in the connected organisation. An id that is malformed, or that does not exist in THIS organisation, is 'not_found' - no request is made for a malformed one. */
export async function getContactById(accessToken: string, contactId: string): Promise<XeroLookup<XeroContact>> {
  if (!isXeroId(contactId)) return { outcome: 'not_found' };
  return lookupById(accessToken, `/Contacts/${contactId}`, (body) => body?.Contacts?.[0]);
}

/**
 * A read-only text search of the connected organisation's contacts (archived included, so a manager can see them and be
 * told why they cannot be linked). Used ONLY by the manager-only link dialog, to show candidates a person then picks from.
 * Its result is never used to decide anything: nothing is linked, matched or created from it. The term travels as one
 * encoded query parameter, never inside a `where` expression.
 */
/** Xero refuses a Contacts searchTerm longer than this (HTTP 400 "SearchTerm has a maximum length of 50 characters"). */
export const XERO_SEARCH_TERM_MAX = 50;

/**
 * A term Xero will accept: whitespace collapsed, at most XERO_SEARCH_TERM_MAX characters. Xero's search matches a term CONTAINED
 * in a name or email, so a shortened term finds every contact the full one would (and more); callers must still compare the
 * full name or email of each result themselves.
 */
export function boundedSearchTerm(term: string): string {
  return term.replace(/\s+/g, ' ').trim().slice(0, XERO_SEARCH_TERM_MAX).trim();
}

export async function searchContacts(accessToken: string, term: string, pageSize = 25): Promise<XeroContact[]> {
  if (term.length > XERO_SEARCH_TERM_MAX) {
    // Never sent: Xero would answer 400. Callers shorten with boundedSearchTerm() and compare full values themselves.
    throw new Error(`A Xero contact search term may be at most ${XERO_SEARCH_TERM_MAX} characters.`);
  }
  const params = new URLSearchParams({ searchTerm: term, includeArchived: 'true', page: '1', pageSize: String(pageSize) });
  const result = await xeroGet<{ Contacts?: XeroContact[] }>(accessToken, `/Contacts?${params.toString()}`);
  return result.Contacts ?? [];
}

export interface XeroInvoiceSummary {
  InvoiceID: string;
  Contact?: { ContactID?: string };
}

/** Reads one invoice BY ID in the connected organisation; 'not_found' for a malformed id or one that does not exist in THIS organisation. */
export async function getInvoiceById(accessToken: string, invoiceId: string): Promise<XeroLookup<XeroInvoiceSummary>> {
  if (!isXeroId(invoiceId)) return { outcome: 'not_found' };
  return lookupById(accessToken, `/Invoices/${invoiceId}`, (body) => body?.Invoices?.[0]);
}

export interface XeroInvoiceLineItemInput {
  Description: string;
  Quantity: number;
  UnitAmount: number;
  AccountCode: string;
  TaxType: string;
}

export interface XeroCreatedInvoice {
  InvoiceID: string;
  InvoiceNumber: string;
}

export interface XeroInvoiceRequest {
  /**
   * The LOCAL invoice (invoices.id) this request is for. Part of the idempotency key, so two different local invoices with
   * identical content can never share a key (Xero would answer the second with the first one's invoice), while every retry
   * of the same local invoice still reuses its key.
   */
  localInvoiceId: string;
  contactId: string;
  reference: string | null;
  dueDate: string;
  lineItems: XeroInvoiceLineItemInput[];
}

/**
 * Derives the Xero Idempotency-Key from the actual request content — a
 * SHA-256 hash of every field that ends up in the invoice payload — rather
 * than a fixed value chosen once when the local draft was created.
 *
 * Xero associates an idempotency key with the literal request body it was
 * first used with, INCLUDING a request Xero went on to reject (a 400
 * validation error still "uses up" the key against that exact body — Xero
 * returns "Idempotency Key ... is used with a different request" if the
 * same key is retried with a different body, even though nothing was ever
 * actually created). A key generated once per invoice row and reused
 * across every retry breaks the moment the retried payload legitimately
 * changes (e.g. a missing required field gets fixed, or the manager edits
 * a price) — exactly the bug this fixes.
 *
 * Deriving the key from the payload itself keeps both properties Xero's
 * mechanism is meant to provide: a genuine retry of an UNCHANGED request
 * (e.g. after a network timeout where it's unknown whether Xero already
 * received it) hashes to the same key, so Xero's own dedup safely returns
 * the original result instead of creating a duplicate; a CHANGED request
 * (the actual fix-and-retry case) hashes to a different key, so Xero
 * correctly treats it as new rather than rejecting it.
 *
 * The CREATE and a later UPDATE of the same invoice are different requests
 * (POST /Invoices vs POST /Invoices/{InvoiceID}, whose body also names the
 * invoice), so they must never share a key: with identical content they
 * used to, and Xero refused the update ("Idempotency Key ... is used with a
 * different request" - seen live on DEV, INV-0030). `existingInvoiceId`
 * (given for an update) therefore goes into the key. A create's key is
 * exactly what it always was, so a create retried after a lost response
 * still gets Xero's original invoice back instead of a duplicate; repeated
 * updates of the same invoice with the same content share their own key.
 */
export async function computeInvoiceIdempotencyKey(request: XeroInvoiceRequest, existingInvoiceId?: string): Promise<string> {
  const content = {
    localInvoiceId: request.localInvoiceId,
    contactId: request.contactId,
    reference: request.reference,
    dueDate: request.dueDate,
    lineItems: request.lineItems.map((li) => ({
      Description: li.Description,
      Quantity: li.Quantity,
      UnitAmount: li.UnitAmount,
      AccountCode: li.AccountCode,
      TaxType: li.TaxType,
    })),
  };
  // Appended (not mixed in) so a create hashes byte-for-byte as before.
  const canonical = JSON.stringify(existingInvoiceId ? { ...content, operation: 'update', xeroInvoiceId: existingInvoiceId } : content);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Creates a sales invoice AUTHORISED immediately (never left as DRAFT) —
 * per Luke's explicit requirement that Send both creates/updates and sends
 * the invoice in one action, and because an invoice must be AUTHORISED
 * before it can be emailed at all. The idempotency key is always derived
 * from `input` itself (see computeInvoiceIdempotencyKey) — callers never
 * supply one, so it can't drift out of sync with the payload it's meant to
 * guard.
 *
 * `existingInvoiceId`, when given, UPDATES that specific Xero invoice
 * instead of creating a new one — this app's own Send action can be
 * clicked again on an invoice it already created (e.g. the email step
 * failed the first time, or Luke changed the amount/recipient before
 * retrying), and must never produce a second Xero invoice for the same
 * local draft.
 *
 * Verified directly against the official xero-node SDK's own source
 * (which exposes a distinct `updateInvoice(tenantId, invoiceId, ...)`
 * method, separate from bulk `createInvoices`/`updateOrCreateInvoices`)
 * rather than assumed: Xero's update path is `POST /Invoices/{InvoiceID}`
 * — the ID goes in the URL, not merely included in the body of a POST to
 * the bare `/Invoices` collection endpoint. Posting to the bare endpoint
 * always creates; only the ID-scoped path updates the specific invoice —
 * getting this wrong is exactly what would risk a duplicate invoice.
 */
export async function createOrUpdateAuthorisedInvoice(
  accessToken: string,
  input: XeroInvoiceRequest,
  existingInvoiceId?: string,
): Promise<XeroCreatedInvoice> {
  const idempotencyKey = await computeInvoiceIdempotencyKey(input, existingInvoiceId);
  const path = existingInvoiceId ? `/Invoices/${existingInvoiceId}` : '/Invoices';
  const result = await xeroPost<{ Invoices: XeroCreatedInvoice[] }>(
    accessToken,
    path,
    {
      Invoices: [
        {
          Type: 'ACCREC',
          ...(existingInvoiceId ? { InvoiceID: existingInvoiceId } : {}),
          Contact: { ContactID: input.contactId },
          LineItems: input.lineItems,
          Status: 'AUTHORISED',
          DueDate: input.dueDate,
          ...(input.reference ? { Reference: input.reference } : {}),
        },
      ],
    },
    idempotencyKey,
  );
  const invoice = result.Invoices?.[0];
  if (!invoice) throw new Error(`Xero did not return the ${existingInvoiceId ? 'updated' : 'created'} invoice.`);
  return invoice;
}

/** Sends Xero's own templated email for an already-AUTHORISED invoice. */
export async function emailInvoice(accessToken: string, xeroInvoiceId: string): Promise<void> {
  await xeroPost(accessToken, `/Invoices/${xeroInvoiceId}/Email`, {});
}

export interface XeroAccount {
  AccountID: string;
  Code?: string;
  Name: string;
  Type: string;
  Status: string;
  Class?: string;
}

/**
 * A tax rate as GET /TaxRates returns it (Xero's OpenAPI TaxRate schema). The schema marks NO field as required, so every one is
 * treated as possibly absent. Xero's own example: the built-in purchase rate is TaxType INPUT2 / ReportTaxType INPUT /
 * CanApplyToRevenue false; the built-in sales rate is TaxType OUTPUT2 / ReportTaxType OUTPUT / CanApplyToRevenue true. Rates an
 * organisation (or an app such as Jobber) adds get generated TaxTypes such as TAX001.
 */
export interface XeroTaxRate {
  Name?: string;
  TaxType?: string;
  /** Status codes: ACTIVE, DELETED, ARCHIVED, PENDING. */
  Status?: string;
  /** How the rate is reported (for the UK VAT return): OUTPUT for standard-rated sales, INPUT for purchases, and others. */
  ReportTaxType?: string;
  /** Whether the rate can be used on revenue (sales) accounts. Read-only in Xero. */
  CanApplyToRevenue?: boolean;
  DisplayTaxRate?: number;
}

export interface XeroContact {
  ContactID: string;
  Name: string;
  EmailAddress?: string;
  ContactStatus: string;
  AccountNumber?: string;
  /** Present when this contact was merged into another: the surviving contact's id. */
  MergedToContactID?: string;
  Addresses?: {
    AddressType?: string;
    AddressLine1?: string;
    AddressLine2?: string;
    AddressLine3?: string;
    AddressLine4?: string;
    City?: string;
    Region?: string;
    PostalCode?: string;
    Country?: string;
  }[];
  ContactPersons?: { IncludeInEmails?: boolean }[];
}

export type ResolvedAccount =
  | { outcome: 'found'; account: { accountId: string; code: string | null; name: string; type: string; status: string } }
  | { outcome: 'not_found' }
  | { outcome: 'multiple'; candidateCount: number };

/**
 * Finds the account named "Sales" — matched by name, not by a hardcoded
 * Code/Type, since Luke's requirement is the account named "Sales" and the
 * actual code is specific to this organisation's chart of accounts (must be
 * resolved live, never assumed — e.g. NOT hardcoded as "200"). Returns an
 * honest 'not_found'/'multiple' outcome rather than guessing when the match
 * isn't exactly one account.
 */
export function findSalesAccount(accounts: XeroAccount[]): ResolvedAccount {
  const matches = accounts.filter((a) => a.Status === 'ACTIVE' && a.Name.trim().toLowerCase() === 'sales');
  if (matches.length === 0) return { outcome: 'not_found' };
  if (matches.length > 1) return { outcome: 'multiple', candidateCount: matches.length };
  const a = matches[0];
  return { outcome: 'found', account: { accountId: a.AccountID, code: a.Code ?? null, name: a.Name, type: a.Type, status: a.Status } };
}

/** Xero's built-in UK "20% (VAT on Income)" rate. */
export const BUILT_IN_UK_SALES_TAX_TYPE = 'OUTPUT2';
/** ReportTaxTypes that confirm a standard-rated SALES rate. */
const SALES_REPORT_TAX_TYPES = new Set(['OUTPUT', 'OUTPUT2']);

export type TaxRateClassification = 'sales' | 'purchase' | 'unclassified';

/** One active 20% rate as the matcher saw it: what the diagnostic lists. Names and codes only; nothing secret. */
export interface TaxRateCandidate {
  name: string;
  taxType: string | null;
  reportTaxType: string | null;
  canApplyToRevenue: boolean | null;
  classification: TaxRateClassification;
}

export type ResolvedTaxRate =
  | { outcome: 'found'; taxRate: { taxType: string; name: string; displayTaxRate: number; status: string }; candidates: TaxRateCandidate[] }
  | { outcome: 'not_found'; candidates: TaxRateCandidate[] }
  | { outcome: 'ambiguous'; reason: string; candidates: TaxRateCandidate[] };

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

/**
 * Purchase: Xero says it cannot be used on revenue, or reports it as an input (purchase) type.
 * Sales: Xero says it CAN be used on revenue AND reports it as standard-rated output. A missing value never counts as either.
 */
export function classifyTaxRate(t: XeroTaxRate): TaxRateClassification {
  const report = text(t.ReportTaxType)?.toUpperCase() ?? null;
  if (t.CanApplyToRevenue === false || (report !== null && report.includes('INPUT'))) return 'purchase';
  if (t.CanApplyToRevenue === true && report !== null && SALES_REPORT_TAX_TYPES.has(report) && text(t.TaxType)) return 'sales';
  return 'unclassified';
}

/** A rate an organisation or another app created: Xero gives these generated TaxTypes such as TAX001. */
export function isCustomTaxType(taxType: string | null): boolean {
  return taxType !== null && /^TAX\d+$/i.test(taxType);
}

/**
 * Finds the 20% VAT rate for SALES invoice lines, or refuses with the reason. Never guesses:
 *   1. Only ACTIVE rates whose DisplayTaxRate is 20 are considered.
 *   2. Purchase rates are excluded (CanApplyToRevenue false, or an INPUT report type).
 *   3. Xero's built-in UK sales rate (TaxType OUTPUT2) is chosen when it is the ONE rate with that TaxType and Xero classifies it
 *      as sales (CanApplyToRevenue true, ReportTaxType OUTPUT) - even when other 20% rates exist (for example one added by Jobber).
 *   4. Without it, a single sales-classified rate is accepted only if it is not a custom (TAXnnn) rate and nothing else is unclear.
 *   5. Anything else - only custom rates, several possible rates, or rates Xero has not fully classified - is refused, and the
 *      result lists every active 20% rate with its TaxType, ReportTaxType and CanApplyToRevenue for the diagnostic.
 */
export function find20PercentSalesTaxRate(taxRates: XeroTaxRate[]): ResolvedTaxRate {
  const active20 = taxRates.filter(
    (t) => t.Status === 'ACTIVE' && typeof t.DisplayTaxRate === 'number' && Number.isFinite(t.DisplayTaxRate) && Math.abs(t.DisplayTaxRate - 20) < 0.001,
  );
  const seen = active20.map((t) => ({ rate: t, classification: classifyTaxRate(t) }));
  const candidates: TaxRateCandidate[] = seen.map(({ rate, classification }) => ({
    name: text(rate.Name) ?? '(unnamed)',
    taxType: text(rate.TaxType),
    reportTaxType: text(rate.ReportTaxType),
    canApplyToRevenue: typeof rate.CanApplyToRevenue === 'boolean' ? rate.CanApplyToRevenue : null,
    classification,
  }));
  const found = (t: XeroTaxRate): ResolvedTaxRate => ({
    outcome: 'found',
    taxRate: { taxType: text(t.TaxType)!, name: text(t.Name) ?? text(t.TaxType)!, displayTaxRate: t.DisplayTaxRate!, status: t.Status! },
    candidates,
  });
  const ambiguous = (reason: string): ResolvedTaxRate => ({ outcome: 'ambiguous', reason, candidates });

  const sales = seen.filter((c) => c.classification === 'sales').map((c) => c.rate);
  const unclassified = seen.filter((c) => c.classification === 'unclassified').map((c) => c.rate);
  if (sales.length === 0 && unclassified.length === 0) return { outcome: 'not_found', candidates };

  const isBuiltIn = (t: XeroTaxRate) => text(t.TaxType)?.toUpperCase() === BUILT_IN_UK_SALES_TAX_TYPE;
  const builtInSales = sales.filter(isBuiltIn);
  if (builtInSales.length === 1) return found(builtInSales[0]);
  if (builtInSales.length > 1) return ambiguous(`Xero lists ${builtInSales.length} active rates with the built-in TaxType ${BUILT_IN_UK_SALES_TAX_TYPE}.`);
  if (unclassified.some(isBuiltIn)) {
    return ambiguous(`Xero's built-in 20% sales rate (${BUILT_IN_UK_SALES_TAX_TYPE}) did not come back classified as a sales rate (CanApplyToRevenue true and ReportTaxType OUTPUT).`);
  }
  if (sales.length === 1 && unclassified.length === 0 && !isCustomTaxType(text(sales[0].TaxType))) return found(sales[0]);
  if (sales.length > 0 && sales.every((t) => isCustomTaxType(text(t.TaxType))) && unclassified.length === 0) {
    return ambiguous(`Xero's built-in 20% sales rate (${BUILT_IN_UK_SALES_TAX_TYPE}) was not found, and a custom rate is never chosen automatically.`);
  }
  return ambiguous('More than one active 20% rate could apply to sales, or Xero did not say whether a rate is for sales or purchases.');
}

/** The message stored on the invoice when no rate can be chosen: what to fix, and the rates Xero returned (names and codes only). */
export function describeTaxRateProblem(resolved: Exclude<ResolvedTaxRate, { outcome: 'found' }>): string {
  const show = (v: string | boolean | null) => (v === null ? 'not provided' : String(v));
  const listed = resolved.candidates
    .slice(0, 12)
    .map((c) => `${c.name} (TaxType ${show(c.taxType)}, ReportTaxType ${show(c.reportTaxType)}, CanApplyToRevenue ${show(c.canApplyToRevenue)})`)
    .join('; ');
  const rates = resolved.candidates.length === 0 ? ' Xero returned no active 20% rates.' : ` Active 20% rates in Xero: ${listed}${resolved.candidates.length > 12 ? '; …' : ''}.`;
  if (resolved.outcome === 'not_found') {
    return `No active 20% sales VAT rate found in this Xero organisation, so nothing was created or changed in Xero.${rates}`;
  }
  return `The 20% sales VAT rate could not be chosen safely, so nothing was created or changed in Xero. ${resolved.reason} Check the tax rates in Xero (Accounting settings, Tax rates).${rates}`;
}
