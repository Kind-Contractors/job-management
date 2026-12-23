// Building Details ↔ Route Planning: a building's routing facts and its jobs' routing details are kept on Building Details
// (Site file › Routing & planning) with the SAME forms the Route Planning drawer uses (src/components/routePlanning/
// routingForms.tsx). Proved here: the shared rules (validation, approval, readiness split by building vs job, links), the two
// shared forms, the Building Details section with several jobs, the drawer, the Occurrences and Monthly plan links, the exact
// saves (draft vs approve; postcode only when changed; never building access), and that the optimiser's input is unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { AuthContext } from '../src/auth/AuthProvider';
import type { BuildingRow, JobRow, Technician } from '../src/domain/types';
import type { BuildingRouting, Capability, JobRoutingProfile, PlanningArea, RoutingSettings, RoutingZone } from '../src/domain/routing';
import type { AiSuggestion } from '../src/repository/routingAiRepository';
import {
  aiSuggestionOutcomes, APPROVAL_RESET_NOTICE, editBuildingHref, emptyBuildingRouting, sameBuildingFacts, missingFactsText, readinessText, routingDetailsHref, routingReadiness, savedProfileStatus,
  STOP_WINDOW_NOTICE, validateBuildingRoutingDraft, validateJobProfileDraft,
} from '../src/lib/routingForm';
import { emptyJobRoutingProfile, saveBuildingRouting } from '../src/repository/routingRepository';
import { routingKeys } from '../src/components/routePlanning/routingQueries';
import { BuildingRoutingForm, JobRoutingForm, sameJobFacts, useBuildingRoutingDraft, useJobRoutingDraft, type BuildingFormSection } from '../src/components/routePlanning/routingForms';
import BuildingRoutingSection from '../src/components/buildings/BuildingRoutingSection';
import JobRoutingModal from '../src/components/buildings/JobRoutingModal';
import BuildingEditor from '../src/components/jobs/BuildingEditor';
import AiSuggestionsPanel, { aiKey } from '../src/components/routePlanning/AiSuggestionsPanel';
import RoutingProfileEditor from '../src/components/routePlanning/RoutingProfileEditor';
import OccurrencesTab from '../src/components/routePlanning/OccurrencesTab';
import MonthlyPlanRow from '../src/components/monthlyPlan/MonthlyPlanRow';
import { LocationsSection } from '../src/components/routePlanning/LocationsAndAreas';
import { persistJobRouting } from '../src/components/routePlanning/routingSave';
import type { RoutePlanningRow } from '../src/lib/routePlanningRows';
import type { MonthlyPlanEntry } from '../src/lib/monthlyPlan';

Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });
const auth: any = { status: 'authorized', role: 'manager', session: { user: { email: 'luke@test.invalid' } }, signOut: async () => {}, recheck: () => {} };

const profile = (over: Partial<JobRoutingProfile> = {}): JobRoutingProfile => ({ ...emptyJobRoutingProfile('j1'), ...over });
const routing = (over: Partial<BuildingRouting> = {}): BuildingRouting => ({ ...emptyBuildingRouting('b1'), ...over });
const job = (id: string, over: Partial<JobRow> = {}): JobRow => ({
  id, buildingId: 'b1', buildingName: 'ZZ Flair House', clientName: 'ZZ Client', jobSummary: `Job ${id}`, frequency: 'Monthly', frequencyType: 'monthly',
  pricePerVisit: 120, visits: [], ...over,
}) as unknown as JobRow;
const building: BuildingRow = {
  id: 'b1', clientId: 'c1', clientName: 'ZZ Client', address: '1 Test Street, Brentwood CM15 9LB', name: 'ZZ Flair House', buildingName: 'ZZ Flair House',
  postcode: 'CM15 9LB', invoiceDetails: '', siteInstructions: '', access: { keySafeCode: '9999' } as never, defaultRecipient: null,
};
const caps: Capability[] = [{ id: 'cap1', code: 'ipaf', label: 'IPAF', kind: 'ticket', isActive: true } as Capability];
const settings = { defaultFlex: { monthly: { before: 3, after: 3 } } } as unknown as RoutingSettings;
const areas = [{ id: 'a1', name: 'ZZ Brentwood', colour: '#336699', postcodeDistricts: ['CM15'], sortOrder: 1, isActive: true }] as PlanningArea[];
const zones = [{ id: 'z1', name: 'ZZ Test ULEZ', kind: 'ulez', dailyCharge: 12.5, postcodeDistricts: ['CM15'], isActive: true }] as RoutingZone[];
const technicians = [{ id: 't1', name: 'Anna', isActive: true } as Technician];

function render(node: ReactNode, seed?: (qc: QueryClient) => void, path = '/buildings/b1'): string {
  // retryOnMount false: a query seeded in its error state stays an error in a one-off render.
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, retryOnMount: false } } });
  seed?.(qc);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <AuthContext.Provider value={auth}>
        <MemoryRouter initialEntries={[path]}>{node}</MemoryRouter>
      </AuthContext.Provider>
    </QueryClientProvider>,
  );
}
const seedRouting = (profiles: Map<string, JobRoutingProfile>, br: Map<string, BuildingRouting>) => (qc: QueryClient) => {
  qc.setQueryData(routingKeys.profiles, profiles);
  qc.setQueryData(routingKeys.buildingRouting, br);
  qc.setQueryData(routingKeys.capabilities, caps);
  qc.setQueryData(routingKeys.settings, settings);
  qc.setQueryData(routingKeys.areas, areas);
  qc.setQueryData(routingKeys.zones, zones);
};

// ---- the shared rules ---------------------------------------------------------------------------------------------------

test('VALIDATION (unchanged rules): two-person time, both ends of a window, both coordinates, in range, both opening times, notes length', () => {
  assert.equal(validateJobProfileDraft(profile({ minCrew: 2 })), 'A two-person job needs its two-person time on site.');
  assert.equal(validateJobProfileDraft(profile({ windowFrom: '08:00' })), 'Give both ends of the time window, or neither.');
  assert.equal(validateJobProfileDraft(profile({ minCrew: 2, duration2pMin: 60, windowFrom: '08:00', windowTo: '10:00' })), null);
  assert.equal(validateBuildingRoutingDraft(routing({ lat: 51.6 })), 'Give both latitude and longitude, or neither.');
  assert.equal(validateBuildingRoutingDraft(routing({ lat: 99, lng: 0 })), 'Those coordinates are out of range.');
  assert.equal(validateBuildingRoutingDraft(routing({ accessFrom: '07:00' })), 'Give both site opening times, or neither.');
  assert.match(validateBuildingRoutingDraft(routing({ notes: 'x'.repeat(2001) }))!, /at most 2000 characters/);
  assert.equal(validateBuildingRoutingDraft(routing({ lat: 51.6, lng: 0.3, accessFrom: '07:00', accessTo: '18:00', notes: 'Bay at the back' })), null);
});

test('APPROVAL: status as saved; the notice says saving puts an approved job back to draft', () => {
  assert.equal(savedProfileStatus(null), 'Not saved yet');
  assert.equal(savedProfileStatus(profile({ status: 'draft' })), 'Draft');
  assert.equal(savedProfileStatus(profile({ status: 'approved', approvedBy: 'luke@test.invalid' })), 'Approved by luke@test.invalid');
  assert.match(APPROVAL_RESET_NOTICE, /back to draft.*not use them until they are approved again/);
  assert.match(STOP_WINDOW_NOTICE, /already added to a route plan keep the dates they were added with/);
});

test('READINESS: what is missing is split by WHERE it is entered (building vs job); unapproved is never ready', () => {
  const full = profile({ duration1pMin: 60, minCrew: 1, status: 'approved' });
  assert.deepEqual(routingReadiness(full, { lat: 51.6 }), { building: [], job: [], approval: 'approved', ready: true });
  const r = routingReadiness(profile({ status: 'approved' }), { lat: null });
  assert.deepEqual([r.building, r.job, r.ready], [['location'], ['duration', 'min_crew'], false]);
  assert.equal(readinessText(r), 'Needs Building: location · Job: time on site, minimum crew');
  assert.equal(readinessText(routingReadiness(profile({ duration1pMin: 60, minCrew: 1 }), { lat: 51.6 })), 'Details not approved yet');
  assert.equal(readinessText(routingReadiness(null, null)), 'Needs Building: location · Job: time on site, minimum crew');
  assert.equal(missingFactsText(['duration']), 'Job: time on site');
  assert.equal(readinessText(routingReadiness(full, { lat: 51.6 })), null);
});

test('LINK: Building Details › Site file › Routing & planning, optionally at one job (ids encoded)', () => {
  assert.equal(routingDetailsHref('b1'), '/buildings/b1?tab=site#routing');
  assert.equal(routingDetailsHref('b 1', 'j/2'), '/buildings/b%201?tab=site&job=j%2F2#routing');
});

test('AI OUTCOMES: accepted as suggested, edited before saving, or empty (rejected)', () => {
  const s = (id: string, field: AiSuggestion['field'], value: unknown) => ({ id, jobId: 'j1', field, value } as AiSuggestion);
  const out = aiSuggestionOutcomes([s('a', 'min_crew', 2), s('b', 'duration_1p_min', 60), s('c', 'vehicle_height_limit_m', 2.1)],
    profile({ minCrew: 2, duration1pMin: 75 }), routing({ vehicleHeightLimitM: null }), caps);
  assert.deepEqual(out.map((o) => [o.s.id, o.empty, o.edited]), [['a', false, false], ['b', false, true], ['c', true, true]]);
});

test('SAME BUILDING FACTS: provenance stamps and "07:00" vs "07:00:00" do not count as changes', () => {
  assert.ok(sameBuildingFacts(routing({ accessFrom: '07:00', accessTo: '18:00', fieldSources: { accessFrom: { source: 'manual', at: 'x', by: 'y' } } }), routing({ accessFrom: '07:00:00', accessTo: '18:00:00' })));
  assert.ok(!sameBuildingFacts(routing({ notes: 'a' }), routing({ notes: null })));
});

// ---- the shared forms ---------------------------------------------------------------------------------------------------

function BuildingFormHarness({ initial, sections }: { initial: BuildingRouting; sections?: BuildingFormSection[] }) {
  const d = useBuildingRoutingDraft(initial, 'CM15 9LB', 'luke@test.invalid');
  return <BuildingRoutingForm draft={d} address="1 Test Street, Brentwood CM15 9LB" savedPostcode="CM15 9LB" onError={() => {}} sections={sections} />;
}
function JobFormHarness({ j, initial }: { j: JobRow; initial: JobRoutingProfile }) {
  const d = useJobRoutingDraft(initial, 'luke@test.invalid');
  return <JobRoutingForm draft={d} job={j} technicians={technicians} capabilities={caps} settings={settings} />;
}

test('BUILDING FORM: location (postcode, coordinates, approximate when a postcode centre), site (height, opening hours), routing notes', () => {
  const h = render(<BuildingFormHarness initial={routing({ lat: 51.63, lng: 0.29, geocodeSource: 'postcode', vehicleHeightLimitM: 2.1, accessFrom: '07:00', accessTo: '18:00', notes: 'Loading bay at the back' })} />);
  for (const label of ['Postcode', 'Latitude', 'Longitude', 'Vehicle height limit (m)', 'Site open from', 'Site open to', 'Building routing notes']) assert.match(h, new RegExp(`aria-label="${label.replace(/[()]/g, '\\$&')}"`), label);
  assert.match(h, /value="51\.63"/);
  assert.match(h, /data-testid="routing-approximate"/);
  assert.match(h, /Loading bay at the back/);
  assert.match(h, /never put key codes, keyholders or phone numbers here/);
  const manual = render(<BuildingFormHarness initial={routing({ lat: 51.63, lng: 0.29, geocodeSource: 'manual' })} />);
  assert.doesNotMatch(manual, /routing-approximate/);
  assert.match(manual, /Entered by hand/);
  const only = render(<BuildingFormHarness initial={routing()} sections={['site']} />);
  assert.doesNotMatch(only, /aria-label="Latitude"|aria-label="Building routing notes"/);
  assert.match(only, /aria-label="Site open from"/);
});

test('JOB FORM: time on site, crew, window, flexibility (frequency default + stop-window notice), needs, operative, value only when variably priced, notes', () => {
  const h = render(<JobFormHarness j={job('j1', { pricePerVisit: null })} initial={profile({ duration1pMin: 45, minCrew: 1, requiredCapabilityIds: ['cap1'] })} />);
  for (const label of ['Time on site, one person (minutes)', 'Time on site, two people (minutes)', 'Window from', 'Window to', 'Days earlier', 'Days later', 'Preferred operative', 'Planning value per visit', 'Job planning notes']) {
    assert.match(h, new RegExp(`aria-label="${label.replace(/[()]/g, '\\$&')}"`), label);
  }
  assert.match(h, /value="45"/);
  assert.match(h, /placeholder="3"/, 'the frequency default is shown');
  assert.match(h, /already added to a route plan keep the dates they were added with/);
  assert.match(h, /IPAF/);
  assert.match(h, /combined with the building(&#x27;|')s opening hours/);
  assert.doesNotMatch(render(<JobFormHarness j={job('j1')} initial={profile()} />), /Planning value per visit/, 'a fixed-price job has no planning value field');
});

// ---- Building Details › Routing & planning --------------------------------------------------------------------------------

test('SITE FILE: no separate building card - a read-only summary of the shared facts with Edit building, and one row per live job with its own readiness and status', () => {
  const jobs = [job('j1'), job('j2', { jobSummary: 'Window clean' }), job('j3', { jobSummary: 'Gutter clear' })];
  const profiles = new Map([
    ['j1', profile({ jobId: 'j1', duration1pMin: 60, minCrew: 1, status: 'approved', approvedBy: 'luke@test.invalid' })],
    ['j2', profile({ jobId: 'j2', duration1pMin: 30, minCrew: 1, status: 'draft' })],
  ]);
  const h = render(<BuildingRoutingSection building={building} jobs={jobs} technicians={technicians} focusJobId={null} onEditBuilding={() => {}} />,
    seedRouting(profiles, new Map([['b1', routing({ lat: 51.63, lng: 0.29, geocodeSource: 'postcode', accessFrom: '07:00:00', accessTo: '18:00:00', vehicleHeightLimitM: 2.1, notes: 'Bay at the back' })]])));
  assert.match(h, /id="routing"/);
  assert.doesNotMatch(h, /building-routing-card|This building|aria-label="Latitude"|aria-label="Building routing notes"|Save building details/, 'no building form on the Site file');
  const summary = h.slice(h.indexOf('data-testid="building-routing-summary"'));
  assert.match(summary, /approximate \(postcode centre\)/);
  assert.match(summary, /Site open: 07:00-18:00/);
  assert.match(summary, /Height limit: 2\.1 m/);
  assert.match(summary, /data-testid="routing-edit-building"[^>]*>Edit building</);
  assert.deepEqual([...h.matchAll(/data-testid="job-routing-card" data-job-id="(j\d)"/g)].map((m) => m[1]), ['j1', 'j2', 'j3']);
  assert.deepEqual([...h.matchAll(/data-testid="job-routing-readiness">([^<]*)</g)].map((m) => m[1]), ['Ready for route planning', 'Details not approved yet', 'Needs Job: time on site, minimum crew']);
  assert.deepEqual([...h.matchAll(/data-testid="job-routing-status">([^<]*)</g)].map((m) => m[1]), ['Approved by luke@test.invalid', 'Draft', 'Not saved yet']);
  assert.equal([...h.matchAll(/data-testid="open-job-routing"/g)].length, 3);
  assert.doesNotMatch(h, /job-routing-modal"/, 'no dialog until Routing details is clicked');
  assert.doesNotMatch(h, /9999/, 'building access never appears');
});

test('JOB DIALOG: a linked job (?job=) opens ITS Routing details dialog - job facts only, the building read-only with Edit building, Save draft / approve / Close, and the reset notice when approved', () => {
  const profiles = new Map([['j2', profile({ jobId: 'j2', duration1pMin: 30, minCrew: 1, status: 'approved' })]]);
  const h = render(<BuildingRoutingSection building={building} jobs={[job('j1'), job('j2', { jobSummary: 'Window clean' })]} technicians={technicians} focusJobId="j2" onEditBuilding={() => {}} />,
    seedRouting(profiles, new Map([['b1', routing({ lat: 51.63, lng: 0.29, geocodeSource: 'manual' })]])), '/buildings/b1?tab=site&job=j2#routing');
  const modal = h.slice(h.indexOf('data-testid="job-routing-modal"'));
  assert.match(h, /role="dialog" aria-modal="true" aria-label="Routing details: Window clean" data-testid="job-routing-modal" data-job-id="j2"/);
  for (const label of ['Time on site, one person (minutes)', 'Window from', 'Days earlier', 'Preferred operative', 'Job planning notes']) assert.match(modal, new RegExp(`aria-label="${label.replace(/[()]/g, '\\$&')}"`), label);
  assert.doesNotMatch(modal, /aria-label="(Latitude|Longitude|Vehicle height limit \(m\)|Site open from|Building routing notes|Postcode)"/, 'no building field in the job dialog');
  assert.match(modal, /data-testid="job-modal-building-reference"[\s\S]*Edit building[\s\S]*Location: 51\.6300, 0\.2900 · exact \(entered by hand\)/);
  assert.match(modal, /data-testid="ai-suggestions" data-only="job"/);
  assert.match(modal, /From past visits/);
  assert.match(modal, /data-testid="approval-reset-notice"/);
  assert.match(modal, />Save draft</);
  assert.match(modal, />Save and approve</);
  assert.match(modal, /data-testid="job-modal-close"/);
  assert.doesNotMatch(modal, /job-modal-confirm-discard|job-modal-unsaved/, 'nothing unsaved yet');
});

test('SITE FILE: route planning not set up says so instead of failing; no dialog without a linked job', () => {
  assert.doesNotMatch(render(<BuildingRoutingSection building={building} jobs={[job('j1')]} technicians={technicians} focusJobId={null} onEditBuilding={() => {}} />, seedRouting(new Map(), new Map())), /job-routing-modal"/);
  const notSetUp = render(<BuildingRoutingSection building={building} jobs={[job('j1')]} technicians={technicians} focusJobId={null} onEditBuilding={() => {}} />, (qc) => {
    const q = qc.getQueryCache().build(qc, { queryKey: routingKeys.profiles, queryFn: async () => { throw new Error('relation "job_routing_profiles" does not exist'); } });
    q.setState({ ...q.state, status: 'error', fetchStatus: 'idle', error: new Error('relation "job_routing_profiles" does not exist') });
  });
  assert.match(notSetUp, /Route planning is not set up in this database yet/);
});

test('EDIT BUILDING: the existing fields plus the shared route planning facts (one Postcode field), site instructions told apart from routing notes, never access details', () => {
  const h = render(<BuildingEditor building={building} onDone={() => {}} />, (qc) => {
    seedRouting(new Map(), new Map([['b1', routing({ lat: 51.63, lng: 0.29, geocodeSource: 'postcode', vehicleHeightLimitM: 2.1, accessFrom: '07:00', accessTo: '18:00', notes: 'Bay at the back' })]]))(qc);
    qc.setQueryData(['jobRows'], [job('j1')]);
  });
  for (const field of ['Building name (optional)', 'Postcode (optional)', 'Address', 'Invoice details (optional)', 'Site instructions (optional)']) assert.ok(h.includes(field), field);
  for (const label of ['Latitude', 'Longitude', 'Vehicle height limit (m)', 'Site open from', 'Site open to', 'Building routing notes']) assert.match(h, new RegExp(`aria-label="${label.replace(/[()]/g, '\\$&')}"`), label);
  assert.doesNotMatch(h, /aria-label="Postcode"/, 'one postcode field only (the existing one)');
  assert.match(h, /Look up from postcode/);
  assert.match(h, /data-testid="routing-approximate"/);
  assert.match(h, /value="51\.63"/);
  assert.match(h, /Bay at the back/);
  assert.match(h, /Route planning · shared by every job here/);
  assert.match(h, /Planning-only notes go in Routing notes below/);
  assert.match(h, /Planning area: <\/span><span class="font-semibold text-ink">ZZ Brentwood/);
  assert.match(h, /never changes any job(&#x27;|')s approval/);
  assert.doesNotMatch(h, /9999|Key safe code|Keyholder phone/, 'no building access details');
  assert.doesNotMatch(h, /aria-label="Time on site|aria-label="Minimum crew|aria-label="Preferred operative/, 'no job facts in Edit building');
});

test('EDIT BUILDING: without route planning in the database, the building fields still work and say why the routing part is missing', () => {
  const h = render(<BuildingEditor building={building} onDone={() => {}} />, (qc) => {
    seedRouting(new Map(), new Map())(qc);
    const q = qc.getQueryCache().build(qc, { queryKey: routingKeys.buildingRouting, queryFn: async () => { throw new Error('relation "building_routing" does not exist'); } });
    q.setState({ ...q.state, data: undefined, status: 'error', fetchStatus: 'idle', error: new Error('relation "building_routing" does not exist') });
  });
  assert.match(h, /data-testid="building-editor-routing-unavailable"/);
  assert.ok(h.includes('Site instructions (optional)'));
  assert.doesNotMatch(h, /<button[^>]*disabled=""[^>]*>Save</, 'Save is available');
});

test('AI SPLIT: a job dialog shows only job facts (and says building facts are reviewed in Edit building); Edit building shows only building facts, without the ask button', () => {
  const sug = (id: string, field: string, value: unknown) => ({ id, run_id: 'r', job_id: 'j1', field, value, status: 'explicit', confidence: 'high', evidence: [{ source: 'schedules.notes', quote: 'x' }], reason: null, review_state: 'pending', accepted_value: null, reviewed_by: null, reviewed_at: null, created_at: '' });
  const pending = [sug('a', 'min_crew', 2), sug('b', 'site_access_hours', { from: '07:00', to: '18:00' })].map((x) => ({
    id: x.id, runId: 'r', jobId: 'j1', field: x.field, value: x.value, status: 'explicit', confidence: 'high', evidence: x.evidence, reason: null, reviewState: 'pending', acceptedValue: null, reviewedBy: null, reviewedAt: null, createdAt: '',
  }));
  const seed = (qc: QueryClient) => qc.setQueryData(aiKey('j1'), { pending, runs: [] });
  const jobOnly = render(<AiSuggestionsPanel jobId="j1" capabilities={[]} actor="m" usedIds={new Set()} onUse={() => {}} only="job" />, seed);
  assert.match(jobOnly, /data-field="min_crew"/);
  assert.doesNotMatch(jobOnly, /data-field="site_access_hours"/);
  assert.match(jobOnly, /1 suggestion for the building \(height limit or opening hours\) is reviewed in Edit building/);
  const bOnly = render(<AiSuggestionsPanel jobId="j1" capabilities={[]} actor="m" usedIds={new Set()} onUse={() => {}} only="building" canAsk={false} hideWhenEmpty title="For the building" />, seed);
  assert.match(bOnly, /data-field="site_access_hours"/);
  assert.doesNotMatch(bOnly, /data-field="min_crew"|Suggest from the job|Ask again/);
  assert.equal(render(<AiSuggestionsPanel jobId="j1" capabilities={[]} actor="m" usedIds={new Set()} onUse={() => {}} only="building" canAsk={false} hideWhenEmpty />, (qc) => qc.setQueryData(aiKey('j1'), { pending: [pending[0]], runs: [] })), '', 'nothing to show: nothing rendered');
});

test('UNSAVED GUARD (rules): a change marks the job form dirty; provenance, status and equipment order do not', () => {
  const a = profile({ duration1pMin: 60, requiredCapabilityIds: ['x', 'y'] });
  assert.ok(sameJobFacts(a, { ...a, status: 'approved', fieldSources: { duration1pMin: { source: 'manual', at: '', by: '' } }, requiredCapabilityIds: ['y', 'x'] }));
  assert.ok(!sameJobFacts(a, { ...a, duration1pMin: 61 }));
  assert.ok(!sameJobFacts(a, { ...a, notes: 'new' }));
  const modal = readFileSync('src/components/buildings/JobRoutingModal.tsx', 'utf8');
  assert.match(modal, /if \(jd\.dirty \|\| jd\.used\.size > 0\) setConfirmLeave\(\(\) => then\);/, 'unsaved changes are never dropped without asking');
  assert.match(modal, /if \(e\.key === 'Escape'\) leave\(onClose\);/);
  assert.match(modal, /onMouseDown=\{\(e\) => \{\s+if \(e\.target === e\.currentTarget\) e\.preventDefault\(\);/, 'a backdrop click never closes it');
  assert.doesNotMatch(modal.slice(0, modal.indexOf('role="dialog"')), /onClick=/);
  assert.match(modal, /if \(save\.isPending\) return;/, 'never closed mid-save');
  // Usable on small screens: never wider than the screen, at most 92% of its height, the form scrolls between a fixed header and footer.
  assert.match(modal, /className="fixed inset-0 z-50 flex items-center justify-center bg-ink\/30 p-2 sm:p-4"/);
  assert.match(modal, /className="flex max-h-\[92vh\] w-\[min\(760px,100%\)\] flex-col border border-neutral-300 bg-white"/);
  assert.match(modal, /className="min-h-0 flex-1 overflow-y-auto px-4 py-3 text-\[12\.5px\]"/);
  assert.match(modal, /className="flex flex-none flex-wrap items-center gap-2 border-t border-divider px-4 py-3"/, 'actions wrap on a narrow screen');
  void JobRoutingModal;
});

// ---- Route Planning and Monthly plan ------------------------------------------------------------------------------------

test('DRAWER (Monthly plan › Route planning): building facts READ-ONLY (location + accuracy, hours, height, routing notes) with a link to the building; job facts editable; approval unchanged', () => {
  const h = render(<RoutingProfileEditor job={job('j1')} building={building} technicians={technicians} onClose={() => {}} />,
    seedRouting(new Map([['j1', profile({ duration1pMin: 60, minCrew: 1, status: 'approved' })]]),
      new Map([['b1', routing({ lat: 51.6321, lng: 0.290187, geocodeSource: 'postcode', accessFrom: '07:00:00', accessTo: '18:00:00', vehicleHeightLimitM: 2.1, notes: 'Bay at the back' })]])));
  assert.match(h, /data-testid="routing-profile-editor"/);
  for (const label of ['Postcode', 'Latitude', 'Longitude', 'Vehicle height limit (m)', 'Site open from', 'Site open to', 'Building routing notes']) {
    assert.doesNotMatch(h, new RegExp(`aria-label="${label.replace(/[()]/g, '\\$&')}"`), `${label} is not editable in the drawer`);
  }
  assert.doesNotMatch(h, /Look up from postcode/);
  const ref = h.slice(h.indexOf('data-testid="drawer-building-reference"'));
  assert.match(ref, /read-only/);
  assert.match(ref, /Location: <span class="text-due-fg">51\.6321, 0\.2902 · approximate \(postcode centre\)/);
  assert.match(ref, /Site open: 07:00-18:00/);
  assert.match(ref, /Height limit: 2\.1 m/);
  assert.match(ref, /Routing notes: Bay at the back/);
  assert.match(ref, /href="\/buildings\/b1\?tab=site#routing"[^>]*>Edit in Building Details ›/);
  assert.match(h, /href="\/buildings\/b1\?tab=site&amp;job=j1#routing"[^>]*>Open building ›/);
  for (const label of ['Time on site, one person (minutes)', 'Window from', 'Days earlier', 'Preferred operative', 'Job planning notes']) assert.match(h, new RegExp(`aria-label="${label.replace(/[()]/g, '\\$&')}"`), label);
  assert.match(h, /data-testid="ai-suggestions" data-only="job"/, 'building AI suggestions are reviewed in Edit building');
  assert.match(h, /data-testid="drawer-readiness">Ready for route planning/);
  assert.match(h, /Save draft/);
  assert.match(h, /Save and approve/);
  assert.match(h, /data-testid="approval-reset-notice"/);
});

test('DRAWER: a building with no routing record says the location is missing (read-only) - it cannot be filled in from the drawer', () => {
  const h = render(<RoutingProfileEditor job={job('j1')} building={building} technicians={technicians} onClose={() => {}} />, seedRouting(new Map(), new Map()));
  assert.match(h, /Location: <span class="text-missed-fg">missing - needed for route planning/);
  assert.match(h, /data-testid="drawer-readiness">Needs Building: location · Job: time on site, minimum crew/);
  assert.doesNotMatch(h, /aria-label="Latitude"/);
});

test('OCCURRENCES: missing facts say whether they belong to the building or the job; Open building links to that job', () => {
  const row = {
    job: job('j9', { buildingId: 'b7' }), occurrences: [], unmatchedVisitIds: [], problem: null, neededCount: 1, profile: null, buildingRouting: null,
    postcode: null, postcodeFromAddress: false, missing: ['location', 'duration'], readiness: 'missing_data',
  } as unknown as RoutePlanningRow;
  const h = render(<OccurrencesTab rows={[row]} loading={false} monthLabel="May 2027" onEdit={() => {}} />);
  assert.match(h, /Missing - Building: location · Job: time on site/);
  assert.match(h, /href="\/buildings\/b7\?tab=site&amp;job=j9#routing"/);
});

test('SETUP › BUILDING LOCATIONS: read-only list - coordinates with approximate/exact, the reason when not located, and an Edit building link per building; no look-up, no save', () => {
  const b = (id: string, name: string, postcode: string | null, address: string): BuildingRow => ({ ...building, id, name, buildingName: name, postcode, address });
  const rows = [b('b1', 'ZZ Exact House', 'CM15 9LB', '1 Test Street'), b('b2', 'ZZ Approx Court', 'CM14 4AA', '2 Test Street'), b('b3', 'ZZ Lookup Lodge', 'CM13 1AA', '3 Test Street'), b('b4', 'ZZ Nowhere', null, 'No postcode here')];
  const h = render(<LocationsSection />, (qc) => {
    qc.setQueryData(['buildingRows'], rows);
    qc.setQueryData(routingKeys.buildingRouting, new Map([
      ['b1', routing({ buildingId: 'b1', lat: 51.63, lng: 0.29, geocodeSource: 'manual' })],
      ['b2', routing({ buildingId: 'b2', lat: 51.6123, lng: 0.3001, geocodeSource: 'postcode' })],
    ]));
  }, '/plan');
  assert.match(h, /data-testid="locations-counts">2 located \(1 approximate\) · 1 can be looked up by postcode · 1 cannot be located yet/);
  assert.match(h, /data-testid="locations-read-only">Read-only\. A building&#x27;s location is set in Building Details › Edit building/);
  const located = h.slice(h.indexOf('data-testid="locations-located"'));
  assert.match(located, /ZZ Exact House<\/td><td[^>]*>51\.6300, 0\.2900 · exact \(entered by hand\)/);
  assert.match(located, /ZZ Approx Court<\/td><td class="[^"]*text-due-fg[^"]*">51\.6123, 0\.3001 · approximate \(postcode centre\)/);
  const unlocated = h.slice(h.indexOf('data-testid="locations-unlocated"'), h.indexOf('data-testid="locations-located"'));
  assert.match(unlocated, /ZZ Lookup Lodge<\/td><td[^>]*>Not located yet - postcode CM13 1AA can be looked up/);
  assert.match(unlocated, /ZZ Nowhere<\/td><td[^>]*>No postcode on the building or in its address/);
  for (const id of ['b1', 'b2', 'b3', 'b4']) assert.match(h, new RegExp(`data-building-id="${id}" href="/buildings/${id}\\?tab=site&amp;edit=building#routing">Edit building ›`), id);
  assert.doesNotMatch(h, /<input|<button|Look up \d|Save \d/, 'nothing to edit, look up or save here');
  const code = readFileSync('src/components/routePlanning/LocationsAndAreas.tsx', 'utf8');
  assert.doesNotMatch(code, /saveBuildingRouting|setBuildingPostcode|lookupPostcodes|building_routing/, 'no coordinate-saving path in Setup');
  assert.equal(editBuildingHref('b 1'), '/buildings/b%201?tab=site&edit=building#routing');
});

test('ONE BUILDING SAVE PATH IN THE APP: only Edit building writes building_routing; nothing else writes a building postcode for routing', () => {
  const { readdirSync, statSync } = require('node:fs') as typeof import('node:fs');
  const files = (d: string): string[] => readdirSync(d).flatMap((f) => { const x = `${d}/${f}`; return statSync(x).isDirectory() ? files(x) : [x]; });
  const callers = files('src').filter((f) => /\.tsx?$/.test(f) && f !== 'src/repository/routingRepository.ts' && /saveBuildingRouting\(/.test(readFileSync(f, 'utf8')));
  assert.deepEqual(callers, ['src/components/jobs/BuildingEditor.tsx']);
  assert.ok(files('src').every((f) => !/setBuildingPostcode/.test(readFileSync(f, 'utf8'))), 'the routing-only postcode writer is gone');
});

test('MONTHLY PLAN: a row still to book can carry a routing hint that links to the building; without one nothing changes', () => {
  const entry = { job: job('j1'), kind: 'due_no_date', suggestedDate: null, visitsInMonth: [], needsSchedule: false, carriedFrom: null } as unknown as MonthlyPlanEntry;
  const withHint = render(<MonthlyPlanRow entry={entry} technicians={[]} onOpenJob={() => {}} onSetSchedule={() => {}} routingHint={{ text: 'Needs Building: location', href: '/buildings/b1?tab=site&job=j1#routing' }} />);
  assert.match(withHint, /data-testid="routing-hint"[^>]*>Route planning: Needs Building: location/);
  assert.match(withHint, /href="\/buildings\/b1\?tab=site&amp;job=j1#routing"/);
  assert.doesNotMatch(render(<MonthlyPlanRow entry={entry} technicians={[]} onOpenJob={() => {}} onSetSchedule={() => {}} />), /routing-hint/);
  const page = readFileSync('src/pages/MonthlyPlanPage.tsx', 'utf8');
  assert.match(page, /entry\.kind !== 'due_no_date' && entry\.kind !== 'carried_over'/, 'only rows still to book get a hint');
  assert.match(page, /if \(!routingProfiles\.isSuccess \|\| !buildingRouting\.isSuccess\) return null/, 'no hint (and no error) when routing cannot be loaded');
});

// ---- the saves ----------------------------------------------------------------------------------------------------------

async function captureRequests(fn: () => Promise<void>): Promise<{ method: string; path: string; search: string; body: any }[]> {
  const seen: { method: string; path: string; search: string; body: any }[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const u = new URL(typeof input === 'string' ? input : input.url);
    seen.push({ method: (init?.method ?? 'GET').toUpperCase(), path: u.pathname, search: u.search, body: init?.body ? JSON.parse(String(init.body)) : null });
    return new Response('[]', { status: 201, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try { await fn(); } finally { globalThis.fetch = real; }
  return seen;
}

test('SAVE (job): always a draft; approved only on "Save and approve"; equipment added/removed by difference; no building or access write', async () => {
  const draft = await captureRequests(() => persistJobRouting(profile({ duration1pMin: 60, minCrew: 1, requiredCapabilityIds: ['cap1'] }), [], false, 'luke@test.invalid'));
  const upsert = draft.find((r) => r.path === '/rest/v1/job_routing_profiles' && r.method === 'POST')!;
  assert.equal(upsert.body.status, 'draft');
  assert.equal(upsert.body.approved_at, null);
  assert.ok(draft.some((r) => r.path === '/rest/v1/job_required_capabilities' && r.method === 'POST'));
  assert.ok(!draft.some((r) => r.method === 'PATCH'), 'not approved');
  assert.ok(!draft.some((r) => /building/.test(r.path)), 'a job save never touches the building');
  const approve = await captureRequests(() => persistJobRouting(profile({ duration1pMin: 60, minCrew: 1 }), [], true, 'luke@test.invalid'));
  const patch = approve.find((r) => r.method === 'PATCH' && r.path === '/rest/v1/job_routing_profiles')!;
  assert.equal(patch.body.status, 'approved');
  assert.equal(patch.body.approved_by, 'luke@test.invalid');
});

test('SAVE (building, Edit building only): one building_routing upsert (incl. notes); never job profiles or building access', async () => {
  const same = await captureRequests(() => saveBuildingRouting(routing({ lat: 51.63, lng: 0.29, notes: ' Bay at the back ' })));
  assert.deepEqual(same.map((r) => `${r.method} ${r.path}`), ['POST /rest/v1/building_routing']);
  assert.equal(same[0].body.notes, 'Bay at the back');
  assert.equal(same[0].body.geocode_source, 'manual');
  assert.ok(!same.some((r) => /job_routing_profiles|building_access/.test(r.path)));
});

// ---- checked in the code itself -----------------------------------------------------------------------------------------

test('SINGLE SOURCE: building facts are edited only in Edit building; the drawer and the job dialog show them read-only and edit only the job, with the same form and save', () => {
  const forms = readFileSync('src/components/routePlanning/routingForms.tsx', 'utf8');
  const drawer = readFileSync('src/components/routePlanning/RoutingProfileEditor.tsx', 'utf8');
  const section = readFileSync('src/components/buildings/BuildingRoutingSection.tsx', 'utf8');
  const modal = readFileSync('src/components/buildings/JobRoutingModal.tsx', 'utf8');
  const editor = readFileSync('src/components/jobs/BuildingEditor.tsx', 'utf8');
  for (const label of ['Latitude', 'Vehicle height limit (m)', 'Site open from', 'Window from', 'Preferred operative']) {
    assert.ok(forms.includes(`aria-label="${label}"`), label);
    for (const other of [drawer, section, modal, editor]) assert.ok(!other.includes(`aria-label="${label}"`), `${label} is not duplicated`);
  }
  // The building form is rendered by Edit building and nowhere else in the app.
  const { readdirSync, statSync } = require('node:fs') as typeof import('node:fs');
  const files = (d: string): string[] => readdirSync(d).flatMap((f) => { const x = `${d}/${f}`; return statSync(x).isDirectory() ? files(x) : [x]; });
  const users = files('src').filter((f) => /\.tsx$/.test(f) && readFileSync(f, 'utf8').includes('<BuildingRoutingForm'));
  assert.deepEqual(users, ['src/components/jobs/BuildingEditor.tsx']);
  assert.match(editor, /<BuildingRoutingForm draft=\{bd\}[^>]*showPostcode=\{false\}/);
  assert.match(editor, /saveBuildingRouting\(bd\.b\)/);
  assert.doesNotMatch(editor, /persistJobRouting|saveJobRoutingProfile|approveJobRoutingProfile/, 'Edit building never touches a job');
  for (const [name, code] of [['drawer', drawer], ['job dialog', modal]] as const) {
    assert.match(code, /<BuildingRoutingReference/, `${name}: building facts read-only`);
    assert.match(code, /<JobRoutingForm/, `${name}: the shared job form`);
    assert.match(code, /persistJobRouting\(/, `${name}: the shared job save`);
    assert.doesNotMatch(code, /saveBuildingRouting|setBuildingPostcode|useBuildingRoutingDraft/, `${name}: never writes the building`);
  }
  assert.doesNotMatch(section, /<BuildingRoutingForm|<JobRoutingForm|saveBuildingRouting|persistJobRouting/, 'the Site file section itself edits nothing');
  assert.doesNotMatch(readFileSync('src/components/routePlanning/routingSave.ts', 'utf8'), /saveBuildingRouting\(|setBuildingPostcode|import[^;]*saveBuildingRouting/, 'no second building save path');
  assert.match(readFileSync('src/pages/BuildingFilePage.tsx', 'utf8'), /<BuildingRoutingSection building=\{building\} jobs=\{buildingJobs\}[^>]*onEditBuilding=\{openBuildingEditor\}/);
});

test('NO DUPLICATION, OPTIMISER UNCHANGED: route planning still reads the same building_routing / job_routing_profiles rows; the optimiser reads the same columns as before (not the notes)', () => {
  const fn = readFileSync('supabase/functions/optimoroute/index.ts', 'utf8');
  assert.match(fn, /from\('building_routing'\)\.select\('building_id, lat, lng, vehicle_height_limit_m, access_from, access_to'\)/);
  assert.doesNotMatch(fn, /building_access|building_routing[^\n]*notes/);
  const google = readFileSync('supabase/functions/_shared/googleRouteMapping.ts', 'utf8');
  assert.doesNotMatch(google, /\.notes\b|building_access/);
  const repo = readFileSync('src/repository/routingRepository.ts', 'utf8');
  assert.match(repo, /from\('building_routing'\)\.upsert\(/, 'one building_routing row per building (upsert on building_id)');
  assert.match(repo, /onConflict: 'building_id'/);
  assert.match(repo, /onConflict: 'job_id'/);
});
