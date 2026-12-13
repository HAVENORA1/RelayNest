# RelayNest — Android Release Readiness Report (`Tikala`)

- **Date:** 2026-12-13
- **Repository:** `HAVENORA1/Tikala` (private)
- **Verified Branch / Code HEAD:** `feat/account-architecture` @ `019e423a36dd531baab78c276c26c1a43df3fd87`
- **Immutable `main` Baseline:** `8e9979af99308d2d123fa9ed6cb1a96627a9fc31` (`3c012380`)
- **Flutter Package Spec:** `mobile/pubspec.yaml` (`name: relaynest_mobile`, `version: 0.1.0+1`, `sdk: ^3.13.0`, `flutter: '>=3.50.0'`)

---

## 1. Verified CI Build & Test Evidence

- **Workflow:** `.github/workflows/mobile-ci.yml` (`Analyze, Test & Debug APK Build (Android / Linux)`)
- **GitHub Actions Run:** [`49083864313`](https://github.com/HAVENORA1/Tikala/actions/runs/49083864313) — **SUCCESS** (`5m23s`)
- **Toolchain:** `Flutter 3.50.2 • channel stable` / `Dart 3.14.2`
- **Static Analysis (`flutter analyze --fatal-infos`):** `No issues found! (ran in 10.5s)`
- **Automated Tests (`flutter test`):** `125 tests passed` (`0` failed, `0` skipped) across core unit tests, API envelope/model serialization tests, validators, controllers, and widget screen tests (`app_smoke_test.dart`, `account_models_api_test.dart`, `accounts_screens_test.dart`, `stage5_6_7_api_models_test.dart`, `stage5_6_7_screens_test.dart`, plus prior Stage 0–4 suites)
- **Debug APK Build (`flutter build apk --debug`):** **PASS** (`✓ Built build/app/outputs/flutter-apk/app-debug.apk`)
- **CI Artifact:** `relaynest-mobile-debug-apk` (`Artifact ID 16663916424`, archive upload size `88,392,743` bytes)
- **Extracted `app-debug.apk` Verification:**
  - Exact size: **`167,445,818` bytes**
  - SHA-256: **`62368fc54aeda65356698fce3f7f9bcd15885bcab81d4c018fadc347eb3210db`**

---

## 2. Android Security & Hardening Verification

| Control | Verification Finding | Source Location |
|---|---|---|
| **Auto Backup Disabled** | `android:allowBackup="false"` prevents cloud/ADB extraction of app state | `mobile/android/app/src/main/AndroidManifest.xml` |
| **Cleartext Traffic Disabled** | `android:usesCleartextTraffic="false"` plus release `network_security_config.xml` blocking cleartext HTTPS downgrade | `mobile/android/app/src/main/AndroidManifest.xml`, `mobile/android/app/src/main/res/xml/network_security_config.xml` |
| **Debug-Only Localhost Exception** | `src/debug/res/xml/network_security_config.xml` restricts local cleartext strictly to debug builds (`127.0.0.1` / `localhost` / `10.0.2.2`) | `mobile/android/app/src/debug/res/xml/network_security_config.xml` |
| **Minimal Permissions** | Declares `INTERNET` only | `mobile/android/app/src/main/AndroidManifest.xml` |
| **Screen Capture Protection (`FLAG_SECURE`)** | MethodChannel `com.relaynest.app/window_security` applies `WindowManager.LayoutParams.FLAG_SECURE` cleanly on sensitive screens / one-time token reveals | `mobile/android/app/src/main/kotlin/com/relaynest/app/MainActivity.kt` |
| **Secure Secret Storage** | Admin token (`rna_...`) and worker base URL stored via `flutter_secure_storage` (`^11.2.0`); zero secrets hardcoded in client binary | `mobile/lib/core/security/secure_storage_service.dart`, `mobile/pubspec.yaml` |
| **Routing & Data Safety Guards** | Disabling `free_only = 1` in Routing Policy requires explicit confirmation dialog; live Backup v2 import displays explicit `credential_restore_supported: false` notice & confirmation dialog; Usage Analytics clearly labels pre-`0005` rows with `LEGACY UNATTRIBUTED` badge | `mobile/lib/features/routing/routing_hub_screen.dart`, `mobile/lib/features/system/backup_screen.dart`, `mobile/lib/features/operations/usage_analytics_screen.dart` |

---

## 3. Release Readiness Blockers & Required Pre-Release Steps

The **debug APK** (`app-debug.apk`) is verified and ready for owner manual testing. The following explicit prerequisites remain **OPEN** before producing a signed Play Store / distribution release build:

1. **Release Signing Configuration Not Yet Provisioned (Expected Blocker):**
   - `mobile/android/app/build.gradle.kts` (`buildTypes.release`, lines `26–32`) intentionally omits `signingConfig` until the owner provides a release keystore, store/key passwords, and key alias (never committed in source control).
   - Release builds (`flutter build apk --release` / `flutter build appbundle --release`) must NOT ship with debug keys.
2. **Physical Device / Emulator Interactive Smoke Test Not Executed:**
   - All Flutter verification ran under `flutter test` (`MockClient`) and Android debug Gradle compilation on GitHub Actions Linux (`ubuntu-latest`).
   - Physical Android UI navigation (especially 5-tab `NavigationBar` ergonomics across screen densities, Android hardware back button behavior, `FLAG_SECURE` screenshot blocking, clipboard auto-clear notifications, and real keyboard overlap) requires manual inspection on an Android device.
3. **End-to-End Integration Against Live Deployed Staging Backend Not Executed:**
   - Backend staging Worker (`relaynest-staging`) has not yet received `feat/account-architecture` or migration `0005_accounts.sql`; end-to-end live Android → Staging Worker verification stays gated behind owner staging approval and secret configuration.
