// The route planning screens (src/components/routePlanning/*) rendered to static markup, in the style of the other
// *Ui tests. Saving is checked in the browser against DEV once the routing migration is applied there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';

import OccurrencesTab from '../src/components/routePlanning/OccurrencesTab';
import { MemoryRouter } from 'react-router-dom';
import CrewsTab, { workingDays } from '../src/components/routePlanning/CrewsTab';
import SetupTab from '../src/components/routePlanning/SetupTab';
import { routingKeys } from '../src/components/routePlanning/routingQueries';
import type { RoutePlanningRow } from '../src/lib/routePlanningRows';
import type { JobRow, Technician } from '../src/domain/types';
import type { Capability, CrewDay, RoutingSettings, Van } from '../src/domain/routing';

const technicians: Technician[] = [
  { id: 't1', name: 'Anna', isActive: true } as Technician,
  { id: 't2', name: 'Ben', isActive: true } as Technician,
  { id: 't3', name: 'Gone', isActive: false } as Technician,
];

function withCache(seed: (qc: QueryClient) => void, node: ReactNode): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  seed(qc);
  return renderToStaticMarkup(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);
}

const job = { id: 'j1', buildingName: 'Flair House', clientName: 'ABC Property', jobSummary: 'Communal cleaning', frequency: 'Monthly' } as JobRow;
const row = (over: Partial<RoutePlanningRow> = {}): RoutePlanningRow => ({
  job, occurrences: [], unmatchedVisitIds: [], problem: null, neededCount: 0, profile: null, buildingRouting: null,
  postcode: null, postcodeFromAddress: false, missing: [], readiness: 'nothing_to_plan', ...over,
});

test('workingDays: Monday to Saturday only, inclusive of both ends', () => {
  // 2026-12-05 is a Saturday, 2026-12-06 a Sunday.
  assert.deepEqual(workingDays('2026-12-05', '2026-12-08'), ['2026-12-05', '2026-12-07', '2026-12-08']);
});

test('Occurrences: an occurrence still to plan, what it is missing, and the address postcode marked as unsaved', () => {
  const html = renderToStaticMarkup(
    <MemoryRouter>
    <OccurrencesTab
      monthLabel="January 2027"
      loading={false}
      onEdit={() => {}}
      rows={[
        row({
          occurrences: [{ jobId: 'j1', occurrenceKey: '2027-01-14', nominalDate: '2027-01-14', window: { from: '2027-01-11', to: '2027-01-17' }, status: 'needed', visitId: null }],
          neededCount: 1, missing: ['coordinates', 'duration'], readiness: 'missing_data', postcode: 'SW1A 1AA', postcodeFromAddress: true,
        } as Partial<RoutePlanningRow>),
      ]}
    />
    </MemoryRouter>,
  );
  assert.match(html, /Flair House/);
  assert.match(html, /SW1A 1AA/);
  assert.match(html, /from address - not saved/);
  assert.match(html, /Missing data/);
  assert.match(html, /14 Jan/);
  assert.match(html, /Routing details/);
});

test('Occurrences: an empty month says so', () => {
  const html = renderToStaticMarkup(<MemoryRouter><OccurrencesTab monthLabel="January 2027" loading={false} onEdit={() => {}} rows={[]} /></MemoryRouter>);
  assert.match(html, /Nothing is due in January 2027/);
});

test('Crews: without vans it points to Setup; with a van, a lead and second picker per working day, active people only', () => {
  const range = { from: '2027-01-04', to: '2027-01-05' };
  const noVans = withCache((qc) => {
    qc.setQueryData(routingKeys.vans, []);
    qc.setQueryData(routingKeys.crewDays(range.from, range.to), []);
  }, <CrewsTab range={range} technicians={technicians} />);
  assert.match(noVans, /Add your vans in Planning settings first/);

  const van = { id: 'v1', name: 'Van 1', isActive: true, capabilityIds: [] } as unknown as Van;
  const crew: CrewDay = { id: 'c1', workDate: '2027-01-04', vanId: 'v1', leadTechnicianId: 't1', secondTechnicianId: null, startsAt: null, endsAt: null, notes: null };
  const html = withCache((qc) => {
    qc.setQueryData(routingKeys.vans, [van]);
    qc.setQueryData(routingKeys.crewDays(range.from, range.to), [crew]);
  }, <CrewsTab range={range} technicians={technicians} />);
  assert.match(html, /aria-label="Lead, Van 1, 2027-01-04"/);
  assert.match(html, /aria-label="Second, Van 1, 2027-01-05"[^>]*disabled=""|disabled=""[^>]*aria-label="Second, Van 1, 2027-01-05"/, 'no second seat until a lead is chosen');
  assert.match(html, /Copy to rest of week/);
  assert.doesNotMatch(html, />Gone</, 'deactivated technicians are not offered');
});

test('Setup: rules, equipment and tickets, vans, ticket matrix and zones all render from the cache', () => {
  const settings: RoutingSettings = {
    yardAddress: 'Yard', yardLat: null, yardLng: null, firstArrival: '07:00', returnBy: '16:00', minRevenueSolo: 400,
    minRevenuePair: 600, dailyBufferMinutes: 30, maxUtilisationPercent: 90, defaultFlex: { monthly: { before: 3, after: 3 } },
  };
  const caps: Capability[] = [
    { id: 'k1', code: 'water_fed_pole', label: 'Water-fed pole', kind: 'equipment', isActive: true },
    { id: 'k2', code: 'ipaf', label: 'IPAF', kind: 'ticket', isActive: true },
  ] as Capability[];
  const html = withCache((qc) => {
    qc.setQueryData(routingKeys.settings, settings);
    qc.setQueryData(routingKeys.capabilities, caps);
    qc.setQueryData(routingKeys.vans, []);
    qc.setQueryData(routingKeys.technicianCapabilities, [{ id: 'h1', technicianId: 't1', capabilityId: 'k2', expiresOn: null }]);
    qc.setQueryData(routingKeys.zones, []);
  }, <SetupTab technicians={technicians} />);
  assert.match(html, /data-testid="routing-rules"/);
  assert.match(html, /value="07:00"/);
  assert.match(html, /Water-fed pole/);
  assert.match(html, /No vans yet/);
  assert.match(html, /aria-label="Anna holds IPAF"[^>]*checked=""|checked=""[^>]*aria-label="Anna holds IPAF"/);
  assert.match(html, /aria-label="Ben holds IPAF"/);
  assert.doesNotMatch(html, /Gone holds IPAF/);
  assert.match(html, /No zones yet/);
});

test('routing queries are never written to the offline cache (Maps do not survive it - found on DEV after a reload)', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync('src/components/routePlanning/routingQueries.ts', 'utf8');
  const hooks = src.match(/useQuery\(\{[^}]*\}\)/g) ?? [];
  assert.ok(hooks.length >= 8);
  for (const h of hooks) assert.match(h, /meta: NO_PERSIST/, h);
  assert.match(src, /const NO_PERSIST = \{ persist: false \} as const;/);
  const editor = readFileSync('src/components/routePlanning/RoutingProfileEditor.tsx', 'utf8');
  assert.match(editor, /listJobHistory\(job\.id\), meta: \{ persist: false \}/);
});

test('AI panel: job-text suggestions and past-report observations are listed apart; the Read line says what was read', async () => {
  const { default: AiSuggestionsPanel, aiKey } = await import('../src/components/routePlanning/AiSuggestionsPanel');
  const sug = (id: string, field: string, value: unknown, source: string, quote: string) => ({
    id, runId: 'r', jobId: 'j', field, value, status: 'explicit', confidence: 'high', evidence: [{ source, quote }], reason: null,
    reviewState: 'pending', acceptedValue: null, reviewedBy: null, reviewedAt: null, createdAt: '',
  });
  const html = withCache((qc) => {
    qc.setQueryData(aiKey('j'), {
      pending: [
        sug('a', 'min_crew', 2, 'schedules.notes', 'Needs two operatives'),
        sug('b', 'duration_2p_min', 90, 'reports.work_carried_out#1', 'took 90 minutes for two of us'),
      ],
      runs: [{ id: 'r', status: 'succeeded', model: 'm', errorCode: null, error: null, attempts: 1, suggestionCount: 2, createdAt: '', createdBy: null, inputFields: ['jobs.job_summary', 'schedules.notes', 'reports.work_carried_out'] }],
    });
  }, <AiSuggestionsPanel jobId="j" capabilities={[]} actor="m" usedIds={new Set()} onUse={() => {}} />);
  assert.match(html, /data-testid="ai-read"[^>]*>Read: Job description, Schedule notes, Report: work carried out\./);
  const stated = html.slice(html.indexOf('ai-group-stated'), html.indexOf('ai-group-observed'));
  const observed = html.slice(html.indexOf('ai-group-observed'));
  assert.match(stated, /Minimum crew/);
  assert.doesNotMatch(stated, /Time on site, two people/);
  assert.match(observed, /Seen in past reports[\s\S]*an observation, not a requirement[\s\S]*Time on site, two people[\s\S]*seen in past reports/);
});

test('History panel: figures with sample size, dates and exclusions; crew as a past pattern; equipment with frequency, latest date and evidence', async () => {
  const { default: HistoryPanel } = await import('../src/components/routePlanning/HistoryPanel');
  const profile = { jobId: 'j', duration1pMin: null, duration2pMin: null, minCrew: null, windowFrom: null, windowTo: null, flexDaysBefore: null, flexDaysAfter: null, preferredTechnicianId: null, preferenceStrength: null, planningValue: null, fieldSources: {}, notes: null, status: 'draft' as const, approvedAt: null, approvedBy: null, requiredCapabilityIds: [] };
  const history = {
    durations: {
      jobId: 'j',
      onePerson: { medianMinutes: 45, sampleSize: 7, minMinutes: 40, maxMinutes: 55, firstDate: '2026-03-01', lastDate: '2026-11-12' },
      twoPerson: { medianMinutes: 30, sampleSize: 2, minMinutes: 28, maxMinutes: 33, firstDate: '2026-06-01', lastDate: '2026-06-01' },
      excluded: [{ visitId: 'x', reason: 'office_report' as const }, { visitId: 'y', reason: 'office_report' as const }, { visitId: 'z', reason: 'outlier' as const }],
      crew: { onePerson: 7, twoPeople: 2, threeOrMore: 0, total: 9, noTechnician: 2, firstDate: '2026-03-01', lastDate: '2026-11-12' },
    },
    reports: [{ visitId: 'v', visitDate: '2026-11-12', texts: ['Used the ladder at the back.'] }],
  };
  const html = renderToStaticMarkup(
    <HistoryPanel history={history} loading={false} capabilities={[{ id: 'c', code: 'ladder', label: 'Ladder', kind: 'equipment', isActive: true }]} profile={profile}
      onUseDuration={() => {}} onUseCrew={() => {}} onUseCapability={() => {}} />,
  );
  const text = html.replace(/<[^>]+>/g, '');
  assert.match(text, /One person: 45 min typical \(range 40-55 min · 7 visits · 01\/03\/2026-12\/11\/2026\)/);
  assert.match(text, /Two people: 30 min typical .*2 visits · 01\/06\/2026\) - only 2, check before using/);
  assert.match(text, /Left out: 2 written by the office, 1 unusually short or long\./);
  assert.match(text, /1 person on 7 visits, 2 people on 2 visits \(9 approved visits · 01\/03\/2026-12\/11\/2026 · 2 without a technician not counted\)/);
  assert.match(text, /not how many the job needs/);
  assert.match(text, /Ladder - mentioned in 1 of 1 approved report, latest 12\/11\/2026/);
  assert.match(text, /12\/11\/2026: “Used the ladder at the back\.”/);
});
