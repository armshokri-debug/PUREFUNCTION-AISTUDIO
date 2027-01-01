# Pure Function Training — iOS / Android app

Native shell (Capacitor) around the existing Vite/React app. One codebase:
the web/PWA at https://app.pure-function.com/ keeps working unchanged, and the
same `dist` bundle ships inside the iOS and Android apps.

- App name: **Pure Function Training**
- Bundle / application ID: **com.purefunctionfitness.training**
- Apple ID: **6854924921**
- Developer team: **Pure Function Inc** (Team ID `CLAWFR5UHS`), renewal
  2027-12-31. Free Apps Agreement active; Paid Apps Agreement unsigned —
  fine for a free app with no in-app purchases.
- App Store Connect record already exists: iOS 1.0, **Prepare for
  Submission**, no build selected yet (verified 2026-12-31).
- The separate live app "Pure Function Fitness Center"
  (`com.fitnessmobileapps.bmapp673062`) is a different product. Do not touch
  it.

## What is in the repo

- `capacitor.config.ts` — appId/appName above, `webDir: dist`, splash,
  keyboard and push presentation settings.
- `ios/` — Xcode project (Swift Package Manager plugins, iOS 16+,
  iPhone + iPad). `Info.plist` carries camera/photo usage descriptions,
  `remote-notification` background mode and the non-exempt-encryption
  declaration (`ITSAppUsesNonExemptEncryption = false` — the app only uses
  standard HTTPS). `App.entitlements` declares `aps-environment` for push;
  Xcode automatic signing rewrites it to `production` for App Store archives.
- `android/` — Android Studio project (minSdk 26, target/compile SDK 37).
  Manifest permissions: INTERNET, ACCESS_NETWORK_STATE, CAMERA,
  POST_NOTIFICATIONS, VIBRATE; camera hardware not required.
- `src/lib/native.ts` — guarded native init, a no-op on web:
  status bar, keyboard resize/accessory bar, splash hide, Android back
  button, app-state and network awareness (`pf:app-state` / `pf:network`
  events + `data-pf-*` attributes), push listeners, and exported helpers
  `requestPushNotifications()`, `capturePhoto()`, `hapticTap()`.
  Push permission is **never** prompted on launch; call
  `requestPushNotifications()` from a user action (e.g. a settings toggle).
  Registration only stores the device token locally (Preferences key
  `pf.pushToken`); there is no backend push sender yet.
- Binary mobile assets are **generated, not committed** (gitignored):
  `resources/icon.png` (1024×1024), `resources/splash*.png` (2732×2732),
  every iOS/Android icon+splash size, and the Gradle wrapper jar.
  `scripts/generate-mobile-assets.mjs` rebuilds them all from the tracked
  `public/icons/icon-512.png` (plus `@capacitor/assets`); the wrapper jar
  is fetched for the Gradle version in `gradle-wrapper.properties`.
  **Run `npm run cap:assets:generate` after `npm ci`, before
  `npm run cap:sync`, any Xcode/Android Studio build, and in CI native
  jobs** — a fresh clone has no app icons until you do.
- The service worker registers only on web; the native app ships its bundle
  locally.

## Build-time environment

The native bundle is built exactly like the web bundle. Supply the existing
variables at build time; never commit real values:

```bash
VITE_SUPABASE_URL=<production supabase url> \
VITE_SUPABASE_ANON_KEY=<publishable/anon key only> \
npm run cap:sync
```

Only the publishable (anon) key may ship in the app. Never put a service-role
key in a `VITE_` variable. Without the variables the app runs on local sample
data — that build must never be submitted.

## Day-to-day commands

```bash
npm ci --legacy-peer-deps
npm run lint && npm test && npm run build
npm run cap:sync          # build + sync iOS and Android
npm run ios:open          # open Xcode (Mac only)
npm run android:open      # open Android Studio
npm run cap:assets:generate  # REQUIRED first on a fresh clone: icons/splash/wrapper jar
npm run cap:assets        # platform sizes only, from existing resources/
```

## TestFlight from CI (no Mac / Xcode needed)

`.github/workflows/ios-testflight.yml` builds, signs and uploads to
TestFlight on a GitHub macOS runner. It is **manual only**
(`workflow_dispatch`) — merges never ship a build by accident. Signing is
automatic (`ios/ExportOptions.plist`, team `CLAWFR5UHS`) using an App Store
Connect API key; Xcode registers/updates the App ID and provisioning
profile itself (`-allowProvisioningUpdates`). The build number is the
workflow run number, so every upload is unique. The workflow refuses to
run if any secret below is missing, so a sample-data build can never ship.

### One-time setup: create the App Store Connect API key (account owner)

1. Go to https://appstoreconnect.apple.com → **Users and Access** →
   **Integrations** tab → **App Store Connect API**.
2. If prompted, request API access (account holder approval).
3. Click **+** / **Generate API Key**, name it e.g. `GitHub TestFlight CI`,
   role **App Manager** (Admin also works; App Manager is enough for
   signing + upload).
4. Download the `.p8` file — Apple allows downloading it **only once**.
   Note the **Key ID** shown next to it and the **Issuer ID** at the top
   of the page.

### One-time setup: add the GitHub secrets

Repository → **Settings** → **Secrets and variables** → **Actions** →
**New repository secret**. Add exactly these five:

| Secret | Value |
| --- | --- |
| `APP_STORE_CONNECT_API_KEY_ID` | Key ID from the API key page |
| `APP_STORE_CONNECT_ISSUER_ID` | Issuer ID from the API key page |
| `APP_STORE_CONNECT_API_KEY_P8` | The `.p8` file, base64-encoded on one line: `base64 -i AuthKey_XXXX.p8 \| tr -d '\n'` |
| `VITE_SUPABASE_URL` | Production Supabase URL (same value the web build uses) |
| `VITE_SUPABASE_ANON_KEY` | Publishable/anon key only — never the service-role key |

Keep the downloaded `.p8` in a password manager as the backup; never commit
it or paste it anywhere else.

### Run it

Repository → **Actions** → **iOS TestFlight** → **Run workflow** (branch:
`main`; marketing version optional — blank keeps 1.0). The job lints,
tests, generates icons, builds with the production environment, archives,
exports and uploads. A green run means Apple accepted the upload; the
build then appears under App Store Connect → Pure Function Training →
**TestFlight** after a few minutes of processing.

### TestFlight internal testing

1. App Store Connect → **Pure Function Training** → **TestFlight** tab.
2. When the build finishes processing, answer the export-compliance
   question if asked (standard HTTPS only — matches the Info.plist
   declaration).
3. **Internal Testing** → create/select a group → add testers (owner +
   coaches; internal testers must be App Store Connect users) → enable
   the build for the group.
4. Testers install the **TestFlight** app on iPhone, accept the invite,
   and install Pure Function Training. Run a real coach + client login
   against production data before any external testing (external groups
   need Beta App Review).

## Remaining path to the App Store (iOS first)

Signing/upload is handled by the TestFlight CI workflow above (macOS
runner); a personal Mac with Xcode is only a fallback. The Linux dev
environment cannot compile or sign iOS.

1. **App Store Connect housekeeping (owner, web):** clear the two pending
   notices on the account — EU trader status declaration and the updated
   age-rating questionnaire. Confirm the "Pure Function Training" 1.0
   record, category (Health & Fitness), and price (Free).
2. **Signing:** automatic, team **Pure Function Inc** (`CLAWFR5UHS`),
   bundle ID `com.purefunctionfitness.training`, push entitlement already
   in the repo. The CI workflow passes the team at archive time, so no
   Xcode signing setup is needed.
3. **Production build + upload:** run the **iOS TestFlight** workflow
   (above). It builds with the production `VITE_` secrets and uploads to
   TestFlight; build numbers auto-increment per run.
4. **TestFlight:** once the build finishes processing in App Store Connect,
   add internal testers first (owner + coaches), install via TestFlight and
   run a real coach + client login against production data. Fix crashes
   before external testing; external groups need Beta App Review.
5. **Submission metadata:** screenshots (6.9" iPhone required; iPad if the
   iPad build is kept), description, keywords, support URL, marketing URL,
   and a **privacy policy URL** (e.g. https://pure-function.com/privacy-policy
   — confirm it covers the app's health/fitness data before submitting).
6. **App Review information:** the app is login-walled, so provide a working
   **demo account** (coach or client) with sample data that reviewers can
   sign in with, plus notes explaining the invite-only model. Without this,
   review will stall or reject under Guideline 2.1.
7. **Privacy nutrition labels:** declare the data actually collected —
   contact info (name, email), health & fitness data (workouts, assessments,
   body measurements, progress photos), user content (messages, food diary),
   identifiers (user ID, push token when registered). Data is linked to the
   user and used for app functionality; no tracking/ads. Match the labels to
   the privacy policy exactly.
8. **Account deletion (Guideline 5.1.1(v)):** implemented in-app — signed-in
   users tap **Delete Account** in the header (also on the no-access screen),
   type DELETE to confirm, and the `delete-account` Edge Function
   (verify_jwt = true) permanently deletes their own account/data and signs
   them out. A coach who still owns client records is refused until those
   clients are deleted/transferred. The Edge Function must be deployed to
   the production Supabase before submission; document the flow in review
   notes.
9. **Guideline 4.2 (minimum functionality):** a plain website wrapper gets
   rejected. This build is a bundled app (not a remote URL) with native
   push registration, camera/photo capture, haptics, splash/status-bar/
   keyboard handling, offline awareness and Android back-button behavior.
   Keep those native paths exercised in the submitted build, and say so in
   the review notes. Do not point the app at a remote `server.url`.
10. **Submit** the 1.0 build for review, answer the export-compliance
    question consistently with the Info.plist declaration (standard HTTPS
    only), and choose manual or automatic release.

## Android / Google Play (after iOS)

The Android project is scaffolded from the same codebase and bundle ID.

1. Create a Google Play Console developer account for Pure Function Inc
   (one-time fee, identity verification) if none exists.
2. Generate an upload keystore, keep it and its passwords in a password
   manager — never commit `*.jks` / `key.properties` (already git-ignored).
   Enable Play App Signing.
3. For push on Android, create a Firebase project, add the Android app
   (`com.purefunctionfitness.training`), and place `google-services.json`
   in `android/app/` (git-ignored; the Gradle build picks it up
   automatically). iOS push uses APNs directly via the entitlement above;
   a server-side sender (APNs/FCM) is a separate, later project.
4. Build a signed Android App Bundle (`./gradlew bundleRelease` in
   `android/`, or Android Studio → Generate Signed Bundle), test on a real
   device, then create the Play listing: data-safety form mirroring the iOS
   privacy labels, health-app declaration, screenshots, privacy policy URL,
   and a demo account for reviewers.
5. Roll out through internal testing → closed testing → production.

## Verified vs. not yet verified

Verified in the Linux dev environment: `npm ci --legacy-peer-deps`,
`npm run lint`, `npm run check:strict`, `npm test`, `npm run build`,
`npx cap sync` (both platforms), icon/splash generation.

Not verifiable here and still required: Xcode archive/signing with the
Pure Function Inc team, on-device iOS testing, TestFlight processing,
App Review, and an Android Gradle build (no Android SDK in this
environment) plus Play Console submission.
