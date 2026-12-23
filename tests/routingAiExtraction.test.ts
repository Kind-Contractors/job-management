// Routing Planner phase 3: what is sent to Gemini and how its answer is checked (supabase/functions/_shared/routingAiExtraction.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildGeminiRequest, buildSources, checkValue, isPinnedModel, scrub, validateExtraction, FIELDS, type ExtractionRecord,
} from '../supabase/functions/_shared/routingAiExtraction';

const record = (over: Partial<ExtractionRecord> = {}): ExtractionRecord => ({
  job_summary: 'Window cleaning, needs two operatives and the water-fed pole',
  job_type: 'window_cleaning',
  frequency_type: 'monthly',
  job_notes: 'Internal: client is slow to pay',
  schedule_notes: 'Must be on site between 08:00 and 10:00',
  extra_requirements: 'Car park height barrier 2.1m. Site open 07:00 to 18:00.',
  reports: [{ work_carried_out: 'All windows done, took about 90 minutes for two of us', technician_notes: null }],
  ...over,
});
const caps = [{ code: 'water_fed_pole', label: 'Water-fed pole', kind: 'equipment' as const }, { code: 'ipaf', label: 'IPAF', kind: 'ticket' as const }];

test('allowlist: job notes are left out unless allowed; empty fields are not sent; reports are numbered', () => {
  const s = buildSources(record(), { includeJobNotes: false });
  assert.deepEqual(s.map((x) => x.source), ['jobs.job_summary', 'jobs.job_type', 'jobs.frequency_type', 'schedules.notes', 'buildings.extra_requirements', 'reports.work_carried_out#1']);
  assert.ok(buildSources(record(), { includeJobNotes: true }).some((x) => x.source === 'jobs.job_notes'));
});

test('scrub: e-mails, phone numbers and door/key codes typed into free text never leave', () => {
  const t = scrub('Call 07700 900123 or +44 20 7946 0958, email jo@client.co.uk. Key safe code 4821, gate code: 1234#, door 9988X');
  assert.doesNotMatch(t, /07700|7946|jo@client|4821|1234|9988/);
  assert.match(t, /\[removed\]/);
  assert.equal(scrub('Height barrier 2.1m, takes 90 minutes'), 'Height barrier 2.1m, takes 90 minutes', 'ordinary numbers are kept');
});

test('request: only the allowlisted, scrubbed text and the catalogue are in the body; structured JSON output is requested', () => {
  const sources = buildSources(record({ extra_requirements: 'Keysafe 5512 by the bins. Height barrier 2.1m' }), { includeJobNotes: false });
  const body = JSON.stringify(buildGeminiRequest(sources, caps));
  assert.doesNotMatch(body, /5512|slow to pay/);
  assert.match(body, /water_fed_pole = Water-fed pole \(equipment\)/);
  assert.match(body, /"responseFormat":\{"text":\{"mimeType":"APPLICATION_JSON","schema":/);
  for (const f of FIELDS) assert.match(body, new RegExp(`"${f}":\\{"type":"object"`));
});

const sources = buildSources(record(), { includeJobNotes: false });
const item = (value: unknown, quote: string, source = 'jobs.job_summary', status = 'explicit') => ({ value, status, confidence: 'high', evidence: [{ source, quote }], reason: 'stated' });

test('validation: a value with a word-for-word quote is kept (spacing and case ignored)', () => {
  const out = validateExtraction({ min_crew: item(2, 'needs  TWO operatives') }, sources, ['water_fed_pole']);
  const mc = out.find((s) => s.field === 'min_crew')!;
  assert.deepEqual([mc.value, mc.status, mc.evidence.length], [2, 'explicit', 1]);
  assert.equal(out.length, FIELDS.length, 'one row per field, unanswered ones as missing');
  assert.ok(out.filter((s) => s.field !== 'min_crew').every((s) => s.status === 'missing' && s.value === null));
});

test('validation: never invented - a quote that is not in the text, or quoted from the wrong source, gives no value', () => {
  const fake = validateExtraction({ min_crew: item(2, 'two people are always required') }, sources, []);
  assert.deepEqual([fake[0].value, fake[0].status], [null, 'missing']);
  assert.match(fake[0].reason!, /not found in the job/);
  const wrongSource = validateExtraction({ min_crew: item(2, 'needs two operatives', 'schedules.notes') }, sources, []);
  assert.equal(wrongSource[0].status, 'missing');
  const noQuote = validateExtraction({ min_crew: { value: 2, status: 'inferred', confidence: 'high', evidence: [], reason: 'usual for windows' } }, sources, []);
  assert.equal(noQuote[0].status, 'missing');
});

test('validation: out of range or outside the catalogue becomes missing with the reason; conflicting has no value', () => {
  const out = validateExtraction({
    time_window: item({ from: '10:00', to: '08:00' }, 'between 08:00 and 10:00', 'schedules.notes'),
    required_capabilities: item(['water_fed_pole', 'cherry_picker'], 'water-fed pole'),
    duration_2p_min: item(9000, 'took about 90 minutes for two of us', 'reports.work_carried_out#1'),
    vehicle_height_limit_m: { value: 2.1, status: 'conflicting', confidence: 'medium', evidence: [{ source: 'buildings.extra_requirements', quote: 'height barrier 2.1m' }], reason: 'x' },
  }, sources, ['water_fed_pole']);
  const by = Object.fromEntries(out.map((s) => [s.field, s]));
  assert.match(by.time_window.reason, /end time must be after/);
  assert.match(by.required_capabilities.reason, /not in the catalogue: cherry_picker/);
  assert.match(by.duration_2p_min.reason, /5 to 600/);
  assert.deepEqual([by.vehicle_height_limit_m.status, by.vehicle_height_limit_m.value], ['conflicting', null]);
  assert.ok(out.every((s) => s.status !== 'missing' || s.value === null));
});

test('validation: a good answer for every field is kept, values normalised', () => {
  const out = validateExtraction({
    time_window: item({ from: '08:00', to: '10:00' }, 'between 08:00 and 10:00', 'schedules.notes'),
    required_capabilities: item(['water_fed_pole', 'water_fed_pole'], 'the water-fed pole'),
    duration_2p_min: item(90, 'took about 90 minutes for two of us', 'reports.work_carried_out#1'),
    vehicle_height_limit_m: item(2.1, 'height barrier 2.1m', 'buildings.extra_requirements'),
    site_access_hours: item({ from: '07:00', to: '18:00' }, 'Site open 07:00 to 18:00', 'buildings.extra_requirements', 'explicit'),
  }, sources, ['water_fed_pole']);
  const by = Object.fromEntries(out.map((s) => [s.field, s.value]));
  assert.deepEqual(by.time_window, { from: '08:00', to: '10:00' });
  assert.deepEqual(by.required_capabilities, ['water_fed_pole']);
  assert.equal(by.duration_2p_min, 90);
  assert.equal(by.vehicle_height_limit_m, 2.1);
  assert.deepEqual(by.site_access_hours, { from: '07:00', to: '18:00' });
});

test('validation: rubbish answers never throw', () => {
  for (const raw of [null, 'text', [], { min_crew: 'two' }, { min_crew: { status: 'explicit', evidence: 'x' } }]) {
    const out = validateExtraction(raw, sources, []);
    assert.equal(out.length, FIELDS.length);
    assert.ok(out.every((s) => s.value === null));
  }
});

test('values: ranges and formats', () => {
  assert.equal(checkValue('min_crew', 3, []).ok, false);
  assert.equal(checkValue('flexibility', { before: 2, after: 40 }, []).ok, false);
  assert.equal(checkValue('time_window', { from: '8:00', to: '10:00' }, []).ok, false);
  assert.equal(checkValue('vehicle_height_limit_m', 0.5, []).ok, false);
});

test('model pinning: aliases, previews and experiments are refused', () => {
  assert.ok(isPinnedModel('gemini-4-hydrogen'));
  for (const m of ['gemini-flash-latest', 'gemini-3-flash-preview', 'gemini-exp-1206', 'bad model']) assert.equal(isPinnedModel(m), false, m);
});

test('BUILDING ROUTING NOTES: an allowlisted, scrubbed source after the site instructions; absent or empty notes add nothing', () => {
  const withNotes = buildSources(record({ building_routing_notes: 'Van must not block the barrier. Keysafe 4471 behind the bins.' }), { includeJobNotes: false });
  const notes = withNotes.find((s) => s.source === 'building_routing.notes');
  assert.ok(notes, 'sent');
  assert.match(notes!.text, /Van must not block the barrier/);
  assert.doesNotMatch(notes!.text, /4471/, 'a key safe code is scrubbed');
  const order = withNotes.map((s) => s.source);
  assert.ok(order.indexOf('building_routing.notes') === order.indexOf('buildings.extra_requirements') + 1);
  assert.ok(!buildSources(record({ building_routing_notes: '   ' }), { includeJobNotes: false }).some((s) => s.source === 'building_routing.notes'));
  assert.ok(!buildSources(record(), { includeJobNotes: false }).some((s) => s.source === 'building_routing.notes'));
});
