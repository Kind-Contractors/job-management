import type { PlanningArea } from '../domain/routing';
import {
  DEFAULT_INTENT, WEEKDAY_NAMES, WEEKDAYS, type KeepTogether, type PlanningIntent,
} from '../../supabase/functions/_shared/planningIntent';
import {
  dropEmptyGroups, GROUP_PALETTE, haversineKm, splitByDistance, splitOff, suggestGroups, uniqueName, type DraftGroup,
  type GroupablePoint, type GroupingDraft,
} from './planningClusters';

/**
 * Planning assistant (Organise tab): turns the CHECKED instruction from routing-ai-plan into a geographic proposal. All of
 * it is done here, by JMS - Gemini never places anything. Pure and deterministic.
 *
 * The proposal refines the CURRENT groups (hand edits are kept): only a change of grouping mode or distance, or having no
 * groups yet, groups from scratch. In order: leave out what the instruction excludes; leave out visits with no allowed day
 * left in their due window; put back visits that are allowed again (nearest group, or a new one); keep the named clients /
 * areas together; split groups over the size limit; order the groups by the priority asked for. Every visit left out is
 * listed with the reason, and the change from the previous groups is described in plain words.
 */

export interface AssistantPoint extends GroupablePoint {
  clientName: string;
}

export interface LeftOut {
  stopId: string;
  buildingName: string;
  reason: string;
}

export interface Proposal {
  draft: GroupingDraft;
  leftOut: LeftOut[];
  /** What JMS did and anything to check (e.g. a group with no shared day). */
  notes: string[];
  /** How the groups differ from before, in plain words. */
  changes: string[];
  regrouped: boolean;
}

const ddmm = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const weekdayOf = (iso: string) => WEEKDAYS[(new Date(`${iso}T12:00:00Z`).getUTCDay() + 6) % 7];
const byWindow = (a: AssistantPoint, b: AssistantPoint) =>
  a.windowFrom.localeCompare(b.windowFrom) || a.buildingName.localeCompare(b.buildingName) || a.stopId.localeCompare(b.stopId);

/** The days a visit may still be planned on: its due window minus the excluded dates and weekdays. */
export function allowedDays(p: { windowFrom: string; windowTo: string }, intent: Pick<PlanningIntent, 'excludeDates' | 'excludeWeekdays'>): string[] {
  const out: string[] = [];
  for (let d = p.windowFrom, i = 0; d <= p.windowTo && i < 400; d = addDays(d, 1), i++) {
    if (!intent.excludeDates.includes(d) && !intent.excludeWeekdays.includes(weekdayOf(d))) out.push(d);
  }
  return out;
}

function scopeReason(p: AssistantPoint, intent: PlanningIntent): string | null {
  const area = p.area?.name ?? null;
  if (intent.includeAreas.length && (!area || !intent.includeAreas.includes(area))) {
    return `Not in the areas you asked for (only ${intent.includeAreas.join(', ')})${area ? '' : ' - it has no planning area'}`;
  }
  if (area && intent.excludeAreas.includes(area)) return `You left out the area ${area}`;
  if (intent.includeClients.length && !intent.includeClients.includes(p.clientName)) return `Not one of the clients you asked for (only ${intent.includeClients.join(', ')})`;
  if (intent.excludeClients.includes(p.clientName)) return `You left out ${p.clientName}`;
  return null;
}

function dateReason(p: AssistantPoint, intent: PlanningIntent): string | null {
  if (allowedDays(p, intent).length > 0) return null;
  const what = [
    ...intent.excludeWeekdays.filter((w) => {
      for (let d = p.windowFrom; d <= p.windowTo; d = addDays(d, 1)) if (weekdayOf(d) === w) return true;
      return false;
    }).map((w) => WEEKDAY_NAMES[w]),
    ...intent.excludeDates.filter((d) => d >= p.windowFrom && d <= p.windowTo).map(ddmm),
  ];
  const window = p.windowFrom === p.windowTo ? ddmm(p.windowFrom) : `${ddmm(p.windowFrom)}-${ddmm(p.windowTo)}`;
  return `Every day it can be done (${window}) is excluded (${what.join(', ')}) - its due dates are kept, so it cannot go in a group`;
}

const nearestKm = (p: GroupablePoint, members: GroupablePoint[]) => Math.min(...members.map((m) => haversineKm(p, m)));

/** Puts visits that are allowed again into the nearest group within the radius (same area when grouping by area), or new groups. */
function placeBack(draft: GroupingDraft, back: AssistantPoint[], points: Map<string, AssistantPoint>, intent: PlanningIntent, newId: () => string, notes: string[]): GroupingDraft {
  let groups = draft.groups.map((g) => ({ ...g, stopIds: [...g.stopIds] }));
  const homeless: AssistantPoint[] = [];
  for (const p of [...back].sort(byWindow)) {
    const near = groups
      .map((g) => ({ g, members: g.stopIds.map((s) => points.get(s)).filter((x): x is AssistantPoint => !!x) }))
      // By area: only a group labelled with its area or holding a visit from it (groups made by hand have no label).
      .filter(({ g, members }) => members.length > 0 && (intent.mode === 'proximity' || !p.area || g.areaId === p.area.id || members.some((m) => m.area?.id === p.area!.id)))
      .map(({ g, members }) => ({ g, km: nearestKm(p, members) }))
      .filter((x) => x.km <= intent.radiusKm)
      .sort((a, b) => a.km - b.km || a.g.name.localeCompare(b.g.name))[0];
    if (near) {
      near.g.stopIds.push(p.stopId);
      notes.push(`${p.buildingName} put back into ${near.g.name} (${Math.round(near.km * 10) / 10} km away).`);
    } else homeless.push(p);
  }
  if (homeless.length) {
    const extra = suggestGroups(homeless, { mode: intent.mode, radiusKm: intent.radiusKm, maxPerGroup: intent.maxPerGroup }, newId).groups;
    for (const g of extra) {
      const named = { ...g, name: uniqueName(g.name, groups.map((x) => x.name)), colour: freeColour(groups) };
      groups = [...groups, named];
      notes.push(`New group ${named.name} for ${g.stopIds.length} visit${g.stopIds.length === 1 ? '' : 's'} put back.`);
    }
  }
  return { groups };
}

const freeColour = (groups: DraftGroup[]) => {
  const used = new Set(groups.map((g) => g.colour.toUpperCase()));
  return GROUP_PALETTE.find((c) => !used.has(c.toUpperCase())) ?? GROUP_PALETTE[groups.length % GROUP_PALETTE.length];
};

const setLabel = (k: KeepTogether) => [...k.clients, ...k.areas].join(' + ');
/** Adds a phrase to a group's explanation once (a follow-up re-applies the same instruction; it must not pile up). */
const withPhrase = (basis: string | null, phrase: string) => (basis?.includes(phrase) ? basis : basis ? `${basis}; ${phrase}` : phrase);

function keepTogether(draft: GroupingDraft, sets: KeepTogether[], eligible: AssistantPoint[], newId: () => string, notes: string[]): { draft: GroupingDraft; held: Set<string> } {
  let groups = draft.groups.map((g) => ({ ...g, stopIds: [...g.stopIds] }));
  const held = new Set<string>();
  for (const set of sets) {
    const members = eligible.filter((p) => set.clients.includes(p.clientName) || (p.area && set.areas.includes(p.area.name))).sort(byWindow);
    if (members.length === 0) {
      notes.push(`Nothing to keep together for ${setLabel(set)}: none of its visits can be grouped.`);
      continue;
    }
    const ids = new Set(members.map((m) => m.stopId));
    const counts = groups.map((g) => ({ g, n: g.stopIds.filter((s) => ids.has(s)).length })).filter((x) => x.n > 0);
    const best = counts.sort((a, b) => b.n - a.n || groups.indexOf(a.g) - groups.indexOf(b.g))[0]?.g ?? null;
    const targetId = best?.id ?? newId();
    if (!best) groups.push({ id: targetId, name: uniqueName(setLabel(set), groups.map((g) => g.name)), colour: freeColour(groups), areaId: null, source: 'suggested', basis: null, stopIds: [] });
    groups = groups.map((g) => (g.id === targetId
      ? { ...g, stopIds: [...g.stopIds.filter((s) => !ids.has(s)), ...members.map((m) => m.stopId)], basis: withPhrase(g.basis, `keeps ${setLabel(set)} together`) }
      : { ...g, stopIds: g.stopIds.filter((s) => !ids.has(s)) }));
    held.add(targetId);
    const target = groups.find((g) => g.id === targetId)!;
    notes.push(`${setLabel(set)}: all ${members.length} visit${members.length === 1 ? '' : 's'} kept together in ${target.name}.`);
  }
  return { draft: { groups }, held };
}

function enforceMax(draft: GroupingDraft, max: number, held: Set<string>, points: Map<string, GroupablePoint>, newId: () => string, notes: string[]): GroupingDraft {
  let d = draft;
  for (let guard = 0; guard < 200; guard++) {
    const big = d.groups.find((g) => g.stopIds.length > max && !held.has(g.id));
    if (!big) break;
    try {
      d = splitByDistance(d, big.id, points, newId());
    } catch {
      // Every visit at one place: split off the extra visits as they are listed.
      d = splitOff(d, big.id, big.stopIds.slice(max), newId());
    }
  }
  for (const g of d.groups.filter((x) => held.has(x.id) && x.stopIds.length > max)) {
    notes.push(`${g.name} keeps its visits together as asked, so it has ${g.stopIds.length} (over the limit of ${max}).`);
  }
  return d;
}

function orderGroups(draft: GroupingDraft, priority: PlanningIntent['priority'], points: Map<string, GroupablePoint>, today: string): GroupingDraft {
  if (priority === 'none') return draft;
  const first = (g: DraftGroup) => g.stopIds.map((s) => points.get(s)?.windowFrom ?? '9999').sort()[0] ?? '9999';
  const overdue = (g: DraftGroup) => g.stopIds.filter((s) => (points.get(s)?.windowTo ?? '9999') < today).length;
  const groups = [...draft.groups].sort((a, b) =>
    (priority === 'overdue_first' ? overdue(b) - overdue(a) : 0) || first(a).localeCompare(first(b)) || a.name.localeCompare(b.name));
  return { groups };
}

/** How the groups changed, in plain words (group names; a few moved visits by name). */
export function describeDraftChange(before: GroupingDraft, after: GroupingDraft, nameOf: (stopId: string) => string): string[] {
  const out: string[] = [];
  const beforeIds = new Set(before.groups.map((g) => g.id));
  const afterIds = new Set(after.groups.map((g) => g.id));
  const added = after.groups.filter((g) => !beforeIds.has(g.id));
  const removed = before.groups.filter((g) => !afterIds.has(g.id));
  if (added.length) out.push(`${added.length} group${added.length === 1 ? '' : 's'} added: ${added.map((g) => g.name).join(', ')}.`);
  if (removed.length) out.push(`${removed.length} group${removed.length === 1 ? '' : 's'} removed: ${removed.map((g) => g.name).join(', ')}.`);
  const where = (d: GroupingDraft) => new Map(d.groups.flatMap((g) => g.stopIds.map((s) => [s, g] as const)));
  const was = where(before);
  const now = where(after);
  const moved = [...new Set([...was.keys(), ...now.keys()])].filter((s) => was.get(s)?.id !== now.get(s)?.id);
  // A visit is "moved" only between groups that exist on both sides; the rest is covered by added/removed/left out.
  const realMoves = moved.filter((s) => was.get(s) && now.get(s) && beforeIds.has(now.get(s)!.id) && afterIds.has(was.get(s)!.id));
  if (realMoves.length) {
    const sample = realMoves.slice(0, 4).map((s) => `${nameOf(s)} (${was.get(s)!.name} -> ${now.get(s)!.name})`);
    out.push(`${realMoves.length} visit${realMoves.length === 1 ? '' : 's'} moved: ${sample.join('; ')}${realMoves.length > 4 ? '; ...' : ''}.`);
  }
  const ungrouped = moved.filter((s) => was.get(s) && !now.get(s));
  if (ungrouped.length) out.push(`${ungrouped.length} visit${ungrouped.length === 1 ? '' : 's'} taken out of the groups (see "not placed").`);
  if (!out.length) out.push('The groups are unchanged.');
  return out;
}

export function applyIntent(input: {
  current: GroupingDraft;
  previous: PlanningIntent | null;
  intent: PlanningIntent;
  points: AssistantPoint[];
  areas: PlanningArea[];
  today: string;
  newId: () => string;
}): Proposal {
  const { intent, newId } = input;
  const points = new Map(input.points.map((p) => [p.stopId, p]));
  const leftOut: LeftOut[] = [];
  const eligible: AssistantPoint[] = [];
  for (const p of [...input.points].sort(byWindow)) {
    const reason = scopeReason(p, intent) ?? dateReason(p, intent);
    if (reason) leftOut.push({ stopId: p.stopId, buildingName: p.buildingName, reason });
    else eligible.push(p);
  }
  const eligibleIds = new Set(eligible.map((p) => p.stopId));
  const prev = input.previous ?? DEFAULT_INTENT;
  const notes: string[] = [];
  // The first message compares with the default instruction, so groups made by hand are refined, not replaced.
  const regrouped = input.current.groups.length === 0 || prev.mode !== intent.mode || prev.radiusKm !== intent.radiusKm;

  let draft: GroupingDraft;
  if (regrouped) {
    draft = suggestGroups(eligible, { mode: intent.mode, radiusKm: intent.radiusKm, maxPerGroup: intent.maxPerGroup }, newId);
    notes.push(input.current.groups.length
      ? `Grouped again from scratch (${intent.mode === 'areas' ? 'by area, then distance' : 'by nearest location'}, within ${intent.radiusKm} km) - hand edits to the previous groups were replaced.`
      : `Grouped ${intent.mode === 'areas' ? 'by area, then distance' : 'by nearest location'}, within ${intent.radiusKm} km.`);
  } else {
    // Refine the current groups: drop what is now left out, put back what is allowed again.
    draft = {
      groups: input.current.groups.map((g) => {
        const kept = g.stopIds.filter((s) => eligibleIds.has(s));
        const gone = g.stopIds.length - kept.length;
        // The explanation was written for the old members; say how many this instruction took out.
        return { ...g, stopIds: kept, basis: gone ? withPhrase(g.basis, `${gone} left out by your instructions`) : g.basis };
      }),
    };
    const grouped = new Set(draft.groups.flatMap((g) => g.stopIds));
    const back = eligible.filter((p) => !grouped.has(p.stopId));
    if (back.length) draft = placeBack(draft, back, points, intent, newId, notes);
  }
  const kept = keepTogether(draft, intent.keepTogether, eligible, newId, notes);
  draft = enforceMax(kept.draft, intent.maxPerGroup, kept.held, points, newId, notes);
  const { draft: noEmpty } = dropEmptyGroups(draft);
  draft = orderGroups(noEmpty, intent.priority, points, input.today);
  if (intent.priority === 'overdue_first') notes.push('Groups with overdue visits first, then by earliest due date.');
  if (intent.priority === 'earliest_due') notes.push('Groups ordered by their earliest due date.');

  // Dates are never moved. A group whose visits had a day in common, but lose it to the excluded days, is flagged (groups
  // whose due dates never overlapped already say so on the group itself).
  const sharedDays = (g: DraftGroup, rule: Pick<PlanningIntent, 'excludeDates' | 'excludeWeekdays'>) => {
    const days = g.stopIds.map((s) => new Set(allowedDays(points.get(s)!, rule)));
    return [...(days[0] ?? new Set<string>())].filter((d) => days.every((x) => x.has(d)));
  };
  for (const g of draft.groups.filter((x) => x.stopIds.length > 1)) {
    if (sharedDays(g, { excludeDates: [], excludeWeekdays: [] }).length > 0 && sharedDays(g, intent).length === 0) {
      notes.push(`${g.name}: the days you excluded leave no day all its visits share - it will need more than one day.`);
    }
  }
  const nameOf = (s: string) => points.get(s)?.buildingName ?? 'a visit';
  return { draft, leftOut, notes, changes: describeDraftChange(input.current, draft, nameOf), regrouped };
}
