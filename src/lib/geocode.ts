import { normalisePostcode, postcodesIn } from './routingData';
import type { BuildingRouting } from '../domain/routing';

/**
 * Routing Planner: coordinates from a UK postcode via postcodes.io (free UK open data, no key). Only postcodes are sent -
 * never an address, building or client name. The result is the postcode's centre point, so it is stored with source
 * 'postcode' (shown as approximate) and can be replaced by exact coordinates at any time.
 */
export async function lookupPostcode(postcode: string, fetchImpl: typeof fetch = fetch): Promise<{ lat: number; lng: number; postcode: string }> {
  const pc = normalisePostcode(postcode);
  if (!pc) throw new Error('That is not a valid UK postcode.');
  let res: Response;
  try {
    res = await fetchImpl(`https://api.postcodes.io/postcodes/${encodeURIComponent(pc)}`);
  } catch {
    throw new Error('Could not reach the postcode service. Enter the coordinates by hand, or try again.');
  }
  if (res.status === 404) throw new Error(`${pc} was not found by the postcode service (it may be new or retired).`);
  if (!res.ok) throw new Error(`The postcode service did not answer (${res.status}). Try again later.`);
  const body = (await res.json()) as { result?: { latitude?: number | null; longitude?: number | null; postcode?: string } };
  const lat = body.result?.latitude;
  const lng = body.result?.longitude;
  if (typeof lat !== 'number' || typeof lng !== 'number') throw new Error(`${pc} has no location in the postcode data.`);
  return { lat: round6(lat), lng: round6(lng), postcode: body.result?.postcode ?? pc };
}

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

/**
 * Many postcodes at once (postcodes.io bulk lookup, at most 100 per request). Returns every postcode asked for: its centre
 * point, or null when the service does not know it (new, retired or mistyped). Throws only when the service cannot be
 * reached, so nothing is half-saved.
 */
export async function lookupPostcodes(postcodes: string[], fetchImpl: typeof fetch = fetch): Promise<Map<string, { lat: number; lng: number } | null>> {
  const unique = [...new Set(postcodes.map((p) => normalisePostcode(p)).filter((p): p is string => !!p))];
  const out = new Map<string, { lat: number; lng: number } | null>();
  for (let i = 0; i < unique.length; i += 100) {
    const chunk = unique.slice(i, i + 100);
    let res: Response;
    try {
      res = await fetchImpl('https://api.postcodes.io/postcodes', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ postcodes: chunk }),
      });
    } catch {
      throw new Error('Could not reach the postcode service. Nothing was saved - try again.');
    }
    if (!res.ok) throw new Error(`The postcode service did not answer (${res.status}). Nothing was saved - try again later.`);
    const body = (await res.json()) as { result?: { query: string; result: { latitude?: number | null; longitude?: number | null } | null }[] };
    const byQuery = new Map((body.result ?? []).map((r) => [normalisePostcode(r.query), r.result]));
    for (const pc of chunk) {
      const r = byQuery.get(pc);
      out.set(pc, r && typeof r.latitude === 'number' && typeof r.longitude === 'number' ? { lat: round6(r.latitude), lng: round6(r.longitude) } : null);
    }
  }
  return out;
}

/**
 * Coordinates that can be trusted on the map: real numbers inside a generous box around the UK (incl. Northern Ireland,
 * the Channel Islands and Shetland). Anything else - 0,0, swapped lat/lng, a typo - is shown as "coordinates look wrong".
 */
export function validCoordinates(lat: unknown, lng: unknown): boolean {
  const a = Number(lat);
  const o = Number(lng);
  return lat != null && lng != null && Number.isFinite(a) && Number.isFinite(o) && a >= 49 && a <= 61 && o >= -9 && o <= 2.5;
}

export type LocationStatus =
  | { kind: 'located'; source: BuildingRouting['geocodeSource'] }
  | { kind: 'invalid_coordinates'; lat: number; lng: number }
  | { kind: 'postcode'; postcode: string; from: 'building' | 'address' }
  | { kind: 'not_found'; postcode: string; from: 'building' | 'address' }
  | { kind: 'no_postcode' }
  | { kind: 'several_postcodes'; postcodes: string[] };

/**
 * Where a building's location stands: located, coordinates that look wrong, the postcode that could locate it (or that the
 * postcode service did not know - `notFound` holds postcodes a look-up this session came back empty for), or why there is
 * none.
 */
export function locationStatus(
  building: { postcode: string | null; address: string | null },
  routing: BuildingRouting | null | undefined,
  notFound: ReadonlySet<string> = new Set(),
): LocationStatus {
  if (routing?.lat != null && routing?.lng != null) {
    return validCoordinates(routing.lat, routing.lng)
      ? { kind: 'located', source: routing.geocodeSource }
      : { kind: 'invalid_coordinates', lat: Number(routing.lat), lng: Number(routing.lng) };
  }
  const own = normalisePostcode(building.postcode);
  const found = own ? [own] : postcodesIn(building.address);
  if (found.length > 1) return { kind: 'several_postcodes', postcodes: found };
  if (found.length === 0) return { kind: 'no_postcode' };
  const from = own ? 'building' : 'address';
  return notFound.has(found[0]) ? { kind: 'not_found', postcode: found[0], from } : { kind: 'postcode', postcode: found[0], from };
}

/** Plain words for a location status (for the lists of jobs that cannot go on the map). */
export function locationReason(s: LocationStatus): string {
  const where = (from: 'building' | 'address') => (from === 'address' ? ' (found in the address)' : '');
  switch (s.kind) {
    case 'located': return s.source === 'postcode' ? 'Located (postcode centre)' : 'Located';
    case 'invalid_coordinates': return `Coordinates look wrong (${s.lat}, ${s.lng} is not in the UK) - correct them in routing details`;
    case 'postcode': return `Not located yet - postcode ${s.postcode}${where(s.from)} can be looked up`;
    case 'not_found': return `Postcode not found - the postcode service does not know ${s.postcode}${where(s.from)}; check it`;
    case 'no_postcode': return 'No postcode on the building or in its address';
    case 'several_postcodes': return `The address has more than one postcode (${s.postcodes.join(', ')}) - choose one`;
  }
}
