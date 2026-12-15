// Client report (Dec 2026 fix): the service name on the client PDF is the job's own `job_summary`, never the internal
// `job_notes`. Inside the app `JobRow.jobSummary` falls back to the notes when a job has no summary (useful for the office),
// and the client report model used to take that value - so a job with no summary printed its internal notes on the PDF.
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildClientReportModel, clientJobSummary } from '../src/lib/clientReportModel';
import { withJobSummary } from '../src/components/jobs/JobsGrid';

const src = (p: string) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n');

const job = (over: Record<string, unknown>): any => ({
  id: 'j1', buildingName: 'Flair House', clientName: 'ABC Property', jobSummary: 'Window cleaning', jobSummaryText: 'Window cleaning', jobNotes: null, ...over,
});
const visit: any = { id: 'v1', scheduledDate: '2026-12-01' };
const report: any = {
  workCarriedOut: 'Cleaned all windows', includeNotes: false, technicianNotes: null, includeIssues: false, issues: null, specMet: true,
  includePhotos: false, includeVideos: false,
};

test('a job WITH a summary: the client sees the summary', () => {
  assert.equal(buildClientReportModel(job({}), visit, report, [], {}).jobSummary, 'Window cleaning');
});

test('a job with NO summary but internal notes: the client sees "—", never the notes', () => {
  const internal = 'Key safe behind bins, code in office. Client slow payer.';
  const j = job({ jobSummary: internal, jobSummaryText: null, jobNotes: internal });
  const model = buildClientReportModel(j, visit, report, [], {});
  assert.equal(model.jobSummary, '—');
  assert.doesNotMatch(JSON.stringify(model), /Key safe|slow payer/);
});

test('older cached rows without jobSummaryText: the notes fallback is still recognised and not shown', () => {
  assert.equal(clientJobSummary({ jobSummary: 'Internal note', jobNotes: 'Internal note' } as any), '—');
  assert.equal(clientJobSummary({ jobSummary: 'Gutter clear', jobNotes: 'Internal note' } as any), 'Gutter clear');
  assert.equal(clientJobSummary({ jobSummary: '—', jobNotes: null } as any), '—');
});

test('mapJobRow keeps the raw summary next to the in-app fallback', () => {
  const code = src('src/repository/mapJobRow.ts');
  assert.match(code, /jobSummary: row\.job_summary \?\? row\.job_notes \?\? '—',\n\s+jobSummaryText: row\.job_summary,/);
  assert.match(src('src/lib/clientReportModel.ts'), /jobSummary: clientJobSummary\(job\),/);
});

test('INLINE SUMMARY EDIT (jobs grid): jobSummary and jobSummaryText change together; the notes are untouched; the client PDF shows the new summary at once', () => {
  const internal = 'Key safe behind bins, code in office.';
  const before = job({ jobSummary: internal, jobSummaryText: null, jobNotes: internal, division: 'General', pricePerVisit: 90 });
  const after = withJobSummary(before, 'Window cleaning');
  assert.equal(after.jobSummary, 'Window cleaning');
  assert.equal(after.jobSummaryText, 'Window cleaning');
  assert.equal(after.jobNotes, internal, 'internal notes unchanged');
  assert.deepEqual({ ...after, jobSummary: before.jobSummary, jobSummaryText: before.jobSummaryText }, before, 'nothing else changes');
  assert.equal(before.jobSummaryText, null, 'the old row object is not mutated');
  assert.equal(buildClientReportModel(after, visit, report, [], {}).jobSummary, 'Window cleaning', 'no stale "—" before the refetch');
});

test('INLINE SUMMARY EDIT: the grid uses that helper, still saves only job_summary, and refetches the rows afterwards', () => {
  const grid = src('src/components/jobs/JobsGrid.tsx');
  assert.match(grid, /const next = parseJobSummary\(String\(p\.newValue \?\? ''\)\);\n\s+if \(next == null \|\| next === job\.jobSummary\) return false;\n\s+const updated = withJobSummary\(job, next\);/);
  assert.match(grid, /patchMutation\.mutate\(\{ jobId: job\.id, patch: \{ jobSummary: job\.jobSummary \} \}\);/, 'the save sends the summary only');
  assert.match(grid, /onSettled: \(\) => queryClient\.invalidateQueries\(\{ queryKey: \['jobRows'\] \}\)/, 'the refetch still reconciles from the database');
});
