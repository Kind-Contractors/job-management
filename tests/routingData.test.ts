// Routing Planner phase 1: deterministic routing-data helpers (src/lib/routingData.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractUkPostcode, missingRoutingFacts, normalisePostcode, outwardCode, resolveFlexibility, suggestPreferredTechnician, zonesForPostcode } from '../src/lib/routingData';
import type { RoutingZone } from '../src/domain/routing';

test('postcodes: normalised, validated, and found inside a one-line address', () => {
  assert.equal(normalisePostcode('cm14 4tt'), 'CM14 4TT');
  assert.equal(normalisePostcode('SW1A1AA'), 'SW1A 1AA');
  assert.equal(normalisePostcode('EC1A 1BB'), 'EC1A 1BB');
  assert.equal(normalisePostcode('W1J 7RS'), 'W1J 7RS');
  assert.equal(normalisePostcode('not a postcode'), null);
  assert.equal(normalisePostcode('Q1 1AA'), null, 'Q is not a valid first letter');
  assert.equal(extractUkPostcode('Flat 3, 12 High Street, Brentwood, Essex CM14 4TT'), 'CM14 4TT');
  assert.equal(extractUkPostcode('12 high st brentwood cm144tt'), 'CM14 4TT');
  assert.equal(extractUkPostcode('No postcode here'), null);
  assert.equal(extractUkPostcode('Moved from E1 6AN to CM14 4TT'), null, 'two different postcodes: ambiguous, ask');
  assert.equal(extractUkPostcode('CM14 4TT (CM14 4TT)'), 'CM14 4TT', 'the same one twice is fine');
  assert.equal(outwardCode('sw1a 1aa'), 'SW1A');
});

test('zones by outward district, active zones only', () => {
  const zones: RoutingZone[] = [
    { id: 'c', name: 'Congestion', kind: 'congestion', dailyCharge: 15, postcodeDistricts: ['EC1A', 'wc2n'], isActive: true },
    { id: 'u', name: 'ULEZ', kind: 'ulez', dailyCharge: 12.5, postcodeDistricts: ['EC1A', 'E1'], isActive: true },
    { id: 'x', name: 'Old', kind: 'ulez', dailyCharge: 1, postcodeDistricts: ['E1'], isActive: false },
  ];
  assert.deepEqual(zonesForPostcode('EC1A 1BB', zones).map((z) => z.id), ['c', 'u']);
  assert.deepEqual(zonesForPostcode('WC2N 5DU', zones).map((z) => z.id), ['c']);
  assert.deepEqual(zonesForPostcode('E1 6AN', zones).map((z) => z.id), ['u']);
  assert.deepEqual(zonesForPostcode('CM14 4TT', zones), []);
  assert.deepEqual(zonesForPostcode(null, zones), []);
});

test('preferred operative: a suggestion from recent completed visits, never from a tie or too little history', () => {
  const v = (d: string, t: string | null, status = 'completed') => ({ scheduledDate: d, technicianId: t, status });
  assert.deepEqual(suggestPreferredTechnician([v('2026-11-01', 'a'), v('2026-10-01', 'a'), v('2026-09-01', 'b')]), { technicianId: 'a', share: 2, of: 3 });
  assert.equal(suggestPreferredTechnician([v('2026-11-01', 'a'), v('2026-10-01', 'b')]), null, 'too little history');
  assert.equal(suggestPreferredTechnician([v('2026-11-01', 'a'), v('2026-10-01', 'b'), v('2026-09-01', 'a'), v('2026-08-01', 'b')]), null, 'a tie');
  assert.equal(suggestPreferredTechnician([v('2026-11-01', 'a', 'booked'), v('2026-10-01', 'a', 'cancelled'), v('2026-09-01', null)]), null, 'only completed visits with a technician count');
  // Only the most recent `lookback` visits count.
  const many = [v('2026-12-01', 'b'), v('2026-11-01', 'b'), v('2026-10-01', 'b'), v('2025-01-01', 'a'), v('2025-02-01', 'a'), v('2025-03-01', 'a'), v('2025-04-01', 'a')];
  assert.equal(suggestPreferredTechnician(many, { lookback: 3 })!.technicianId, 'b');
});

test('flexibility: the job\'s own value, else the frequency default, else 0', () => {
  const settings = { defaultFlex: { monthly: { before: 3, after: 4 } } };
  assert.deepEqual(resolveFlexibility(null, settings, 'monthly'), { before: 3, after: 4 });
  assert.deepEqual(resolveFlexibility({ flexDaysBefore: 1, flexDaysAfter: null }, settings, 'monthly'), { before: 1, after: 4 });
  assert.deepEqual(resolveFlexibility(null, settings, 'weekly'), { before: 0, after: 0 });
  assert.deepEqual(resolveFlexibility(null, null, null), { before: 0, after: 0 });
});

test('missing facts are reported, not guessed', () => {
  const p = (over: Record<string, unknown>): any => ({ duration1pMin: 60, duration2pMin: null, minCrew: 1, ...over });
  assert.deepEqual(missingRoutingFacts(null, null), ['location', 'duration', 'min_crew']);
  assert.deepEqual(missingRoutingFacts(p({}), { lat: 51.6 }), []);
  assert.deepEqual(missingRoutingFacts(p({ minCrew: 2 }), { lat: 51.6 }), ['duration'], 'a two-person job needs its two-person time');
  assert.deepEqual(missingRoutingFacts(p({ minCrew: null }), { lat: null }), ['location', 'min_crew']);
});
