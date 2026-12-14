// Planning assistant: the server-side check of Gemini's instruction (supabase/functions/_shared/planningIntent.ts) and the
// deterministic proposal JMS builds from it (src/lib/planningAssistant.ts). Coordinates are real postcode centres.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  closeMatches, DEFAULT_INTENT, describeIntentChanges, intentSummary, readIntent, validatePlanningAnswer, type PlanningIntent,
} from '../supabase/functions/_shared/planningIntent';
import { allowedDays, applyIntent, describeDraftChange, type AssistantPoint } from '../src/lib/planningAssistant';
import { suggestGroups, type GroupingDraft } from '../src/lib/planningClusters';
import type { PlanningArea } from '../src/domain/routing';

const VOCAB = { areas: ['ZZ Central', 'ZZ East', 'ZZ South'], clients: ['ZZ Map Test Client A', 'ZZ Map Test Client B'], periodFrom: '2027-03-01', periodTo: '2027-03-31' };
const I = (over: Partial<PlanningIntent> = {}): PlanningIntent => ({ ...DEFAULT_INTENT, ...over });

test('validate: a good answer becomes the instruction, names normalised to the plan’s own spelling, with what changed', () => {
  const r = validatePlanningAnswer({
    reply: 'Done.', clarification: '', unknownNames: [],
    intent: I({ mode: 'proximity', maxPerGroup: 5, excludeWeekdays: ['fri'], excludeDates: ['2027-03-12'], keepTogether: [{ clients: ['zz map test client b'], areas: [] }] }),
  }, VOCAB, DEFAULT_INTENT);
  assert.equal(r.clarification, null);
  assert.deepEqual(r.intent.keepTogether, [{ clients: ['ZZ Map Test Client B'], areas: [] }]);
  assert.deepEqual(r.changes, [
    'Grouping by nearest location (across areas) (was by area, then distance).',
    'At most 5 visits per group (was 8).',
    'Fridays excluded.',
    '12/03 excluded.',
    'Kept together: ZZ Map Test Client B.',
  ]);
});

test('validate: unknown names, dates outside the plan, bad numbers and contradictions -> a question, instruction unchanged', () => {
  const current = I({ excludeWeekdays: ['mon'] });
  const r = validatePlanningAnswer({
    reply: 'ok', clarification: '', unknownNames: [],
    intent: I({ includeClients: ['Test Client A'], excludeAreas: ['North'], excludeDates: ['2027-04-01', '2027-02-30'], maxPerGroup: 99 }),
  }, VOCAB, current);
  assert.equal(r.intent, current, 'nothing changes');
  assert.deepEqual(r.changes, []);
  assert.match(r.clarification!, /could not find a client called "Test Client A" - did you mean "ZZ Map Test Client A"/);
  assert.match(r.clarification!, /could not find an area called "North"\./);
  assert.match(r.clarification!, /01\/04 is outside this plan \(01\/03-31\/03\)/);
  assert.match(r.clarification!, /"2027-02-30" is not a date I can use/);
  assert.match(r.clarification!, /between 1 and 40/);
  assert.match(r.clarification!, /Nothing was changed\.$/);
  const both = validatePlanningAnswer({ reply: 'x', clarification: '', unknownNames: [], intent: I({ includeAreas: ['ZZ East'], excludeAreas: ['ZZ East'] }) }, VOCAB, DEFAULT_INTENT);
  assert.match(both.clarification!, /"ZZ East" is both included and left out/);
  const asked = validatePlanningAnswer({ reply: 'Which?', clarification: 'Which client is "the big one"?', unknownNames: ['the big one'], intent: I({ mode: 'proximity' }) }, VOCAB, current);
  assert.deepEqual([asked.clarification, asked.intent, asked.unknownNames], ['Which client is "the big one"?', current, ['the big one']], 'Gemini’s own question also keeps the instruction');
  const garbage = validatePlanningAnswer('nonsense', VOCAB, current);
  assert.ok(garbage.clarification && garbage.intent === current);
});

test('intent helpers: summary chips, read-back of stored values, did-you-mean', () => {
  assert.deepEqual(intentSummary(I({ priority: 'earliest_due', excludeWeekdays: ['fri'], keepTogether: [{ clients: ['A'], areas: ['ZZ East'] }] })),
    ['Grouped by area, then distance', 'within 3 km', 'max 8 per group', 'earliest due first', 'no Fridays', 'keep together: A, ZZ East']);
  assert.deepEqual(readIntent({ mode: 'weird', excludeWeekdays: ['fri', 'xyz'] }), I({ excludeWeekdays: ['fri'] }));
  assert.deepEqual(closeMatches('client b', VOCAB.clients), ['ZZ Map Test Client B', 'ZZ Map Test Client A']);
  assert.deepEqual(describeIntentChanges(I({ excludeWeekdays: ['fri'] }), I()), ['Fridays allowed again.']);
});

// ---- proposals ---------------------------------------------------------------------------------------------------------
const area = (id: string, name: string, sortOrder: number): PlanningArea => ({ id, name, colour: '#000000', postcodeDistricts: [], sortOrder, isActive: true });
const CENTRAL = area('c', 'ZZ Central', 1); const EAST = area('e', 'ZZ East', 2); const SOUTH = area('s', 'ZZ South', 3);
const A = 'ZZ Map Test Client A'; const B = 'ZZ Map Test Client B';
const pt = (stopId: string, name: string, [lat, lng]: [number, number], a: PlanningArea | null, clientName: string, [from, to]: [string, string]): AssistantPoint =>
  ({ stopId, jobId: `j-${stopId}`, buildingId: `b-${name}`, buildingName: name, lat, lng, postcode: null, area: a, windowFrom: from, windowTo: to, clientName });
// 2027-03-05 is a Friday; 03-12 Friday.
const P = [
  pt('bank', 'Bank', [51.514188, -0.088622], CENTRAL, A, ['2027-03-03', '2027-03-07']),
  pt('museum', 'Museum', [51.519364, -0.126848], CENTRAL, A, ['2027-03-04', '2027-03-08']),
  pt('kings', 'Kings Cross', [51.53143, -0.126122], CENTRAL, A, ['2027-03-12', '2027-03-12']),
  pt('shoreditch', 'Shoreditch', [51.518887, -0.078479], EAST, B, ['2027-03-13', '2027-03-17']),
  pt('stadium', 'Stadium', [51.538636, -0.016404], EAST, B, ['2027-03-09', '2027-03-13']),
  pt('wharf', 'Wharf', [51.504938, -0.019496], EAST, B, ['2027-03-10', '2027-03-14']),
  pt('tate', 'Riverside', [51.507618, -0.099374], SOUTH, B, ['2027-03-06', '2027-03-10']),
  pt('greenwich', 'Greenwich', [51.480285, -0.00602], SOUTH, A, ['2027-03-11', '2027-03-15']),
];
// One id sequence for the whole file, like crypto.randomUUID in the app (ids never repeat between runs).
let idSeq = 0;
const counter = () => () => `n${++idSeq}`;
const run = (current: GroupingDraft, previous: PlanningIntent | null, intent: PlanningIntent, today = '2027-03-01') =>
  applyIntent({ current, previous, intent, points: P, areas: [CENTRAL, EAST, SOUTH], today, newId: counter() });
const where = (d: GroupingDraft, s: string) => d.groups.find((g) => g.stopIds.includes(s))?.name ?? null;

test('allowed days: the window minus excluded weekdays and dates', () => {
  assert.deepEqual(allowedDays({ windowFrom: '2027-03-11', windowTo: '2027-03-15' }, { excludeWeekdays: ['fri', 'sat', 'sun'], excludeDates: ['2027-03-15'] }), ['2027-03-11']);
});

test('first instruction with no groups yet: groups from scratch, every visit placed', () => {
  const r = run({ groups: [] }, null, I());
  assert.equal(r.regrouped, true);
  assert.deepEqual(r.leftOut, []);
  assert.deepEqual(r.draft.groups.flatMap((g) => g.stopIds).sort(), P.map((p) => p.stopId).sort());
  assert.match(r.changes[0], /groups? added/);
});

test('refine, not restart: excluding Fridays keeps hand-made groups and only takes out visits with no day left', () => {
  const hand: GroupingDraft = { groups: [
    { id: 'h1', name: 'My North', colour: '#1E6FD9', areaId: null, source: 'manual', basis: null, stopIds: ['kings', 'museum', 'bank'] },
    { id: 'h2', name: 'My East', colour: '#D97706', areaId: null, source: 'manual', basis: null, stopIds: ['shoreditch', 'stadium', 'wharf', 'tate', 'greenwich'] },
  ] };
  const r = run(hand, I(), I({ excludeWeekdays: ['fri'] }));
  assert.equal(r.regrouped, false);
  assert.deepEqual(r.draft.groups.map((g) => g.name), ['My North', 'My East'], 'same groups, same names');
  assert.deepEqual(r.leftOut.map((l) => l.stopId), ['kings'], 'Kings Cross is due on Friday 12/03 only');
  assert.match(r.leftOut[0].reason, /Every day it can be done \(12\/03\) is excluded \(Fridays\) - its due dates are kept/);
  assert.deepEqual(r.changes, ['1 visit taken out of the groups (see "not placed").']);
  assert.equal(r.draft.groups[0].basis, '1 left out by your instructions', 'the group says why it has fewer visits');
  assert.equal(r.draft.groups[1].basis, null);
  // Allowing Fridays again puts Kings Cross back into the nearest group (Museum is 1.3 km away).
  const back = run(r.draft, I({ excludeWeekdays: ['fri'] }), I());
  assert.equal(where(back.draft, 'kings'), 'My North');
  assert.ok(back.notes.some((n) => /Kings Cross put back into My North \(1\.3 km away\)/.test(n)));
});

test('scope: only some areas / leave out a client; each left-out visit says why', () => {
  const base = run({ groups: [] }, null, I()).draft;
  const onlyEast = run(base, I(), I({ includeAreas: ['ZZ East'] }));
  assert.deepEqual(onlyEast.draft.groups.flatMap((g) => g.stopIds).sort(), ['shoreditch', 'stadium', 'wharf']);
  assert.ok(onlyEast.leftOut.every((l) => /Not in the areas you asked for \(only ZZ East\)/.test(l.reason)));
  const noB = run(base, I(), I({ excludeClients: [B] }));
  assert.deepEqual(noB.leftOut.map((l) => l.reason).filter((x, i, a) => a.indexOf(x) === i), [`You left out ${B}`]);
});

test('keep together: all of a client’s visits end in one group (the one already holding most), even across areas', () => {
  const base = run({ groups: [] }, null, I()).draft;
  const r = run(base, I(), I({ keepTogether: [{ clients: [A], areas: [] }] }));
  const g = r.draft.groups.find((x) => x.stopIds.includes('bank'))!;
  assert.deepEqual([...g.stopIds].sort(), ['bank', 'greenwich', 'kings', 'museum']);
  assert.ok(r.notes.some((n) => n === `${A}: all 4 visits kept together in ${g.name}.`));
});

test('max per group: big groups are split by distance; a kept-together group is never split and says it is over the limit', () => {
  const prox = run({ groups: [] }, null, I({ mode: 'proximity', radiusKm: 50 }));
  assert.equal(prox.draft.groups.length, 1, 'everything within 50 km');
  const capped = run(prox.draft, I({ mode: 'proximity', radiusKm: 50 }), I({ mode: 'proximity', radiusKm: 50, maxPerGroup: 3 }));
  assert.ok(capped.draft.groups.every((g) => g.stopIds.length <= 3));
  assert.equal(capped.draft.groups.flatMap((g) => g.stopIds).length, 8, 'no visit lost');
  const held = run(prox.draft, I({ mode: 'proximity', radiusKm: 50 }), I({ mode: 'proximity', radiusKm: 50, maxPerGroup: 3, keepTogether: [{ clients: [B], areas: [] }] }));
  const bGroup = held.draft.groups.find((g) => g.stopIds.includes('shoreditch'))!;
  assert.ok(['shoreditch', 'stadium', 'wharf', 'tate'].every((s) => bGroup.stopIds.includes(s)));
  assert.ok(held.notes.some((n) => /keeps its visits together as asked, so it has \d+ \(over the limit of 3\)/.test(n)));
});

test('priority: earliest due first; overdue first puts groups with overdue visits at the top', () => {
  const base = run({ groups: [] }, null, I({ mode: 'proximity', radiusKm: 1.2 }));
  const early = run(base.draft, I({ mode: 'proximity', radiusKm: 1.2 }), I({ mode: 'proximity', radiusKm: 1.2, priority: 'earliest_due' }));
  assert.equal(early.draft.groups[0].stopIds.includes('bank'), true, 'Bank is due from 03/03, the earliest');
  const overdue = run(base.draft, I({ mode: 'proximity', radiusKm: 1.2 }), I({ mode: 'proximity', radiusKm: 1.2, priority: 'overdue_first' }), '2027-03-11');
  // On 11/03, Riverside (to 10/03) is overdue; Bank (to 07/03) too - their group comes first.
  assert.ok(overdue.draft.groups[0].stopIds.includes('bank') && overdue.draft.groups[0].stopIds.includes('tate'));
});

test('a group that loses its only shared days to the exclusions is flagged, never re-dated; one that never shared a day is not', () => {
  // Bank 03-07/03 and Museum 04-08/03 share 04-07/03; excluding those leaves each a day (03/03, 08/03) but none in common.
  const g: GroupingDraft = { groups: [
    { id: 'x', name: 'Pair', colour: '#1E6FD9', areaId: null, source: 'manual', basis: null, stopIds: ['bank', 'museum'] },
    { id: 'y', name: 'Apart', colour: '#D97706', areaId: null, source: 'manual', basis: null, stopIds: ['kings', 'greenwich'] },
  ] };
  const r = run(g, I(), I({ includeClients: [A], excludeDates: ['2027-03-04', '2027-03-05', '2027-03-06', '2027-03-07'] }));
  assert.ok(r.notes.includes('Pair: the days you excluded leave no day all its visits share - it will need more than one day.'));
  assert.equal(r.notes.some((n) => n.startsWith('Apart:')), false, 'never shared a day - already shown on the group');
  assert.equal(r.leftOut.some((l) => ['bank', 'museum'].includes(l.stopId)), false, 'each still has an allowed day, so neither is left out');
});

test('changing the grouping mode regroups from scratch and says hand edits were replaced', () => {
  const base = suggestGroups(P, { mode: 'areas', radiusKm: 3, maxPerGroup: 8 }, counter());
  const r = run(base, I(), I({ mode: 'proximity' }));
  assert.equal(r.regrouped, true);
  assert.match(r.notes[0], /Grouped again from scratch \(by nearest location, within 3 km\) - hand edits to the previous groups were replaced/);
});

test('describe change: added, removed and moved by name', () => {
  const a: GroupingDraft = { groups: [
    { id: '1', name: 'One', colour: '#1E6FD9', areaId: null, source: 'manual', basis: null, stopIds: ['bank', 'tate'] },
    { id: '2', name: 'Two', colour: '#D97706', areaId: null, source: 'manual', basis: null, stopIds: ['wharf'] },
  ] };
  const b: GroupingDraft = { groups: [
    { id: '1', name: 'One', colour: '#1E6FD9', areaId: null, source: 'manual', basis: null, stopIds: ['bank'] },
    { id: '3', name: 'Three', colour: '#7C3AED', areaId: null, source: 'manual', basis: null, stopIds: ['wharf'] },
    { id: '2', name: 'Two', colour: '#D97706', areaId: null, source: 'manual', basis: null, stopIds: ['tate'] },
  ] };
  assert.deepEqual(describeDraftChange(a, b, (s) => s), ['1 group added: Three.', '1 visit moved: tate (One -> Two).']);
});

test('repeating an instruction does not pile up the group explanation; saved explanations never exceed the limit', async () => {
  const { groupsPayload, BASIS_MAX } = await import('../src/repository/routePlansRepository');
  let d = run({ groups: [] }, null, I()).draft;
  const keep = I({ keepTogether: [{ clients: [B], areas: [] }] });
  for (let i = 0; i < 6; i++) d = run(d, keep, keep).draft;
  const g = d.groups.find((x) => x.stopIds.includes('shoreditch'))!;
  assert.equal(g.basis!.split(`keeps ${B} together`).length - 1, 1, 'said once');
  const long = groupsPayload({ groups: [{ ...g, basis: 'x'.repeat(500) }] }).groups[0].basis as string;
  assert.equal(long.length, BASIS_MAX);
  assert.ok(long.endsWith('…'));
});
