// Organise > Groups on a GOOGLE map (src/components/routePlanning/OrganiseMap.tsx) and Route Planning without OpenStreetMap/Leaflet.
// Proved here without a browser: the list's selection rule (shared by the map), the marker colours and rings, the hover text, how
// the places are framed, the no-key message (the rest of the tab keeps working), and - in the code itself - that nothing in the app
// loads Leaflet or OpenStreetMap tiles and that Google Maps is loaded in one place only. The browser behaviour (markers, clicks,
// the window with "Routing details", fitting, panning) is checked in the local browser harness.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';

import OrganiseMap, { type MapPlace } from '../src/components/routePlanning/OrganiseMap';
import { isAdditiveClick, organiseMapFit, organiseMarkerStyle, organiseMarkerSvg, organiseMarkerTitle, pickSelection } from '../src/lib/organiseView';

const KEY = 'AIzaSyA-1234567890abcdefghijklmnopqrstu';
const place = (over: Partial<MapPlace> = {}): MapPlace => ({
  buildingId: 'b1', buildingName: 'ZZ Kings Road House', lat: 51.6, lng: 0.3, fill: '#2563EB', approximate: false, label: 'Group 1',
  items: [{ key: 'k1', jobId: 'j1', title: 'Communal clean', detail: 'due 09/02-11/02 · Group 1' }], ...over,
});

test('SELECTION RULE (shared by the list and the map): a click replaces; Ctrl/Shift/Cmd adds, or takes out when all are already in', () => {
  assert.deepEqual([...pickSelection(new Set(['a']), ['b', 'c'], false)], ['b', 'c']);
  assert.deepEqual([...pickSelection(new Set(['a']), ['b', 'c'], true)].sort(), ['a', 'b', 'c']);
  assert.deepEqual([...pickSelection(new Set(['a', 'b', 'c']), ['b', 'c'], true)], ['a'], 'all already in: toggled off');
  assert.deepEqual([...pickSelection(new Set(['a', 'b']), ['b', 'c'], true)].sort(), ['a', 'b', 'c'], 'some in: the rest added');
  assert.equal(isAdditiveClick({ ctrlKey: true }), true);
  assert.equal(isAdditiveClick({ shiftKey: true }), true);
  assert.equal(isAdditiveClick({ metaKey: true }), true);
  assert.equal(isAdditiveClick({}), false);
  assert.equal(isAdditiveClick(undefined), false, 'no browser event (e.g. a keyboard-free click): replace');
});

test('MARKERS: group / area colour; white with a grey ring when not in a group; dark thick ring and bigger when selected; dashed when only the postcode centre', () => {
  assert.deepEqual(organiseMarkerStyle(place(), false), { fill: '#2563EB', fillOpacity: 0.85, stroke: '#2563EB', strokeWidth: 2, radius: 7, dashed: false });
  assert.deepEqual(organiseMarkerStyle(place({ fill: '#ffffff' }), false), { fill: '#ffffff', fillOpacity: 1, stroke: '#6B7280', strokeWidth: 2, radius: 7, dashed: false });
  assert.deepEqual(organiseMarkerStyle(place(), true), { fill: '#2563EB', fillOpacity: 0.85, stroke: '#1C281C', strokeWidth: 3, radius: 11, dashed: false });
  assert.equal(organiseMarkerStyle(place({ approximate: true }), false).dashed, true);
  const svg = (p: MapPlace, sel: boolean) => { const m = organiseMarkerSvg(organiseMarkerStyle(p, sel)); return { ...m, text: decodeURIComponent(m.url.split(',')[1]) }; };
  const plain = svg(place(), false);
  assert.match(plain.url, /^data:image\/svg\+xml;charset=UTF-8,/);
  assert.equal(plain.size, 18);
  assert.match(plain.text, /<circle cx="9" cy="9" r="7" fill="#2563EB" fill-opacity="0.85" stroke="#2563EB" stroke-width="2"\/>/);
  assert.doesNotMatch(plain.text, /dasharray/);
  assert.match(svg(place({ approximate: true }), false).text, /stroke-dasharray="3 3"/);
  assert.match(svg(place(), true).text, /r="11"[^>]*stroke="#1C281C" stroke-width="3"/);
  assert.equal(svg(place(), true).size, 28);
  // a colour that is not plain hex can never inject anything into the image
  assert.match(svg(place({ fill: 'red" onload="x' }), false).text, /fill="#FFFFFF"/);
});

test('HOVER TEXT: building, group or area, the visit (or how many), and whether it is only the postcode centre', () => {
  assert.equal(organiseMarkerTitle(place()), 'ZZ Kings Road House · Group 1 · Communal clean');
  const two = place({ approximate: true, items: [...place().items, { key: 'k2', jobId: 'j2', title: 'Windows', detail: '' }] });
  assert.equal(organiseMarkerTitle(two), 'ZZ Kings Road House · Group 1 · 2 visits · postcode centre');
});

test('FIT: nothing for no places; one place = zoom 15 on it; several = their box, never closer than zoom 15', () => {
  assert.deepEqual(organiseMapFit([]), { kind: 'none' });
  assert.deepEqual(organiseMapFit([{ lat: 51.6, lng: 0.3 }, { lat: 51.6, lng: 0.3 }]), { kind: 'point', lat: 51.6, lng: 0.3, zoom: 15 });
  assert.deepEqual(organiseMapFit([{ lat: 51.6, lng: 0.3 }, { lat: 51.5, lng: -0.1 }]), { kind: 'bounds', south: 51.5, west: -0.1, north: 51.6, east: 0.3, maxZoom: 15 });
});

test('NO KEY: a clear message instead of the map, saying the lists still work - no Google script, no OpenStreetMap', () => {
  const h = renderToStaticMarkup(<OrganiseMap places={[place()]} selectedKeys={new Set()} onPick={() => {}} onOpenJob={() => {}} apiKey={null} />);
  assert.match(h, /data-testid="organise-map-unavailable" data-map="none"/);
  assert.match(h, /The map is not available: Google Maps is not set up here \(no restricted browser key\)\. The lists on the left still work/);
  assert.doesNotMatch(h, /openstreetmap|leaflet|maps\.googleapis/i);
});

test('WITH A KEY: the Google map container (nothing loads until it is in a browser); never OpenStreetMap; the key is not written into the page', () => {
  const h = renderToStaticMarkup(<OrganiseMap places={[place()]} selectedKeys={new Set(['k1'])} onPick={() => {}} onOpenJob={() => {}} apiKey={KEY} />);
  assert.match(h, /data-testid="google-organise-map" data-map="google"/);
  assert.match(h, /Loading Google Map/);
  assert.doesNotMatch(h, /openstreetmap|leaflet/i);
  assert.doesNotMatch(h, new RegExp(KEY));
});

// ---- checked in the code itself ---------------------------------------------------------------------------------------------

const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => { const p = join(dir, f); return statSync(p).isDirectory() ? files(p) : [p]; });

test('NO OPENSTREETMAP / LEAFLET ANYWHERE IN THE APP: no import, no tile address, no package', () => {
  for (const f of files('src').filter((x) => /\.(tsx?|css)$/.test(x))) {
    const s = readFileSync(f, 'utf8');
    assert.doesNotMatch(s, /from 'leaflet'|from 'react-leaflet'|import 'leaflet|tile\.openstreetmap\.org/, f);
  }
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  for (const k of ['leaflet', 'react-leaflet', '@types/leaflet']) assert.equal({ ...pkg.dependencies, ...pkg.devDependencies }[k], undefined, k);
  assert.throws(() => statSync('src/components/routePlanning/RoutesMap.tsx'), 'the old OpenStreetMap routes map is gone');
});

test('ONE WAY TO LOAD GOOGLE MAPS: only the shared loader adds the script; both Route Planning maps use the shared hook; the Groups map gets the key', () => {
  const loaders = files('src').filter((f) => readFileSync(f, 'utf8').includes('maps.googleapis.com/maps/api/js'));
  assert.deepEqual(loaders.map((f) => f.replace(/\\/g, '/')), ['src/lib/googleMapsLoader.ts']);
  for (const f of ['src/components/routePlanning/OrganiseMap.tsx', 'src/components/routePlanning/GoogleRoutesMap.tsx']) {
    const s = readFileSync(f, 'utf8');
    assert.match(s, /useGoogleMap\(apiKey, holder\)/, f);
    assert.doesNotMatch(s, /loadGoogleMaps\(/, `${f} does not load the script itself`);
  }
  const tab = readFileSync('src/components/routePlanning/OrganiseTab.tsx', 'utf8');
  assert.match(tab, /<OrganiseMap places=\{places\} selectedKeys=\{selected\} onPick=\{pick\} onOpenJob=\{onOpenJob\} apiKey=\{mapsKey\} \/>/);
  assert.match(tab, /setSelected\(\(prev\) => pickSelection\(prev, keys, additive\)\)/, 'the map and the list share one selection rule');
});
