// Christmas 2026: lights + sleigh for every signed-in role, a gift in each app's header (on a technician's phone: a row under it) that opens a Christmas message, small
// festive notes on a few empty states, and confetti on the technician's "Job completed". All of it switches itself off after
// 26 December 2026 (src/lib/christmas.ts). The clock is faked so these tests don't depend on when they run. The real components
// are server-rendered to static markup (there is no DOM library here); clicking, Escape and the animations are a manual check.
import 'fake-indexeddb/auto';
import { afterEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';

import App from '../src/App';
import { AuthContext } from '../src/auth/AuthProvider';
import { CHRISTMAS_END, isChristmasSeason, setFestiveMotionOff } from '../src/lib/christmas';
import ChristmasDecorations from '../src/components/festive/ChristmasDecorations';
import ChristmasGiftButton, { ChristmasMessageDialog } from '../src/components/festive/ChristmasGift';
import FestiveConfetti from '../src/components/festive/FestiveConfetti';
import ReportReviewQueue from '../src/components/jobs/ReportReviewQueue';
import ReportReviewPage from '../src/pages/ReportReviewPage';
import DayViewPage from '../src/technician/DayViewPage';
import TechnicianShell from '../src/technician/TechnicianShell';
import MyWasteReportsPage from '../src/waste/MyWasteReportsPage';
import { myWasteReportsKey } from '../src/waste/WasteShell';
import { shouldCelebrateCompletion } from '../src/technician/CompletedPage';
import { technicianKeys } from '../src/technician/queryKeys';

const IN_SEASON = new Date(2026, 11, 16, 10, 0);
const AFTER = new Date(2026, 11, 27, 0, 0, 0);

function at(date: Date) {
  mock.timers.enable({ apis: ['Date'], now: date });
}
afterEach(() => {
  mock.timers.reset();
  setFestiveMotionOff(false);
});

const noop = () => {};
function renderApp(role: string, path: string): string {
  const auth: any = { status: 'authorized', role, session: { user: { id: 'u1', email: 'someone@kindcontractors.co.uk' } }, signOut: async () => {}, recheck: noop };
  const client = new QueryClient();
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <AuthContext.Provider value={auth}>
        <MemoryRouter initialEntries={[path]}>
          <App />
        </MemoryRouter>
      </AuthContext.Provider>
    </QueryClientProvider>,
  );
}

const ROLES: Array<[string, string]> = [
  ['manager', '/jobs'],
  ['technician', '/technician'],
  ['waste_reporter', '/waste'],
];

test('SEASON: on from 1 Dec 2026 through the whole of 26 Dec 2026, off from 27 Dec 2026', () => {
  assert.equal(isChristmasSeason(new Date(2026, 10, 30, 23, 59)), false);
  assert.equal(isChristmasSeason(new Date(2026, 11, 1, 0, 0)), true);
  assert.equal(isChristmasSeason(IN_SEASON), true);
  assert.equal(isChristmasSeason(new Date(2026, 11, 26, 23, 59, 59, 999)), true);
  assert.equal(isChristmasSeason(AFTER), false);
  assert.equal(CHRISTMAS_END.getTime(), AFTER.getTime());
  assert.equal(isChristmasSeason(new Date(2027, 11, 20)), false, 'does not come back next year');
});

for (const [role, path] of ROLES) {
  test(`ALL ROLES: a signed-in ${role} gets the lights, the sleigh and the gift - and none of it after 26 Dec`, () => {
    at(IN_SEASON);
    const html = renderApp(role, path);
    assert.match(html, /data-testid="christmas-decorations"/);
    assert.match(html, /data-testid="christmas-sleigh"/);
    assert.equal(html.match(/data-testid="christmas-gift"/g)?.length, 1, 'exactly one gift, in the header');
    // The technician's phone header is already full: there the gift is a row under it instead (one or the other shows).
    assert.equal(html.match(/data-testid="christmas-gift-strip"/g)?.length ?? 0, role === 'technician' ? 1 : 0);
    mock.timers.reset();

    at(AFTER);
    const after = renderApp(role, path);
    assert.doesNotMatch(after, /christmas|kc-festive|kc-lights|festive-/i);
  });
}

test('SIGNED OUT / NOT ALLOWED: no decorations before sign-in or for a role this app refuses', () => {
  at(IN_SEASON);
  const client = new QueryClient();
  for (const auth of [
    { status: 'signed_out', role: null, session: null },
    { status: 'authorized', role: 'someone_else', session: { user: { id: 'u', email: 'x@y.z' } } },
  ]) {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <AuthContext.Provider value={{ ...auth, signOut: async () => {}, recheck: noop } as any}>
          <MemoryRouter>
            <App />
          </MemoryRouter>
        </AuthContext.Provider>
      </QueryClientProvider>,
    );
    assert.doesNotMatch(html, /christmas-decorations|christmas-gift/);
  }
});

test('DECORATIONS: hidden from screen readers, and never take a click', () => {
  at(IN_SEASON);
  assert.match(renderToStaticMarkup(<ChristmasDecorations role="manager" />), /^<div aria-hidden="true"/);
  const css = readFileSync('src/styles/global.css', 'utf8');
  for (const rule of ['.kc-lights {', '.kc-sleigh-lane {']) {
    const body = css.slice(css.indexOf(rule), css.indexOf('}', css.indexOf(rule)));
    assert.match(body, /pointer-events: none/, `${rule} never takes a click`);
    // Below every drawer (the job inspector, schedule day and historical jobs drawers are z-40) and every dialog (z-50 and up).
    assert.match(body, /z-index: 38;/, `${rule} sits below every drawer and dialog`);
  }
  assert.match(css.slice(css.indexOf('.kc-lights {')), /^[^}]*left: var\(--kc-festive-left\);/, 'the lights start right of the logo');
  assert.match(css, /--kc-festive-left: 80px;/);
  assert.match(css.slice(css.indexOf('.kc-lights {')), /^[^}]*height: 8px;/);
  // The sleigh: about 3x its old size, once every two minutes, across the 46px header.
  assert.match(css.slice(css.indexOf('.kc-sleigh-lane {')), /^[^}]*height: 46px;/);
  assert.match(css.slice(css.indexOf('.kc-sleigh {')), /^[^}]*animation: kc-sleigh-fly 120s linear 4s infinite;/);
  assert.match(renderToStaticMarkup(<ChristmasDecorations role="manager" />), /<svg width="84" height="21"/);
  // ...and it flies BEHIND the header's own items: they sit just above it (z-39, still under the z-40 drawers), on the header's
  // colour, in the base layer so their own utilities (a fixed z-50 dialog, a badge tint, hover colours) still win. The manager's
  // search column (flex-1) is not raised: the sleigh passes over the search box.
  const raised = css.slice(css.indexOf('@layer base {\n  body:has(.kc-festive[data-role])'));
  assert.match(
    raised,
    /^@layer base \{\s*body:has\(\.kc-festive\[data-role\]\) header > :not\(\.flex-1\) \{\s*position: relative;\s*z-index: 39;\s*background-color: var\(--color-neutral-100\);\s*\}\s*\}/,
  );
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[^@]*\.kc-festive \*[^}]*animation: none !important/);
});

test('NARROW SCREENS: the lights never overlap a header control (rules measured in the browser for each app header)', () => {
  at(IN_SEASON);
  for (const role of ['manager', 'technician', 'waste_reporter'] as const) {
    assert.match(renderToStaticMarkup(<ChristmasDecorations role={role} />), new RegExp(`data-role="${role}"`));
  }
  const css = readFileSync('src/styles/global.css', 'utf8');
  const block = (media: string) => {
    const start = css.indexOf(`@media (${media}) {`);
    assert.ok(start >= 0, `${media} rules exist`);
    return css.slice(start, css.indexOf('\n}\n', start));
  };
  // Manager below lg: Log out starts 6px down, so a 5px string and no sleigh.
  const manager = block('max-width: 1023.98px');
  assert.match(manager, /\[data-role='manager'\] \.kc-lights \{\s*height: 5px;/);
  assert.match(manager, /\[data-role='manager'\] \.kc-sleigh-lane \{\s*display: none;/);
  // Technician below md and waste reporter below sm: buttons wrap and fill the header - no lights at all.
  assert.match(block('max-width: 767.98px'), /\[data-role='technician'\] \{\s*display: none;/);
  assert.match(block('max-width: 639.98px'), /\[data-role='waste_reporter'\] \{\s*display: none;/);
  // The header gift starts below the 8px string (28px tall, centred in a 46px header).
  const gift = readFileSync('src/components/festive/ChristmasGift.tsx', 'utf8');
  assert.match(gift, /data-testid="christmas-gift"\s+className=\{`kc-festive \$\{display\} h-7 /);
});

test('MOTION OFF: turning festive animations off removes the sleigh and confetti, and stills the lights', () => {
  at(IN_SEASON);
  setFestiveMotionOff(true);
  const html = renderToStaticMarkup(<ChristmasDecorations role="manager" />);
  assert.match(html, /kc-motion-off/);
  assert.match(html, /kc-lights/, 'the lights stay, just without twinkling');
  assert.doesNotMatch(html, /christmas-sleigh/);
  assert.equal(renderToStaticMarkup(<FestiveConfetti />), '');
  setFestiveMotionOff(false);
  assert.match(renderToStaticMarkup(<ChristmasDecorations role="manager" />), /christmas-sleigh/);
});

test('GIFT: a labelled native button; the message is a labelled dialog with the exact wording and a Close button', () => {
  at(IN_SEASON);
  assert.match(renderToStaticMarkup(<ChristmasGiftButton />), /^<button type="button" aria-label="Open Christmas message"/);
  const html = renderToStaticMarkup(<ChristmasMessageDialog onClose={noop} />);
  assert.match(html, /role="dialog" aria-modal="true" aria-labelledby="christmas-message-title"/);
  assert.match(html, /id="christmas-message-title"[^>]*>Merry Christmas! <span aria-hidden="true">🎄<\/span>/);
  assert.match(html, /Wishing you and your loved ones a wonderful Christmas and a happy New Year\./);
  assert.match(html, /Thank you for being part of Kind Contractors!/);
  assert.match(html, />Close<\/button>/);
  assert.match(html, /Festive animations/, 'the way to turn the animations off');
  assert.match(html, /data-testid="festive-confetti"/, 'a short festive burst as it opens');
});

test('EMPTY STATES: the festive note is added to "Queue clear", never replacing it, and is gone after 26 Dec', () => {
  at(IN_SEASON);
  const during = renderToStaticMarkup(<ReportReviewQueue rows={[]} selectedReportId={null} onSelect={noop} /> as ReactElement);
  assert.match(during, /Queue clear/);
  assert.match(during, /data-testid="festive-note"/);
  mock.timers.reset();
  at(AFTER);
  const after = renderToStaticMarkup(<ReportReviewQueue rows={[]} selectedReportId={null} onSelect={noop} />);
  assert.match(after, /Queue clear/);
  assert.doesNotMatch(after, /festive/);
});

test('TECHNICIAN PHONE: the header is exactly as before below sm (the gift is hidden there) and the gift is a row under it', () => {
  at(IN_SEASON);
  const auth: any = { status: 'authorized', role: 'technician', session: { user: { id: 'u1', email: 't@k.co.uk' } }, signOut: async () => {}, recheck: noop };
  const html = renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <AuthContext.Provider value={auth}>
        <MemoryRouter>
          <TechnicianShell />
        </MemoryRouter>
      </AuthContext.Provider>
    </QueryClientProvider>,
  );
  const header = html.slice(html.indexOf('<header'), html.indexOf('</header>'));
  assert.match(header, /<button type="button" aria-label="Open Christmas message"[^>]*class="kc-festive hidden sm:flex /);
  assert.doesNotMatch(header, /christmas-gift-strip/);
  const after = html.slice(html.indexOf('</header>'));
  assert.match(after, /data-testid="christmas-gift-strip" class="kc-festive flex sm:hidden [^"]*"[^>]*>.*A Christmas message for you<\/button>/);
});

test('CONFETTI: only after completing the job (arrived with its state) and once the report has reached the office', () => {
  const fromCompleteJob = { photoCount: 3, onSiteStart: '2026-12-16T09:00:00Z' };
  assert.equal(shouldCelebrateCompletion(true, fromCompleteJob), true);
  assert.equal(shouldCelebrateCompletion(false, fromCompleteJob), false, 'still uploading: not yet');
  assert.equal(shouldCelebrateCompletion(true, null), false, 'reopened later, or the "already completed" redirect');
  assert.equal(shouldCelebrateCompletion(true, undefined), false);
});

// ---- the festive notes with real (seeded) query data: only after a successful load that found nothing --------------------------
function renderWithData(role: string, seed: Array<[readonly unknown[], unknown]>, page: ReactElement): string {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  for (const [key, data] of seed) client.setQueryData(key, data);
  const auth: any = { status: 'authorized', role, session: { user: { id: 'u1', email: 'x@k.co.uk' } }, signOut: async () => {}, recheck: noop };
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <AuthContext.Provider value={auth}>
        <MemoryRouter>{page}</MemoryRouter>
      </AuthContext.Provider>
    </QueryClientProvider>,
  );
}

test('REAL DATA: manager report review - note with an empty loaded queue, none while loading', () => {
  at(IN_SEASON);
  const loaded = renderWithData('manager', [[['jobRows'], []], [['jobRows', 'openReportWork'], []]], <ReportReviewPage />);
  assert.match(loaded, /Queue clear/);
  assert.match(loaded, /festive-note/);
  const loading = renderWithData('manager', [], <ReportReviewPage />);
  assert.match(loading, /Loading…/);
  assert.doesNotMatch(loading, /festive-note|Queue clear/);
});

test('REAL DATA: technician day - note when today has no visits, none while loading', () => {
  at(IN_SEASON);
  const loaded = renderWithData('technician', [[technicianKeys.todayItems('u1'), []]], <DayViewPage />);
  assert.match(loaded, /Nothing scheduled today/);
  assert.match(loaded, /festive-note/);
  const loading = renderWithData('technician', [], <DayViewPage />);
  assert.doesNotMatch(loading, /festive-note|Nothing scheduled today/);
});

test('REAL DATA: waste reporter - note when no reports have been sent, none while loading', () => {
  at(IN_SEASON);
  const loaded = renderWithData('waste_reporter', [[myWasteReportsKey('u1'), []]], <MyWasteReportsPage />);
  assert.match(loaded, /You haven’t sent any reports yet\./);
  assert.match(loaded, /festive-note/);
  const loading = renderWithData('waste_reporter', [], <MyWasteReportsPage />);
  assert.doesNotMatch(loading, /festive-note|haven’t sent/);
});
