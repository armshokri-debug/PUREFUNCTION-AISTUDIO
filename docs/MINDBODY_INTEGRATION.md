# Mindbody integration — design + read-only prototype

Status: **prototype, feature-flagged OFF, not deployed, no production change.**
Site: Pure Function Mindbody **673062**. App: Supabase (self-hosted Contabo),
invite-only coach/client profiles, `public.clients` JSONB documents.

## What "use Mindbody through the app" can mean, in safe order

1. **Read-only coach view (this prototype):** clients, class schedule
   (Pure Strength / Pure Stability), staff appointments (consultations/private),
   sales ($55 trial purchases) pulled server-side into the coach workspace.
2. **Identity link:** match Mindbody client ↔ app client by exact email,
   coach confirms ambiguous cases. Stored in `mindbody_client_links`
   (proposal SQL, not applied).
3. **Client view:** a linked client sees their own upcoming classes/appointments
   and remaining sessions. Needs a narrow server projection — never raw
   Mindbody payloads, never other clients.
4. **Writes (later, separate approval each):** book/cancel class, book
   consultation, check-in. Payment/checkout stays on Mindbody hosted pages;
   the app never touches card data. Consumer-booking fees may apply
   ($15/location/integration + $1.30/class + $2.50/appointment per portal
   pricing summaries — confirm in portal before enabling any booking write).

## Architecture

```
iOS/web app (no secrets, VITE_ENABLE_MINDBODY=false)
  -> Supabase Edge Function `mindbody-sync` (coach JWT verified, role=coach)
       env: MINDBODY_SYNC_ENABLED=false (default; 404 when off)
            MINDBODY_MODE=mock|sandbox|live
            MINDBODY_API_KEY / MINDBODY_SITE_ID=673062
            MINDBODY_USERNAME / MINDBODY_PASSWORD (dedicated staff/source user)
       -> POST https://api.mindbodyonline.com/public/v6/usertoken/issue
       -> GET  /client/clients | /class/classes
               /appointment/staffappointments | /sale/sales
  <- normalized JSON, limit capped at 200, no secrets echoed
```

Mindbody requires API calls from back-end servers only (keys cannot live in a
mobile app/browser). Headers: `Api-Key`, `SiteId`, `Authorization: <staff
token>`, `User-Agent`. Sandbox site is `-99` and is forced in sandbox mode so
a misconfigured live site id can never be hit during testing.

Auth mapping: app identity stays Supabase Auth + `profiles.role`. Mindbody
staff token is a server credential, not a user login. Clients never get a
Mindbody token in phase 1–2. (Mindbody also has a consumer/client auth flow;
only needed if clients book as themselves in phase 4 — evaluate then, it has
separate fees and consent implications.)

Sync strategy: on-demand coach refresh first (few calls, inside free tier).
Webhooks API is a separate Mindbody product (events not counted as API calls)
— phase 3 candidate for near-real-time class/booking changes. No polling cron
until call volume is measured. Cache only link table + sync-run audit;
class/sales payloads are read-through, not mirrored, until a concrete screen
needs history.

## Cost model

Developer-portal pricing summaries (Nov 2026, verify in portal): $0.002/call,
free under 5,000 calls/billing cycle, sandbox free, month-to-month. Older FAQ
says 1,000 calls/day then 1/3¢ — conflicting; confirm at signup. At coach
refresh volume (tens of calls/day) expected **$0/month**, but a billing card
is required for Go Live regardless. Fees bill to the **developer account
holder**, so the account must be Pure Function's, not an individual's.

## Gates before anything live (Hamoon approvals)

1. Create Mindbody **developer account in Pure Function business name/email**
   (SourceName is permanent). Jimmy can drive, Hamoon owns.
2. **Go Live request + billing card on file** (Hamoon's card decision;
   review reported 2 business days to ~30 days — plan for the long end).
3. **Site activation:** Hamoon (owner) opens activation link / enters code in
   Mindbody Manager Tools → Add Ons → API Integrations for site 673062.
4. Dedicated least-privilege staff/source credentials stored only in server
   env (Contabo Edge Function secrets), never chat/repo/VITE_*.
5. Owner approval to deploy `mindbody-sync` Edge Function + apply link-table
   SQL proposal + flip `MINDBODY_SYNC_ENABLED=true` (mock → sandbox → live).
6. Privacy/App Store: update privacy labels if Mindbody health/visit data is
   displayed in-app; client consent for linking accounts.

## What this PR contains

- `supabase/functions/mindbody-sync/` — coach-only, read-only, mock default.
- `src/lib/mindbody.ts` — flag (off) + exact-email matching, ambiguity-safe.
- `supabase/proposals/mindbody_link_tables.sql` — proposal only, not applied.
- Tests for flag-off 404, coach gate, mock no-network, no write actions,
  live-without-secrets refusal, sandbox site forcing, limit cap, matching.

## Explicitly not done

No developer signup, no card, no activation, no Edge Function deploy, no SQL
applied, no production DB/server change, no Mindbody writes, no UI surface.
