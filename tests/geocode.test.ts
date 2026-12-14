// Routing Planner phase 5: postcode -> coordinates (src/lib/geocode.ts). Only the postcode is ever sent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lookupPostcode } from '../src/lib/geocode';

const fake = (status: number, body: unknown, seen: string[] = []) =>
  (async (url: string) => { seen.push(url); return new Response(JSON.stringify(body), { status }); }) as unknown as typeof fetch;

test('sends only the normalised postcode and returns its centre point', async () => {
  const seen: string[] = [];
  const r = await lookupPostcode(' sw1a1aa ', fake(200, { result: { latitude: 51.501009, longitude: -0.141588, postcode: 'SW1A 1AA' } }, seen));
  assert.deepEqual(r, { lat: 51.501009, lng: -0.141588, postcode: 'SW1A 1AA' });
  assert.deepEqual(seen, ['https://api.postcodes.io/postcodes/SW1A%201AA']);
});

test('plain-words errors: invalid, not found, no location, service down', async () => {
  await assert.rejects(lookupPostcode('nope', fake(200, {})), /not a valid UK postcode/);
  await assert.rejects(lookupPostcode('SW1A 1AA', fake(404, {})), /not found/);
  await assert.rejects(lookupPostcode('SW1A 1AA', fake(200, { result: { latitude: null, longitude: null } })), /no location/);
  await assert.rejects(lookupPostcode('SW1A 1AA', fake(503, {})), /did not answer \(503\)/);
  await assert.rejects(lookupPostcode('SW1A 1AA', (async () => { throw new Error('offline'); }) as unknown as typeof fetch), /Could not reach/);
});
