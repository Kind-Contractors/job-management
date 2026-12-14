// Routing Planner - geographic grouping (src/lib/planningClusters.ts): deterministic suggestions by area and by distance,
// and the editing helpers (rename, merge, split, move, create, delete). Coordinates are real postcode centres in London.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanDraft, commonWindow, createGroup, deleteGroup, dropEmptyGroups, haversineKm, mergeGroups, moveStops, renameGroup, sameGrouping, splitByDistance,
  splitOff, suggestGroups, uniqueName, type GroupablePoint, type GroupingDraft,
} from '../src/lib/planningClusters';
import type { PlanningArea } from '../src/domain/routing';

const area = (id: string, name: string, sortOrder: number): PlanningArea => ({ id, name, colour: '#000000', postcodeDistricts: [], sortOrder, isActive: true });
const CENTRAL = area('c', 'Central', 1);
const EAST = area('e', 'East', 2);
const SOUTH = area('s', 'South', 3);

const pt = (stopId: string, name: string, [lat, lng]: [number, number], postcode: string, a: PlanningArea | null, [from, to] = ['2027-03-01', '2027-03-31']): GroupablePoint =>
  ({ stopId, jobId: `j-${stopId}`, buildingId: `b-${name}`, buildingName: name, lat, lng, postcode, area: a, windowFrom: from, windowTo: to });

const P = {
  bank: pt('bank', 'Bank', [51.514188, -0.088622], 'EC2R 8AH', CENTRAL),
  museum: pt('museum', 'Museum', [51.519364, -0.126848], 'WC1B 3DG', CENTRAL),
  gallery1: pt('gallery1', 'Gallery', [51.509098, -0.127658], 'WC2N 5DN', CENTRAL),
  gallery2: pt('gallery2', 'Gallery', [51.509098, -0.127658], 'WC2N 5DN', CENTRAL, ['2027-03-15', '2027-03-25']),
  kings: pt('kings', 'Kings Cross', [51.53143, -0.126122], 'N1C 4QP', CENTRAL),
  shoreditch: pt('shoreditch', 'Shoreditch', [51.518887, -0.078479], 'E1 6AN', EAST),
  stadium: pt('stadium', 'Stadium', [51.538636, -0.016404], 'E20 2ST', EAST),
  wharf: pt('wharf', 'Wharf', [51.504938, -0.019496], 'E14 5AB', EAST),
  tate: pt('tate', 'Riverside', [51.507618, -0.099374], 'SE1 9TG', SOUTH),
  greenwich: pt('greenwich', 'Greenwich', [51.480285, -0.00602], 'SE10 9NF', SOUTH),
  paddington: pt('paddington', 'Paddington', [51.516254, -0.174842], 'W2 1HU', null),
};
const ALL = Object.values(P);
const counter = () => { let i = 0; return () => `g${++i}`; };
const members = (d: GroupingDraft) => d.groups.map((g) => [g.name, [...g.stopIds].sort()]);

test('haversine: Bank to Shoreditch about 0.9 km; Bank to Greenwich about 6.8 km', () => {
  assert.ok(Math.abs(haversineKm(P.bank, P.shoreditch) - 0.9) < 0.05);
  assert.ok(Math.abs(haversineKm(P.bank, P.greenwich) - 6.8) < 0.05);
  assert.equal(haversineKm(P.gallery1, P.gallery2), 0);
});

test('by area: each area grouped on its own, split by distance; a visit with no area joins a close area group or gets its own', () => {
  const d = suggestGroups(ALL, { mode: 'areas', radiusKm: 3, maxPerGroup: 8 }, counter());
  assert.deepEqual(members(d), [
    ['Central', ['bank', 'gallery1', 'gallery2', 'kings', 'museum']],
    ['East', ['shoreditch']],
    ['East 2', ['stadium']],
    ['East 3', ['wharf']],
    ['South', ['greenwich']],
    ['South 2', ['tate']],
    ['No area · W2', ['paddington']],
  ]);
  assert.match(d.groups[0].basis!, /^Area Central: 5 visits within \d+(\.\d)? km of /);
  assert.equal(d.groups[0].areaId, 'c');
  assert.equal(d.groups.find((g) => g.name === 'East')!.basis, 'Area East: on its own - nothing else within 3 km of Shoreditch');
  assert.equal(new Set(d.groups.map((g) => g.colour)).size, d.groups.length, 'every group has its own colour');
  // With a 3 km radius the East sites (3.8-4.8 km apart) and the South sites (7.1 km) are each on their own; Paddington
  // is 3.3 km from the nearest Central visit (Museum), so it is not close enough to join and gets a group of its own.
  // Every visit is in exactly one group.
  assert.deepEqual(d.groups.flatMap((g) => g.stopIds).sort(), ALL.map((p) => p.stopId).sort());
});

test('by area with a bigger radius: Paddington (no area, 3.3 km from Museum) joins Central, and says so', () => {
  const d = suggestGroups(ALL, { mode: 'areas', radiusKm: 4, maxPerGroup: 8 }, counter());
  const central = d.groups.find((g) => g.name === 'Central')!;
  assert.ok(central.stopIds.includes('paddington'));
  assert.match(central.basis!, /joined by Paddington \(no area, 3\.3 km from Museum\)/);
  assert.equal(d.groups.some((g) => /No area/.test(g.name)), false);
});

test('by distance: nearby visits are grouped across areas and districts (Bank EC2 + Shoreditch E1 + Riverside SE1)', () => {
  const d = suggestGroups(ALL, { mode: 'proximity', radiusKm: 1.8, maxPerGroup: 8 }, counter());
  // Museum has the most visits within 1.8 km (both Gallery visits, Kings Cross), so it seeds first; Bank then takes
  // Shoreditch (0.9 km) and Riverside (1.0 km).
  assert.deepEqual([...d.groups[0].stopIds].sort(), ['gallery1', 'gallery2', 'kings', 'museum']);
  const withBank = d.groups.find((g) => g.stopIds.includes('bank'))!;
  assert.deepEqual([...withBank.stopIds].sort(), ['bank', 'shoreditch', 'tate']);
  assert.match(withBank.basis!, /^By distance: 3 visits within/);
  assert.match(withBank.basis!, /crosses areas/);
  assert.equal(withBank.areaId, null);
});

test('suggestions are deterministic (input order does not matter) and respect the group size limit', () => {
  const a = suggestGroups(ALL, { mode: 'proximity', radiusKm: 3, maxPerGroup: 3 }, counter());
  const b = suggestGroups([...ALL].reverse(), { mode: 'proximity', radiusKm: 3, maxPerGroup: 3 }, counter());
  assert.deepEqual(members(a), members(b));
  assert.ok(a.groups.every((g) => g.stopIds.length <= 3));
  assert.deepEqual(a.groups.flatMap((g) => g.stopIds).sort(), ALL.map((p) => p.stopId).sort());
  assert.deepEqual(suggestGroups([], { mode: 'areas', radiusKm: 3, maxPerGroup: 8 }, counter()), { groups: [] });
});

test('editing: rename (unique, trimmed), merge, move, create from selected, split off, split by distance, delete', () => {
  let d = suggestGroups(ALL, { mode: 'areas', radiusKm: 3, maxPerGroup: 8 }, counter());
  const id = (name: string) => d.groups.find((g) => g.name === name)!.id;
  d = renameGroup(d, id('East 2'), '  Docklands   & Stratford ');
  assert.ok(d.groups.some((g) => g.name === 'Docklands & Stratford'));
  assert.throws(() => renameGroup(d, id('South'), 'central'), /already a group called "central"/);
  assert.throws(() => renameGroup(d, id('South'), 'x'.repeat(81)), /80 characters/);
  assert.throws(() => renameGroup(d, id('South'), '   '), /needs a name/);

  d = mergeGroups(d, [id('South'), id('South 2')]);
  assert.deepEqual([...d.groups.find((g) => g.name === 'South')!.stopIds].sort(), ['greenwich', 'tate']);
  assert.equal(d.groups.some((g) => g.name === 'South 2'), false);
  assert.throws(() => mergeGroups(d, [id('South')]), /two or more/);

  d = moveStops(d, ['tate'], id('Central'));
  assert.ok(d.groups.find((g) => g.name === 'Central')!.stopIds.includes('tate'));
  assert.equal(d.groups.find((g) => g.name === 'South')!.stopIds.includes('tate'), false);
  d = moveStops(d, ['tate'], null);
  assert.equal(d.groups.some((g) => g.stopIds.includes('tate')), false, 'moved out of every group');

  d = createGroup(d, ['tate', 'bank'], 'new1', 'Central');
  const made = d.groups.find((g) => g.id === 'new1')!;
  assert.equal(made.name, 'Central 2', 'name made unique');
  assert.equal(made.source, 'manual');
  assert.equal(d.groups.filter((g) => g.stopIds.includes('bank')).length, 1, 'taken out of its old group');

  const points = new Map(ALL.map((p) => [p.stopId, p]));
  d = splitOff(d, id('Central'), ['kings'], 'new2');
  assert.deepEqual(d.groups.find((g) => g.id === 'new2')!.stopIds, ['kings']);
  assert.throws(() => splitOff(d, 'new2', ['kings'], 'x'), /at least one/);
  // Central is now Museum + Gallery x2: the two furthest apart (Gallery, Museum) seed the halves; the second Gallery visit
  // is at the same place as the first, so it stays with it.
  d = splitByDistance(d, id('Central'), points, 'new3');
  assert.deepEqual([...d.groups.find((g) => g.name === 'Central')!.stopIds].sort(), ['gallery1', 'gallery2']);
  assert.deepEqual(d.groups.find((g) => g.id === 'new3')!.stopIds, ['museum']);
  assert.equal(d.groups.find((g) => g.id === 'new3')!.name, 'Central (split) 2', 'Kings Cross was already split off as "Central (split)"');
  assert.throws(() => splitByDistance(d, 'new2', points, 'y'), /two or more visits/);
  const galleryOnly = createGroup(d, ['gallery1', 'gallery2'], 'gal', 'Gallery');
  assert.throws(() => splitByDistance(galleryOnly, 'gal', points, 'z'), /same place/);

  d = deleteGroup(d, 'new1');
  assert.equal(d.groups.some((g) => g.stopIds.includes('bank')), false, 'its visits are no longer in a group');
});

test('clean / compare / names / common window', () => {
  const d: GroupingDraft = { groups: [
    { id: 'a', name: 'A', colour: '#1E6FD9', areaId: null, source: 'manual', basis: null, stopIds: ['bank', 'bank', 'gone'] },
    { id: 'b', name: 'B', colour: '#D97706', areaId: null, source: 'manual', basis: null, stopIds: ['gone'] },
  ] };
  const clean = cleanDraft(d, new Set(['bank']));
  assert.deepEqual(clean.groups.map((g) => [g.id, g.stopIds]), [['a', ['bank']]], 'duplicates, removed visits and empty groups dropped');
  assert.ok(sameGrouping(clean, { groups: [{ ...clean.groups[0], name: ' A ', colour: '#1e6fd9' }] }));
  assert.equal(sameGrouping(clean, { groups: [{ ...clean.groups[0], name: 'A2' }] }), false);
  assert.equal(uniqueName('East', ['east', 'East 2']), 'East 3');
  assert.deepEqual(commonWindow([P.bank, P.gallery2]), { from: '2027-03-15', to: '2027-03-25' });
  assert.equal(commonWindow([pt('x', 'X', [51.5, -0.1], 'E1 6AN', null, ['2027-03-01', '2027-03-05']), P.gallery2]), null, 'no shared day');
});

test('a group emptied by an edit is removed and named (never silently dropped later)', () => {
  const d: GroupingDraft = { groups: [
    { id: 'a', name: 'A', colour: '#1E6FD9', areaId: null, source: 'manual', basis: null, stopIds: ['bank'] },
    { id: 'b', name: 'B', colour: '#D97706', areaId: null, source: 'manual', basis: null, stopIds: ['tate'] },
  ] };
  const { draft, removed } = dropEmptyGroups(moveStops(d, ['tate'], 'a'));
  assert.deepEqual(draft.groups.map((g) => [g.name, g.stopIds]), [['A', ['bank', 'tate']]]);
  assert.deepEqual(removed, ['B']);
});
