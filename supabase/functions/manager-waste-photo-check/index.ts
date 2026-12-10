// Waste reports: the server's own check of one photo a MANAGER has just uploaded to add to a report (office editing, migration
// 20261210100000_waste_reports_manager_edit). manager_waste_update_report() only attaches a new photo that has a passing check from
// here, recorded for the same manager, for a file not changed since.
//   POST { path: "office/<report id>/<file id>.<jpg|png>" }
//   -> 200 { ok: true, sizeBytes, width, height }   the photo passed; it can be saved with the report
//   -> 200 { ok: false, reason }                    rejected (and removed); the reason is shown to the manager
//   -> 403 { error }  not an active manager, or another manager's upload (whose check is already recorded) - nothing is read or changed
//   -> 404 { error }  the report does not exist
//   -> 409 { error }  the file is not in storage (yet)
//   -> 423 { error }  the report is archived, or the file is already part of a report - never read, changed or removed
//   -> 503 { error }  could not be checked just now (try again)
//
// What is checked, from the stored file itself (never its name or the type the browser claimed): the reporter's photo check (type
// from the first bytes matching the extension, at most 25 MB - ../_shared/mediaProbe.ts) and then the image's own structure and size
// (../_shared/officePhotoProbe.ts: a real PNG / JPEG header with a width and height, at most 20,000 px a side and 120 megapixels).
//
// Ownership: Storage does not tell an Edge Function who uploaded a file, so it is enforced together with the database. Here: a file
// whose check is already recorded for ANOTHER manager is refused untouched (so one manager can't take over or remove another's
// upload). In the database: the save requires both the stored file's owner and its check to be the saving manager, and the storage
// policies let a manager upload only into the office folder of an existing, not archived report, and delete only his own unused files.
//
// Security: the caller must be an ACTIVE MANAGER (../_shared/auth.ts). The path must be exactly an office photo path (anything else is a
// 400, before any lookup). The service key is used only after that, only for this one file. Reporter files and video are never handled
// here (the reporter's own files go through waste-media-check, unchanged).
import { corsHeaders } from 'npm:@supabase/supabase-js@2/cors';
import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { assertManager, UnauthorizedError } from '../_shared/auth.ts';
import type { Reader } from '../_shared/mediaProbe.ts';
import { checkOfficePhoto } from '../_shared/officePhotoProbe.ts';

const BUCKET = 'waste-report-media';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
export const OFFICE_PATH_RE = new RegExp(`^office/(${UUID})/${UUID}\\.(jpg|png)$`);

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}

class NotStoredError extends Error {}
class ReadError extends Error {}
class LookupError extends Error {}

/** True when any report uses the file (as its file or poster). Throws when the database can't answer. */
async function isUsed(service: SupabaseClient, path: string): Promise<boolean> {
  for (const column of ['storage_path', 'thumbnail_path']) {
    const used = await service.from('waste_report_media').select('id').eq(column, path).limit(1);
    if (used.error) throw new LookupError('media lookup failed');
    if ((used.data ?? []).length > 0) return true;
  }
  return false;
}

/** A Range reader over a short-lived signed URL; also learns the file's total size from the first answer. */
function rangeReader(url: string, fetchImpl: typeof fetch): { read: Reader; size: () => Promise<number> } {
  let total: number | null = null;
  const read: Reader = async (offset, length) => {
    if (length <= 0) return new Uint8Array(0);
    const res = await fetchImpl(url, { headers: { Range: `bytes=${offset}-${offset + length - 1}` } });
    if (res.status === 404 || res.status === 400) throw new NotStoredError('not stored');
    if (res.status !== 206 && res.status !== 200) throw new ReadError(`read ${res.status}`);
    const range = res.headers.get('content-range');
    const m = range && /\/(\d+)$/.exec(range);
    if (m) total = Number(m[1]);
    else if (res.status === 200 && res.headers.get('content-length')) total = Number(res.headers.get('content-length'));
    const bytes = new Uint8Array(await res.arrayBuffer());
    return res.status === 200 ? bytes.subarray(offset, offset + length) : bytes;
  };
  return {
    read,
    size: async () => {
      if (total == null) await read(0, 1);
      if (total == null) throw new ReadError('no size');
      return total;
    },
  };
}

let admin: SupabaseClient | null = null;
function adminClient(): SupabaseClient {
  if (admin) return admin;
  const url = Deno.env.get('SUPABASE_URL');
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !key) throw new Error('Edge Function runtime is missing SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY.');
  admin = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  return admin;
}

const TRY_AGAIN = 'The photo could not be checked just now. Try adding it again.';

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'Method not allowed. Use POST.' }, 405);

  let userId: string;
  try {
    const caller = await assertManager(req);
    // The manager's own id (from his session), recorded as the owner of the check.
    const { data, error } = await caller.auth.getUser();
    if (error || !data.user) throw new UnauthorizedError('Invalid or expired session.');
    userId = data.user.id;
  } catch (err) {
    if (err instanceof UnauthorizedError) return json({ error: 'Not authorized.' }, 403);
    return json({ error: 'Could not check authorization.' }, 500);
  }

  let path: string;
  let reportId: string;
  try {
    const body = await req.json();
    path = body.path;
    const m = typeof path === 'string' ? OFFICE_PATH_RE.exec(path) : null;
    if (!m) throw new Error('bad');
    reportId = m[1];
  } catch {
    return json({ error: 'Invalid request body.' }, 400);
  }

  const service = adminClient();
  try {
    const report = await service.from('waste_reports').select('id, archived_at').eq('id', reportId).maybeSingle();
    if (report.error) throw new LookupError('report lookup failed');
    if (!report.data) return json({ error: 'This waste report no longer exists.' }, 404);
    if (report.data.archived_at) return json({ error: 'This report is archived. Restore it before adding photos.' }, 423);
    if (await isUsed(service, path)) return json({ error: 'That photo is already part of a report.' }, 423);
    const existing = await service.from('waste_media_checks').select('owner_user_id').eq('storage_path', path).maybeSingle();
    if (existing.error) throw new LookupError('check lookup failed');
    if (existing.data && existing.data.owner_user_id !== userId) return json({ error: 'That photo was uploaded by someone else.' }, 403);
  } catch {
    return json({ error: TRY_AGAIN }, 503);
  }

  const signed = await service.storage.from(BUCKET).createSignedUrl(path, 60);
  if (signed.error || !signed.data?.signedUrl) return json({ error: 'That photo isn’t in storage. Add it again.' }, 409);

  let result;
  try {
    const reader = rangeReader(signed.data.signedUrl, fetch);
    result = await checkOfficePhoto(path, await reader.size(), reader.read);
  } catch (err) {
    if (err instanceof NotStoredError) return json({ error: 'That photo isn’t in storage. Add it again.' }, 409);
    return json({ error: TRY_AGAIN }, 503);
  }

  const { error: writeError } = await service.from('waste_media_checks').upsert(
    {
      storage_path: path,
      owner_user_id: userId,
      kind: 'photo',
      detected_mime: result.mime,
      size_bytes: result.sizeBytes,
      duration_seconds: null,
      ok: result.ok,
      reason: result.reason,
      // checked_at is set by the database itself (trigger waste_media_checks_stamp), on the same clock as the stored file's time.
    },
    { onConflict: 'storage_path' },
  );
  if (writeError) return json({ error: TRY_AGAIN }, 503);

  if (!result.ok) {
    // A rejected photo is never usable: remove it - asked again right before removing, so a file a report uses is never removed.
    let removable = false;
    try {
      removable = !(await isUsed(service, path));
    } catch {
      removable = false;
    }
    if (removable) await service.storage.from(BUCKET).remove([path]).catch(() => undefined);
    return json({ ok: false, reason: result.reason }, 200);
  }
  return json({ ok: true, sizeBytes: result.sizeBytes, width: result.width, height: result.height }, 200);
});
