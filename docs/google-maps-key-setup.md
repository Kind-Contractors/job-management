# Google Maps browser key (the maps in Route Planning)

Written 2026-12-11. **Nothing in this document has been done.** No key exists yet, no Google API was enabled or called while writing
the code, and no setting was changed anywhere.

## Why a key is needed
Every map in Route Planning is a **Google map** (updated 2026-12-14): Organise > Routes (Google results, hand-made plans, older
OptimoRoute plans and saved versions) and Organise > Groups. OpenStreetMap / Leaflet is no longer used anywhere in the app. The Google
map is the Maps JavaScript API, which runs in the manager's browser and so needs a **browser key**. A browser key is public (anyone can
read it in the page), exactly like the Supabase publishable key. What makes it safe is its **restrictions**, set in the Google Cloud
console.

Without the key the app still works: the maps are replaced by a message, and the lists (routes, visits, groups) keep working.

This key is **not** used for the Route Optimization relay (that uses the Cloud Run service's own identity and no key) and must never
be reused for it.

## Create and restrict the key (Google Cloud console)
1. Pick the project to bill Maps usage to. Use the DEV project (`kc-route-optimization-dev`) while testing.
2. **APIs & Services > Library:** enable **Maps JavaScript API** (this is a billable API; see the budget note below).
3. **APIs & Services > Credentials > Create credentials > API key.** Name it `jms-maps-browser-dev`.
4. **Application restrictions: Websites (HTTP referrers).** Add only:
   - `http://localhost:5173/*` (the local dev server; add the port you use)
   - the DEV site address, e.g. `https://<dev-site>/*`
   - later, and only when real data is approved: the production site address.
5. **API restrictions: Restrict key > Maps JavaScript API** only. Nothing else.
6. **Quotas** (APIs & Services > Maps JavaScript API > Quotas): set a daily cap on map loads well above real use (a few hundred) so a
   leaked key cannot run up a bill.
7. **Billing > Budgets & alerts:** a small monthly budget for the project with email alerts (a budget alerts, it does not stop spending;
   the quota in step 6 is what stops it).

## Give it to the app
- Local: put `VITE_GOOGLE_MAPS_API_KEY=<the key>` in `.env.local` (never commit it; `.env.example` shows the name only).
- Netlify (later): add the same variable for the right context. The key is baked in at build time.

## What the app does with it
- The script `https://maps.googleapis.com/maps/api/js` is loaded only when a Google result is shown on the Routes view.
- Stops are numbered markers; the visits of each crew are joined in order with **dashed straight lines drawn in the browser from the
  stops' own coordinates**. Google road paths are **not requested and not stored** (the relay sends `populatePolylines: false`).
- If Google refuses the key (wrong website address, API not enabled, billing off) the manager sees a clear message instead of a blank map.

## Still to decide before real data
Whether the Google Maps Platform terms allow us to keep Google-derived times and distances in our own database, and how long Google
keeps what it is sent. See the integration review.
