# RelayNest — Android Release Readiness Report (`Tikala`)

- **Date:** 2026-12-14
- **Repository:** `HAVENORA1/Tikala` (private)
- **Verified Branch / Code HEAD:** `main` @ `24e76481788dcfdde6713b90327c7e6d62e37914` *(includes `85d1086` `ModelFormScreen` fix)*
- **Flutter Package Spec:** `mobile/pubspec.yaml` (`name: relaynest_mobile`, `version: 0.1.0+1`, `sdk: ^3.13.0`, `flutter: '>=3.50.0'`)

---

## 1. Verified Release & Debug CI Evidence

### Signed Release Build (Stage 4.3 & Post-QA Final Rebuild — PASS)
- **Workflow:** `.github/workflows/mobile-release.yml` (`Analyze, Test & Signed Release APK/AAB Build`)
- **Latest GitHub Actions Run (`85d1086` fix included):** [`49230580911`](https://github.com/HAVENORA1/Tikala/actions/runs/49230580911) — **SUCCESS** (`6m31s`; prior baseline Run [`49191604893`](https://github.com/HAVENORA1/Tikala/actions/runs/49191604893))
- **Toolchain:** `Flutter 3.50.2 • channel stable` / `Dart 3.14.2` / `Java 17 (Temurin)` / `AGP 9.3.1`
- **Static Analysis (`flutter analyze --fatal-infos`):** `No issues found! (ran in 9.8s)`
- **Automated Tests (`flutter test`):** `125 tests passed.` (`0` failed, `0` skipped)
- **Release Signing Certificate (Public Identity Only):**
  - Alias: `relaynest-release` (`PKCS12`, `RSA 2048-bit`, `SHA384withRSA`)
  - Subject DN: `CN=RelayNest, OU=Engineering, O=HAVENORA1`
  - Certificate SHA-256: `96:96:45:73:92:FD:D1:69:88:AD:90:BF:04:A3:1C:69:59:5A:A7:34:B1:3C:9B:82:67:C0:79:1F:26:50:8F:DC`
- **Signed Release APK (`app-release.apk`):**
  - Size: `54.1MB` (`52M` on disk); CI Artifact `relaynest-mobile-release-apk` (`Artifact ID 16724514232`, archive size `25,209,130` bytes)
  - File SHA-256: **`60ca84789e46a2be2a83225da090d7031d3f61d8f1423e76aff3f3a1a185ed90`**
  - Signature Check: `apksigner verify` → `Verified using v2 scheme (APK Signature Scheme v2): true`, non-debug cert confirmed
- **Signed Release App Bundle (`app-release.aab`):**
  - Size: `53.1MB` (`51M` on disk); CI Artifact `relaynest-mobile-release-aab` (`Artifact ID 16725590886`, archive size `52,949,134` bytes)
  - File SHA-256: **`849e5afe649003f98f69793792b9e4aa356b9e0aa9a1d5e927e81602661b228f`**
  - Signature Check: `jarsigner -verify` → `jar verified.`; `keytool -printcert -jarfile` confirms `CN=RelayNest` SHA-256 `96:96:45:...`

### Post-Fix & Post-Merge Debug CI (`main`)
- **GitHub Actions Runs:** [`49133204688`](https://github.com/HAVENORA1/Tikala/actions/runs/49133204688) & [`49224920128`](https://github.com/HAVENORA1/Tikala/actions/runs/49224920128) (`85d1086`, `5m38s`) — **SUCCESS** (`mobile-ci.yml`)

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

## 3. Physical Device Verification Status (COMPLETE — Tasks 1–14 PASS)

1. **Physical Android Device Smoke Test — PASS (`2026-12-14`):**
   - Installed signed APK (`Run 49191604893`) on owner's physical phone, connected to `https://relaynest.bhoukal.workers.dev`, and verified all 5 tabs + all 8 `More` screens, Groq provider/account/encrypted key creation, live `Provider Test` (`215 ms`) & `Credential Test` (`183 ms`), `Reset Health`, remote discovery, live `/v1/chat/completions` non-streaming & streaming, `Usage Analytics`, `Gateway Requests Log`, `Backup v2` export & dry-run, and `Key Rotation` (`401` on old key).
   - Fixed `ModelFormScreen` `capabilities.params` defaults/chips and `Cost Class` preservation (`85d1086`, verified live + CI Run `49224920128` + Release Run `49230580911`).
2. **Optional Next Steps (Owner Only):**
   - Upgrade in place to `RelayNest_app-release_final.apk` (`Run 49230580911`, Artifact `16724514232`, same signing cert `96:96:45:...`).
   - Optionally add a 2nd provider (OpenRouter/Gemini/Cerebras) for multi-provider failover and keep `~/.config/relaynest/android-signing/` + `~/.config/relaynest/production-secrets/` backed up offline (keystore already on Google Drive).
