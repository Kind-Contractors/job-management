// "Other Photos" - the fourth PHOTO section (value 'other'), for photos outside the before/during/after sequence (drone shots, an issue
// the client should see...). Covers the parts not already checked in reportPhotosUi / reportPhotosData / jobActions:
//   1. the one shared list of photo sections, and videos keeping their own three;
//   2. the client report: Other Photos last, in their own "Other Photos" section, tagged "Other", "Other 2", "Other 3"..., never in the Before/After
//      hero, and an excluded Other photo never reaching the preview or the PDF;
//   3. the real generated PDF and the Ready for client preview;
//   4. the technician side: storage path and what is sent to the submit / resubmit functions.
// Mocked, not live - the database side (the enum value and the submit functions accepting 'other') is checked against DEV separately.
import 'fake-indexeddb/auto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

import { PHOTO_PHASES, PHOTO_SECTION_LABEL, PHOTO_TAG_LABEL, isPhotoPhase } from '../src/lib/photoPhases';
import { VIDEO_PHASES, VIDEO_PHASE_LABEL, isVideoPhase } from '../src/lib/reportVideoRules';
import { PHOTO_PHASE_ORDER, orderedPhotoEntries, photoTag, planPhotoLayout } from '../src/lib/clientReportPhotoLayout';
import { buildClientReportModel } from '../src/lib/clientReportModel';
import { generateClientReportPdf, type PreparedReportPhoto } from '../src/lib/clientReportPdf';
import { NO_VIDEOS } from '../src/lib/clientVideoLinks';
import { MEDIA_PHASES } from '../src/lib/officeReportMedia';
import ReadyForClientPage from '../src/pages/ReadyForClientPage';
import { AuthContext } from '../src/auth/AuthProvider';
import { newVisitPhotoStoragePath, resubmitReport, submitReport } from '../src/technician/api';
import type { ReportPhoto } from '../src/repository/reportsRepository';
import type { JobRow, JobVisitSummary, ReportDetail } from '../src/domain/types';

Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });

// Every RPC call the technician API makes goes to this fake Supabase endpoint, so the payload can be checked.
const rpcCalls: { fn: string; body: any }[] = [];
globalThis.fetch = (async (input: any, init?: any) => {
  const url = new URL(typeof input === 'string' ? input : input.url);
  const body = init?.body && typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
  const m = /^\/rest\/v1\/rpc\/(\w+)$/.exec(url.pathname);
  if (m) {
    rpcCalls.push({ fn: m[1], body });
    return new Response(JSON.stringify(m[1] === 'technician_submit_report' ? 'rep-new' : null), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return new Response(JSON.stringify({ message: `unexpected ${url.pathname}` }), { status: 404, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

const photo = (id: string, phase: ReportPhoto['phase'], over: Partial<ReportPhoto> = {}): ReportPhoto => ({
  id, phase, storagePath: `va/${phase}/${id}.jpg`, uploadStatus: 'uploaded', includeInClientReport: true, ...over,
});

// ===== 1. The section lists ==================================================================================================================
test('PHOTO SECTIONS: Before, During, After, Other Photos - in that order, with "Other" as the short name; videos keep their three', () => {
  assert.deepEqual(PHOTO_PHASES, ['before', 'during', 'after', 'other']);
  assert.deepEqual(PHOTO_SECTION_LABEL, { before: 'Before', during: 'During', after: 'After', other: 'Other Photos' });
  assert.deepEqual(PHOTO_TAG_LABEL, { before: 'Before', during: 'During', after: 'After', other: 'Other' });
  assert.deepEqual(PHOTO_PHASE_ORDER, PHOTO_PHASES, 'the client report uses the same list');
  assert.deepEqual(MEDIA_PHASES, PHOTO_PHASES, 'Complete & report shows the same photo sections');
  assert.deepEqual(VIDEO_PHASES, ['before', 'during', 'after'], 'videos are never in Other Photos');
  assert.deepEqual(VIDEO_PHASE_LABEL, { before: 'Before', during: 'During', after: 'After' });
  assert.ok(isPhotoPhase('other') && !isVideoPhase('other'));
  assert.ok(!isPhotoPhase('drone') && !isPhotoPhase(undefined));
});

// ===== 2. The client-report layout ===========================================================================================================
test('LAYOUT: Other Photos come last, numbered on their own ("Other", "Other 2"), and never in the Before/After hero', () => {
  const photos = [photo('o1', 'other'), photo('a1', 'after'), photo('b1', 'before'), photo('o2', 'other'), photo('d1', 'during'), photo('b2', 'before')];
  assert.deepEqual(orderedPhotoEntries(photos).map((e) => e.photo.id), ['b1', 'b2', 'd1', 'a1', 'o1', 'o2']);
  const plan = planPhotoLayout(photos);
  assert.deepEqual([plan.hero?.before.photo.id, plan.hero?.after.photo.id], ['b1', 'a1'], 'the hero is unchanged: first Before + first After');
  assert.deepEqual(plan.rest.map((e) => e.photo.id), ['b2', 'd1'], 'the grid keeps Before / During / After only');
  assert.deepEqual(plan.other.map((e) => e.photo.id), ['o1', 'o2']);
  assert.deepEqual(plan.other.map(photoTag), ['Other', 'Other 2'], 'the first Other photo is "Other", never "Other 1"');
  assert.deepEqual(plan.rest.map(photoTag), ['Before 2', 'During'], 'the other sections keep their own rule');
});

test('TAGS: one Other photo is "Other"; several are "Other", "Other 2", "Other 3"...; Before / During / After are unchanged', () => {
  assert.deepEqual(planPhotoLayout([photo('o', 'other')]).other.map(photoTag), ['Other']);
  assert.deepEqual(planPhotoLayout([photo('o1', 'other'), photo('o2', 'other')]).other.map(photoTag), ['Other', 'Other 2']);
  assert.deepEqual(planPhotoLayout(['o1', 'o2', 'o3', 'o4'].map((id) => photo(id, 'other'))).other.map(photoTag), ['Other', 'Other 2', 'Other 3', 'Other 4']);
  // Unchanged rule for the other sections: alone "Before"; several "Before 1", "Before 2"...
  assert.deepEqual(orderedPhotoEntries([photo('b', 'before')]).map(photoTag), ['Before']);
  assert.deepEqual(orderedPhotoEntries([photo('b1', 'before'), photo('b2', 'before')]).map(photoTag), ['Before 1', 'Before 2']);
  assert.deepEqual(orderedPhotoEntries([photo('d1', 'during'), photo('d2', 'during'), photo('a', 'after')]).map(photoTag), ['During 1', 'During 2', 'After']);
});

test('LAYOUT: a report with ONLY Other Photos has no hero and an empty grid - just the Other Photos section', () => {
  const plan = planPhotoLayout([photo('o1', 'other'), photo('o2', 'other')]);
  assert.equal(plan.hero, null);
  assert.deepEqual(plan.rest, []);
  assert.deepEqual(plan.other.map((e) => e.photo.id), ['o1', 'o2']);
});

test('LAYOUT: reports without Other Photos are laid out exactly as before', () => {
  const plan = planPhotoLayout([photo('b1', 'before'), photo('d1', 'during'), photo('a1', 'after'), photo('a2', 'after')]);
  assert.deepEqual([plan.hero?.before.photo.id, plan.hero?.after.photo.id], ['b1', 'a1']);
  assert.deepEqual(plan.rest.map((e) => e.photo.id), ['d1', 'a2']);
  assert.deepEqual(plan.other, []);
  const noHero = planPhotoLayout([photo('d1', 'during'), photo('a1', 'after')]);
  assert.equal(noHero.hero, null);
  assert.deepEqual(noHero.rest.map((e) => e.photo.id), ['d1', 'a1']);
});

// ===== 2b. Include for client ===============================================================================================================
const job = { clientName: 'Acme Ltd', buildingName: 'Oak Court', jobSummary: 'Window Cleaning' } as unknown as JobRow;
const visitSummary = { scheduledDate: '2026-12-01' } as unknown as JobVisitSummary;
function detail(over: Partial<ReportDetail> = {}): ReportDetail {
  return { workCarriedOut: 'Cleaned all windows.', technicianNotes: null, issues: null, specMet: true, includePhotos: true, includeNotes: true, includeIssues: true, includePrice: false, includeVideos: true, ...over } as unknown as ReportDetail;
}
const URLS = { b1: 'https://x/b1.jpg', a1: 'https://x/a1.jpg', o1: 'https://x/o1.jpg', o2: 'https://x/o2.jpg' };

test('INCLUDE FOR CLIENT works the same for Other Photos: an unticked one never reaches the client model; the report switch hides them all', () => {
  const photos = [photo('b1', 'before'), photo('o1', 'other'), photo('o2', 'other', { includeInClientReport: false }), photo('a1', 'after')];
  const model = buildClientReportModel(job, visitSummary, detail(), photos, URLS);
  assert.deepEqual(model.photos.map((p) => [p.id, p.phase]), [['b1', 'before'], ['o1', 'other'], ['a1', 'after']]);
  assert.ok(!model.photos.some((p) => p.id === 'o2'), 'the excluded Other photo is not in the model, so not in the preview or the PDF');
  assert.deepEqual(planPhotoLayout(model.photos).other.map((e) => e.photo.id), ['o1']);
  assert.deepEqual(buildClientReportModel(job, visitSummary, detail({ includePhotos: false }), photos, URLS).photos, []);
});

// ===== 3. The real PDF =======================================================================================================================
// A real (1x1) JPEG, so jsPDF can embed it.
const JPEG = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';
const prepared = (list: ReportPhoto[]): PreparedReportPhoto[] => list.map((p) => ({ id: p.id, phase: p.phase, image: { dataUrl: JPEG, width: 1, height: 1 } }));

async function pdfText(photos: ReportPhoto[]) {
  const model = buildClientReportModel(job, visitSummary, detail(), photos, Object.fromEntries(photos.map((p) => [p.id, `https://x/${p.id}.jpg`])));
  const blob = await generateClientReportPdf(model, { photos: prepared(model.photos as ReportPhoto[]), skippedCount: 0 }, NO_VIDEOS);
  return Buffer.from(await blob.arrayBuffer()).toString('latin1');
}
const count = (text: string, s: string) => text.split(s).length - 1;

test('PDF: an "Other Photos" section AFTER the photo grid, tagged Other / Other 2 / Other 3, with no right-hand note; the hero is unchanged', async () => {
  const pdf = await pdfText([photo('b1', 'before'), photo('a1', 'after'), photo('d1', 'during'), photo('o1', 'other'), photo('o2', 'other'), photo('o3', 'other')]);
  assert.ok(pdf.startsWith('%PDF-'));
  for (const s of ['Before and after', 'More photos', 'Other Photos', '(Other)', '(Other 2)', '(Other 3)', '(During)']) assert.ok(pdf.includes(s), `PDF has ${s}`);
  assert.ok(!pdf.includes('(Other 1)'), 'never "Other 1"');
  assert.ok(pdf.indexOf('Before and after') < pdf.indexOf('More photos') && pdf.indexOf('More photos') < pdf.indexOf('Other Photos'), 'Other Photos come last');
  assert.equal(count(pdf, 'Photos taken on site'), 2, 'the note is on the hero and the grid only - not on Other Photos');
  assert.equal(count(pdf, '/Subtype /Image'), 6, 'each included photo is embedded once');
});

test('PDF: a report with ONLY Other Photos is just the Other Photos section (no hero, no Site photographs grid)', async () => {
  const pdf = await pdfText([photo('o1', 'other')]);
  assert.ok(pdf.includes('Other Photos'));
  assert.ok(pdf.includes('(Other)'));
  for (const s of ['Before and after', 'Site photographs', 'More photos', 'Photos taken on site']) assert.ok(!pdf.includes(s), `no ${s}`);
});

test('PDF: an Other photo that is not included is not in the PDF at all', async () => {
  const pdf = await pdfText([photo('b1', 'before'), photo('o1', 'other', { includeInClientReport: false })]);
  assert.ok(!pdf.includes('Other Photos') && !pdf.includes('(Other)'));
  assert.equal(count(pdf, '/Subtype /Image'), 1, 'only the included photo is embedded');
});

test('PDF: without Other Photos nothing changes - no Other Photos heading', async () => {
  const pdf = await pdfText([photo('b1', 'before'), photo('a1', 'after'), photo('d1', 'during')]);
  assert.ok(!pdf.includes('Other Photos'));
  assert.equal(count(pdf, 'Photos taken on site'), 2);
});

// ===== 3b. Ready for client (inclusion grid + client preview) ================================================================================
const auth: any = { status: 'authorized', role: 'manager', session: { user: { email: 'luke@kindcontractors.co.uk' } }, signOut: async () => {}, recheck: () => {} };
function clientPage(photos: ReportPhoto[]) {
  const v = {
    id: 'va', scheduledDate: '2026-12-01', status: 'completed', technicianId: 'mo', technicianName: 'Mo', additionalTechnicians: [], reportHasContributions: false, primaryContribution: 'submitted',
    priceCharged: 100, completedAt: '2026-12-01T10:00:00Z', reportId: 'rep-va', reportReviewStatus: 'approved', sentToClientAt: null, sentToAccountsAt: null,
    reportCompletedAt: null, reportCompletedBy: null, invoiceId: null, invoiceStatus: null,
  };
  const j = {
    id: 'ja', buildingId: 'b-ja', buildingName: 'Alpha Court', clientId: 'c1', clientName: 'Acme Ltd', jobSummary: 'Alpha Court cleaning', division: 'General', visits: [v],
    clientContacts: [{ id: 'ct1', name: 'Sam Client', email: 'sam@acme.test', phoneNumber: null, isPrimary: true, isAccountsContact: false }],
  };
  const r = {
    id: 'rep-va', visitId: 'va', submittedBy: 'Mo', submittedAt: '2026-12-01T11:00:00Z', onSiteStart: null, onSiteEnd: null, workCarriedOut: 'Cleaned the windows', technicianNotes: null, issues: null,
    specMet: true, reviewStatus: 'approved', reviewedBy: 'luke', reviewedAt: '2026-12-01T12:00:00Z', returnReason: null, includePhotos: true, includeNotes: true, includeIssues: true, includePrice: false,
    includeVideos: true, sentToClientAt: null, sentToClientBy: null, sentToAccountsAt: null, sentToAccountsBy: null, completedAt: null, completedBy: null,
  };
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  qc.setQueryData(['jobRows'], [j]);
  qc.setQueryData(['report', 'rep-va'], r);
  qc.setQueryData(['reportPhotos', 'rep-va'], photos);
  qc.setQueryData(['reportPhotoUrls', 'rep-va', photos.map((p) => p.id).join(',')], Object.fromEntries(photos.map((p) => [p.id, `https://x/${p.id}.jpg`])));
  qc.setQueryData(['clientSend', 'rep-va'], null);
  qc.setQueryData(['reportVideos', 'va'], []);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <AuthContext.Provider value={auth}>
        <MemoryRouter>
          <ReadyForClientPage initialView="awaiting" initialSelectedVisitId="va" />
        </MemoryRouter>
      </AuthContext.Provider>
    </QueryClientProvider>,
  );
}

test('READY FOR CLIENT: the inclusion grid has an Other Photos column with the same tick; the preview shows the Other Photos section last', () => {
  const html = clientPage([photo('b1', 'before'), photo('a1', 'after'), photo('o1', 'other'), photo('o2', 'other', { includeInClientReport: false })]);
  const grid = html.slice(html.indexOf('Photos — select which to include'));
  assert.ok(grid.includes('Other Photos'), 'Other Photos column in the inclusion grid');
  assert.match(grid, /<img src="https:\/\/x\/o2\.jpg"[^>]*opacity-40/, 'an excluded Other photo is shown dimmed there, still tickable');
  const preview = html.slice(html.indexOf('Client-facing preview'));
  const other = preview.indexOf('data-testid="client-preview-other-photos"');
  assert.ok(other > preview.indexOf('Before and after'), 'after the Before/After hero');
  const section = preview.slice(other, preview.indexOf('</div></div></div>', other));
  assert.match(section, /Other Photos/);
  assert.match(section, /src="https:\/\/x\/o1\.jpg"/);
  assert.doesNotMatch(section, /o2\.jpg/, 'the unticked Other photo is not in the client preview');
  assert.match(section, /bg-grey[^>]*>Other</, 'tagged "Other" in the light grey tag');
  assert.doesNotMatch(section, /Photos taken on site/, 'no right-hand note');
});

// ===== 4. The technician side ================================================================================================================
test('TECHNICIAN: an Other photo is stored under {visit}/other/{uuid} and sent to the submit and resubmit functions as phase "other"', async () => {
  const path = newVisitPhotoStoragePath('visit-1', 'other', 'IMG_1.jpg');
  assert.match(path, /^visit-1\/other\/[0-9a-f-]{36}\.jpg$/);
  rpcCalls.length = 0;
  await submitReport({
    visitId: 'visit-1', workCarriedOut: 'x', technicianNotes: null, issues: null, onSiteStart: '2026-12-01T09:00:00Z', onSiteEnd: '2026-12-01T10:00:00Z', specMet: true,
    photos: [{ storagePath: path, phase: 'other' }],
  } as any);
  await resubmitReport({ reportId: 'rep-1', workCarriedOut: 'x', technicianNotes: null, issues: null, specMet: true, additionalPhotos: [{ storagePath: path, phase: 'other' }] } as any);
  assert.deepEqual(rpcCalls.map((c) => c.fn), ['technician_submit_report', 'technician_resubmit_report']);
  assert.deepEqual(rpcCalls[0].body.p_photos, [{ storage_path: path, phase: 'other' }], 'a report with only Other Photos is sent as it is (the one-photo minimum is the database\'s rule)');
  assert.deepEqual(rpcCalls[1].body.p_additional_photos, [{ storage_path: path, phase: 'other' }]);
});
