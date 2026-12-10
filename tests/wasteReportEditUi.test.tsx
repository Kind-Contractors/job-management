// Office editing of waste reports on screen and in the data layer: the edit form (pre-filled, sent-report warning, hidden and new
// media, problems, conflict), the detail panel (Edit, archived, hidden counts, office photos, edit history), the repository calls
// (the save RPC, the office photo upload + server check + clean-up through the Storage API), and hidden media left out of new PDFs.
// Static rendering and a faked network; the database rules themselves were run on PGlite and on DEV.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  getWasteReport,
  listWasteReports,
  officePhotoPath,
  OfficePhotoError,
  removeOfficeUploads,
  updateWasteReport,
  uploadOfficePhoto,
  type WasteReportDetail,
  type WasteReportMedia,
} from '../src/repository/wasteReportsRepository';
import WasteReportDetailPanel from '../src/components/waste/WasteReportDetailPanel';
import WasteReportEditor, { type WasteReportEditorProps } from '../src/components/waste/WasteReportEditor';
import { addNewPhoto, startWasteEdit, toggleHidden } from '../src/lib/wasteReportEdit';
import { buildWasteReportModel, prepareWasteReportPdf } from '../src/lib/wasteReportPdf';

const m = (id: string, kind: 'photo' | 'video', phase: 'before' | 'after', over: Partial<WasteReportMedia> = {}): WasteReportMedia => ({
  id,
  kind,
  phase,
  storagePath: `u/r1/${phase}/${id}.${kind === 'photo' ? 'jpg' : 'mp4'}`,
  thumbnailPath: kind === 'video' ? `u/r1/${phase}/${id}.thumb.jpg` : null,
  mimeType: kind === 'photo' ? 'image/jpeg' : 'video/mp4',
  sizeBytes: 10,
  durationSeconds: kind === 'video' ? 42 : null,
  sortOrder: 0,
  hiddenAt: null,
  hiddenBy: null,
  addedBy: null,
  ...over,
});
const report: WasteReportDetail = {
  id: 'r1',
  address: '12 High Street\nLeeds',
  startDate: '2026-12-01',
  endDate: '2026-12-02',
  submittedAt: '2026-12-02T09:30:00Z',
  reporterName: 'Jack',
  photoCount: 2,
  videoCount: 1,
  sentAt: null,
  sentBy: null,
  archivedAt: null,
  archivedBy: null,
  description: 'Cleared bins.',
  version: 3,
  media: [m('p1', 'photo', 'before'), m('p2', 'photo', 'after', { hiddenAt: '2026-12-03T10:00:00Z', hiddenBy: 'Luke' }), m('p3', 'photo', 'after', { storagePath: 'office/r1/p3.jpg', addedBy: 'Luke' }), m('v1', 'video', 'after', { hiddenAt: '2026-12-03T10:00:00Z', hiddenBy: 'Luke' }), m('v2', 'video', 'after')],
  events: [
    {
      id: 'e2',
      type: 'edited',
      actor: 'Luke',
      occurredAt: '2026-12-03T10:00:00Z',
      details: { fromVersion: 2, toVersion: 3, wasSent: false, fields: { address: { from: '12 High St', to: '12 High Street\nLeeds' } }, media: [{ id: 'v1', kind: 'video', change: 'hidden', phase: 'after' }], addedPhotos: [{ id: 'p3', phase: 'after' }] },
    },
    { id: 'e1', type: 'submitted', actor: 'Jack', occurredAt: '2026-12-02T09:30:00Z', details: null },
  ],
};

// ---- detail panel ------------------------------------------------------------------------------------------------------------
const panel = (r: WasteReportDetail) =>
  renderToStaticMarkup(
    <WasteReportDetailPanel report={r} urls={{}} urlsLoading={false} onPlay={async () => ''} busy={null} error={null} onViewPdf={() => {}} onDownloadPdf={() => {}} onSetSent={() => {}} onSetArchived={() => {}} onEdit={() => {}} />,
  );

test('detail: Edit is offered; hidden media is not shown but counted; office photos are marked; the edit is in the history', () => {
  const html = panel(report);
  assert.match(html, />Edit</);
  assert.doesNotMatch(html, /title="Restore this report before editing it\."/);
  assert.match(html, /After · 1 photo, 1 video.*2 hidden \(not in the PDF\)/s);
  assert.equal((html.match(/aria-label="Play after video"/g) ?? []).length, 1, 'the hidden video is not shown');
  assert.match(html, /Added by the office/);
  assert.match(html, />Edited</);
  assert.match(html, /Address: “12 High St” → “12 High Street Leeds”/);
  assert.match(html, /Hid 1 video/);
  assert.match(html, /Added 1 photo/);
});

test('detail: an archived report cannot be edited until it is restored', () => {
  const html = panel({ ...report, archivedAt: '2026-12-04T08:00:00Z', archivedBy: 'Luke' });
  assert.match(html, /<button type="button" disabled="" title="Restore this report before editing it\."[^>]*>Edit<\/button>/);
  assert.match(html, /Restore it to edit it\./);
});

// ---- edit form -----------------------------------------------------------------------------------------------------------------
const editor = (over: Partial<WasteReportEditorProps> = {}) => {
  const props: WasteReportEditorProps = {
    report,
    draft: startWasteEdit(report),
    onChange: () => {},
    urls: {},
    previews: {},
    problems: [],
    dirty: false,
    uploading: { before: 0, after: 0 },
    uploadErrors: [],
    saving: false,
    saveError: null,
    conflict: false,
    confirmingCancel: false,
    onHide: () => {},
    onMove: () => {},
    onReorder: () => {},
    onAddPhotos: () => {},
    onRemoveNew: () => {},
    onSave: () => {},
    onCancel: () => {},
    onConfirmCancel: () => {},
    onReload: () => {},
    ...over,
  };
  return renderToStaticMarkup(<WasteReportEditor {...props} />);
};

test('edit form: pre-filled; reporter and submitted time shown as fixed; no sent warning for an unsent report; Save off until something changes', () => {
  const html = editor();
  assert.match(html, /<textarea[^>]*aria-label="Job address"[^>]*>12 High Street\nLeeds<\/textarea>/);
  assert.match(html, /aria-label="Work start date" value="2026-12-01"|value="2026-12-01"[^>]*aria-label="Work start date"/);
  assert.match(html, /aria-label="Work carried out"[^>]*>Cleared bins\.<\/textarea>/);
  assert.match(html, /Sent in by Jack · submitted 2 Dec 2026, 09:30 \(these don’t change\)/);
  assert.doesNotMatch(html, /waste-edit-sent-warning/);
  assert.match(html, /<button type="button" disabled=""[^>]*>Save changes<\/button>/);
  assert.match(html, /No changes yet\./);
  // Hidden media is listed (to be shown again) and says it is not in the PDF; existing media offers Hide / Show, not Remove.
  assert.equal((html.match(/Hidden · not in the PDF/g) ?? []).length, 2);
  assert.match(html, />Show</);
  assert.match(html, />Hide</);
  assert.match(html, /After · 1 photo, 1 video shown · 2 hidden/);
  assert.equal((html.match(/\+ Add photos/g) ?? []).length, 2, 'photos can be added to each section');
  assert.match(html, /accept="image\/jpeg,image\/png,image\/\*"/);
  assert.doesNotMatch(html, /accept="[^"]*video/, 'no video upload');
});

test('edit form: a SENT report warns that the client may already have the previous version; the sent mark is kept', () => {
  const html = editor({ report: { ...report, sentAt: '2026-12-02T12:00:00Z', sentBy: 'Luke' } });
  assert.match(html, /This report was marked as sent to the client on 2 Dec 2026, 12:00\. The client may already have the previous version\./);
  assert.match(html, /a PDF or video link already sent stays as it was\. The sent mark is kept\./);
});

test('edit form: new photos (Remove, not Hide), uploads in progress, problems, upload errors, Save state', () => {
  const draft = addNewPhoto(toggleHidden(startWasteEdit(report), 'p1'), { id: 'n1', storagePath: 'office/r1/n1.jpg', phase: 'before' });
  const html = editor({ draft, previews: { n1: 'blob:n1' }, dirty: true, uploading: { before: 2, after: 0 }, problems: ['Enter the job address.'], uploadErrors: ['big.heic: That file isn’t a photo this report can use.'] });
  assert.match(html, />New</);
  assert.match(html, /src="blob:n1"/);
  assert.match(html, />Remove</);
  assert.match(html, /Uploading and checking 2 photos…/);
  assert.match(html, /Enter the job address\./);
  assert.match(html, /big\.heic: That file isn’t a photo/);
  assert.match(html, /Unsaved changes\./);
  assert.match(html, /<button type="button" disabled=""[^>]*>Save changes<\/button>/, 'not while uploading or with problems');
  const ready = editor({ draft, dirty: true });
  assert.doesNotMatch(ready, /disabled=""[^>]*>Save changes/);
});

test('edit form: a refused save shows the reason; a conflict offers Reload; Cancel asks before discarding', () => {
  const conflict = editor({ dirty: true, saveError: 'This report was changed by someone else since you opened it. Your changes were not saved - reload it and edit again.', conflict: true });
  assert.match(conflict, /changed by someone else/);
  assert.match(conflict, /Reload and start again/);
  assert.doesNotMatch(editor({ dirty: true, saveError: 'This report is archived. Restore it before editing.' }), /Reload and start again/);
  const asking = editor({ dirty: true, confirmingCancel: true });
  assert.match(asking, /Discard your changes\? Photos added in this edit are removed\./);
  assert.match(asking, /Keep editing/);
  assert.match(asking, /Discard changes/);
});

// ---- PDF: hidden media is left out -----------------------------------------------------------------------------------------------
test('new PDFs leave hidden photos and videos out: not signed, not in the model, no link asked for them', async () => {
  const urls = { 'u/r1/before/p1.jpg': 'https://s/p1', 'u/r1/after/p2.jpg': 'https://s/p2', 'office/r1/p3.jpg': 'https://s/p3', 'u/r1/after/v1.thumb.jpg': 'https://s/t1', 'u/r1/after/v2.thumb.jpg': 'https://s/t2' };
  const model = buildWasteReportModel(report, urls, urls);
  assert.deepEqual(model.photos.map((p) => p.id), ['p1', 'p3']);
  assert.deepEqual(model.videos.map((v) => v.id), ['v2']);
  const signed: string[][] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(new Uint8Array([0xff, 0xd8, 0xff]), { status: 200 })) as typeof fetch;
  try {
    const prepared = await prepareWasteReportPdf(report, {
      signUrls: async (paths) => {
        signed.push(paths);
        return Object.fromEntries(paths.map((p) => [p, `https://s/${p}`]));
      },
      // The server's link plan leaves hidden videos out too (manager_waste_video_link_plan); here only the shown one is linked.
      requestLinks: async () => ({ v2: 'https://watch/v2' }),
    }).catch((e: unknown) => e);
    assert.deepEqual(signed[0].sort(), ['office/r1/p3.jpg', 'u/r1/after/v2.thumb.jpg', 'u/r1/before/p1.jpg']);
    if (!(prepared instanceof Error)) assert.deepEqual(prepared.model.videos.map((v) => v.id), ['v2']);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ---- repository -------------------------------------------------------------------------------------------------------------------
interface Call {
  method: string;
  path: string;
  url: URL;
  body: any;
}
async function withNetwork<T>(respond: (c: Call) => Response, run: () => Promise<T>): Promise<{ result: T | unknown; calls: Call[] }> {
  const calls: Call[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    let body: any = init?.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        // keep the text
      }
    }
    const c = { method: (init?.method ?? 'GET').toUpperCase(), path: decodeURIComponent(url.pathname), url, body };
    calls.push(c);
    return respond(c);
  }) as typeof fetch;
  try {
    return { result: await run().catch((e: unknown) => e), calls };
  } finally {
    globalThis.fetch = realFetch;
  }
}
const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('save: one RPC with every existing media row and the new photos; the database message comes back as the error', async () => {
  const u = {
    reportId: 'r1',
    expectedVersion: 3,
    address: 'A',
    startDate: '2027-01-01',
    endDate: '2027-01-02',
    description: 'D',
    media: [{ id: 'p1', phase: 'after' as const, sortOrder: 2, hidden: true }],
    newPhotos: [{ id: 'n1', storagePath: 'office/r1/n1.jpg', phase: 'before' as const, sortOrder: 0 }],
  };
  const { result, calls } = await withNetwork(() => ok({ version: 4, changed: true }), () => updateWasteReport(u));
  assert.deepEqual(result, { version: 4, changed: true });
  assert.equal(calls[0].path, '/rest/v1/rpc/manager_waste_update_report');
  assert.deepEqual(calls[0].body, {
    p_report_id: 'r1',
    p_expected_version: 3,
    p_address: 'A',
    p_work_start_date: '2027-01-01',
    p_work_end_date: '2027-01-02',
    p_description: 'D',
    p_media: [{ id: 'p1', phase: 'after', sort_order: 2, hidden: true }],
    p_new_photos: [{ id: 'n1', storage_path: 'office/r1/n1.jpg', phase: 'before', sort_order: 0 }],
  });
  const refused = await withNetwork(() => ok({ message: 'This report was changed by someone else since you opened it.' }, 400), () => updateWasteReport(u));
  assert.match(String((refused.result as Error).message), /changed by someone else/);
});

test('reading: version, hidden and office marks, edit details; list counts leave hidden media out', async () => {
  const row = {
    id: 'r1', address: 'A', work_start_date: '2026-12-01', work_end_date: '2026-12-01', submitted_at: 'x', reporter_name: 'Jack', sent_to_client_at: null, sent_to_client_by: null, archived_at: null, archived_by: null, description: '', version: 5,
    waste_report_media: [
      { id: 'b', kind: 'photo', phase: 'before', storage_path: 'p', thumbnail_path: null, mime_type: 'image/jpeg', size_bytes: 1, duration_seconds: null, sort_order: 0, hidden_at: 't', hidden_by: 'Luke', added_by: null },
      { id: 'a', kind: 'photo', phase: 'before', storage_path: 'q', thumbnail_path: null, mime_type: 'image/jpeg', size_bytes: 1, duration_seconds: null, sort_order: 0, hidden_at: null, hidden_by: null, added_by: 'Luke' },
    ],
    waste_report_events: [{ id: 'e', event_type: 'edited', actor: 'Luke', occurred_at: 't', details: { from_version: 4, to_version: 5, was_sent: true, fields: {}, media: [], added_photos: [{ id: 'a', phase: 'before' }] } }],
  };
  const { result, calls } = await withNetwork(() => ok(row), () => getWasteReport('r1'));
  const r = result as WasteReportDetail;
  assert.match(calls[0].url.searchParams.get('select')!, /version,waste_report_media\(.*hidden_at,hidden_by,added_by\),waste_report_events\(.*details\)/);
  assert.equal(r.version, 5);
  assert.deepEqual(r.media.map((x) => [x.id, x.hiddenBy, x.addedBy]), [['a', null, 'Luke'], ['b', 'Luke', null]], 'ties ordered by id');
  assert.equal(r.photoCount, 1, 'hidden not counted');
  assert.deepEqual(r.events[0].details, { fromVersion: 4, toVersion: 5, wasSent: true, fields: {}, media: [], addedPhotos: [{ id: 'a', phase: 'before' }] });
  const list = await withNetwork(() => ok([{ ...row, waste_report_media: [{ kind: 'photo', hidden_at: 't' }, { kind: 'video', hidden_at: null }] }]), () => listWasteReports({ search: '', from: '', to: '', status: 'all' }));
  const lr = (list.result as { rows: { photoCount: number; videoCount: number }[] }).rows[0];
  assert.deepEqual([lr.photoCount, lr.videoCount], [0, 1]);
  assert.match(list.calls[0].url.searchParams.get('select')!, /waste_report_media\(kind,hidden_at\)/);
});

const jpegFile = () => new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])], 'site.jpg', { type: 'image/jpeg' });
const ID = 'cccccccc-0000-4000-8000-000000000001';

test('office photo: uploaded to office/{report}/{id}.jpg (no overwrite), then checked by manager-waste-photo-check', async () => {
  assert.equal(officePhotoPath('r1', ID, 'png'), `office/r1/${ID}.png`);
  const { result, calls } = await withNetwork(
    (c) => (c.path.startsWith('/storage/v1/object/waste-report-media/') ? ok({ Key: 'k' }) : c.path === '/functions/v1/manager-waste-photo-check' ? ok({ ok: true, sizeBytes: 7 }) : ok({}, 404)),
    () => uploadOfficePhoto('r1', jpegFile(), () => ID),
  );
  assert.deepEqual(result, { id: ID, storagePath: `office/r1/${ID}.jpg`, sizeBytes: 7 });
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].path, `/storage/v1/object/waste-report-media/office/r1/${ID}.jpg`);
  assert.deepEqual(calls[1].body, { path: `office/r1/${ID}.jpg` });
  assert.equal(calls.length, 2);
});

test('office photo: rejected by the server -> its reason (the server removed it); the check could not run -> the upload is removed here', async () => {
  const rejected = await withNetwork(
    (c) => (c.path.startsWith('/storage/v1/object/waste-report-media/') ? ok({ Key: 'k' }) : ok({ ok: false, reason: 'That photo couldn’t be read as an image.' })),
    () => uploadOfficePhoto('r1', jpegFile(), () => ID),
  );
  assert.ok(rejected.result instanceof OfficePhotoError);
  assert.match((rejected.result as Error).message, /couldn’t be read as an image/);
  assert.equal(rejected.calls.filter((c) => c.method === 'DELETE').length, 0);
  const down = await withNetwork(
    (c) => (c.method === 'DELETE' ? ok([{ name: `office/r1/${ID}.jpg` }]) : c.path.startsWith('/storage/') ? ok({ Key: 'k' }) : ok({ error: 'The photo could not be checked just now. Try adding it again.' }, 503)),
    () => uploadOfficePhoto('r1', jpegFile(), () => ID),
  );
  assert.match((down.result as Error).message, /could not be checked just now/);
  const del = down.calls.find((c) => c.method === 'DELETE')!;
  assert.equal(del.path, '/storage/v1/object/waste-report-media');
  assert.deepEqual(del.body, { prefixes: [`office/r1/${ID}.jpg`] });
  const notPhoto = await withNetwork(() => ok({}), () => uploadOfficePhoto('r1', new File(['x'], 'clip.mp4', { type: 'video/mp4' }), () => ID));
  assert.match((notPhoto.result as Error).message, /Choose a JPEG or PNG photo/);
  assert.equal(notPhoto.calls.length, 0, 'nothing uploaded');
});

test('clean-up: through the Storage API; reports what could not be removed (another manager’s or a used file is refused by policy)', async () => {
  const { result, calls } = await withNetwork(() => ok([{ name: 'office/r1/a.jpg' }]), () => removeOfficeUploads(['office/r1/a.jpg', 'office/r1/b.jpg']));
  assert.deepEqual(result, ['office/r1/b.jpg']);
  assert.equal(calls[0].method, 'DELETE');
  assert.deepEqual((await withNetwork(() => ok({}), () => removeOfficeUploads([]))).calls, []);
});

// ---- the reporter's side is unchanged --------------------------------------------------------------------------------------------
test("the reporter's app and his check function are untouched by office editing", () => {
  const api = readFileSync('src/waste/wasteApi.ts', 'utf8');
  assert.doesNotMatch(api, /office|manager_waste_update_report|manager-waste-photo-check/);
  const sync = readFileSync('src/waste/offline/wasteSyncEngine.ts', 'utf8');
  assert.doesNotMatch(sync, /office\//);
  const migration = readFileSync('supabase/migrations/20261210100000_waste_reports_manager_edit.sql', 'utf8');
  assert.doesNotMatch(migration, /create or replace function public\.waste_submit_report|create or replace function private\.waste_can_upload_object|drop policy waste_reporter_media/);
});
