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

## Remaining path to the App Store (iOS first)

A Mac with Xcode (or a macOS CI runner) is required from step 2 on; the
Linux dev environment cannot compile or sign iOS.

1. **App Store Connect housekeeping (owner, web):** clear the two pending
   notices on the account — EU trader status declaration and the updated
   age-rating questionnaire. Confirm the "Pure Function Training" 1.0
   record, category (Health & Fitness), and price (Free).
2. **Signing (Mac/Xcode):** open `ios/App/App.xcodeproj`, select the App
   target → Signing & Capabilities → Team **Pure Function Inc**
   (`CLAWFR5UHS`), automatic signing. Confirm the Push Notifications
   capability is present (entitlements file is already in the repo) and the
   bundle ID reads `com.purefunctionfitness.training`. Xcode registers the
   App ID / provisioning profile automatically.
3. **Production build:** build the web bundle with the production `VITE_`
   variables (above), `npm run cap:assets:generate`, `npx cap sync ios`, bump `MARKETING_VERSION` /
   `CURRENT_PROJECT_VERSION` if needed (currently 1.0 / 1), then Xcode →
   Product → Archive → Distribute App → App Store Connect → Upload.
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
8. **Account deletion (Guideline 5.1.1(v)):** apps with account creation must
   offer in-app account deletion. Accounts here are invite-created; verify
   the in-app flow lets a user delete their account/data or request deletion
   without leaving the app, and document it in review notes. Add it before
   submission if missing.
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
