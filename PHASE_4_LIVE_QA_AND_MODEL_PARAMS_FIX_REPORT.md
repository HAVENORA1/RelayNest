# RelayNest — Live Physical QA & Model Parameter Capabilities Fix Report

- **Date:** 2026-12-14
- **Live Production URL:** `https://relaynest.bhoukal.workers.dev`
- **Mobile Fix Commit (`HAVENORA1/Tikala` `main`):** `85d10868f34ea595eaab07b7c54aff7b992986e3`
- **Mobile CI Run:** [`49224920128`](https://github.com/HAVENORA1/Tikala/actions/runs/49224920128) — **SUCCESS** (`5m38s`: `flutter analyze --fatal-infos` `No issues found! (ran in 10.4s)`, `125 tests passed.`, debug APK built & uploaded)
- **Secret Hygiene:** Zero secrets, raw API keys, or plaintext tokens included (masked identifiers only).

---

## 1. Completed Live Physical QA Steps (Tasks 1–10)

| Task | Scope | Result | Verified Live Evidence |
|---|---|---|---|
| **Task 1–2** | Signed APK (`Run 49191604893`) install, launch stability, Owner login & Dashboard load | **PASS** | App connects cleanly to `https://relaynest.bhoukal.workers.dev`, `Dashboard` loads with zero errors/crashes/popups |
| **Task 3** | Add Provider (`Groq`) via mobile app | **PASS** | `prv_84fd7536-79a0-42ea-b344-26c6d6a3b3ac` (`https://api.groq.com/openai/v1`, `openai_compatible`, `bearer`) saved; `provider.create` audit recorded |
| **Task 4** | Add Account (`my account 1`) under `Groq` | **PASS** | `acct_ad0c9e51-6c94-48e6-8769-8f15afbd08a0` saved; `account.create` audit recorded |
| **Task 5** | Add encrypted Groq API Key (`normal free`) | **PASS** | `crd_3b642ca2-021a-434a-8ceb-2c9c37e7c3cf` AES-256-GCM v1 (`sha256:04b246d3546d`); account `effective_availability: usable` |
| **Task 6** | Live `Provider Test`, `Credential Test`, and `Reset Health` | **PASS** | Screenshots verified `Provider Test: Groq` (`TEST PASSED`, `HTTP 200`, `215 ms`) & `Credential Test: normal free` (`TEST PASSED`, `HTTP 200`, `183 ms`, `HEALTHY`); `provider.reset_health` audit recorded |
| **Task 7** | Create Fallback Group (`chat-free`) | **PASS** | `grp_266d6c53-4df5-4394-b00c-9e4cccb28100` (`public_id: chat-free`, `Free Chat Group`) saved |
| **Task 8** | Remote Model Discovery & Model config (`openai/gpt-oss-20b`, `cost_class: free`) | **PASS** | Live Groq returned `11` models; caught initial `whisper-large-v3-turbo` audio model + `unknown` cost class; updated `mdl_3ba5c5c3-332a-4ab8-84b9-7ebddba53222` to `openai/gpt-oss-20b`, `cost_class: free`, `context_length: 131072` |
| **Task 9** | Create Gateway Key (`My App Key 1`) | **PASS** | `key_b13d83d4-a386-4a9b-bb70-743f7befcd48` (`rn_QS5C...MXas`, `enabled: true`) saved |
| **Task 10** | Live `/v1/models` & `/v1/chat/completions` (non-stream + stream) | **PASS** | `/v1/models` `200` (`["auto","chat-free"]`); non-stream `200` (`796 ms`, `"RelayNest live test OK."`, `230` tokens); stream `auto` `200` (`668 ms`, `162` SSE lines + `[DONE]`, `249` tokens) |

---

## 2. Real Bugs Caught & Fixed

### Bug A — Empty `capabilities.params` on Models Created via Android App
- **Symptom:** Calling `POST /v1/chat/completions` with `max_tokens: 256` returned `HTTP 400 no_compatible_candidate` (`missing_features: ["max_output_tokens", "max_tokens"]`).
- **Root Cause:** `mobile/lib/features/routing/model_form_screen.dart` defaulted new models to `capabilities.params = {}` with no parameter toggle UI, and `max_output_tokens` remained `null`. Backend `routing.service.ts` intentionally fails closed when a request passes undeclared parameters or exceeds `max_output_tokens`.
- **Fix (`Tikala` `85d1086` + Live Prod Model Patch):**
  - Added adapter-aware default request parameter capabilities (`openai_compatible`: all 8 params `true`; `gemini` / `generic_http`: `temperature`, `top_p`, `max_tokens`, `stop` `true`, others `false`).
  - Added interactive `FilterChip` toggles (`Supported Request Parameters`) and a `Use Adapter Defaults` button for updating existing models.
  - Added clear helper text on `Max Output Tokens (Optional)`: *"Required when clients send max_tokens (e.g. 4096 or 8192)."*
  - Preserved existing `roles`, `source`, and `verified` fields on model edits.
  - Patched live Production model `mdl_3ba5c5c3-332a-4ab8-84b9-7ebddba53222` (`GPT OSS 20B`) with all 8 OpenAI-compatible `capabilities.params: true` and `max_output_tokens: 4096`.
  - **Live Re-Test PASS:**
    - Non-streaming `POST /v1/chat/completions` (`model: "chat-free"`, `max_tokens: 256`, `temperature: 0.2`) → **`HTTP 200`** (`"Params fix verified OK."`, `145` tokens).
    - Streaming `POST /v1/chat/completions` (`model: "auto"`, `max_tokens: 256`, `temperature: 0.2`, `stream: true`) → **`HTTP 200`** (`70` SSE lines + `data: [DONE]`, `154` tokens).

### Bug B — Remote Model Discovery Overwriting `Cost Class` to `unknown`
- **Symptom:** Tapping a discovered model chip from providers that omit `costClassHint` (such as Groq) silently overwrote the user's `Free` selection to `Unknown`, which `free_only = true` routing then excludes (`503 no_provider_available`, `reason: "free_only"`).
- **Fix (`Tikala` `85d1086`):** Only overwrite `_costClass` when `ModelCostClass.parse(item.costClassHint) != ModelCostClass.unknown`.
- **Widget Test Verified (`stage5_6_7_screens_test.dart`, Run `49224920128`):** Asserts `cost_class: 'free'` is preserved after tapping a chip with `costClassHint: 'unknown'`, asserts `capabilities.params` defaults are sent, and asserts toggling `seed` off sends `seed: false`.

---

## 3. Current Live Production Telemetry (`2026-12-14`)

- **Gateway Requests Today:** `5` (`4` `200 success` + `1` pre-fix `400 client_error`)
- **Provider Attempts Today:** `4` (`4` success, `0` failure)
- **Account Attribution (`my account 1`):** `attributed`, `326` input + `452` output = **`778` total tokens** (`estimated_total_tokens: 0`)
- **Provider Health:** `Groq` → `healthy` (`consecutive_failures: 0`), `alerts: 0`

---

## 4. Completed Final QA & Release Close-Out (Tasks 11–14 & Run `49230580911`)

| Step | Scope | Result | Verified Evidence |
|---|---|---|---|
| **Task 11** | Live `Dashboard`, `More → Usage Analytics & Events`, `More → Gateway Requests Log` | **PASS** | User confirmed exact live counts (`5` requests, `4` success / `1` `400`, `778` tokens, `Groq` `HEALTHY`, `0` alerts) |
| **Task 12** | `Worker Diagnostics`, `Audit Log`, `Backup & Restore (v2 Non-Secret)` Export + Dry-Run | **PASS** | `Dry-Run Validation Passed`: Provider `1`, Account `1`, Group `1`, Model `1`, Eligibility `0`, Settings `29`; zero secrets exported |
| **Task 13** | Key Rotation (`My App Key 1`) & Old Key Rejection | **PASS** | `rn_QS5C...MXas` revoked (`enabled: false`, `HTTP 401 invalid_api_key` verified live); new `rn_gOzk...ARrk` active (`key.rotate` audit logged) |
| **Task 14** | `Routing → Policy`, `System Settings`, `Alerts & Thresholds`, `Hosting & Cloudflare Monitor` | **PASS** | All 4 screens verified clean; `Hosting & Cloudflare Monitor` screenshot verified `Plan Declarations: Free`, `UNAVAILABLE` CF API cards (deferred token), `Local Gateway Requests Today: 5 requests (STALE)`, and `Pre-Auth Isolate Diagnostic: 1 requests (TEMPORARY)` *(minor cosmetic note: `since 1970-01-01T00:00:00.000Z` when isolate `startedAt` is `0`)* |
| **Final Release Rebuild** | Signed `app-release.apk` & `app-release.aab` (`85d1086` / `24e7648`) | **PASS** | GitHub Actions Run [`49230580911`](https://github.com/HAVENORA1/Tikala/actions/runs/49230580911) (`6m31s`, `No issues found! (ran in 9.8s)`, `125 tests passed.`, same `CN=RelayNest` cert SHA-256 `96:96:45:...`): APK `54.1MB` / SHA-256 `60ca84789e46a2be2a83225da090d7031d3f61d8f1423e76aff3f3a1a185ed90` (Artifact `16724514232`, `apksigner` v2 PASS); AAB `53.1MB` / SHA-256 `849e5afe649003f98f69793792b9e4aa356b9e0aa9a1d5e927e81602661b228f` (Artifact `16725590886`, `jarsigner` PASS) |

- **Remaining Optional Owner Actions:** Install updated `RelayNest_app-release_final.apk` (`Run 49230580911`, same signing key so it upgrades in place), optionally add extra AI providers (OpenRouter/Gemini/Cerebras) for multi-provider failover, optionally enable `CF_ANALYTICS_TOKEN`, and keep `~/.config/relaynest/production-secrets/` backed up offline alongside Google Drive keystore backup.
