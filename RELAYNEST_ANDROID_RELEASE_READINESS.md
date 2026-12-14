# RelayNest — Android Release Readiness Report (`Tikala`)

- **Date:** 2026-12-14
- **Repository:** `HAVENORA1/Tikala` (private)
- **Verified Branch / Code HEAD:** `main` @ `386b1ca69e7a4f254046460a7cbd9ae77af1d1de`
- **Flutter Package Spec:** `mobile/pubspec.yaml` (`name: relaynest_mobile`, `version: 0.1.0+1`, `sdk: ^3.13.0`, `flutter: '>=3.50.0'`)

---

## 1. Verified Release & Debug CI Evidence

### Signed Release Build (Stage 4.3 — PASS)
- **Workflow:** `.github/workflows/mobile-release.yml` (`Analyze, Test & Signed Release APK/AAB Build`)
- **GitHub Actions Run:** [`49191604893`](https://github.com/HAVENORA1/Tikala/actions/runs/49191604893) — **SUCCESS** (`7m40s`)
- **Toolchain:** `Flutter 3.50.2 • channel stable` / `Dart 3.14.2` / `Java 17 (Temurin)` / `AGP 9.3.1`
- **Static Analysis (`flutter analyze --fatal-infos`):** `No issues found! (ran in 11.1s)`
- **Automated Tests (`flutter test`):** `125 tests passed.` (`0` failed, `0` skipped)
- **Release Signing Certificate (Public Identity Only):**
  - Alias: `relaynest-release` (`PKCS12`, `RSA 2048-bit`, `SHA384withRSA`)
  - Subject DN: `CN=RelayNest, OU=Engineering, O=HAVENORA1`
  - Certificate SHA-256: `96:96:45:73:92:FD:D1:69:88:AD:90:BF:04:A3:1C:69:59:5A:A7:34:B1:3C:9B:82:67:C0:79:1F:26:50:8F:DC`
- **Signed Release APK (`app-release.apk`):**
  - Size: `54.1MB` (`52M` on disk); CI Artifact `relaynest-mobile-release-apk` (`Artifact ID 16709440168`, archive size `25,206,134` bytes)
  - File SHA-256: **`1bebe8ef29667c1ec3608762f6456e8bcc44a6d36e816e7462fd4c14553b23cc`**
  - Signature Check: `apksigner verify` → `Verified using v2 scheme (APK Signature Scheme v2): true`, non-debug cert confirmed
- **Signed Release App Bundle (`app-release.aab`):**
  - Size: `53.1MB` (`51M` on disk); CI Artifact `relaynest-mobile-release-aab` (`Artifact ID 16708708294`, archive size `52,942,458` bytes)
  - File SHA-256: **`25b5a937fdd177e577531caae91773e6f7e279d28e1fe73947e39aed8202b488`**
  - Signature Check: `jarsigner -verify` → `jar verified.`; `keytool -printcert -jarfile` confirms `CN=RelayNest` SHA-256 `96:96:45:...`

### Post-Merge Debug CI (`main`)
- **GitHub Actions Run:** [`49133204688`](https://github.com/HAVENORA1/Tikala/actions/runs/49133204688) — **SUCCESS** (`mobile-ci.yml`)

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
| **Release Signing Hygiene** | `mobile/android/app/build.gradle.kts` reads `ANDROID_KEYSTORE_PATH` / `ANDROID_KEYSTORE_PASSWORD` / `ANDROID_KEY_ALIAS` / `ANDROID_KEY_PASSWORD` (or gitignored `key.properties`), fails closed on partial config, and never embeds keystores or passwords in source control | `mobile/android/app/build.gradle.kts`, `.github/workflows/mobile-release.yml` |
| **Routing & Data Safety Guards** | Disabling `free_only = 1` in Routing Policy requires explicit confirmation dialog; live Backup v2 import displays explicit `credential_restore_supported: false` notice & confirmation dialog; Usage Analytics clearly labels pre-`0005` rows with `LEGACY UNATTRIBUTED` badge | `mobile/lib/features/routing/routing_hub_screen.dart`, `mobile/lib/features/system/backup_screen.dart`, `mobile/lib/features/operations/usage_analytics_screen.dart` |

---

## 3. Remaining Verification Steps (Physical Device & Play Store Distribution)

1. **Physical Device / Emulator Interactive Smoke Test (Recommended Before Production Rollout):**
   - Install signed `app-release.apk` (`Artifact 16709440168`) on a physical Android device and test:
     - 5-tab `NavigationBar` layout ergonomics across screen widths
     - Android hardware/gesture back button navigation
     - `FLAG_SECURE` screenshot/screen-recording block on credential/key reveal screens
     - Clipboard copy + auto-clear behavior and soft keyboard overlap on forms
2. **End-to-End Integration Against Owner's Live Worker:**
   - Connect the installed signed release APK to your live Worker URL (`https://relaynest.<subdomain>.workers.dev` or staging with an owner-set `OWNER_ADMIN_TOKEN_HASH`) and exercise Provider/Account/Credential/Model CRUD + `rn_` key generation.
3. **Offline Keystore Backup:**
   - Securely back up `~/.config/relaynest/android-signing/relaynest-release.jks` and `key.properties` outside the phone so future app updates remain signable with the same key.
