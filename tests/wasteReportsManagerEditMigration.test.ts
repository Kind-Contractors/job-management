// Static checks of 20261210100000_waste_reports_manager_edit.sql (office editing of waste reports), its rollback and its switch-off /
// switch-on scripts. Its behaviour was also run on real Postgres (PGlite, 22 checks) and against DEV in always-aborting transactions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const sql = readFileSync('supabase/migrations/20261210100000_waste_reports_manager_edit.sql', 'utf8');
const rb = readFileSync('supabase/rollbacks/20261210100000_waste_reports_manager_edit_rollback.sql', 'utf8');
const off = readFileSync('supabase/rollbacks/20261210100000_waste_reports_manager_edit_disable.sql', 'utf8');
const on = readFileSync('supabase/rollbacks/20261210100000_waste_reports_manager_edit_enable.sql', 'utf8');
const fn = sql.slice(sql.indexOf('create or replace function public.manager_waste_update_report'), sql.indexOf('create or replace function public.manager_waste_video_link_plan'));

test('the save is manager-only, locks the row, refuses archived reports and stale versions, and is not callable by anon', () => {
  assert.match(fn, /if private\.current_app_role\(\) is distinct from 'manager' then\s+raise exception 'Not authorized\.'/);
  assert.match(fn, /from public\.waste_reports where id = p_report_id for update/);
  assert.match(fn, /archived\. Restore it before editing/);
  assert.match(fn, /p_expected_version <> v_row\.version/);
  assert.match(sql, /revoke execute on function public\.manager_waste_update_report\([^)]*\) from public, anon;/);
  assert.ok(fn.indexOf("is distinct from 'manager'") < fn.indexOf('for update'), 'role checked before anything is locked or read');
});

test('nothing is ever deleted; reporter, submitted time and sent state are never written; future dates are not refused', () => {
  assert.doesNotMatch(fn, /\bdelete\b/i);
  assert.doesNotMatch(fn, /set[^;]*\b(reporter_user_id|reporter_name|submitted_at|sent_to_client_at|sent_to_client_by|archived_at)\s*=/);
  assert.doesNotMatch(fn, /current_date|in the future/);
  assert.match(fn, /set address = v_address, work_start_date = p_work_start_date, work_end_date = p_work_end_date, description = v_description,\s+version = version \+ 1/);
});

test('new photos: office path of THIS report, server-checked, unchanged since, the caller’s own upload and check', () => {
  assert.match(fn, /v_path not like 'office\/' \|\| p_report_id::text \|\| '\/'/);
  assert.match(fn, /not found or not v_check\.ok or v_check\.kind <> 'photo'/);
  assert.match(fn, /v_object_created > v_check\.checked_at/);
  assert.match(fn, /v_object_owner is distinct from v_me::text or v_check\.owner_user_id is distinct from v_me/);
  assert.match(sql, /constraint waste_report_media_office_photo_check check \(\s+added_by_user_id is null\s+or \(kind = 'photo'/);
});

test('one edited event with before/after values; hidden videos keep their links but get no new ones', () => {
  assert.match(fn, /'edited', v_by, v_me, jsonb_build_object\(/);
  assert.match(fn, /'was_sent', v_row\.sent_to_client_at is not null/);
  const plan = sql.slice(sql.indexOf('create or replace function public.manager_waste_video_link_plan'));
  assert.match(plan, /and m\.hidden_at is null/);
  assert.doesNotMatch(sql, /function public\.resolve_waste_video_link|update public\.waste_video_links|revoked_at\s*=/);
});

test('the reporter loses only the office photos; his upload, delete and submit rules are not touched', () => {
  assert.match(sql, /create policy reporter_read_own on public\.waste_report_media for select to authenticated\s+using \(\s+added_by_user_id is null\s+and exists/);
  assert.doesNotMatch(sql, /waste_reporter_media_(insert|select)|waste_reporter_unsubmitted_media_delete|function public\.waste_submit_report|function private\.waste_can_upload_object/);
  assert.match(sql, /create policy manager_waste_office_unattached_delete on storage\.objects for delete to authenticated[\s\S]*?owner_id = auth\.uid\(\)::text[\s\S]*?waste_media_object_unreferenced\(name\)/);
  assert.doesNotMatch(sql, /for update to authenticated|on storage\.objects for update/, 'no one may overwrite a stored file');
});

test('rollback refuses while edits exist; switch-off keeps everything and stops saving and uploads; switch-on restores both', () => {
  assert.match(rb, /raise exception 'Rollback refused/);
  assert.ok(rb.indexOf('Rollback refused') < rb.indexOf('drop function'), 'the refusal comes first');
  assert.match(off, /revoke execute on function public\.manager_waste_update_report\([^)]*\) from authenticated;/);
  assert.match(off, /drop policy if exists manager_waste_office_insert on storage\.objects;/);
  assert.doesNotMatch(off, /\b(delete|drop table|drop column|update)\b/i);
  assert.match(on, /grant execute on function public\.manager_waste_update_report\([^)]*\) to authenticated;/);
  assert.match(on, /create policy manager_waste_office_insert on storage\.objects for insert to authenticated/);
});
