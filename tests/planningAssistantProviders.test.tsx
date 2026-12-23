// The planning assistant's provider-neutral pieces, without any network: one prompt for both providers (the Gemini request is
// byte-for-byte what it was before Claude was added), Claude's request and schema, what a failed send means for the panel
// (the typed instruction is never cleared; busy -> same request retried; conflict/permanent -> fresh request), and the
// provider / model / fallback line shown under an assistant answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  buildPlanningPrompt, buildPlanningRequest, claudePlanningRequest, claudePlanningSchema, DEFAULT_INTENT, geminiPlanningRequest, planningSchema,
  providerOfModel,
} from '../supabase/functions/_shared/planningIntent';
import {
  failureState, mapPlanningMessage, PlanningAssistantError, providerLabel, readProviderInfo, type PlanningMessage,
} from '../src/repository/planningAssistantRepository';
import { AssistantMessage } from '../src/components/routePlanning/PlanningAssistant';

const vocab = { areas: ['ZZ Central'], clients: ['ZZ Client A'], periodFrom: '2027-03-01', periodTo: '2027-03-31' };
const history = [
  { role: 'manager' as const, text: 'group by nearest' },
  { role: 'assistant' as const, text: 'Grouping by nearest.' },
];

test('ONE PROMPT: the Gemini request is built from the shared prompt exactly as before (system text, roles, schema)', () => {
  const input = { vocab, current: DEFAULT_INTENT, history, message: 'avoid Fridays' };
  const g = buildPlanningRequest(input) as any;
  assert.deepEqual(g, geminiPlanningRequest(buildPlanningPrompt(input)));
  assert.deepEqual(g.contents.map((c: any) => c.role), ['user', 'model', 'user']);
  assert.match(g.systemInstruction.parts[0].text, /^You are the planning assistant[\s\S]*PLAN PERIOD: 2027-03-01 \(mon\)[\s\S]*CURRENT INSTRUCTION:/);
  assert.deepEqual(g.generationConfig.responseFormat.text.schema, planningSchema(), 'Gemini keeps its schema with ranges');
});

test('CLAUDE REQUEST: same system text; history as user/assistant; leading assistant dropped and same-role turns joined', () => {
  const prompt = buildPlanningPrompt({ vocab, current: DEFAULT_INTENT, history, message: 'avoid Fridays' });
  const c = claudePlanningRequest(prompt, 'claude-opus-5-5') as any;
  assert.equal(c.system, prompt.system);
  assert.deepEqual(c.messages, [
    { role: 'user', content: 'group by nearest' }, { role: 'assistant', content: 'Grouping by nearest.' }, { role: 'user', content: 'avoid Fridays' },
  ]);
  assert.deepEqual([c.model, c.output_config.effort], ['claude-opus-5-5', 'low']);
  assert.equal('fallbacks' in c || 'betas' in c, false, 'no server-side model fallback and no beta features');
  const odd = claudePlanningRequest({ system: 's', message: 'third', history: [{ role: 'assistant', text: 'hello' }, { role: 'manager', text: 'one' }, { role: 'manager', text: 'two' }] }, 'claude-x') as any;
  assert.deepEqual(odd.messages, [{ role: 'user', content: 'one\n\ntwo\n\nthird' }]);
});

test('CLAUDE SCHEMA: the same fields and enums, every object closed, no minimum/maximum', () => {
  const s = claudePlanningSchema() as any;
  const objects: any[] = [];
  const walk = (n: any) => {
    if (!n || typeof n !== 'object') return;
    if (n.type === 'object') objects.push(n);
    for (const [k, v] of Object.entries(n)) { assert.ok(k !== 'minimum' && k !== 'maximum', `no ${k}`); walk(v); }
  };
  walk(s);
  assert.equal(objects.length, 3, 'answer, intent and keepTogether items');
  for (const o of objects) assert.equal(o.additionalProperties, false);
  assert.deepEqual(Object.keys(s.properties.intent.properties), Object.keys((planningSchema() as any).properties.intent.properties));
  assert.deepEqual(s.properties.intent.properties.mode.enum, ['areas', 'proximity']);
  assert.ok((planningSchema() as any).properties.intent.properties.radiusKm.maximum === 50, 'the Gemini schema itself is unchanged');
});

test('PROVIDER of a stored model, and the label shown', () => {
  assert.equal(providerOfModel('claude-opus-5-5'), 'claude');
  assert.equal(providerOfModel('gemini-3.5-flash-lite'), 'gemini');
  assert.equal(providerOfModel(null), null);
  assert.equal(providerLabel('claude-opus-5-5'), 'Claude · claude-opus-5-5');
  assert.equal(providerLabel('gemini-3.6-flash'), 'Gemini · gemini-3.6-flash');
  assert.equal(providerLabel(null), null);
  assert.deepEqual(readProviderInfo({ name: 'claude', model: 'claude-opus-5-5', mode: 'auto', fellBack: true, fallbackReason: 'busy' }),
    { name: 'claude', model: 'claude-opus-5-5', mode: 'auto', fellBack: true, fallbackReason: 'busy' });
  assert.equal(readProviderInfo(undefined), null, 'an older function without provider info');
});

test('FAILURE STATE: busy keeps the request id (same request on Try again); conflict and permanent failures start fresh', () => {
  const busy = (code: string) => failureState(new PlanningAssistantError('busy', code, true));
  for (const code of ['GEMINI_BUSY', 'CLAUDE_BUSY', 'PLANNING_AI_BUSY']) assert.deepEqual(busy(code), { message: 'busy', retryable: true, conflict: false, keepRequestId: true }, code);
  assert.equal(failureState(new PlanningAssistantError('busy', 'GEMINI_BUSY', false)).retryable, true, 'a busy code is retryable even without the flag');
  assert.deepEqual(failureState(new PlanningAssistantError('moved on', 'CONFLICT', false)), { message: 'moved on', retryable: false, conflict: true, keepRequestId: false });
  for (const code of ['CLAUDE_AUTH', 'GEMINI_BAD_REQUEST', 'CLAUDE_BAD_RESPONSE', 'NOT_CONFIGURED']) {
    assert.deepEqual(failureState(new PlanningAssistantError('x', code, false)), { message: 'x', retryable: false, conflict: false, keepRequestId: false }, code);
  }
  assert.equal(failureState(new Error('network')).keepRequestId, true, 'an unknown failure (answer may be recorded) re-sends the same request');
});

test('UNSAVED INSTRUCTION: the panel clears the typed text only after a recorded turn, never on a failure', () => {
  const src = readFileSync(join(process.cwd(), 'src/components/routePlanning/PlanningAssistant.tsx'), 'utf8');
  const clears = [...src.matchAll(/setText\(''\)/g)];
  assert.equal(clears.length, 1, 'one place clears the text');
  const onSuccess = src.indexOf('onSuccess: (res) =>');
  const onError = src.indexOf('onError: (e) =>');
  assert.ok(onSuccess > 0 && clears[0].index! > onSuccess && clears[0].index! < onError, 'and it is in onSuccess');
  assert.doesNotMatch(src.slice(onError, src.indexOf('const restart')), /setText/);
});

const message = (over: Partial<Record<string, unknown>> = {}): PlanningMessage => mapPlanningMessage({
  id: 'm2', conversation_id: 'c1', seq: 2, role: 'assistant', text: 'Grouping by nearest location now.', intent: DEFAULT_INTENT, intent_changes: [],
  clarification: null, unknown_names: [], model: 'gemini-3.5-flash-lite', proposal: null, proposal_plan_revision: null, applied_at: null, applied_by: null,
  created_at: '2027-03-01T09:00:00Z', ...over,
});
const render = (m: PlanningMessage, provider: Parameters<typeof AssistantMessage>[0]['provider'] = null) =>
  renderToStaticMarkup(<AssistantMessage m={m} provider={provider} shown={false} onShow={() => {}} />);

test('UI: an answer names its provider and model; a Claude fallback says Gemini was unavailable and why', () => {
  assert.match(render(message()), /data-testid="assistant-provider">Answered by Gemini · gemini-3.5-flash-lite</);
  const fell = render(message({ model: 'claude-opus-5-5' }), { name: 'claude', model: 'claude-opus-5-5', mode: 'auto', fellBack: true, fallbackReason: 'Gemini’s free service is busy right now.' });
  assert.match(fell, /Claude · claude-opus-5-5/);
  assert.match(fell, /data-testid="assistant-fallback">.*used because Gemini was unavailable \(Gemini’s free service is busy right now\.\)/);
  assert.doesNotMatch(render(message({ model: 'claude-opus-5-5' })), /assistant-fallback/, 'a reloaded answer shows the model only');
  assert.doesNotMatch(render(message({ model: null })), /assistant-provider/, 'older answers without a model show nothing');
});
