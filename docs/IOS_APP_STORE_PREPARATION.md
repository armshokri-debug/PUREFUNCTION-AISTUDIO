# Pure Function Training — isolated iOS prototype

Status: preparation only. This branch does not publish or deploy anything.
Baseline: 1ede3a3625896b5c0b365238499701e7242e9a73.
Reuse React, TypeScript, Vite and the existing server-side role and RLS
contracts. Do not treat the historical hosted Supabase project as current
production, do not relax authorization, do not change production data or run
production migrations. The current host inventory and verified backup/restore
remain independent gates.

## Prototype build and staging

Use Node 22 or later and the existing locked dependency install:
`npm ci --legacy-peer-deps`. Standard `npm run build` remains a web/PWA
build. `npm test` first runs the existing unit suite, then iOS build policy,
synthetic stage/asset tests, and actual Vite bundle/stage checks using empty
or synthetic backend settings and disposable output directories. These checks
do not generate or run a native Xcode project.

- `npm run build:ios:demo` builds with no cloud or monitoring configuration.
  Use only synthetic local sample data in this mode.
- `npm run build:ios:cloud` requires a verified HTTPS backend plus an anon
  or publishable key (never a service-role key), and rejects the historical
  hosted production origin and unreviewed telemetry. Until device and security
  acceptance, use only an approved isolated synthetic backend; do not point
  this prototype at live client records.
- Stage only a reviewed native-mode build. It must carry the native HTML marker.
  It is bundled locally, without a remote server URL or allowNavigation.
  The stage tool excludes the PWA service worker/manifest, unrelated backup
  site and source maps and refuses credential files, links or existing targets.
  The policy removes PWA install-only prompts and restores accessible zoom.

Example, from repository root, in a fresh disposable target:

```sh
npm run build:ios:demo
node scripts/ios/stage-ios.mjs dist-ios-demo ../pf-native-preview com.purefunctionfitness.training
cd ../pf-native-preview
npm install --no-audit --no-fund
npm run ios:add
npm run ios:icon
npm run ios:sync
npm run ios:open
```

The bundle identifier is a candidate, not a registered ID. Review supported
Capacitor releases and security advisories before installing pinned 8.7.2
dependencies or generating the first Xcode native project; review and retain
the generated lockfile. Use a compatible local Mac/Xcode installation.
The current existing brand icon is converted from the repository's opaque
maskable PNG to 1024x1024 RGB. The icon installer accepts an expected single
universal icon catalog; if Xcode generates another catalog format, stop and
review rather than overwrite it.

## Gates before a production iOS build

1. Verify ownership, approved current backend, encrypted current database,
   Auth/storage backup and isolated restore. Keep production intact.
2. Implement secure native authentication and account deletion initiation;
   verified universal links/invitations and password recovery, secure
   credentials and private draft storage, sign-out cleanup, narrow CORS,
   correct TLS/ATS and no unsafe WebView bridge navigation.
3. Run actual native simulator and physical iPhone tests, accessibility and
   lifecycle acceptance, all client and trainer feature flows (workouts,
   programs, assessment/ROM, body composition, notes, progress, goals,
   food diary, messaging and shared roster scope), negative authorization
   checks and secure media handling. Preserve versioned sync and role boundaries.
   Add relevant native functionality, not a remote website shortcut.
4. Review native and third-party SDK permissions, privacy manifests, required
   reason APIs, real data handling and retention, public support/privacy links,
   and accurate App Store privacy disclosures. Use no real records for
   screenshots or reviewer access; isolate a synthetic trainer and client.
5. Verify distinct Apple Developer team, bundle identifier, current SDK upload
   rules, native icon/screenshots and signing. TestFlight first; no production
   rollout or public App Store release without owner approval. No additional
   paid development tool or hosting service is authorized.

This source-only prototype is not a native build or a release. The full web
validation and new bundle test must pass before review; independently verify
native behavior on Xcode and iPhone.
