// Routing Planner phase 2: checks on a draft route plan (src/lib/routePlanValidation.ts). The blocking rules mirror the
// database's route_plan_blocking_issues, which approval and publishing enforce again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateRoutePlan, stopMinutes, type PlanContext } from '../src/lib/routePlanValidation';
import type { JobRow, Technician } from '../src/domain/types';
import type { Capability, CrewDay, JobRoutingProfile, RouteStop, RoutingSettings, Van } from '../src/domain/routing';

const settings: RoutingSettings = {
  yardAddress: null, yardLat: null, yardLng: null, firstArrival: '07:00', returnBy: '16:00', minRevenueSolo: 400, minRevenuePair: 600,
  dailyBufferMinutes: 30, maxUtilisationPercent: 90, defaultFlex: {},
};
const techs: Technician[] = [
  { id: 't1', name: 'Anna', isActive: true } as Technician,
  { id: 't2', name: 'Ben', isActive: true } as Technician,
  { id: 't3', name: 'Cal', isActive: true } as Technician,
];
const van: Van = { id: 'v1', name: 'Van 1', registration: null, isActive: true, waterTankLitres: null, ulezCompliant: false, heightM: 2.5, optimorouteDriverExternalId: null, notes: null, capabilityIds: ['pole'] };
const caps: Capability[] = [
  { id: 'pole', code: 'pole', label: 'Pole', kind: 'equipment', isActive: true },
  { id: 'mewp', code: 'mewp', label: 'MEWP', kind: 'equipment', isActive: true },
  { id: 'ipaf', code: 'ipaf', label: 'IPAF', kind: 'ticket', isActive: true },
];
const crew = (over: Partial<CrewDay> = {}): CrewDay => ({ id: 'c1', workDate: '2027-02-10', vanId: 'v1', leadTechnicianId: 't1', secondTechnicianId: null, startsAt: null, endsAt: null, notes: null, ...over });
const job = (over: Partial<JobRow> = {}): JobRow => ({ id: 'j1', buildingId: 'b1', buildingName: 'Flair House', jobSummary: 'Windows', lifecycleStatus: 'active', pricePerVisit: 120, visits: [], ...over }) as JobRow;
const profile = (over: Partial<JobRoutingProfile> = {}): JobRoutingProfile => ({
  jobId: 'j1', duration1pMin: 60, duration2pMin: 35, minCrew: 1, windowFrom: null, windowTo: null, flexDaysBefore: null, flexDaysAfter: null,
  preferredTechnicianId: null, preferenceStrength: null, planningValue: null, fieldSources: {}, notes: null, status: 'approved', approvedAt: 'x', approvedBy: 'm',
  requiredCapabilityIds: [], ...over,
});
const stop = (over: Partial<RouteStop> = {}): RouteStop => ({
  id: 's1', planId: 'p1', jobId: 'j1', occurrenceKey: '2027-02-10', nominalDate: '2027-02-10', windowFrom: '2027-02-08', windowTo: '2027-02-12',
  matchFrom: '2027-02-01', matchTo: '2027-02-28', crewDayId: 'c1', sequence: 1, publishedVisitId: null, ...over,
});
const ctx = (over: Partial<PlanContext> = {}): PlanContext => ({
  stops: [stop()], crews: [crew()], vans: [van], capabilities: caps, technicianCapabilities: [], technicians: techs,
  jobs: new Map([['j1', job()]]), profiles: new Map([['j1', profile()]]), buildingRouting: new Map(), postcodes: new Map([['b1', 'EC1A 1BB']]),
  zones: [], settings, ...over,
});
const rules = (c: PlanContext, severity = 'blocking') => validateRoutePlan(c).issues.filter((i) => i.severity === severity).map((i) => i.rule).sort();

test('a clean placement has no blocking issues', () => {
  assert.deepEqual(rules(ctx()), []);
});

test('blocking: outside its dates, unapproved details, two people needed, job no longer active', () => {
  assert.deepEqual(rules(ctx({ crews: [crew({ workDate: '2027-02-15' })] })), ['outside_window']);
  assert.deepEqual(rules(ctx({ profiles: new Map([['j1', profile({ status: 'draft' })]]) })), ['not_approved']);
  assert.deepEqual(rules(ctx({ profiles: new Map([['j1', profile({ minCrew: 2 })]]) })), ['needs_two']);
  assert.deepEqual(rules(ctx({ jobs: new Map([['j1', job({ lifecycleStatus: 'on_hold' } as Partial<JobRow>)]]) })), ['job_not_active']);
});

test('blocking: equipment the van lacks, a ticket nobody holds (or held but expired), the named technician absent', () => {
  assert.deepEqual(rules(ctx({ profiles: new Map([['j1', profile({ requiredCapabilityIds: ['pole', 'mewp'] })]]) })), ['missing_equipment']);
  const needsIpaf = new Map([['j1', profile({ requiredCapabilityIds: ['ipaf'] })]]);
  assert.deepEqual(rules(ctx({ profiles: needsIpaf })), ['missing_ticket']);
  assert.deepEqual(rules(ctx({ profiles: needsIpaf, technicianCapabilities: [{ id: 'x', technicianId: 't1', capabilityId: 'ipaf', expiresOn: null }] })), []);
  assert.deepEqual(rules(ctx({ profiles: needsIpaf, crews: [crew({ secondTechnicianId: 't2' })], technicianCapabilities: [{ id: 'x', technicianId: 't2', capabilityId: 'ipaf', expiresOn: null }] })), [], 'the second person counts');
  assert.deepEqual(rules(ctx({ profiles: needsIpaf, technicianCapabilities: [{ id: 'x', technicianId: 't1', capabilityId: 'ipaf', expiresOn: '2027-02-09' }] })), ['missing_ticket'], 'expired the day before');
  assert.deepEqual(rules(ctx({ profiles: new Map([['j1', profile({ preferredTechnicianId: 't3', preferenceStrength: 'required' })]]) })), ['required_technician']);
  assert.deepEqual(rules(ctx({ profiles: new Map([['j1', profile({ preferredTechnicianId: 't3', preferenceStrength: 'preferred' })]]) })), [], 'a soft preference only warns');
  assert.ok(rules(ctx({ profiles: new Map([['j1', profile({ preferredTechnicianId: 't3', preferenceStrength: 'preferred' })]]) }), 'warning').includes('preferred_technician'));
});

test('blocking: already booked in this occurrence band (a new visit would duplicate it); cancelled visits do not count', () => {
  const booked = job({ visits: [{ id: 'v', scheduledDate: '2027-02-03', status: 'booked' }] } as Partial<JobRow>);
  assert.deepEqual(rules(ctx({ jobs: new Map([['j1', booked]]) })), ['already_booked']);
  const cancelled = job({ visits: [{ id: 'v', scheduledDate: '2027-02-03', status: 'cancelled' }] } as Partial<JobRow>);
  assert.deepEqual(rules(ctx({ jobs: new Map([['j1', cancelled]]) })), []);
});

test('blocking: van taller than the site limit; the two-person time is used for a pair and never derived', () => {
  assert.deepEqual(rules(ctx({ buildingRouting: new Map([['b1', { buildingId: 'b1', lat: 1, lng: 1, geocodeSource: 'manual', vehicleHeightLimitM: 2.1, accessFrom: null, accessTo: null, fieldSources: {}, notes: null }]]) })), ['too_tall']);
  assert.equal(stopMinutes(profile(), crew({ secondTechnicianId: 't2' })), 35);
  assert.equal(stopMinutes(profile({ duration2pMin: null, minCrew: 2 }), crew({ secondTechnicianId: 't2' })), null);
  assert.equal(stopMinutes(profile({ duration2pMin: null, minCrew: 1 }), crew({ secondTechnicianId: 't2' })), 60, 'a one-person job done by a pair falls back to its own one-person time');
});

test('warnings: long day (time on site vs usable hours), low revenue, charging zone, unplaced visits', () => {
  const many = Array.from({ length: 9 }, (_, i) => stop({ id: `s${i}`, jobId: `j${i}`, occurrenceKey: '2027-02-10', sequence: i + 1 }));
  const jobs = new Map(many.map((s) => [s.jobId, job({ id: s.jobId, pricePerVisit: 30 })]));
  const profiles = new Map(many.map((s) => [s.jobId, profile({ jobId: s.jobId })]));
  const zone = { id: 'z', name: 'Congestion', kind: 'congestion' as const, dailyCharge: 15, postcodeDistricts: ['EC1A'], isActive: true };
  const r = validateRoutePlan(ctx({ stops: [...many, stop({ id: 'loose', crewDayId: null, sequence: null })], jobs, profiles, zones: [zone], postcodes: new Map([['b1', 'EC1A 1BB']]) }));
  const w = r.issues.filter((i) => i.severity === 'warning').map((i) => i.rule);
  assert.ok(w.includes('day_too_long'), '9 x 60 = 540 min against (540 x 90%) - 30 = 456');
  assert.ok(w.includes('low_revenue'), '9 x £30 = £270 < £400');
  assert.ok(w.includes('congestion'));
  assert.ok(w.includes('unplaced'));
  const sum = r.summaries.get('c1')!;
  assert.deepEqual([sum.minutes, sum.capacityMinutes, sum.revenue, sum.minRevenue], [540, 456, 270, 400]);
});
