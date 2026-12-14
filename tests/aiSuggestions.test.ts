// Routing Planner phase 3: what using an AI suggestion does to the routing-details form (src/lib/aiSuggestions.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyAiSuggestion, formatAiValue, formValueFor, isUsable, sourceLabel } from '../src/lib/aiSuggestions';
import type { AiSuggestion } from '../src/repository/routingAiRepository';
import type { BuildingRouting, Capability, JobRoutingProfile } from '../src/domain/routing';

const caps: Capability[] = [
  { id: 'c1', code: 'water_fed_pole', label: 'Water-fed pole', kind: 'equipment', isActive: true },
  { id: 'c2', code: 'ipaf', label: 'IPAF', kind: 'ticket', isActive: true },
];
const p: JobRoutingProfile = {
  jobId: 'j', duration1pMin: null, duration2pMin: null, minCrew: null, windowFrom: null, windowTo: null, flexDaysBefore: null, flexDaysAfter: null,
  preferredTechnicianId: null, preferenceStrength: null, planningValue: null, fieldSources: {}, notes: null, status: 'draft', approvedAt: null, approvedBy: null,
  requiredCapabilityIds: ['c2'],
};
const b: BuildingRouting = { buildingId: 'b', lat: null, lng: null, geocodeSource: null, vehicleHeightLimitM: null, accessFrom: null, accessTo: null, fieldSources: {}, notes: null };
const s = (field: AiSuggestion['field'], value: unknown, status: AiSuggestion['status'] = 'explicit'): AiSuggestion => ({
  id: 'x', runId: 'r', jobId: 'j', field, value, status, confidence: 'high', evidence: [], reason: null, reviewState: 'pending', acceptedValue: null, reviewedBy: null, reviewedAt: null, createdAt: '',
});

test('each field lands in the right place of the form', () => {
  assert.equal(applyAiSuggestion(p, b, s('min_crew', 2), caps).profile.minCrew, 2);
  const w = applyAiSuggestion(p, b, s('time_window', { from: '08:00', to: '10:00' }), caps).profile;
  assert.deepEqual([w.windowFrom, w.windowTo], ['08:00', '10:00']);
  const site = applyAiSuggestion(p, b, s('site_access_hours', { from: '07:00', to: '18:00' }), caps).building;
  assert.deepEqual([site.accessFrom, site.accessTo], ['07:00', '18:00']);
  assert.equal(applyAiSuggestion(p, b, s('vehicle_height_limit_m', 2.1), caps).building.vehicleHeightLimitM, 2.1);
  assert.equal(applyAiSuggestion(p, b, s('duration_2p_min', 45), caps).profile.duration2pMin, 45);
});

test('equipment is added to what is already ticked, never removed', () => {
  const r = applyAiSuggestion(p, b, s('required_capabilities', ['water_fed_pole']), caps).profile;
  assert.deepEqual(r.requiredCapabilityIds.sort(), ['c1', 'c2']);
  assert.deepEqual(formValueFor('required_capabilities', r, b, caps), ['ipaf', 'water_fed_pole']);
});

test('only suggestions with a value can be used; values read in words; sources named', () => {
  assert.equal(isUsable(s('min_crew', null, 'missing')), false);
  assert.equal(isUsable(s('min_crew', null, 'conflicting')), false);
  assert.equal(formatAiValue('required_capabilities', ['ipaf', 'water_fed_pole'], caps), 'IPAF, Water-fed pole');
  assert.equal(formatAiValue('flexibility', { before: 2, after: 3 }, caps), '2 earlier / 3 later');
  assert.equal(sourceLabel('reports.technician_notes#1'), 'Report: technician notes (latest)');
  assert.equal(sourceLabel('buildings.extra_requirements'), 'Site instructions');
});
