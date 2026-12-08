# Other Photos — production database release (2026-12-08)

Production project `rgcxybsnoqjnbywzycfx`. Both migrations were applied by hand in the Supabase SQL editor (never
`supabase db push`, which would apply every local migration production has not recorded).

| Step | What | Result |
|---|---|---|
| 1 | `01-readonly-inspection.sql` (P1-P3, read-only) | PostgreSQL 17.6; enum `{before,during,after}`; `report_videos` present, no `report_videos_phase_allowed`; videos only before/during/after; no `other` rows; helpers active-only, `app_users.role` NOT NULL; submit / resubmit `115a2db7…` / `04471d9a…` (identical to DEV's originals); history complete up to `20261126100000` |
| 2 | `supabase/migrations/20261207100000_photo_phase_other.sql` | Applied |
| 3 | `02-record-history.sql`, block H1 | Recorded, with the migration file's exact text in `statements` |
| 4 | `supabase/migrations/20261207100100_technician_submit_other_photos.sql` | Applied (pasted with CRLF: installed `4aa6433c…` / `8ab6b3c3…`, which is `20c87c3f…` / `54b44140…` with CR removed — the reviewed text) |
| 5 | `02-record-history.sql`, block H2 | Recorded |
| 6 | `03-post-verification.sql` | All checks true; both history rows present once |

Rollback: `supabase/rollbacks/20261207100100_technician_submit_other_photos.production.rollback.sql` (refuses while any
photo is in Other Photos; restores the exact original definitions from base64 and verifies them before committing).
Migration 1 is permanent — see `supabase/rollbacks/20261207100000_photo_phase_other.rollback.sql`.

The production frontend is released separately (PR into `main`, deployed by Netlify) — the database was changed first because
the previous app never writes `other`.
