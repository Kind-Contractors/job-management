// Planning assistant (Routing Planner, Organise tab) - the instruction the AI provider (Gemini or Claude) may return, the
// request sent to it, and the server-side validation of its answer. Pure and self-contained (no imports): used by the
// routing-ai-plan Edge Function (Deno) and by the app and tests (Node/Vite).
//
// Both providers get the SAME prompt (buildPlanningPrompt) and their answers go through the SAME check
// (validatePlanningAnswer); only the request envelope differs (geminiPlanningRequest / claudePlanningRequest).
// The provider's ONLY job is to turn the manager's words into this instruction. It never sees addresses, postcodes, coordinates,
// prices or job text - just the plan's area names, client names, the month's dates, the current instruction and the
// (scrubbed) conversation. Every name and date it returns is checked here against that vocabulary: anything it could not
// match becomes a question to the manager and the instruction stays as it was. JMS does all geography and scheduling.

export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type Weekday = (typeof WEEKDAYS)[number];
export const WEEKDAY_NAMES: Record<Weekday, string> = {
  mon: 'Mondays', tue: 'Tuesdays', wed: 'Wednesdays', thu: 'Thursdays', fri: 'Fridays', sat: 'Saturdays', sun: 'Sundays',
};

export interface KeepTogether {
  clients: string[];
  areas: string[];
}

/** The complete planning instruction after a turn. Names are the plan's own (canonical) client and area names. */
export interface PlanningIntent {
  /** 'areas' = group within planning areas first; 'proximity' = nearest location only, across areas. */
  mode: 'areas' | 'proximity';
  radiusKm: number;
  maxPerGroup: number;
  priority: 'none' | 'overdue_first' | 'earliest_due';
  excludeDates: string[];
  excludeWeekdays: Weekday[];
  /** Only these (empty = all). */
  includeAreas: string[];
  includeClients: string[];
  excludeAreas: string[];
  excludeClients: string[];
  keepTogether: KeepTogether[];
}

export const DEFAULT_INTENT: PlanningIntent = {
  mode: 'areas', radiusKm: 3, maxPerGroup: 8, priority: 'none', excludeDates: [], excludeWeekdays: [],
  includeAreas: [], includeClients: [], excludeAreas: [], excludeClients: [], keepTogether: [],
};

export interface PlanningVocabulary {
  areas: string[];
  clients: string[];
  /** 'YYYY-MM-DD' - the plan's period. */
  periodFrom: string;
  periodTo: string;
}

/** The AI provider a stored model name belongs to (planning_messages.model keeps the model name only). */
export function providerOfModel(model: string | null | undefined): 'gemini' | 'claude' | null {
  return model?.startsWith('claude-') ? 'claude' : model?.startsWith('gemini-') ? 'gemini' : null;
}

export const PLAN_PROMPT_VERSION = 'routing-plan-v1';
export const MAX_MESSAGE_LENGTH = 1000;
const MAX_HISTORY = 12;

const INSTRUCTIONS = `You are the planning assistant inside a cleaning company's job management system. The office manager
organises a month of cleaning visits into geographic groups. You do NOT plan anything yourself: you translate the
manager's latest message into an updated PLANNING INSTRUCTION. The system then does all distance, area and date work.

The instruction fields:
- mode: "areas" (group within the named planning areas first) or "proximity" (nearest location only, ignoring areas).
- radiusKm: how close visits in a group must be (0.2 to 50).
- maxPerGroup: the most visits in one group (1 to 40).
- priority: "none", "overdue_first" or "earliest_due" (which groups come first).
- excludeDates: dates (YYYY-MM-DD) inside the plan period that must not be used.
- excludeWeekdays: weekdays that must not be used ("mon".."sun").
- includeAreas / includeClients: plan ONLY these (empty = everything).
- excludeAreas / excludeClients: leave these out.
- keepTogether: sets of clients and/or areas whose visits must stay in one group.

Rules - follow them strictly:
- Start from CURRENT INSTRUCTION and change only what the latest message asks. Keep everything else exactly as it is.
  "Start again" / "reset" means return the DEFAULT INSTRUCTION.
- Client and area names MUST be copied exactly from the CLIENTS and AREAS lists. If the manager names a client, area or
  place you cannot match to exactly one entry, do not guess: leave the instruction unchanged, put the name in
  unknownNames and ask in clarification which one they mean.
- Dates must be inside the plan period. Resolve "the 12th", "next Friday" etc. against the PLAN PERIOD only. If a date is
  ambiguous or outside the period, leave the instruction unchanged and ask in clarification.
- If the request is unclear, or asks for something the instruction cannot express (a specific technician, a time of day,
  booking or publishing), leave the instruction unchanged and say so briefly in clarification.
- reply: one or two short sentences, plain English, saying what you changed (or what you need to know).
- Never invent clients, areas, dates, addresses, jobs or requirements.`;

const stringArray = { type: 'array', items: { type: 'string' } };

/** Gemini's structured-output schema. Names stay free strings so an unmatched name is visible to the check, not hidden. */
export function planningSchema(): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      reply: { type: 'string' },
      clarification: { type: 'string', description: 'A question for the manager, or empty when nothing is unclear.' },
      unknownNames: stringArray,
      intent: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['areas', 'proximity'] },
          radiusKm: { type: 'number', minimum: 0.2, maximum: 50 },
          maxPerGroup: { type: 'integer', minimum: 1, maximum: 40 },
          priority: { type: 'string', enum: ['none', 'overdue_first', 'earliest_due'] },
          excludeDates: stringArray,
          excludeWeekdays: { type: 'array', items: { type: 'string', enum: [...WEEKDAYS] } },
          includeAreas: stringArray,
          includeClients: stringArray,
          excludeAreas: stringArray,
          excludeClients: stringArray,
          keepTogether: {
            type: 'array',
            items: { type: 'object', properties: { clients: stringArray, areas: stringArray }, required: ['clients', 'areas'] },
          },
        },
        required: ['mode', 'radiusKm', 'maxPerGroup', 'priority', 'excludeDates', 'excludeWeekdays', 'includeAreas', 'includeClients', 'excludeAreas', 'excludeClients', 'keepTogether'],
      },
    },
    required: ['reply', 'clarification', 'unknownNames', 'intent'],
  };
}

const weekdayOf = (iso: string) => WEEKDAYS[(new Date(`${iso}T12:00:00Z`).getUTCDay() + 6) % 7];

/**
 * Claude's structured-output schema: the same shape as planningSchema(), with every object closed
 * (additionalProperties: false) and without minimum/maximum, which Claude's structured outputs do not accept. The ranges are
 * stated in the instructions and checked by validatePlanningAnswer either way, so both providers end in the same check.
 */
export function claudePlanningSchema(): Record<string, unknown> {
  const strip = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(strip);
    if (!node || typeof node !== 'object') return node;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (k === 'minimum' || k === 'maximum') continue;
      out[k] = k === 'properties' ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([p, s]) => [p, strip(s)])) : strip(v);
    }
    if (out.type === 'object') out.additionalProperties = false;
    return out;
  };
  return strip(planningSchema()) as Record<string, unknown>;
}

/** What either provider is asked: the same system text (instructions + the plan's vocabulary), history and message. */
export interface PlanningPrompt {
  system: string;
  history: { role: 'manager' | 'assistant'; text: string }[];
  message: string;
}

export function buildPlanningPrompt(input: {
  vocab: PlanningVocabulary;
  current: PlanningIntent;
  history: { role: 'manager' | 'assistant'; text: string }[];
  message: string;
}): PlanningPrompt {
  const { vocab } = input;
  const context = [
    `PLAN PERIOD: ${vocab.periodFrom} (${weekdayOf(vocab.periodFrom)}) to ${vocab.periodTo} (${weekdayOf(vocab.periodTo)})`,
    `AREAS:\n${vocab.areas.length ? vocab.areas.map((a) => `- ${a}`).join('\n') : '(none defined)'}`,
    `CLIENTS:\n${vocab.clients.length ? vocab.clients.map((c) => `- ${c}`).join('\n') : '(none)'}`,
    `DEFAULT INSTRUCTION:\n${JSON.stringify(DEFAULT_INTENT)}`,
    `CURRENT INSTRUCTION:\n${JSON.stringify(input.current)}`,
  ].join('\n\n');
  return { system: `${INSTRUCTIONS}\n\n${context}`, history: input.history.slice(-MAX_HISTORY), message: input.message };
}

/** The Gemini generateContent body for a prompt. */
export function geminiPlanningRequest(prompt: PlanningPrompt): Record<string, unknown> {
  const history = prompt.history.map((m) => ({ role: m.role === 'manager' ? 'user' : 'model', parts: [{ text: m.text }] }));
  return {
    systemInstruction: { parts: [{ text: prompt.system }] },
    contents: [...history, { role: 'user', parts: [{ text: prompt.message }] }],
    generationConfig: { responseFormat: { text: { mimeType: 'APPLICATION_JSON', schema: planningSchema() } } },
  };
}

export function buildPlanningRequest(input: Parameters<typeof buildPlanningPrompt>[0]): Record<string, unknown> {
  return geminiPlanningRequest(buildPlanningPrompt(input));
}

/**
 * The Claude Messages API body for a prompt. The conversation must start with the manager and alternate, so a leading assistant turn is dropped and consecutive turns of one role are
 * joined. Low effort: the answer is a short structured instruction, not open-ended reasoning.
 */
export function claudePlanningRequest(prompt: PlanningPrompt, model: string): Record<string, unknown> {
  const turns: { role: 'user' | 'assistant'; content: string }[] = [];
  for (const m of [...prompt.history, { role: 'manager' as const, text: prompt.message }]) {
    const role = m.role === 'manager' ? 'user' : 'assistant';
    if (!m.text?.trim() || (turns.length === 0 && role === 'assistant')) continue;
    const last = turns[turns.length - 1];
    if (last?.role === role) last.content += `\n\n${m.text}`;
    else turns.push({ role, content: m.text });
  }
  return {
    model,
    max_tokens: 8000,
    system: prompt.system,
    messages: turns,
    output_config: { effort: 'low', format: { type: 'json_schema', schema: claudePlanningSchema() } },
  };
}

// ---- validation ---------------------------------------------------------------------------------------------------------

const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();
const words = (s: string) => new Set(norm(s).split(/[^a-z0-9]+/).filter((w) => w.length > 1));

/** Up to three vocabulary entries that share the most words with the name (for "did you mean"). */
export function closeMatches(name: string, list: string[]): string[] {
  const w = words(name);
  return list
    .map((x) => ({ x, score: [...words(x)].filter((y) => w.has(y)).length + (norm(x).includes(norm(name)) ? 2 : 0) }))
    .filter((y) => y.score > 0)
    .sort((a, b) => b.score - a.score || a.x.localeCompare(b.x))
    .slice(0, 3)
    .map((y) => y.x);
}

const isRealDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T12:00:00Z`)) && new Date(`${s}T12:00:00Z`).toISOString().startsWith(s);
const ddmm = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim()) : []);
const uniq = <T,>(xs: T[]) => [...new Set(xs)];

export interface PlanningAnswer {
  reply: string;
  /** The instruction after this turn (unchanged when a question was asked). */
  intent: PlanningIntent;
  /** A question for the manager instead of a change, or null. */
  clarification: string | null;
  unknownNames: string[];
  /** What changed, in plain words (empty when nothing changed). */
  changes: string[];
}

/**
 * Checks Gemini's answer. Every client/area name must be in the plan's vocabulary (exact, ignoring case and spacing) and
 * every date inside the period; numbers and choices must be in range. Anything that fails becomes a question and the
 * instruction stays exactly as it was - nothing is guessed.
 */
export function validatePlanningAnswer(raw: unknown, vocab: PlanningVocabulary, current: PlanningIntent): PlanningAnswer {
  const r = (raw ?? {}) as Record<string, unknown>;
  const i = (r.intent ?? {}) as Record<string, unknown>;
  const reply = typeof r.reply === 'string' && r.reply.trim() ? r.reply.trim().slice(0, 600) : '';
  const problems: string[] = [];
  const unknown: string[] = strList(r.unknownNames);
  const clientOf = new Map(vocab.clients.map((c) => [norm(c), c]));
  const areaOf = new Map(vocab.areas.map((a) => [norm(a), a]));

  const names = (v: unknown, map: Map<string, string>, kind: 'client' | 'area') =>
    uniq(strList(v).flatMap((n) => {
      const hit = map.get(norm(n));
      if (hit) return [hit];
      unknown.push(n);
      const near = closeMatches(n, kind === 'client' ? vocab.clients : vocab.areas);
      problems.push(`I could not find ${kind === 'client' ? 'a client' : 'an area'} called "${n}"${near.length ? ` - did you mean ${near.map((x) => `"${x}"`).join(' or ')}?` : '.'}`);
      return [];
    }));

  const mode = i.mode === 'areas' || i.mode === 'proximity' ? i.mode : null;
  const radius = typeof i.radiusKm === 'number' && Number.isFinite(i.radiusKm) ? Math.round(i.radiusKm * 10) / 10 : null;
  const max = typeof i.maxPerGroup === 'number' && Number.isInteger(i.maxPerGroup) ? i.maxPerGroup : null;
  const priority = i.priority === 'none' || i.priority === 'overdue_first' || i.priority === 'earliest_due' ? i.priority : null;
  if (!mode) problems.push('I did not understand how to group the visits (by area or by nearest location).');
  if (radius === null || radius < 0.2 || radius > 50) problems.push('The distance for a group must be between 0.2 and 50 km.');
  if (max === null || max < 1 || max > 40) problems.push('The most visits per group must be between 1 and 40.');
  if (!priority) problems.push('I did not understand the priority.');

  const dates = uniq(strList(i.excludeDates)).filter((d) => {
    if (!isRealDate(d)) { unknown.push(d); problems.push(`"${d}" is not a date I can use.`); return false; }
    if (d < vocab.periodFrom || d > vocab.periodTo) { unknown.push(d); problems.push(`${ddmm(d)} is outside this plan (${ddmm(vocab.periodFrom)}-${ddmm(vocab.periodTo)}).`); return false; }
    return true;
  }).sort();
  const weekdays = uniq(strList(i.excludeWeekdays)).filter((w): w is Weekday => {
    if ((WEEKDAYS as readonly string[]).includes(w)) return true;
    unknown.push(w);
    problems.push(`"${w}" is not a weekday.`);
    return false;
  });
  const includeAreas = names(i.includeAreas, areaOf, 'area');
  const excludeAreas = names(i.excludeAreas, areaOf, 'area');
  const includeClients = names(i.includeClients, clientOf, 'client');
  const excludeClients = names(i.excludeClients, clientOf, 'client');
  const keepTogether = (Array.isArray(i.keepTogether) ? i.keepTogether : [])
    .map((k) => ({ clients: names((k as KeepTogether)?.clients, clientOf, 'client'), areas: names((k as KeepTogether)?.areas, areaOf, 'area') }))
    .filter((k) => k.clients.length + k.areas.length > 0);
  for (const [a, b, what] of [[includeAreas, excludeAreas, 'area'], [includeClients, excludeClients, 'client']] as const) {
    for (const n of a.filter((x) => b.includes(x))) problems.push(`The ${what} "${n}" is both included and left out - which do you want?`);
  }

  const asked = typeof r.clarification === 'string' && r.clarification.trim() ? r.clarification.trim().slice(0, 600) : null;
  const ownQuestion = problems.length ? `${uniq(problems).join(' ')} Nothing was changed.` : null;
  const clarification = ownQuestion ?? asked;
  if (clarification) {
    return { reply: reply || 'I need one more detail before changing anything.', intent: current, clarification, unknownNames: uniq(unknown), changes: [] };
  }
  const intent: PlanningIntent = {
    mode: mode!, radiusKm: radius!, maxPerGroup: max!, priority: priority!, excludeDates: dates, excludeWeekdays: weekdays,
    includeAreas, includeClients, excludeAreas, excludeClients, keepTogether: dedupeSets(keepTogether),
  };
  const changes = describeIntentChanges(current, intent);
  return { reply: reply || (changes.length ? 'Done.' : 'Nothing needed changing.'), intent, clarification: null, unknownNames: [], changes };
}

function dedupeSets(sets: KeepTogether[]): KeepTogether[] {
  const seen = new Set<string>();
  return sets.filter((s) => {
    const key = JSON.stringify([[...s.clients].sort(), [...s.areas].sort()]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const list = (xs: string[]) => xs.join(', ');
const setText = (k: KeepTogether) => list([...k.clients, ...k.areas]);
const MODE_TEXT = { areas: 'by area, then distance', proximity: 'by nearest location (across areas)' } as const;
const PRIORITY_TEXT = { none: 'no priority order', overdue_first: 'overdue visits first', earliest_due: 'earliest due first' } as const;

/** The instruction in short phrases (for the chips above the conversation). */
export function intentSummary(intent: PlanningIntent): string[] {
  const out = [`Grouped ${MODE_TEXT[intent.mode]}`, `within ${intent.radiusKm} km`, `max ${intent.maxPerGroup} per group`];
  if (intent.priority !== 'none') out.push(PRIORITY_TEXT[intent.priority]);
  if (intent.excludeWeekdays.length) out.push(`no ${list(intent.excludeWeekdays.map((w) => WEEKDAY_NAMES[w]))}`);
  if (intent.excludeDates.length) out.push(`not ${list(intent.excludeDates.map(ddmm))}`);
  if (intent.includeAreas.length) out.push(`only areas ${list(intent.includeAreas)}`);
  if (intent.includeClients.length) out.push(`only ${list(intent.includeClients)}`);
  if (intent.excludeAreas.length) out.push(`without areas ${list(intent.excludeAreas)}`);
  if (intent.excludeClients.length) out.push(`without ${list(intent.excludeClients)}`);
  for (const k of intent.keepTogether) out.push(`keep together: ${setText(k)}`);
  return out;
}

/** What changed from one instruction to the next, in plain words. */
export function describeIntentChanges(a: PlanningIntent, b: PlanningIntent): string[] {
  const out: string[] = [];
  if (a.mode !== b.mode) out.push(`Grouping ${MODE_TEXT[b.mode]} (was ${MODE_TEXT[a.mode]}).`);
  if (a.radiusKm !== b.radiusKm) out.push(`Groups within ${b.radiusKm} km (was ${a.radiusKm} km).`);
  if (a.maxPerGroup !== b.maxPerGroup) out.push(`At most ${b.maxPerGroup} visits per group (was ${a.maxPerGroup}).`);
  if (a.priority !== b.priority) out.push(`Order: ${PRIORITY_TEXT[b.priority]} (was ${PRIORITY_TEXT[a.priority]}).`);
  const diff = (x: string[], y: string[]) => ({ added: y.filter((v) => !x.includes(v)), removed: x.filter((v) => !y.includes(v)) });
  const pair = (x: string[], y: string[], add: (v: string) => string, rem: (v: string) => string) => {
    const d = diff(x, y);
    if (d.added.length) out.push(add(list(d.added)));
    if (d.removed.length) out.push(rem(list(d.removed)));
  };
  pair(a.excludeWeekdays.map((w) => WEEKDAY_NAMES[w]), b.excludeWeekdays.map((w) => WEEKDAY_NAMES[w]), (v) => `${v} excluded.`, (v) => `${v} allowed again.`);
  pair(a.excludeDates.map(ddmm), b.excludeDates.map(ddmm), (v) => `${v} excluded.`, (v) => `${v} allowed again.`);
  pair(a.includeAreas, b.includeAreas, (v) => `Only areas: ${v}.`, (v) => `No longer limited to areas: ${v}.`);
  pair(a.includeClients, b.includeClients, (v) => `Only clients: ${v}.`, (v) => `No longer limited to clients: ${v}.`);
  pair(a.excludeAreas, b.excludeAreas, (v) => `Areas left out: ${v}.`, (v) => `Areas back in: ${v}.`);
  pair(a.excludeClients, b.excludeClients, (v) => `Clients left out: ${v}.`, (v) => `Clients back in: ${v}.`);
  pair(a.keepTogether.map(setText), b.keepTogether.map(setText), (v) => `Kept together: ${v}.`, (v) => `No longer kept together: ${v}.`);
  return out;
}

/** A stored instruction read back (older or partial values fall back to the default for that field). */
export function readIntent(raw: unknown): PlanningIntent {
  const r = (raw ?? {}) as Partial<PlanningIntent>;
  return {
    mode: r.mode === 'proximity' ? 'proximity' : 'areas',
    radiusKm: typeof r.radiusKm === 'number' ? r.radiusKm : DEFAULT_INTENT.radiusKm,
    maxPerGroup: typeof r.maxPerGroup === 'number' ? r.maxPerGroup : DEFAULT_INTENT.maxPerGroup,
    priority: r.priority === 'overdue_first' || r.priority === 'earliest_due' ? r.priority : 'none',
    excludeDates: strList(r.excludeDates),
    excludeWeekdays: strList(r.excludeWeekdays).filter((w): w is Weekday => (WEEKDAYS as readonly string[]).includes(w)),
    includeAreas: strList(r.includeAreas), includeClients: strList(r.includeClients),
    excludeAreas: strList(r.excludeAreas), excludeClients: strList(r.excludeClients),
    keepTogether: Array.isArray(r.keepTogether) ? r.keepTogether.map((k) => ({ clients: strList(k?.clients), areas: strList(k?.areas) })) : [],
  };
}
