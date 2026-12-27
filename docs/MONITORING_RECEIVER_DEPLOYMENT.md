# Monitoring receiver deployment (Contabo)

Status: **designed and tested, not deployed.** Nothing in this document has been executed, no host, domain, certificate or token was created, and no route was opened. Deployment is an owner decision and needs explicit approval. Supabase, the published site and the Contabo host are unchanged.

The receiver is `server/monitor/receiver.mjs` (entry point `serve.mjs`, image `Dockerfile`). It is dependency-free Node 22, keeps everything in memory, writes no file, has no database and needs no Supabase change.

## What it accepts and what it exposes

- `POST /events`: the only public route. Body `{ "version": 3, "events": [...] }`, at most 64 kB and 50 events. Every field is validated against the same closed allowlists as the app: release (7–40 character commit hash or `dev`), build, role, category, code, error class, counted numbers and times, online flag. An unknown field, an unknown code, a wrong version or an oversized body is refused with a fixed reason code; the offending value is never echoed and never stored.
- `GET /admin/events`: **administrator only**, requires `Authorization: Bearer <MONITOR_ADMIN_TOKEN>`; returns the retained events and counters (accepted, rejected, rate-limited, dropped, retained).
- `GET /healthz`: no data, no authentication, for the container health check.

Abuse controls: one request window per client address (60 requests and 1,000 events per minute by default, configurable), a 64 kB body cap, a 50-event batch cap, a 15-second request timeout, and a bounded retention (2,000 events and 24 hours by default; 5,000 maximum). The per-address counters live in memory only; no address is stored with an event and no payload is ever logged.

The app posts with `credentials: 'omit'`, `referrerPolicy: 'no-referrer'` and `keepalive`. There is **no secret in the browser bundle**, so the ingest route accepts anonymous batches by default and is bounded by the controls above. Setting `MONITOR_INGEST_TOKEN` makes the app fail closed unless a token is provided, and the app does not send one today: configure it only together with a reviewed way to give the app that token.

## Contabo requirements (for the owner to approve and perform)

1. A host with a public address, Node 22 or Docker, and nothing else of the coaching stack on the same port.
2. TLS terminated in front of the receiver (Caddy, nginx or a Contabo-managed proxy) for a hostname you own; the receiver itself listens on `127.0.0.1:8099` and is never published directly. The app refuses any endpoint that is not `https`.
3. Firewall: allow 443 from the internet, allow `22` only from your own address, publish no other port.
4. Secrets: generate two 32-byte hex tokens with `openssl rand -hex 32`. Keep them in a private environment file readable only by the service user (`chmod 600`, owner root). Never commit them, never paste them in a chat or in a settings screen.
5. Administrator access: `GET /admin/events` over the same TLS hostname, restricted with the reverse proxy to your own address or a private network, **and** the bearer token. No public listing, no unauthenticated read.
6. Resource limits: 128 MB memory, 0.25 CPU, `NODE_ENV=production`, the container running as the non-root `node` user with a read-only root filesystem and no volumes.
7. Logs: the receiver logs nothing per request. Keep the container's small stdout (start and stop only) and rotate it with the host's log rotation.
8. Data: memory only, so a restart loses the events. Do not add a database without a reviewed migration and explicit approval; there is no back-up requirement because there is no stored personal data.
9. Monitoring: the health check comes from the image; alert on a failing health check and on `GET /admin/events` returning a rising `rejected` or `rateLimited` counter.

## Wiring the app (owner approval only)

1. Build with `VITE_ERROR_ENDPOINT=https://<approved-host>/events` — nothing else changes; the app already refuses a non-https endpoint.
2. Rebuild, run the full validation, and deploy through the reviewed Deploy workflow with a main SHA.
3. Check `GET /admin/events` once and confirm events arrive with a release stamp equal to that commit hash.
4. To stop remote delivery, rebuild without the variable; events then stay in the browser and reach nobody.

## What this does not solve

- No retention before the receiver, no alerting, no grouping across releases and no on-call path.
- No stack, screen name or request id in an event, which limits diagnosis.
- The receiver was tested on loopback with synthetic payloads, not on a real host through a real proxy.
- The app's own transport is still unverified against a real Contabo endpoint.

## Final independent acceptance constraints

- Configure `MONITOR_ALLOWED_ORIGINS` with the exact approved frontend origins (for example `https://app.pure-function.com` or the GitHub Pages origin, without a path). Browser JSON POST preflights are supported only on `/events`; admin responses never enable CORS. Origin validation is not authentication; non-browser clients may forge or omit Origin.
- Reverse proxy must expose only `/events` (POST/OPTIONS) publicly, reject oversized bodies, impose a global and per-client rate limit, and disable request/response-body and access logging for this path. Keep `/admin/events` reachable only via a private or SSH-tunnel path and the separate bearer token. The receiver deliberately trusts only its socket peer (not arbitrary forwarded IP headers); behind a proxy its default budget is shared, so the proxy's independent limits are essential. Do not configure production until approved.
- Retention age is based on server receipt time, not browser-supplied event timestamps. A periodic sweep removes expired records even while idle. In-memory data can still disappear on restart. Client delivery limits are rolling and survive account transitions; cancelled in-flight batches are classified as unconfirmed/failed (the receiver may already have accepted them), never retried. No guarantee of lossless telemetry.

## Private aggregate reporting (review candidate)

The existing administrator bearer token also protects `GET /admin/summary`
(JSON, reportVersion 1) and `GET /admin/report` (downloadable static HTML).
Both are read-only, no-store, have no CORS, and are **not** public proxy routes.
No browser token is embedded and the report has no script, network requests,
or external resources. Obtain it only through owner-approved private access;
do not publish it or send the token to the application. The proxy rehearsal
checks both report paths return 404 even with valid admin authorization.

The report summarizes retained records by category, role and top 20
category/code/release/role/build groups, plus rolling 15-minute, 1-hour and
24-hour receipt windows. Occurrences sum each submitted `count` delta, not
the cumulative `total`; timestamps for windows come from server receipt, not
client clocks. Counter totals cover the receiver process lifetime. Expired or
evicted records are excluded. Reports are best-effort untrusted telemetry,
not unique users, delivery guarantees, incident counts or proof of health.
No persistence, alarm delivery, placement on the host, DNS, SQL or signed
application release change is part of this candidate.
