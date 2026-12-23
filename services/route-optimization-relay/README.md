# route-optimization-relay (DEV only)

A small Cloud Run service that is the **only** way JMS reaches Google's Route Optimization API. It has no keys: Google is called
with the service's **attached identity** (`jms-route-optimizer-dev`) from the Cloud Run metadata server. All JMS logic — what may be
sent, crew eligibility, the 250-visit cap, test-data restriction, idempotency, checking the answer, proposals — stays in the
`optimoroute` Supabase Edge Function, which calls this relay with the **caller's own Supabase session**.

```
Browser ──► Edge Function `optimoroute` (ROUTE_OPTIMISER_PROVIDER=google) ──► this relay ──► routeoptimization.googleapis.com
            assertManager, kill switch, safeguards,          verifies the session, checks the caller is an
            builds the model, checks the answer               active manager NOW, then calls Google with its
                                                              own identity + X-Goog-User-Project
```

## What it exposes

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/v1/optimize` | Start one long-running optimisation. Requires `Idempotency-Key: <lower-case uuid>`. Body `{ model, options? }` (`options.considerRoadTraffic` only). Returns `202 { ok, operationId, done, replayed }`. |
| `GET` | `/v1/operations/{operationId}` | Read that optimisation: `{ ok, operationId, done, error, response }`. |

Everything else is `404`/`405`. The Google project comes from configuration, never from the request.

Google calls (Route Optimization REST reference, v1):
- start: `POST https://routeoptimization.googleapis.com/v1/projects/<GOOGLE_PROJECT_ID>/locations/-:optimizeToursLongRunning`
  (`parent` must be `projects/{project-id}` or `projects/{project-id}/locations/-`; "Regional `{location-id}` values are not
  supported"). Google returns an Operation named `<parent>/operations/<id>`.
- poll: `GET https://routeoptimization.googleapis.com/v1/projects/<GOOGLE_PROJECT_ID>/locations/<location>/operations/<id>`, with the
  location and id exactly as Google returned them. The relay hands these out as `operationId = "<location>~<id>"`, checks both
  strictly, and always uses its own project.
- `populatePolylines` is always `false`: no road paths are requested (see *Displaying routes*).

## Security controls

- **Session:** `Authorization: Bearer <Supabase access token>`, verified locally: ES256 only, signature against
  `<SUPABASE_URL>/auth/v1/.well-known/jwks.json` (cached 10 min; an unknown key id refetches at most once a minute), exact issuer,
  `aud=authenticated`, `role=authenticated`, UUID `sub`, `exp`/`iat`/`nbf` with 30 s skew. HS256, `none`, foreign keys and the
  production issuer are refused.
- **Permission on every request:** `GET /rest/v1/app_users?id=eq.<sub>` with the caller's own token and the public publishable key
  (the same check and RLS as the Edge Functions' `assertManager`). Must be `role=manager`, `is_active=true`. Never cached.
- **Fixed purpose:** strict allow-list of the model fields JMS builds (no `parent`, project, matrices, pickups, other options);
  at most 250 shipments, 120 vehicles, a 16-day horizon; numbers, coordinates, durations and times range-checked.
- **Limits:** body ≤ 2 MB (declared or streamed); 3 starts and 120 polls per manager per minute, 600 requests per minute in total
  (`429` + `Retry-After`); at most 2,000 visits sent to Google per UTC day across all managers (`429 DAILY_LIMIT`; a start Google
  refuses is given back; the count resets on restart, so a Google Cloud quota / budget alert is the outer limit); Google calls time out after 30 s, Supabase after 5 s; Node drops slow clients (headers 10 s, request 60 s).
- **Idempotency:** same key + same caller + same body returns the first optimisation (also for concurrent duplicates); a reused key for
  anything else is `409`. Held in memory, so the service runs with `--max-instances=1`. The durable guarantee is the Edge Function's
  unique `optimisation_runs.request_id`.
- **Google:** token from the metadata server (kept in memory until 60 s before expiry), `X-Goog-User-Project: <GOOGLE_PROJECT_ID>`.
  Errors are mapped to plain codes (`GOOGLE_REJECTED`, `QUOTA_PROJECT_PERMISSION`, `GOOGLE_PERMISSION`, `GOOGLE_RATE_LIMITED`,
  `GOOGLE_UNAVAILABLE`, `GOOGLE_TIMEOUT`, `GOOGLE_UNREACHABLE`, `GOOGLE_IDENTITY_UNAVAILABLE`).
- **DEV only:** refuses to start for the production Supabase ref, for any Google project other than `kc-route-optimization-dev`,
  or when `EXPECTED_SUPABASE_REF` does not match `SUPABASE_URL`.
- **Logging:** one JSON line per request (route, method, status, code, user id, ms). Never tokens, models or Google's answers.
- **No dependencies:** built into one file with the repository's esbuild; the image is `node:22-slim` running as `node`.

Tests: `tests/routeOptimizationRelay.test.ts` (relay), `tests/googleRouteMapping.test.ts` (model and answer),
`tests/googleOptimisationFunction.test.ts` (Edge Function Google path). Run `npm test`.

## Configuration (environment variables — none are secret)

| Variable | DEV value |
|---|---|
| `SUPABASE_URL` | `https://oewjoxttcxrgwhqcstqc.supabase.co` |
| `EXPECTED_SUPABASE_REF` | `oewjoxttcxrgwhqcstqc` |
| `SUPABASE_PUBLISHABLE_KEY` | DEV's public anon / publishable key (the same one the web app ships) |
| `GOOGLE_PROJECT_ID` | `kc-route-optimization-dev` |

Optional limits: `MAX_BODY_BYTES`, `MAX_SHIPMENTS` (≤ 250), `MAX_SHIPMENTS_PER_DAY` (default 2000), `MAX_VEHICLES`, `MAX_HORIZON_DAYS`, `STARTS_PER_MINUTE_PER_USER`,
`POLLS_PER_MINUTE_PER_USER`, `REQUESTS_PER_MINUTE_TOTAL`, `SOLVER_TIMEOUT_SECONDS` (default 60), `GOOGLE_TIMEOUT_MS`, `SUPABASE_TIMEOUT_MS`.

## Displaying routes

JMS's route maps use OpenStreetMap tiles (Leaflet). Google's terms treat API results as "Google Maps Content" and restrict using it
with non-Google maps (Google Maps Platform Terms, section 3.2.3); the Route Optimization policy also says not to create content based
on Google Maps Content, to attribute it as Google Maps, and allows caching coordinates for 30 days only. Until the exact terms are
confirmed, this integration is conservative:

- No road geometry from Google: `populatePolylines` is `false`, and a Google proposal's `polyline` is always `null`, so nothing Google
  drew is ever stored in `route_plan_routes.polyline` or drawn on the OpenStreetMap map.
- Google-optimised routes are hidden from the OpenStreetMap map entirely (see *Displaying routes on the map* below).
- A compliant road-path display would be a Google Maps JavaScript API map (with Google's attribution) for Google-optimised routes,
  with `populatePolylines` switched back on only for that.

## Cost controls

- In the relay: 3 starts a minute per manager, 120 polls a minute per manager, 600 requests a minute in total, and **2,000 visits
  a day** across all managers. These counts live **in memory**: they reset at midnight UTC **and whenever the Cloud Run instance
  restarts** (new revision, scale to zero, crash). They limit a stolen session or a bug; they are not an accounting record.
- In Google Cloud (set by a project Owner before the first real optimisation):
  - **Budget alert** (Billing > Budgets & alerts > Create budget; scope: project `kc-route-optimization-dev`; a small monthly
    amount; alerts at 50 %, 90 % and 100 % of actual and forecast spend). A budget alert only sends e-mails - it does **not** stop
    spending.
  - **Route Optimization API quota** (APIs & Services > Route Optimization API > Quotas & System Limits): lower the request quotas
    listed there (per minute / per day, as available) to a small value. A quota is a hard limit: requests above it are refused.

## Displaying routes on the map

The Routes map (OpenStreetMap) never draws Google results: a Google proposal is not drawn, and once a Google optimisation has been
applied to a plan, that plan's routes and saved versions are not drawn either (the list beside the map still shows the order and
times). Unknown or failed checks also hide the map. OptimoRoute-only plans are drawn exactly as before. See
`src/lib/routeView.ts` (`routesMapAllowed`) and `tests/googleRoutesHiddenOnMap.test.ts`.

## Deployment preparation (NOT done yet — each step needs approval)

1. **Effective organisation policy** (read-only). The Google Cloud CLI is not installed on the development PC: run these in Cloud
   Shell (console, top right), or read the same policies in the console under IAM & Admin > Organization policies (filter by name,
   open each, read "Effective policy"). If a command asks to enable an API, answer **no** and use the console instead.
   ```
   gcloud org-policies describe run.managed.requireInvokerIam --project=kc-route-optimization-dev --effective
   gcloud org-policies describe constraints/run.requireInvokerIam --project=kc-route-optimization-dev --effective
   gcloud org-policies describe iam.disableServiceAccountKeyCreation --project=kc-route-optimization-dev --effective
   ```
   The first two must not be enforced (the service must be reachable without Google sign-in; the relay does its own checks).
   The third stays enforced — nothing here needs a key.
2. **APIs:** `run.googleapis.com`, `cloudbuild.googleapis.com`, `artifactregistry.googleapis.com` (Route Optimization is already on).
3. **Service account permission for `X-Goog-User-Project`:**
   ```
   gcloud projects add-iam-policy-binding kc-route-optimization-dev \
     --member="serviceAccount:jms-route-optimizer-dev@kc-route-optimization-dev.iam.gserviceaccount.com" \
     --role="roles/serviceusage.serviceUsageConsumer"
   ```
   (`roles/routeoptimization.editor` does not include `serviceusage.services.use`.) Verify:
   `gcloud projects get-iam-policy kc-route-optimization-dev --flatten=bindings[].members --filter="bindings.members:jms-route-optimizer-dev" --format="table(bindings.role)"`
   should list `roles/routeoptimization.editor` and `roles/serviceusage.serviceUsageConsumer` only.
4. **Deployer** (the person running the deploy): `roles/run.admin`, `roles/iam.serviceAccountUser` on `jms-route-optimizer-dev`,
   and permission to build from source (`roles/cloudbuild.builds.editor`, `roles/artifactregistry.writer`).
5. **Build and deploy.** The relay source is not on GitHub yet and the Google Cloud CLI is not on the development PC, so: build
   `dist/server.mjs` on the PC (`node services/route-optimization-relay/build.mjs`), then in Cloud Shell create a folder
   `route-optimization-relay` and upload exactly three files into it, keeping the layout - `Dockerfile`, `.gcloudignore` and
   `dist/server.mjs` - and run from inside that folder:
   ```
   gcloud run deploy route-optimization-relay      --project=kc-route-optimization-dev --region=europe-west2 --source=.      --service-account=jms-route-optimizer-dev@kc-route-optimization-dev.iam.gserviceaccount.com      --no-invoker-iam-check --ingress=all      --max-instances=1 --min-instances=0 --concurrency=20 --timeout=60 --cpu=1 --memory=256Mi      --set-env-vars=SUPABASE_URL=https://oewjoxttcxrgwhqcstqc.supabase.co,EXPECTED_SUPABASE_REF=oewjoxttcxrgwhqcstqc,GOOGLE_PROJECT_ID=kc-route-optimization-dev,SUPABASE_PUBLISHABLE_KEY=<DEV publishable or anon key>
   ```
   The build runs as the project's default build service account (`323192450085-compute@developer.gserviceaccount.com`, which has
   `roles/run.builder`). Check the uploaded `server.mjs` matches the PC's (`sha256sum dist/server.mjs`).
6. **Edge Function (DEV secrets, then deploy `optimoroute`):** `ROUTE_OPTIMISER_PROVIDER=google`,
   `GOOGLE_ROUTE_OPTIMISATION_ENABLED=true`, `GOOGLE_RELAY_URL=https://route-optimization-relay-....run.app`. Optional:
   `GOOGLE_ROUTE_OPTIMISATION_ALLOW_REAL_DATA` (leave unset: test records only), `GOOGLE_ROUTE_OPTIMISATION_MAX_SHIPMENTS`.
   Setting the provider to `google` switches DEV's optimisation from OptimoRoute to Google; unset it to switch back.
7. **Check:** an unauthenticated `GET /v1/operations/x` returns `401`; a ZZ E2E optimisation on DEV returns a proposal.
