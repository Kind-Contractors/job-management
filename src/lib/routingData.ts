import type { JobRoutingProfile, PlanningArea, RoutingSettings, RoutingZone } from '../domain/routing';
import type { Flexibility } from './occurrences';

/**
 * Small deterministic helpers for routing data (phase 1). No AI and no network: these are the "use existing data first"
 * derivations - each result is a suggestion the manager confirms, never written silently.
 */

// UK postcode: outward code (area + district) and inward code (sector + unit). Covers all standard formats incl. GIR 0AA.
const UK_POSTCODE = /\b(GIR\s?0AA|[A-PR-UWYZ][A-HK-Y]?[0-9][0-9A-HJKMNPR-Y]?\s?[0-9][ABD-HJLNP-UW-Z]{2})\b/gi;

/** Normalise a UK postcode to 'OUT IN' upper case, or null if it is not one. */
export function normalisePostcode(value: string | null | undefined): string | null {
  if (!value) return null;
  const compact = value.toUpperCase().replace(/\s+/g, '');
  if (!/^(GIR0AA|[A-PR-UWYZ][A-HK-Y]?[0-9][0-9A-HJKMNPR-Y]?[0-9][ABD-HJLNP-UW-Z]{2})$/.test(compact)) return null;
  return `${compact.slice(0, -3)} ${compact.slice(-3)}`;
}

/**
 * The postcode inside a free-text address (buildings.address holds the whole address in one string; the import left
 * buildings.postcode empty). Returns null when there is none or more than one distinct postcode (ambiguous - ask).
 */
export function extractUkPostcode(address: string | null | undefined): string | null {
  const found = postcodesIn(address);
  return found.length === 1 ? found[0] : null;
}

/** Every distinct postcode in a free-text address (normalised), so "none" and "more than one" can be told apart. */
export function postcodesIn(address: string | null | undefined): string[] {
  if (!address) return [];
  return [...new Set([...address.matchAll(UK_POSTCODE)].map((m) => normalisePostcode(m[1])).filter((p): p is string => !!p))];
}

/** Outward code ("SW1A" from "SW1A 1AA"). */
export function outwardCode(postcode: string | null | undefined): string | null {
  const p = normalisePostcode(postcode);
  return p ? p.split(' ')[0] : null;
}

/** A postcode district as typed ("e14", " EC1 ") normalised to "E14" / "EC1", or null when it is not one. */
export function normaliseDistrict(value: string): string | null {
  const d = value.toUpperCase().replace(/\s+/g, '');
  return /^[A-Z]{1,2}[0-9][0-9A-Z]?$/.test(d) ? d : null;
}

/**
 * The planning area a postcode belongs to: an exact outward-district match first ("EC1A" listed), then the district it
 * subdivides ("EC1" listed covers EC1A..EC1Y - London's lettered sub-districts). Null when no active area lists it.
 * Proximity grouping is separate: this only names the area, it never decides who is near whom.
 */
export function areaForPostcode(postcode: string | null | undefined, areas: PlanningArea[]): PlanningArea | null {
  const out = outwardCode(postcode);
  if (!out) return null;
  const active = [...areas].filter((a) => a.isActive).sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
  const exact = active.find((a) => a.postcodeDistricts.includes(out));
  if (exact) return exact;
  const parent = /^([A-Z]{1,2}[0-9])[A-Z]$/.exec(out)?.[1];
  return parent ? active.find((a) => a.postcodeDistricts.includes(parent)) ?? null : null;
}

/** Active charging zones a postcode falls in (by outward district). */
export function zonesForPostcode(postcode: string | null | undefined, zones: RoutingZone[]): RoutingZone[] {
  const district = outwardCode(postcode);
  if (!district) return [];
  return zones.filter((z) => z.isActive && z.postcodeDistricts.map((d) => d.toUpperCase().replace(/\s+/g, '')).includes(district));
}

/**
 * A preferred-operative SUGGESTION from a job's visit history: the technician who did most of its completed visits
 * (primary technician), among the most recent `lookback` completed visits. Null when there is no clear favourite
 * (fewer than `minVisits`, or a tie).
 */
export function suggestPreferredTechnician(
  visits: { scheduledDate: string | null; status: string; technicianId: string | null }[],
  opts: { lookback?: number; minVisits?: number } = {},
): { technicianId: string; share: number; of: number } | null {
  const lookback = opts.lookback ?? 6;
  const minVisits = opts.minVisits ?? 3;
  const recent = visits
    .filter((v) => v.status === 'completed' && v.technicianId && v.scheduledDate)
    .sort((a, b) => (b.scheduledDate! < a.scheduledDate! ? -1 : b.scheduledDate! > a.scheduledDate! ? 1 : 0))
    .slice(0, lookback);
  if (recent.length < minVisits) return null;
  const counts = new Map<string, number>();
  for (const v of recent) counts.set(v.technicianId!, (counts.get(v.technicianId!) ?? 0) + 1);
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  if (ranked.length > 1 && ranked[0][1] === ranked[1][1]) return null;
  const [technicianId, n] = ranked[0];
  return { technicianId, share: n, of: recent.length };
}

/** A job's flexibility: its own profile values when set, else the default for its frequency, else 0 / 0. */
export function resolveFlexibility(
  profile: Pick<JobRoutingProfile, 'flexDaysBefore' | 'flexDaysAfter'> | null | undefined,
  settings: Pick<RoutingSettings, 'defaultFlex'> | null | undefined,
  frequencyType: string | null | undefined,
): Flexibility {
  const fallback = (frequencyType && settings?.defaultFlex?.[frequencyType]) || { before: 0, after: 0 };
  return {
    before: profile?.flexDaysBefore ?? fallback.before,
    after: profile?.flexDaysAfter ?? fallback.after,
  };
}

/** Which planning facts a job is still missing before it can be routed (no guessing: missing is missing). */
export function missingRoutingFacts(
  profile: JobRoutingProfile | null | undefined,
  building: { lat: number | null } | null | undefined,
): ('location' | 'duration' | 'min_crew')[] {
  const out: ('location' | 'duration' | 'min_crew')[] = [];
  if (!building || building.lat == null) out.push('location');
  if (!profile || (profile.duration1pMin == null && profile.duration2pMin == null)) out.push('duration');
  else if (profile.minCrew === 2 && profile.duration2pMin == null) out.push('duration');
  if (!profile || profile.minCrew == null) out.push('min_crew');
  return out;
}
