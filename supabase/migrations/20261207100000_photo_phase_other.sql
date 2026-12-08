-- Other Photos: a fourth PHOTO section, value 'other' ("Other Photos" in the app), for photos outside the before/during/after
-- sequence - drone shots, close-ups of an issue the client should see, and so on.
--
-- NOT APPLIED to any database when written. Apply to DEV first, and only after review; PROD only with explicit approval, and
-- BEFORE the frontend that offers Other Photos is deployed (until then nothing writes 'other'). Run it on its own, before
-- 20261207100100_technician_submit_other_photos.sql.
-- Rollback: supabase/rollbacks/20261207100000_photo_phase_other.rollback.sql - which explains why this migration is permanent.
--
-- PHOTOS ONLY. photos.phase and report_videos.phase share the enum public.photo_phase, so adding 'other' to it would also make
-- 'other' a valid video section. Videos must keep Before / During / After, so report_videos gets an explicit allow-list FIRST,
-- in this same transaction - there is never a committed moment at which a video could be filed under 'other'.
--
-- Why a CHECK on the column, when the video path checks already exist: since 20261014111446_report_video_move_phase the path
-- checks only say the FILE lives in a before/during/after folder - not that the row's section matches it (a moved video keeps
-- its first folder). So a manager "Move to" (update report_videos set phase = ...) would pass them with phase = 'other'.
-- A CHECK constraint applies to every write - insert, update, SECURITY DEFINER functions, the service role - so it covers the
-- technician upload (technician_attach_video, which also refuses 'other' itself), the manager upload and the manager move.
--
-- The check compares phase::text, so it never uses the new enum value (Postgres won't let a transaction use an enum value it
-- added until that transaction commits; adding one inside a transaction block needs PostgreSQL 12+ - DEV is 17.6).
--
-- What does NOT change: no existing row (every photo and video is before/during/after; adding the constraint only reads the
-- rows to validate them), the two video path checks, technician_attach_video, the video guard trigger, Storage policies.
--
-- ONE explicit transaction (begin ... commit), so it is all-or-nothing however it is run (SQL editor, psql): if any statement
-- fails, the rest - commit included - never takes effect and nothing is kept (a commit of a failed transaction rolls back).
-- If it stops with an error in the SQL editor, run "rollback;" once to end the failed transaction before running anything else.
-- (Same pattern as 20260921131725_revert_multi_technician_visits.sql.)

begin;

alter table public.report_videos
  add constraint report_videos_phase_allowed
  check (phase::text in ('before', 'during', 'after'));

comment on constraint report_videos_phase_allowed on public.report_videos is
  'Videos are only ever Before / During / After. public.photo_phase also has ''other'' (Other Photos), which is for photos only.';

alter type public.photo_phase add value if not exists 'other';

comment on type public.photo_phase is
  'Report media section. photos: before, during, after, other ("Other Photos"). report_videos: before, during, after only (report_videos_phase_allowed).';

commit;
