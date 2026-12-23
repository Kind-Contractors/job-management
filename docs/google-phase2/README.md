# Google Route Optimization - Phase 2, DEV only: runbook

Prepared 2026-12-14. **Nothing in this file has been run.** Every step below that changes DEV waits for explicit approval.
DEV = Supabase project `oewjoxttcxrgwhqcstqc` (kind-contractors-dev) and Google Cloud project `kc-route-optimization-dev`.
Never production (`rgcxybsnoqjnbywzycfx`), never `supabase db push`, never the published February plan or the two protected draft plans.

All commands are run from `F:\Kind Contractors\job_management_system` in PowerShell or Git Bash.

## The test month: May 2027 (neither existing draft is suitable)
The two DEV drafts are December 2026 and January 2027: no crews, no `ZZ E2E` visits, durations missing, production-derived buildings
("Flair", "Essex"), and listed as protected in the E2E kit. The only synthetic data (`ZZ E2E`) is due in **February** (published, final)
and next in **May 2027** (16 jobs, 10-13 May), then June (3) and August (18). So the test month is **May 2027**: a NEW draft plan.

## Step 0 - safety copies (read-only; already done)
- The deployed `optimoroute` source (version 8) is saved at
  `C:\Users\Mou\AppData\Local\Temp\claude\f--Kind-Contractors-job-management-system\b22053c3-abff-4f48-8623-48ce0381ad79\scratchpad\fn-backup\supabase\functions\` (copied out of the repo's tree; the repo was not touched).
- Baseline md5s of the two database functions are embedded in `02-apply-scoped-routes.sql` and `03-rollback-scoped-routes.sql`.

## Step A - May 2027 test month (DEV writes, approval needed)
Through the app, signed in as a DEV manager (`npm run dev`; `.env.local` points at DEV):
1. **Crews tab, May 2027:** four crew-days, Mon 10 - Thu 13 May: `ZZ Live Van A`, lead Tech 1 (the Feb set-up), no second person.
   (Writes 4 rows to `crew_days`.)
2. **Organise > Groups > Start the plan for May 2027** (writes 1 `route_plans` row and one `route_plan_stops` row per occurrence).
3. Setup > Building locations: nothing to do (the 20 test buildings are located; Water Gardens Harlow still is not - it will show as "not sent").
Expected: about 12 visits sendable; excluded with reasons: Harlow (no location), Forest View (details not approved).
**Cleanup afterwards:** a plan cannot be deleted (Route plans are kept) - cancel it on the Plan tab; delete the 4 crew-days.

## Step B - deploy the updated `optimoroute` function to DEV (approval needed)
```
npx supabase functions deploy optimoroute --remote=oewjoxttcxrgwhqcstqc --use-api
```
- Source: `supabase/functions/optimoroute/` + `_shared/` (adds the `provider` action, the Google path, price values for penalties).
- It keeps JWT verification on (as version 8 has). No secrets change, so it behaves exactly as OptimoRoute until Step E.
- Check: `npx supabase functions list --remote=oewjoxttcxrgwhqcstqc` shows `optimoroute` version 9. The Optimise dialog then shows the
  "OptimoRoute" badge (a manager's `provider` call answers `{"ok":true,"provider":"optimoroute","enabled":true}`).
- **Order matters:** deploy BEFORE opening the new Optimise dialog against DEV. With version 8 the dialog correctly says
  "Unable to determine active optimiser" and cannot start anything.
- **Rollback (restores version 8's behaviour):**
  ```
  cd "C:\Users\Mou\AppData\Local\Temp\claude\f--Kind-Contractors-job-management-system\b22053c3-abff-4f48-8623-48ce0381ad79\scratchpad\fn-backup"
  npx --prefix "F:\Kind Contractors\job_management_system" supabase functions deploy optimoroute --remote=oewjoxttcxrgwhqcstqc --use-api
  ```

## Step C - test the existing OptimoRoute workflow, provider setting UNSET (needs A and B)
Run the local app against DEV (`npm run dev`) as a DEV manager. `ROUTE_OPTIMISER_PROVIDER` must not exist (it does not, today).
1. Plan tab > Optimise routes: badge "OptimoRoute"; the old intro (no names, addresses, contacts or prices); "Keep each visit on its day" and
   "Check OptimoRoute set-up" present; start enabled.
2. "Check OptimoRoute set-up": key accepted; the van's driver id found.
3. Place the visits on the 4 crew days by hand (or drag), tick "Keep each visit on its day", **Optimise this week** (daily mode).
   This sends the approved test visits to OptimoRoute (orders are created in the OptimoRoute trial account, then deleted by the function).
4. Proposal appears: "Placed N of M eligible visits", grouped "Not sent to OptimoRoute", plan checks summary. Discard it once; start again; **Use this route**.
5. Routes view: the **OpenStreetMap** map, OptimoRoute wording, a driving path. No request to `maps.googleapis.com`.
6. Versions: "Before optimisation" and "Optimised route". (If Step D is not applied yet, applying wipes other days' estimates - expected, it is the old behaviour.)
Writes to DEV: one `optimisation_runs` row per start, placements on the May plan, plan revisions, OptimoRoute orders (removed).

## Step D - apply the scoped route-estimates migration to DEV, transactionally (approval needed)
Files (generated from the migration and the reviewed DEV state; tested on in-memory Postgres: guard refusal, apply, re-apply refused, rollback,
re-apply after rollback, an optimisation in progress blocking it):
```
npx supabase db query --remote=oewjoxttcxrgwhqcstqc --read-only -f docs/google-phase2/01-preflight-readonly.sql
npx supabase db query --remote=oewjoxttcxrgwhqcstqc --yes        -f docs/google-phase2/02-apply-scoped-routes.sql
npx supabase db query --remote=oewjoxttcxrgwhqcstqc --read-only -f docs/google-phase2/04-postcheck-readonly.sql
```
- `02` is ONE transaction (`begin ... commit`). It refuses (changing nothing) unless the two functions are exactly the reviewed ones, a
  `polyline` column exists, and no optimisation is `sending`/`planning`. After the migration it re-checks the new signature, the default,
  the grants and that only `apply_optimisation` asks for scoped mode; any failure rolls everything back.
- It changes functions only: no table, column or row. It is NOT recorded in `supabase_migrations.schema_migrations` (the routing migrations on DEV were applied by hand and are not recorded either).
- **Rollback** (restores both functions exactly; refuses unless the scoped version is installed):
  ```
  npx supabase db query --remote=oewjoxttcxrgwhqcstqc --yes -f docs/google-phase2/03-rollback-scoped-routes.sql
  ```
- After it: repeat Step C item 6 on a second week/day set and confirm the other day's route estimate (leave/back/driving) survives.

## Step E - the three Google secrets on DEV (approval needed)
```
npx supabase secrets set --remote=oewjoxttcxrgwhqcstqc ROUTE_OPTIMISER_PROVIDER=google GOOGLE_ROUTE_OPTIMISATION_ENABLED=true GOOGLE_RELAY_URL=https://route-optimization-relay-323192450085.europe-west2.run.app
```
- Take effect on the next request (the function reads them per request; no redeploy). **They are project-wide: while set, OptimoRoute cannot be used on DEV.**
  Finish Step C first.
- **Do not set** `GOOGLE_ROUTE_OPTIMISATION_ALLOW_REAL_DATA` (only `ZZ E2E` buildings may be sent) or `GOOGLE_ROUTE_OPTIMISATION_MAX_SHIPMENTS` (default 250).
- Check (names only, values are digests): `npx supabase secrets list --remote=oewjoxttcxrgwhqcstqc` shows the three names.
  The dialog now shows "Google" and the privacy text.
- **Undo (back to OptimoRoute at once):**
  ```
  npx supabase secrets unset --remote=oewjoxttcxrgwhqcstqc ROUTE_OPTIMISER_PROVIDER GOOGLE_ROUTE_OPTIMISATION_ENABLED GOOGLE_RELAY_URL
  ```
- Other off switches: remove `roles/routeoptimization.editor` from `jms-route-optimizer-dev` (see the earlier note), or switch `GOOGLE_ROUTE_OPTIMISATION_ENABLED` to anything but `true`.

## Step F - the restricted Google Maps browser key (approval needed)
Findings first (read-only):
- **Maps JavaScript API (`maps-backend`) is already enabled** on `kc-route-optimization-dev`; nothing to enable.
- **There is already a key, "Maps Platform API Key" (created 2026-12-10), with NO application restriction and 32 API targets including
  `routeoptimization.googleapis.com`. Do not use it in the browser.** A copy in a web page would let anyone call 32 billable APIs. It should be
  deleted or restricted (separate approval; confirm nothing uses it first).

Create a new, narrow key:
```
gcloud services api-keys create --project=kc-route-optimization-dev --display-name="jms-maps-browser-dev" --api-target=service=maps-backend.googleapis.com --allowed-referrers="http://localhost:5173/*,http://127.0.0.1:5173/*"
gcloud services api-keys list --project=kc-route-optimization-dev --filter="displayName=jms-maps-browser-dev" --format="value(name.basename())"
gcloud services api-keys get-key-string <KEY_ID> --project=kc-route-optimization-dev
```
(Add the port your dev server really uses to `--allowed-referrers`; later add the DEV site address. `gcloud` here is
`C:\Program Files (x86)\Google\Cloud SDK\google-cloud-sdk\bin\gcloud.cmd`.)
Then:
1. Put the key string in `.env.local` as `VITE_GOOGLE_MAPS_API_KEY=...` (git-ignored; never committed, never printed) and restart `npm run dev`.
2. Console: **APIs & Services > Maps JavaScript API > Quotas** - cap map loads per day (a few hundred). A budget alert does not stop spending; the quota does.
3. Verify the key's restrictions: `gcloud services api-keys describe <KEY_ID> --project=kc-route-optimization-dev` shows one browser referrer list and only `maps-backend.googleapis.com`.
4. Check a wrong site address is refused (the dialog shows "Google Maps refused to load...").
- **Undo:** `gcloud services api-keys delete <KEY_ID> --project=kc-route-optimization-dev` and clear the line in `.env.local`.

## Step G - the first Google test (approval for EACH Google call)
Only after A-F: Optimise dialog (Google badge) on the May plan, one start, review the proposal, apply it, check the Routes view on the
Google map (no OpenStreetMap requests), versions, other days' estimates preserved. A start is billed as shipments (Fleet Routing SKU if two or more vehicles);
the relay's own limits (3 starts a minute, 2,000 visits a day) and the quota/budget remain the backstops.
