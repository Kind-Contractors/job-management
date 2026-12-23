// Routing Planner phase 3 - what is sent to Gemini, what is asked, and how the answer is checked. Pure code (no Deno, no
// network) so the Edge Function and the Node tests use exactly the same rules.
//
// ALLOWLIST, not masking: the payload is BUILT from the fields named in ALLOWED_SOURCES and nothing else. Building access
// (building_access: key safes, keyholders, parking, fob rules), addresses, postcodes, client and contact records, prices,
// technician names, issues, photos and internal status notes are never read into it. The building's routing notes
// (building_routing.notes - planning text the manager writes on Building Details, e.g. "loading bay round the back") are
// allowed like the site instructions. The allowlisted free text is additionally scrubbed of
// anything that looks like an e-mail address, a phone number or a door/key code, in case one was typed into it.
//
// NEVER INVENT: every value Gemini returns must quote, word for word, the text it came from. A value without such a quote,
// out of range, or not in the capability catalogue is turned into "missing" with the reason - it is never stored as a
// suggestion. Durations are only ever taken when the text states them; history-based durations are a separate,
// deterministic suggestion (src/lib/historicalDurations.ts).

/** Pinned model. Overridable by the GEMINI_MODEL secret, but never an alias that can change underneath us. */
// Measured on DEV with the project's free-tier key (2026-12-03, same prompt and schema on synthetic text): 3.5-flash-lite
// answered 5 of 6 calls with all 6 facts and nothing invented (2-7 s); 4-hydrogen and 3.8-flash answered 503 "high demand"
// (and 4-hydrogen hit its free daily quota). So the lite model leads and the others are fallbacks.
export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
/**
 * Tried in order when the one before is busy or rate-limited (all stable, free-tier models). Overridable with the
 * GEMINI_FALLBACK_MODELS secret (comma-separated pinned names). The model that answered is recorded on the run.
 */
export const FALLBACK_GEMINI_MODELS = ['gemini-3.8-flash', 'gemini-4-hydrogen'];

/** Synthetic ZZ test text used ONLY by the diagnose action (never real data): one value per field it should find. */
export const DIAGNOSE_RECORD: ExtractionRecord = {
  job_summary: 'ZZ SYNTHETIC TEST JOB - window cleaning',
  job_type: 'window_cleaning',
  frequency_type: 'monthly',
  job_notes: null,
  schedule_notes: 'SYNTHETIC TEST TEXT. Must be on site between 08:00 and 10:00. Needs two operatives and the water-fed pole. Usually takes about 90 minutes for two people.',
  extra_requirements: 'SYNTHETIC TEST TEXT. Car park height barrier 2.1m. Site open 07:00 to 18:00.',
  reports: [],
};
export const DIAGNOSE_CAPABILITIES: CapabilityRef[] = [{ code: 'zz_water_fed_pole', label: 'ZZ Water-fed pole', kind: 'equipment' }];
/** What the diagnose text states, field by field. */
export const DIAGNOSE_EXPECTED: Record<string, unknown> = {
  min_crew: 2, time_window: { from: '08:00', to: '10:00' }, required_capabilities: ['zz_water_fed_pole'], duration_2p_min: 90,
  vehicle_height_limit_m: 2.1, site_access_hours: { from: '07:00', to: '18:00' }, duration_1p_min: null, flexibility: null,
};
export const PROMPT_VERSION = 'routing-extract-v1';

export const ALLOWED_SOURCES = [
  'jobs.job_summary',
  'jobs.job_type',
  'jobs.frequency_type',
  'jobs.job_notes',
  'schedules.notes',
  'buildings.extra_requirements',
  'building_routing.notes',
  'reports.work_carried_out',
  'reports.technician_notes',
] as const;
export type AllowedSource = (typeof ALLOWED_SOURCES)[number];

export const FIELDS = [
  'min_crew',
  'time_window',
  'flexibility',
  'required_capabilities',
  'duration_1p_min',
  'duration_2p_min',
  'vehicle_height_limit_m',
  'site_access_hours',
] as const;
export type FieldName = (typeof FIELDS)[number];

export type SuggestionStatus = 'explicit' | 'inferred' | 'missing' | 'conflicting';
export type Confidence = 'high' | 'medium' | 'low';

export interface SourceText {
  /** e.g. 'jobs.job_summary' or 'reports.technician_notes#2' (the 2nd most recent approved report). */
  source: string;
  text: string;
}

export interface Evidence {
  source: string;
  quote: string;
}

export interface Suggestion {
  field: FieldName;
  value: unknown | null;
  status: SuggestionStatus;
  confidence: Confidence;
  evidence: Evidence[];
  reason: string | null;
}

export interface CapabilityRef {
  code: string;
  label: string;
  kind: 'equipment' | 'ticket';
}

/** The record the Edge Function reads (only these columns). */
export interface ExtractionRecord {
  job_summary: string | null;
  job_type: string | null;
  frequency_type: string | null;
  job_notes: string | null;
  schedule_notes: string | null;
  extra_requirements: string | null;
  /** building_routing.notes for the job's building (optional: absent when the building has no routing record). */
  building_routing_notes?: string | null;
  /** Most recent approved reports first; at most 5 are used. */
  reports: { work_carried_out: string | null; technician_notes: string | null }[];
}

const MAX_SOURCE_CHARS = 2000;
const MAX_REPORTS = 5;

/** Removes contact details and codes that someone may have typed into free text. Applied before anything is sent. */
export function scrub(text: string): string {
  return text
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[removed]')
    // key safe / door / gate / alarm codes: the word, an optional "code"/"no"/":", then the digits or letters.
    .replace(/\b(key\s*safe|keysafe|lock\s*box|door|gate|alarm|fob|entry|access|pin)(\s*(code|no\.?|number|pin))?\s*[:#-]?\s*[A-Z]?\d[\dA-Z*#-]{2,}/gi, '$1 [removed]')
    .replace(/\bcode\s*[:#-]?\s*[A-Z]?\d[\dA-Z*#-]{2,}/gi, 'code [removed]')
    // phone numbers: 9+ digits allowing spaces, dots, dashes, brackets and a leading +.
    .replace(/(?:\+?\d[\s().-]*){9,}\d/g, '[removed]');
}

/** The allowlisted text for one job, scrubbed and trimmed. Job notes only when explicitly allowed (internal free text). */
export function buildSources(record: ExtractionRecord, opts: { includeJobNotes: boolean }): SourceText[] {
  const out: SourceText[] = [];
  const add = (source: string, value: string | null | undefined) => {
    const text = scrub((value ?? '').trim()).slice(0, MAX_SOURCE_CHARS).trim();
    if (text) out.push({ source, text });
  };
  add('jobs.job_summary', record.job_summary);
  add('jobs.job_type', record.job_type);
  add('jobs.frequency_type', record.frequency_type);
  if (opts.includeJobNotes) add('jobs.job_notes', record.job_notes);
  add('schedules.notes', record.schedule_notes);
  add('buildings.extra_requirements', record.extra_requirements);
  add('building_routing.notes', record.building_routing_notes);
  record.reports.slice(0, MAX_REPORTS).forEach((r, i) => {
    add(`reports.work_carried_out#${i + 1}`, r.work_carried_out);
    add(`reports.technician_notes#${i + 1}`, r.technician_notes);
  });
  return out;
}

/** The base allowlisted field a source label belongs to (e.g. 'reports.technician_notes#2' -> 'reports.technician_notes'). */
export function baseSource(source: string): string {
  return source.replace(/#\d+$/, '');
}

// ---- prompt and response schema --------------------------------------------------------------------------------------------
const nullable = (schema: Record<string, unknown>) => ({ ...schema, type: [schema.type as string, 'null'] });

function valueSchema(field: FieldName, capabilityCodes: string[]): Record<string, unknown> {
  const hhmm = { type: 'string', description: 'Time as HH:MM, 24-hour.' };
  switch (field) {
    case 'min_crew':
      return nullable({ type: 'integer', minimum: 1, maximum: 2, description: 'Fewest people the job needs: 1 or 2.' });
    case 'time_window':
    case 'site_access_hours':
      return nullable({ type: 'object', properties: { from: hhmm, to: hhmm }, required: ['from', 'to'] });
    case 'flexibility':
      return nullable({
        type: 'object',
        properties: { before: { type: 'integer', minimum: 0, maximum: 31 }, after: { type: 'integer', minimum: 0, maximum: 31 } },
        required: ['before', 'after'],
        description: 'How many days earlier / later than its due date the visit may be done.',
      });
    case 'required_capabilities':
      return nullable({
        type: 'array',
        items: capabilityCodes.length ? { type: 'string', enum: capabilityCodes } : { type: 'string' },
        description: 'Codes from the catalogue only.',
      });
    case 'duration_1p_min':
    case 'duration_2p_min':
      return nullable({ type: 'integer', minimum: 5, maximum: 600, description: 'Minutes on site, only if the text states it.' });
    case 'vehicle_height_limit_m':
      return nullable({ type: 'number', minimum: 1, maximum: 6, description: 'Maximum vehicle height in metres.' });
  }
}

export function responseSchema(capabilityCodes: string[], sources: string[]): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  for (const f of FIELDS) {
    properties[f] = {
      type: 'object',
      properties: {
        value: valueSchema(f, capabilityCodes),
        status: { type: 'string', enum: ['explicit', 'inferred', 'missing', 'conflicting'] },
        confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
        evidence: {
          type: 'array',
          items: { type: 'object', properties: { source: { type: 'string', enum: sources }, quote: { type: 'string' } }, required: ['source', 'quote'] },
        },
        reason: { type: 'string' },
      },
      required: ['value', 'status', 'confidence', 'evidence', 'reason'],
    };
  }
  return { type: 'object', properties, required: [...FIELDS] };
}

const INSTRUCTIONS = `You extract route-planning facts for one cleaning job from the job's own text. You are given labelled text
fragments (SOURCE: label, then the text) and a catalogue of equipment and ticket codes.

Rules - follow them strictly:
- Use ONLY the text provided. Do not use general knowledge, typical values or assumptions about similar jobs.
- For every field return value, status, confidence, evidence and a short reason.
- status "explicit": the text states it directly. "inferred": it follows unambiguously from the text. "conflicting":
  sources disagree (value null). "missing": the text does not say (value null, evidence may be empty).
- Every non-null value MUST have at least one evidence item whose quote is copied WORD FOR WORD from the named source.
  If you cannot quote it, the field is "missing". Never paraphrase a quote.
- min_crew: 2 only if the text says two people / a pair / a team of two are needed.
- time_window: only a fixed appointment or arrival time the client requires. site_access_hours: hours the site is open.
- flexibility: only if the text says how many days earlier or later the visit may move.
- required_capabilities: only codes from the catalogue, only when the text names that equipment or ticket.
- duration_1p_min / duration_2p_min: only if the text states how long the work takes for one person / for two people.
  Do NOT estimate a duration.
- vehicle_height_limit_m: only a stated height restriction (car park, archway, barrier).`;

export function buildGeminiRequest(sources: SourceText[], capabilities: CapabilityRef[]): Record<string, unknown> {
  const catalogue = capabilities.length
    ? capabilities.map((c) => `${c.code} = ${c.label} (${c.kind})`).join('\n')
    : '(no equipment or tickets defined)';
  const text = sources.map((s) => `SOURCE: ${s.source}\n${s.text}`).join('\n\n');
  return {
    systemInstruction: { parts: [{ text: INSTRUCTIONS }] },
    contents: [{ role: 'user', parts: [{ text: `CATALOGUE:\n${catalogue}\n\nJOB TEXT:\n${text}` }] }],
    generationConfig: {
      responseFormat: {
        text: { mimeType: 'APPLICATION_JSON', schema: responseSchema(capabilities.map((c) => c.code), sources.map((s) => s.source)) },
      },
    },
  };
}

// ---- validation of the answer --------------------------------------------------------------------------------------------
const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);

/** Checks a value for one field; returns the clean value or a reason it cannot be used. */
export function checkValue(field: FieldName, value: unknown, capabilityCodes: string[]): { ok: true; value: unknown } | { ok: false; reason: string } {
  const window = (v: unknown) => {
    const w = v as { from?: unknown; to?: unknown } | null;
    if (!w || typeof w.from !== 'string' || typeof w.to !== 'string' || !HHMM.test(w.from) || !HHMM.test(w.to)) return { ok: false as const, reason: 'times must be HH:MM' };
    if (w.to <= w.from) return { ok: false as const, reason: 'the end time must be after the start time' };
    return { ok: true as const, value: { from: w.from, to: w.to } };
  };
  switch (field) {
    case 'min_crew':
      return value === 1 || value === 2 ? { ok: true, value } : { ok: false, reason: 'minimum crew must be 1 or 2' };
    case 'time_window':
    case 'site_access_hours':
      return window(value);
    case 'flexibility': {
      const f = value as { before?: unknown; after?: unknown } | null;
      if (!f || !isInt(f.before) || !isInt(f.after) || f.before < 0 || f.after < 0 || f.before > 31 || f.after > 31) {
        return { ok: false, reason: 'days earlier/later must be whole numbers from 0 to 31' };
      }
      return { ok: true, value: { before: f.before, after: f.after } };
    }
    case 'required_capabilities': {
      if (!Array.isArray(value) || value.some((c) => typeof c !== 'string')) return { ok: false, reason: 'not a list of codes' };
      const unknown = value.filter((c) => !capabilityCodes.includes(c as string));
      if (unknown.length) return { ok: false, reason: `not in the catalogue: ${unknown.join(', ')}` };
      return { ok: true, value: [...new Set(value as string[])].sort() };
    }
    case 'duration_1p_min':
    case 'duration_2p_min':
      return isInt(value) && value >= 5 && value <= 600 ? { ok: true, value } : { ok: false, reason: 'minutes must be a whole number from 5 to 600' };
    case 'vehicle_height_limit_m':
      return typeof value === 'number' && value >= 1 && value <= 6 ? { ok: true, value: Math.round(value * 100) / 100 } : { ok: false, reason: 'height must be 1-6 metres' };
  }
}

/**
 * Turns Gemini's answer into one checked suggestion per field. Never throws: anything unusable becomes "missing" with
 * the reason, so the manager can see what was asked and why nothing was suggested.
 */
export function validateExtraction(raw: unknown, sources: SourceText[], capabilityCodes: string[]): Suggestion[] {
  const bySource = new Map(sources.map((s) => [s.source, norm(s.text)]));
  const root = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return FIELDS.map((field): Suggestion => {
    const item = root[field] && typeof root[field] === 'object' ? (root[field] as Record<string, unknown>) : null;
    const missing = (reason: string, evidence: Evidence[] = []): Suggestion => ({ field, value: null, status: 'missing', confidence: 'low', evidence, reason });
    if (!item) return missing('Not answered.');
    const status = ['explicit', 'inferred', 'missing', 'conflicting'].includes(item.status as string) ? (item.status as SuggestionStatus) : null;
    const confidence = ['high', 'medium', 'low'].includes(item.confidence as string) ? (item.confidence as Confidence) : 'low';
    const reason = typeof item.reason === 'string' ? item.reason.trim().slice(0, 300) || null : null;
    // Evidence: only quotes found word for word (ignoring spacing and case) in the source they name, and that source was sent.
    const evidence: Evidence[] = (Array.isArray(item.evidence) ? item.evidence : [])
      .filter((e): e is { source: string; quote: string } => !!e && typeof (e as Evidence).source === 'string' && typeof (e as Evidence).quote === 'string')
      .map((e) => ({ source: e.source, quote: e.quote.trim().slice(0, 300) }))
      .filter((e) => e.quote.length >= 3 && (bySource.get(e.source) ?? '').includes(norm(e.quote)));
    const claimed = Array.isArray(item.evidence) ? item.evidence.length : 0;

    if (!status) return missing('The answer had no valid status.');
    if (status === 'missing') return { field, value: null, status, confidence, evidence, reason };
    if (evidence.length === 0) {
      return missing(claimed > 0 ? 'The quoted evidence was not found in the job’s text, so nothing is suggested.' : 'No quote from the job’s text supports it.');
    }
    if (status === 'conflicting') return { field, value: null, status, confidence, evidence, reason };
    if (item.value === null || item.value === undefined) return missing('No value was given.', evidence);
    const checked = checkValue(field, item.value, capabilityCodes);
    if (!checked.ok) return missing(`The suggested value could not be used (${checked.reason}).`, evidence);
    return { field, value: checked.value, status, confidence, evidence, reason };
  });
}

/** Reads the JSON text out of a generateContent response, or null. */
export function geminiAnswerText(body: unknown): string | null {
  const parts = (body as { candidates?: { content?: { parts?: { text?: unknown }[] } }[] })?.candidates?.[0]?.content?.parts;
  const text = parts?.map((p) => (typeof p.text === 'string' ? p.text : '')).join('') ?? '';
  return text.trim() ? text : null;
}

/** Refuses model names that can change underneath us (aliases, previews, experiments). */
export function isPinnedModel(model: string): boolean {
  return /^[a-z0-9][a-z0-9.-]{2,60}$/.test(model) && !/(latest|preview|exp)/i.test(model);
}
