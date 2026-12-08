-- "ROLLBACK" of supabase/migrations/20261207100000_photo_phase_other.sql - there is no automatic one. This file deliberately does
-- nothing except stop with an explanation, so it can never be run in the belief that it undid the migration.
--
-- Why this migration is permanent:
--   * PostgreSQL cannot remove a value from an enum. 'other' stays in public.photo_phase for good. While nothing writes it (the
--     Other Photos frontend taken away, and 20261207100100 rolled back so technicians are refused), it is unused and harmless.
--   * report_videos_phase_allowed must STAY for as long as 'other' exists in the enum: it is what stops a video being filed under
--     'other' (dropping it would let a manager "Move to" put a video there - see the migration's own notes). It changes no data.
--
-- To undo the user-visible change, instead:
--   1. take the Other Photos frontend away (the app before feature/other-photos);
--   2. run supabase/rollbacks/20261207100100_technician_submit_other_photos.rollback.sql (it refuses while any photo is in Other
--      Photos - decide what to do with those first; nothing deletes or moves them automatically).
--
-- Actually removing the enum value would be a separate, planned piece of work, NOT covered here: create a new enum without
-- 'other', rewrite photos.phase and report_videos.phase to it (a table rewrite, with locks), re-create every function whose
-- signature or body uses public.photo_phase (technician_submit_report, technician_resubmit_report, technician_my_photos,
-- technician_my_videos, the report_videos guard and others), drop the old type - and only when no row uses 'other'.

do $$
begin
  raise exception '20261207100000_photo_phase_other cannot be rolled back automatically (an enum value cannot be removed). Nothing was changed. Read this file.';
end $$;
