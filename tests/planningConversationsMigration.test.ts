// Static checks of the planning-assistant conversations migration (20261208100000) and its rollback. The behaviour itself
// (turns, replay, conflict, guards, rollback) was exercised on an in-memory Postgres running the routing migration chain.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const sql = readFileSync('supabase/migrations/20261208100000_planning_conversations.sql', 'utf8');
const rb = readFileSync('supabase/rollbacks/20261208100000_planning_conversations_rollback.sql', 'utf8');

test('additive: two new tables, no existing table altered, no data written outside the function', () => {
  assert.deepEqual([...sql.matchAll(/create table public\.(\w+)/g)].map((m) => m[1]), ['planning_conversations', 'planning_messages']);
  // (the RLS loop inside the DO block only touches the two new tables)
  assert.doesNotMatch(sql.replace(/\$\$[\s\S]*?\$\$/g, ''), /alter table public\.(?!planning_)/);
  assert.doesNotMatch(sql.replace(/\$\$[\s\S]*?\$\$/g, ''), /^\s*(update|delete from|insert into|truncate)\b/im);
});

test('manager-only RLS, anon revoked; turns only through planning_record_turn (manager, draft, exact count)', () => {
  assert.match(sql, /create policy manager_full_access on public\.%I for all using \(private\.current_app_role\(\) = ''manager''\)/);
  assert.match(sql, /revoke all on public\.%I from anon/);
  assert.match(sql, /Conversation messages are kept\. They are added by the planning assistant\./);
  assert.match(sql, /v_conv\.message_count <> p_expected_count/);
  assert.match(sql, /status = 'draft'/);
  assert.ok(sql.includes('revoke execute on function public.planning_record_turn(uuid, integer, uuid, text, jsonb) from public, anon;'));
});

test('nothing here changes a plan: no write to route plans, stops or groups', () => {
  assert.doesNotMatch(sql, /(update|insert into|delete from)\s+(public\.)?route_plan/i);
});

test('rollback drops only what was added', () => {
  assert.deepEqual([...rb.matchAll(/drop table if exists public\.(\w+)/g)].map((m) => m[1]), ['planning_messages', 'planning_conversations']);
  assert.doesNotMatch(rb, /route_plan/);
});
