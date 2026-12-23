// The Planning Assistant's AI provider choice (Monthly Plan > Organise with AI): the three-way selector, the per-user
// remembered choice (Gemini by default, kept across a refresh), and that the choice is SENT to routing-ai-plan with the
// message - not only shown. No real network: the Supabase client is pointed at tests.invalid and fetch is faked here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

// A browser-like localStorage (the module reads window.localStorage) and a fetch that records function calls.
const store = new Map<string, string>();
let storageBroken = false;
const localStorage = {
  getItem: (k: string) => { if (storageBroken) throw new Error('blocked'); return store.get(k) ?? null; },
  setItem: (k: string, v: string) => { if (storageBroken) throw new Error('blocked'); store.set(k, String(v)); },
  removeItem: (k: string) => { store.delete(k); },
};
(globalThis as any).window = { ...(globalThis as any).window, localStorage };
const calls: { url: string; body: any }[] = [];
globalThis.fetch = (async (input: any, init?: any) => {
  const url = typeof input === 'string' ? input : input.url;
  calls.push({ url, body: typeof init?.body === 'string' ? JSON.parse(init.body) : null });
  return new Response(JSON.stringify({ ok: true, outcome: 'instruction', conversationId: 'c1', messageCount: 2, messages: [], provider: { name: 'claude', model: 'claude-opus-5-5', mode: 'claude', fellBack: false, fallbackReason: null } }), { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

// Imported after the fakes exist (the Supabase client resolves fetch when it is created).
const { DEFAULT_PROVIDER_CHOICE, PROVIDER_CHOICES, readProviderChoice, saveProviderChoice } = await import('../src/lib/planningProviderPreference');
const { default: PlanningAssistant, ProviderSelector } = await import('../src/components/routePlanning/PlanningAssistant');
const { sendPlanningMessage } = await import('../src/repository/planningAssistantRepository');
const { AuthContext } = await import('../src/auth/AuthProvider');

test('DEFAULT: Gemini for a user who never chose, for no signed-in user, and when storage is unavailable', () => {
  store.clear();
  assert.equal(DEFAULT_PROVIDER_CHOICE, 'gemini');
  assert.equal(readProviderChoice('user-1'), 'gemini');
  assert.equal(readProviderChoice(null), 'gemini');
  store.set('kind-contractors-planning-provider:v1:user-1', 'openai');
  assert.equal(readProviderChoice('user-1'), 'gemini', 'an unknown stored value is ignored');
  storageBroken = true;
  assert.equal(readProviderChoice('user-1'), 'gemini');
  assert.doesNotThrow(() => saveProviderChoice('user-1', 'claude'));
  storageBroken = false;
});

test('REMEMBERED per user: each choice is kept (a refresh reads it back); another user keeps their own', () => {
  store.clear();
  for (const c of ['claude', 'auto', 'gemini'] as const) {
    saveProviderChoice('user-1', c);
    assert.equal(readProviderChoice('user-1'), c);
  }
  saveProviderChoice('user-1', 'claude');
  assert.equal(readProviderChoice('user-2'), 'gemini', 'another user is not affected');
  saveProviderChoice(null, 'auto');
  assert.equal([...store.keys()].filter((k) => k.includes('null')).length, 0, 'nothing stored without a user');
});

/** The buttons of a rendered element tree (the selector is a plain function component). */
function buttons(node: ReactNode): ReactElement<any>[] {
  if (!isValidElement(node)) return Array.isArray(node) ? node.flatMap(buttons) : [];
  const el = node as ReactElement<any>;
  const own = el.type === 'button' ? [el] : [];
  return [...own, ...buttons(el.props.children)];
}

test('SELECTOR: three options (Gemini / Claude / Automatic); clicking each one selects it', () => {
  const chosen: string[] = [];
  const tree = ProviderSelector({ value: 'gemini', onChange: (p) => chosen.push(p) });
  const bs = buttons(tree);
  assert.deepEqual(bs.map((b) => b.props.children), ['Gemini', 'Claude', 'Automatic']);
  for (const b of bs) b.props.onClick();
  assert.deepEqual(chosen, ['gemini', 'claude', 'auto']);
  assert.deepEqual(PROVIDER_CHOICES.map((c) => c.hint), ['Google AI', 'Anthropic', 'Gemini first; Claude when Gemini is temporarily unavailable']);
});

test('SELECTOR: the chosen option is obvious (pressed + filled) and its description is shown; disabled while sending', () => {
  for (const value of ['gemini', 'claude', 'auto'] as const) {
    const html = renderToStaticMarkup(<ProviderSelector value={value} onChange={() => {}} />);
    const pressed = [...html.matchAll(/aria-pressed="true"[^>]*data-testid="assistant-provider-(\w+)"/g)].map((m) => m[1]);
    assert.deepEqual(pressed, [value], `only ${value} is pressed`);
    assert.match(html, new RegExp(`data-testid="assistant-provider-${value}" class="[^"]*bg-teal text-white`));
    assert.match(html, new RegExp(`data-testid="assistant-provider-hint">${PROVIDER_CHOICES.find((c) => c.value === value)!.hint}<`));
  }
  assert.equal((renderToStaticMarkup(<ProviderSelector value="claude" onChange={() => {}} disabled />).match(/disabled=""/g) ?? []).length, 3);
});

const plan = {
  id: 'plan-1', periodFrom: '2027-01-01', periodTo: '2027-01-31', status: 'draft' as const, revision: 6, approvedRevision: null, approvedAt: null,
  approvedBy: null, approvalNote: null, publishedAt: null, publishedBy: null, publishResult: null, createdAt: '2026-12-01T09:00:00Z',
};
function renderPanel(userId: string | null) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(['routing', 'conversation', 'plan-1'], null);
  const auth = { status: 'authorized', role: 'manager', session: userId ? { user: { id: userId } } : null, signOut: async () => {}, recheck: async () => {} } as any;
  return renderToStaticMarkup(
    <AuthContext.Provider value={auth}>
      <QueryClientProvider client={qc}>
        <PlanningAssistant plan={plan} current={{ groups: [] }} points={[]} areas={[]} shownMessageId={null} onProposal={() => {}} />
      </QueryClientProvider>
    </AuthContext.Provider>,
  );
}
const pressedIn = (html: string) => [...html.matchAll(/aria-pressed="true"[^>]*data-testid="assistant-provider-(\w+)"/g)].map((m) => m[1]);

test('PANEL: the Organise assistant shows the selector; a new user starts on Gemini; after a refresh the saved choice is selected', () => {
  store.clear();
  assert.deepEqual(pressedIn(renderPanel('luke')), ['gemini']);
  saveProviderChoice('luke', 'claude');
  assert.deepEqual(pressedIn(renderPanel('luke')), ['claude'], 'a fresh render (= a refresh) restores Claude');
  saveProviderChoice('luke', 'auto');
  assert.deepEqual(pressedIn(renderPanel('luke')), ['auto']);
  assert.deepEqual(pressedIn(renderPanel('someone-else')), ['gemini']);
});

test('SENT TO THE BACKEND: the chosen provider goes in the routing-ai-plan request body', async () => {
  for (const provider of ['gemini', 'claude', 'auto'] as const) {
    calls.length = 0;
    await sendPlanningMessage({ planId: 'p', conversationId: null, expectedCount: 0, requestId: 'r', message: 'group by nearest', provider });
    const call = calls.find((c) => c.url.endsWith('/functions/v1/routing-ai-plan'));
    assert.ok(call, 'the function was called');
    assert.equal(call!.body.provider, provider);
    assert.equal(call!.body.message, 'group by nearest');
  }
  const src = readFileSync(join(process.cwd(), 'src/components/routePlanning/PlanningAssistant.tsx'), 'utf8');
  assert.match(src, /sendPlanningMessage\(\{[\s\S]*?message: text, provider,/, 'the panel sends the selected provider with every message');
});
