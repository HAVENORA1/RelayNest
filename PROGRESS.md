# RelayNest — Project Progress and Handoff

- **Last updated:** 2026-12-10
- **Current phase:** Phase 2 Verification Complete — Gate 1 Linux `workerd` CI & Gate 2 Live Cloudflare Staging Passed (Awaiting Independent Final Review)
- **Phase status:** 🟢 **Gate 1 Linux CI (`48461148650`, `48476749313`) AND Gate 2 Live Cloudflare Staging (`48476748448`) PASSED** (`pnpm install --frozen-lockfile`, `pnpm typecheck` 0 errors, `pnpm test` **8/8 files, 36/36 tests**, `pnpm test:workers` inside real `workerd` **1/1 file, 3/3 tests**, `wrangler deploy --dry-run` **PASSED**; isolated staging `relaynest-staging` + `relaynest-db-staging` D1 migrations `0001`–`0003`, `UPDATE RETURNING`, FK enforcement, `db.batch()` commit + rollback, `relaynest-kv-staging` write/read/delete/invalidation, and `RATE_LIMITER` allow/`429`/10s recovery **PASSED**; live upstream AI provider keys withheld until Phase 3)
- **Implementation code:** `backend/` implemented, hardened, and verified through Phase 2 CI + live Cloudflare staging (`0001`–`0003`, `[env.staging]` in `backend/wrangler.toml`, `.github/workflows/backend-ci.yml`, `.github/workflows/staging-verify.yml`); Phase 3 `mobile/` not started
- **Next action:** Independent final review of `RELAYNEST_CLOUDFLARE_STAGING_VERIFICATION_REPORT.md` + `RELAYNEST_PHASE_2_FINAL_VERIFICATION_REPORT.md`; await explicit Phase 2 Final Approval before starting Phase 3.

---

## 1. Phase status

| Phase | Status | Notes |
|---|---|---|
| Phase 1 — Architecture & design | ✅ Approved (2026-12-09) | Owner approved D1–D16 via `RelayNest_Phase_2_Backend_Implementation_Prompt.txt` |
| Phase 2 — Backend + tests | 🟢 Gate 1 Linux CI & Gate 2 Live Cloudflare Staging PASSED (awaiting final approval) | Linux CI Runs [`48461148650`](https://github.com/HAVENORA1/RelayNest/actions/runs/48461148650) & [`48476749313`](https://github.com/HAVENORA1/RelayNest/actions/runs/48476749313) passed `pnpm typecheck`, `pnpm test` (**8 files, 36/36**), `pnpm test:workers` in real `workerd` (**1 file, 3/3**), and `wrangler deploy --dry-run`. Live Cloudflare Staging Run [`48476748448`](https://github.com/HAVENORA1/RelayNest/actions/runs/48476748448) passed isolated `relaynest-db-staging` migrations `0001`–`0003`, `UPDATE RETURNING`, FK enforcement, `db.batch()` atomicity/rollback, `relaynest-kv-staging` write/read/delete, and `RATE_LIMITER` allow/`429`/recovery. |
| Phase 3 — Android, deploy, delivery | ⛔ Not started | Requires Phase 2 completion + approval |

---

## 2. Phase 1 deliverables (checklist)

- [x] Final system architecture — `docs/01-architecture.md`
- [x] Backend architecture (Cloudflare Workers) — `docs/01-architecture.md` §4, §7
- [x] Android application architecture — `docs/01-architecture.md` §6
- [x] D1 schema + migrations plan — `docs/02-database.md`
- [x] KV usage strategy — `docs/01-architecture.md` §8, `docs/02-database.md` §8
- [x] Provider adapter architecture — `docs/04-adapters.md`
- [x] Unified API contract — `docs/03-api-contract.md`
- [x] Base URL + RelayNest API key design — `docs/03-api-contract.md` §2
- [x] Authentication + encryption strategy — `docs/05-security.md`
- [x] Routing + fallback logic — `docs/06-routing.md`
- [x] Usage monitoring architecture — `docs/07-monitoring.md`
- [x] Hosting monitoring architecture — `docs/07-monitoring.md` §4
- [x] Security model — `docs/05-security.md`
- [x] Error-handling strategy — `docs/03-api-contract.md` §5, `docs/04-adapters.md`
- [x] Project folder structure — `docs/01-architecture.md` §9
- [x] Dependency map — `docs/01-architecture.md` §10
- [x] Testing strategy — `docs/08-testing.md`
- [x] Risks, limitations, owner decisions — `docs/09-risks-decisions.md`
- [x] Roadmap (3 phases) — `docs/10-roadmap.md`
- [x] Original spec preserved verbatim — `docs/00-master-spec.md`
- [x] Owner review & documentation-consistency corrections applied (zero-D1-write pre-auth admin limiter, `N = 0..5` D1 write budget, fallback-group uniqueness & SQL precedence, `gw_daily:` `expires_at` cleanup, KV invalidation triggers, `hosting_metrics` retention, API clarifications) — see §4
- [x] **Owner approval of Phase 1** (recorded 2026-12-09: `D1–D16` approved)

---

## 3. Confirmed owner requirements (Dec 9, 2026)

1. **V1 app is a management/control panel only** — no AI chat UI, no prompt composer, no history. (Spec rule; owner confirmed.)
2. **Cloudflare Free plan + `*.workers.dev` subdomain** to start. Deployment is owner-guided in Phase 3. No automatic paid services.
3. **APK built via GitHub Actions**, from a **dedicated new GitHub account + private repository** — not HAVENORA1. Account does not exist yet; **do not wait for it** and do not assume any existing account is the owner's. Guide step by step in Phase 3.
4. **Initial providers:** OpenRouter, Groq, Google Gemini, Cerebras (free tiers).
5. **Mandatory unified access:**
   - One stable OpenAI-compatible base URL (`https://<worker>.<subdomain>.workers.dev/v1`).
   - RelayNest-issued keys (`rn_...`), one or more, with create/list/revoke/rotate and one-time plaintext reveal.
   - External clients use `rn_` keys, never provider keys. Provider keys stay encrypted on the backend.
   - Endpoints: `POST /v1/chat/completions`, `GET /v1/models`, `GET /health` (+ `/v1/health`).
6. **Three-phase roadmap:** Phase 1 design (this) → approval → Phase 2 backend + tests → Phase 3 Flutter app, GitHub Actions, deployment, final delivery.
7. **No fabricated data:** every metric carries a source/confidence label; unknown quota stays unknown; no auto paid upgrades; no chat UI.

---

## 4. Phase 1 review corrections (Dec 9, 2026)

The owner's independent review found four correctness issues and requested a timeout clarification. The design docs were corrected **without writing backend code**.

### 4.1 Rate limiting correctness & zero-D1-write pre-auth admin protection

- Gateway request accounting is separated from provider attempt accounting: one `gateway_requests` row per **accepted request**, one `usage_events` row per **provider attempt**.
- The per-key limiter is an atomic D1 fixed-window UPSERT on `rate_limit_windows` (`scope = gw:<client_id>`, optional `gw_daily:<client_id>`), not `COUNT(*)` over `usage_events`.
- Each `rate_limit_windows` row stores an explicit `expires_at` (`window_end + 600 s grace`) so cron cleanup (`WHERE expires_at < ?`) clears expired minute windows without deleting active `gw_daily:` UTC-day windows.
- One slot is acquired after authentication and before body-size/schema validation, so validation failures and fallback/retry attempts cannot double-count; concurrent requests serialize on the window row.
- **Pre-auth `/admin/v1/*` performs 0 D1 writes** (preventing unauthenticated D1 write-exhaustion attacks): optional Cloudflare Edge WAF rule (Phase 3, availability/quotas on Free unverified) + bounded per-isolate in-memory IP limiter (`300/min`; `30/min` on `admin_ip:unknown` in `production` when `CF-Connecting-IP` is absent, ignoring spoofed headers; dev/test header fallback) + in-memory SHA-256 constant-time verification of the 256-bit `rna_` secret. **Explicit caveat:** the per-isolate in-memory limiter is **NOT global DDoS protection** and **does NOT prevent distributed Worker invocation exhaustion**; Workers `ratelimit` binding compatibility and Edge WAF availability remain unverified Phase 2/3 checks. Post-auth admin uses atomic D1 `admin:global` (`120/min`, fail closed `503`).
- Limit-rejected requests do not increment the window and do not write a ledger row; they appear in Worker logs/analytics only. If D1 is unavailable for gateway or post-auth admin limiters, the Worker fails closed (`503`).
- Test cases were added to `docs/08-testing.md` §3.10 covering concurrency, retries/fallbacks, `gw_daily:` survival, pre-auth 0-D1-write behavior, missing `CF-Connecting-IP`, and `admin:global`. *(Historical Phase 1 snapshot — superseded in Phase 2: Vitest unit/integration tests now execute these scenarios via the `node:sqlite` harness; real Cloudflare `workerd`/D1 verification remains pending.)*

### 4.2 D1 write budget (recalculated for `N = 0..5`)

- Recalculated across `N = 0` (`2` writes, `~3` steady-state), default `N = 3` (`15–17` writes, `~19–21` steady-state), and **schema-maximum `N = 5`** (`23–26` writes, `~29–32` steady-state with `+(N+1)` retention deletes; up to `30`/`36` only on an un-deduped cold alert storm).
- Pre-limiter/auth/rate-limit rejections (`401`, gateway `429`, pre-auth admin `401`/`429`) are expected to cost `0` D1 writes (blocked-UPSERT billing verified in Phase 2).
- Capacity separates **assumptions**, **calculated estimates**, and **unverified platform limits** against an illustrative unverified `100,000` limit (`95,000` after 5% admin/cron reserve): theoretical single-attempt best case `~23.8k/day`; realistic steady state at default `N = 3` is `~5k–16k/day` (typical mixed `~8k–12k/day`); sustained 5-attempt ceiling drops to `~3.0k–4.1k/day`.
- Hourly cron + 30-day `hosting_metrics` cleanup (`~240–960` writes/day) + modest post-auth admin activity fits the 5% reserve because pre-auth admin uses `0` D1 writes. All paid upgrades remain disabled unless explicitly approved.

### 4.3 Fallback model compatibility & KV invalidation

- Added explicit `fallback_groups` with unique gateway-facing `public_id`. `models` enforces `ux_models_group_provider_upstream` (`group_id, provider_id, upstream_model_id`), allowing the same provider+upstream model to belong to both a shared fallback group and a one-member pinned group independently, without cross-group fallback.
- Candidate SQL (`docs/02-database.md` §6.2) no longer pre-filters `cost_class = 'free'`, preserving exact error precedence (`400 no_compatible_candidate` / `streaming_not_supported` before `503 free_only` before `503` health/cooldown). `auto` deduplicates eligible candidates by `(provider_id, upstream_model_id, credential_id)`, and `providers.fallback_enabled = 0` limits a provider to attempt 1 only.
- `GET /v1/models` filters by `free_only` and `auto_routing_enabled`; KV `models:public:v1` invalidates on provider, model, fallback-group, routing-policy (`free_only` / `auto_routing_enabled`), and non-dry-run backup-import writes.

### 4.4 Local monitoring accuracy & retention

- Persistent local observation (`local_d1_observed`) is derived from D1 ledgers (`gateway_requests`, `usage_events`, `usage_daily`, `hosting_metrics`) and survives restarts; `usage_today` uses explicit `attempt_success` / `attempt_failure` truth envelopes.
- Temporary in-memory counters (`local_memory_observed`, including pre-auth IP limiter state) are per-isolate, reset on eviction/deploy, cannot be aggregated, and are labelled `TEMPORARY` or `UNAVAILABLE`.
- Added `hosting_metrics` retention (`30` days default, retaining the latest snapshot per `metric_name` so stale history keeps its `observed_at`). `usage_daily` retention stays indefinite (`forever` per `D4`), with potential long-term monotonic D1 storage growth explicitly documented and monitored against D1 Free limits. Missing/stale data never shows `0` or triggers `0%` alerts.

### 4.5 Timeout & API contract clarifications

- `docs/00-master-spec.md` does not specify numeric timeout values; the unified Phase 1 policy below separates **recommended defaults** from **provisional configurable ceilings** and marks them **pending explicit owner approval (`D5`, `D15`)**:
  - **Non-streaming overall request timeout (`routing_policies.request_timeout_ms`):** `60 s` default, `5–120 s` range, `120 s` provisional policy ceiling.
  - **Per-provider attempt timeout (`providers.timeout_ms`):** `60 s` default, `1–120 s` range; effective = `min(provider, remaining)` with `min_attempt_budget_ms` (`2 s` default, `1–10 s` range) guard.
  - **Streaming idle timeout (`gateway.stream_idle_timeout_ms`):** `30 s` default, `5–120 s` range (starts after first byte).
  - **Streaming maximum duration (`gateway.stream_max_duration_ms`):** `10 min` default and provisional policy ceiling, `1–10 min` range (applies after first byte while `request_timeout_ms` governs headers/first byte; streaming clears **both** pre-stream timers after first byte; no fallback after first byte).
  - **Cloudflare platform execution limits:** `platform.max_request_duration_ms`, `platform.max_stream_duration_ms`, and Free-plan CPU/subrequest caps are **unverified until Phase 2** and override any higher policy cap via `min(policy_cap, verified_platform_cap)`.
- Exhaustion rule: `remaining <= 0` → `504 provider_timeout`; `0 < remaining < min_attempt_budget_ms` after at least one upstream failure → last attempt's normalized error (`502 provider_error` / `502 provider_auth_error` / `504 provider_timeout`); `< min_attempt_budget_ms` before attempt 1 → `504 provider_timeout` (`503` if policy/health excluded all candidates).
- `max_tokens` vs `max_completion_tokens`: equal values normalized, conflicting values rejected (`400 invalid_request`). `stream_options.include_usage`: allowed only when `stream = true`; omits SSE usage chunk when provider omits usage (never fabricated).

### 4.6 Remaining technical limitations (documented, not hidden)

1. Fixed 60 s windows allow a burst of up to ~2× the configured rate across a boundary.
2. Rate-limited rejections (gateway and pre-auth admin) are not stored in D1 (by design); they are visible only in Worker logs/analytics (or Edge WAF analytics).
3. Local request/attempt metrics can be incomplete after a crash/D1 write failure.
4. Fallback correctness depends on the owner's capability declarations; RelayNest cannot prove two models are behaviorally identical.
5. Cloudflare execution limits, Edge WAF free-tier availability/quotas, Workers `ratelimit` binding compatibility, and D1 delete-billing semantics are **unverified Phase 2/3 checks**; neither Edge WAF nor `ratelimit` binding is assumed available on the Free plan without evidence.
6. D1 UPSERT `RETURNING` support and whether a blocked limiter UPSERT counts as a write are not yet verified (Phase 2 checks).
7. A per-isolate in-memory pre-auth IP limiter is **NOT global DDoS protection**, resets on cold start/eviction, and **does NOT prevent distributed Worker invocation exhaustion** across PoPs/isolates (while guaranteeing `0` D1 writes and 256-bit `rna_` protection).
8. Raising `max_total_attempts` from default `3` to schema max `5` raises worst-case writes to ~23–26 (~29–32 steady-state).
9. Indefinite `usage_daily` retention (`D4`) causes monotonic long-term D1 storage growth and must be monitored against D1 Free storage limits.
10. *(Historical Phase 1 snapshot — superseded in Phase 2)* Originally no implementation tests existed; the test matrix is now implemented and passing locally (**8 files, 36/36 tests** via `node:sqlite`), verified inside real `workerd` on Linux GitHub Actions CI (Runs `48461148650` & `48476749313`: **1 file, 3/3 tests** passing alongside `36/36` Node tests & `wrangler deploy --dry-run`), AND verified against live Cloudflare staging (`relaynest-staging`, Run `48476748448`) for D1 migrations `0001`–`0003`, `UPDATE RETURNING`, FKs, `db.batch()` commit + rollback, KV, and `RATE_LIMITER`.

*(Historical Phase 1 status line superseded — Phase 1 was approved 2026-12-09 and Phase 2 `backend/` implementation is now complete; Phase 3 remains blocked pending owner Phase 2 review/approval.)*

---

## 5. Design decisions (D1–D16 — Approved 2026-12-09)

See `docs/09-risks-decisions.md` §3 for full rationale. **All items (`D1`–`D16`) were explicitly approved by the owner on 2026-12-09:**

| # | Decision | Status |
|---|---|---|
| D1 | Admin auth via `rna_` token; SHA-256 hash in Worker secret; token in Android Keystore | ✅ Approved |
| D2 | Explicit fallback groups (`public_id`); `models` unique per `(group_id, provider_id, upstream_model_id)`; `auto` deduplication; no name-based fallback | ✅ Approved (Recommended) |
| D3 | Non-streaming first; streaming gated per adapter/model after tests | ✅ Approved |
| D4 | Retention: `usage_events`/`gateway_requests` 90d, `hosting_metrics` 30d (keep latest), audit 180d, alerts 90d, `rate_limit_windows` via `expires_at`, `usage_daily` kept forever (long-term D1 growth noted) | ✅ Approved |
| D5 | Defaults: free-only ON, priority routing, 3 attempts (schema max 5), `60 s` default / `5–120 s` non-streaming overall timeout, `60 s` default / `1–120 s` per-provider timeout, `30 s` default / `5–120 s` stream idle, `10 min` default & `1–10 min` stream max, 60 req/min gateway, 120/min admin D1 + 300/min per-isolate IP (`30/min` missing-IP prod), 2 MiB body | ✅ Approved (Recommended) |
| D6 | Cloudflare metrics optional; local D1-observed metrics labelled with coverage/time; in-memory counters TEMPORARY; unavailable/stale never zero; plan limits unverified | ✅ Approved |
| D7 | V1 API = text chat completions + models + health; unsupported fields & conflicting `max_tokens`/`max_completion_tokens` rejected explicitly | ✅ Approved |
| D8 | `*.workers.dev` now; custom domain later | ✅ Approved |
| D9 | Local git only for now; dedicated GitHub account/repo/Actions in Phase 3 | ✅ Approved |
| D10 | Release keystore in Phase 3, stored in GitHub encrypted secrets; keystore backup documented | ✅ Approved |
| D11 | Admin token in `flutter_secure_storage`; `allowBackup=false` | ✅ Approved |
| D12 | Atomic D1 fixed-window per-key rate limit + `expires_at` (`gw:<client_id>`, optional `gw_daily:`, post-auth `admin:global`); fail closed (`503`) | ✅ Approved |
| D13 | One `gateway_requests` row per accepted request + one `usage_events` row per attempt; rate-limited rejections not in D1 | ✅ Approved |
| D14 | D1 write budget covers default `N = 3` (~15–17 / ~19–21 steady) and schema-max `N = 5` (~23–26 / ~29–32 steady), separating assumptions, estimates, and unverified platform limits, 5% reserve, no auto paid upgrade | ✅ Approved |
| D15 | Overall deadline (`60 s` default, `120 s` ceiling) vs per-provider attempt (`60 s` default, `1–120 s`); `remaining <= 0` → `504`, low-budget after failed attempt → last normalized error; streaming clears both pre-stream timers (`30 s` idle, `10 min` max); platform caps verified in Phase 2 | ✅ Approved (Recommended) |
| D16 | Pre-auth `/admin/v1/*` zero-D1-write limiting: Option A optional Edge WAF (unverified) + bounded per-isolate memory IP limiter (**not** global DDoS / invocation-exhaustion protection) + in-memory SHA-256 `rna_` verify (edge fail-open) | ✅ Approved (Option A) |

---

## 5A. Phase 2 Step 1 — Pre-Implementation Audit (Dec 9, 2026)

1. **Repo & docs audit:** Verified `docs/00-master-spec.md` unchanged (SHA-256 `cd563628a2f70467258a357a45fc02c19390159953bb8a6558793975471ef1ef`), all 11 design docs consistent, and `backend/` / `mobile/` absent.
2. **Official Cloudflare Free Plan documentation check (`developers.cloudflare.com`, Dec 9, 2026):**
   - **Workers Free:** 100,000 requests/day, **10 ms CPU time/invocation** (I/O wait excluded), 128 MB memory, **50 subrequests/request**, no fixed HTTP wall-clock timeout while client remains connected and processing/streaming continues (Cron Triggers 15 min max; `waitUntil` 30 s).
   - **D1 Free:** 5,000,000 rows read/day, **100,000 rows written/day** (resets 00:00 UTC), 5 GB account storage / 500 MB per DB, 10 DBs, **50 queries/invocation**.
   - **KV Free:** 100,000 reads/day, **1,000 writes/day**, 1,000 ops/invocation, 1 GB account storage.
   - **Workers Rate Limiting Binding (`ratelimits`):** Supported on the **Workers Free plan** (`10 s` or `60 s` period, edge-local per Cloudflare PoP, zero D1 writes; counts against 100k req/day and 10 ms CPU). Note: `*.workers.dev` subdomains do not expose a custom-zone WAF dashboard in the Free tier, whereas custom domains do.
   - **Still unverified until real Cloudflare D1 / deploy testing:** exact D1 `rows_written` billing count for blocked `UPSERT`s and `DELETE`s, `PRAGMA foreign_keys` runtime enforcement in production D1, and real Worker CPU `p50`/`p95` inside Cloudflare's `workerd` runtime.
3. **Termux environment technical limitation:**
   - Machine runs `aarch64 Android` (Termux) with `Node v26.13.1` (includes `node:sqlite` SQLite `3.54.1`), `pnpm 12.22.0`, `sqlite3 3.44.5`.
   - Checked `workerd@1.20261207.1/install.js`: `workerd` only publishes `darwin`, `linux`, and `win32` binaries and throws `Unsupported platform: android arm64 LE` during `postinstall`. Native `typescript@7.x` (`tsgo`) also lacks `android-arm64`.
   - Therefore, local Termux development/testing uses pure-JS `typescript@^5.9.3`, `vitest@^3.2.4`, `hono`, `zod`, `@cloudflare/workers-types`, and a strict `node:sqlite`-backed Workers/D1/KV test harness, while `wrangler.toml` + CI `vitest.workers.config.ts` (`@cloudflare/vitest-pool-workers`) target Linux CI / Phase 3 deployment.

---

## 6. Environment facts (this machine, Dec 9, 2026)

- Node v26.13.1, npm, pnpm, Java, git, gh, curl available.
- Flutter/Dart **not installed**; Android SDK is partial (`android.jar` only). Local APK builds are not feasible; Phase 3 uses GitHub Actions.
- `gh` not logged in; no GitHub account configured.
- Working directory: `/data/user/0/ai.antigem/files/home/projects/relaynest`.
- Original spec (do not modify): `/data/user/0/ai.antigem/files/home/.antigem/uploads/f47541b8fbca4770/RelayNest_DeepSeek_Master_Project_Prompt.txt`
- Preserved spec copy: `docs/00-master-spec.md` — SHA-256 `cd563628a2f70467258a357a45fc02c19390159953bb8a6558793975471ef1ef` (matches original).

---

## 7. Handoff instructions (new chat/model)

1. Read `HANDOFF.md` and this file completely.
2. Read `PROJECT_CONTEXT.md`, then `docs/00-master-spec.md` (owner spec) and `docs/09-risks-decisions.md`.
3. Confirm phase-gate status: Phase 1 approval recorded here? If not, **do not write backend code**.
4. Run the package verification in `MIGRATION_GUIDE.md` §2 if arriving via the Antigravity ZIP.
5. Read the design doc relevant to the next task (e.g., `02-database.md` before migrations).
6. After every meaningful step, update this file: date, what was done, commands, test results, known issues, exact next step.
7. Keep design changes documented before implementation, with date and reason.
8. Never modify `docs/00-master-spec.md` or the uploaded original; never commit secrets; never add chat UI/paid services/fabricated quotas.

### Handoff quick facts

- Stack: Cloudflare Workers (TypeScript, Hono + Zod), D1, KV, Flutter (Phase 3).
- Scope: single-owner gateway; multi-user only future-compatible.
- Gateway prefix `/v1`; admin prefix `/admin/v1`; health `/health`.
- Fallback is explicit-group membership only; no name-based pools.
- Rate limiting is an atomic D1 fixed window; request ledger and attempt ledger are separate.
- Key formats: `rn_` (gateway), `rna_` (admin).
- Monorepo layout: `backend/` (Phase 2.3 locally verified, awaiting CI/CF), `mobile/` (Phase 3 — not started), `docs/` (Phase 1 — approved).
- Local git repo initialized; no remote yet; base commit `26c1a13`, with Phase 1 corrections and Phase 2 `backend/` + packaging artifacts in the working tree.
- Antigravity handoff: `HANDOFF.md`, `PROJECT_CONTEXT.md`, `MIGRATION_GUIDE.md`, `NEXT_AGENT_PROMPT.md`, `FILE_MANIFEST.md`; package at `RelayNest_Antigravity_Migration.zip`.

---

## 8. Migration handoff package (Google Antigravity)

Phase 1 is being handed off without recreating the project.

**Package:** `RelayNest_Antigravity_Migration.zip` (project root)
**Sidecar checksum:** `RelayNest_Antigravity_Migration.zip.sha256`
**Import instructions:** `MIGRATION_GUIDE.md`
**Package inventory/checksums:** `FILE_MANIFEST.md` + `SHA256SUMS`

**New handoff documents:**

| File | Purpose |
|---|---|
| `HANDOFF.md` | Immediate state, concise correction report, next actions, non-negotiable rules |
| `PROJECT_CONTEXT.md` | Full context, architecture, invariants, capacity/monitoring reality, glossary |
| `MIGRATION_GUIDE.md` | Antigravity import, verification commands, troubleshooting, rebuild steps |
| `NEXT_AGENT_PROMPT.md` | Copy-paste first prompt for the next agent |
| `FILE_MANIFEST.md` | File list, sizes, SHA-256 hashes, exclusions |

**Included:** `.gitignore`, `README.md`, `PROGRESS.md`, the five handoff documents above, `SHA256SUMS`, and `docs/00-master-spec.md` through `docs/10-roadmap.md` (20 files total).

**Excluded on purpose:** `.git/`, the pre-correction review ZIP and extracted copy, `node_modules`/build caches/logs/temp files, `.env`/`.dev.vars`, keys, passwords, tokens, provider credentials, and keystores. The package contains documentation only.

**Verification before delivery:**

- ZIP integrity test and per-file `SHA256SUMS` verification pass.
- Master spec SHA-256 remains `cd563628a2f70467258a357a45fc02c19390159953bb8a6558793975471ef1ef`.
- Schema SQL block applies cleanly to local SQLite (16 tables); this is a syntax/schema check, not D1 verification.
- Secret scan finds only documented placeholders, no real credentials.
- No implementation code is present. *(Historical Phase 1 Antigravity documentation-only package snapshot — superseded in the workspace by Phase 2 `backend/` and `RelayNest_Phase_2_Backend_Review.zip`.)*

**Phase gate:** import and verification do **not** approve Phase 1. The handoff docs (`HANDOFF.md`, `PROJECT_CONTEXT.md`, `MIGRATION_GUIDE.md`, `NEXT_AGENT_PROMPT.md`, `FILE_MANIFEST.md`), `SHA256SUMS`, and `RelayNest_Antigravity_Migration.zip` (+ `.sha256`) are regenerated to stay aligned with `docs/00`–`docs/10`, `README.md`, and `PROGRESS.md`. The owner must explicitly approve `D1–D16` before starting Phase 2.

---

## 9. Changelog

| Date | Change |
|---|---|
| 2026-12-09 | Project folder created; spec copied verbatim; Phase 1 architecture/design documents written; local git initialized; awaiting owner approval. |
| 2026-12-09 | Owner review corrections applied: atomic D1 rate limiter + gateway request ledger; worst-case D1 write budget; explicit fallback groups + capability checks; local monitoring truth model; overall vs provider timeout semantics. No backend code; Phase 2 still blocked pending approval. |
| 2026-12-09 | Antigravity migration handoff prepared: `HANDOFF.md`, `PROJECT_CONTEXT.md`, `MIGRATION_GUIDE.md`, `NEXT_AGENT_PROMPT.md`, `FILE_MANIFEST.md`, updated `README.md`/`PROGRESS.md`, and `RelayNest_Antigravity_Migration.zip` with checksums. Phase 1 remains unapproved; no implementation code. |
| 2026-12-09 | Documentation-consistency & pre-auth hardening pass: redesigned pre-auth `/admin/v1/*` rate limiting to 0 D1 writes (D16); recalculated D1 write budget for schema-max `N = 5` and `N = 0` cleanup; updated `models` uniqueness to `ux_models_group_provider_upstream` and removed SQL `cost_class` filter to preserve error precedence; added `expires_at` to `rate_limit_windows` protecting `gw_daily:`; aligned KV invalidation triggers (`providers`, `models`, `fallback_groups`, `routing_policies`, backup import); added `hosting_metrics` 30d retention; clarified `max_tokens`/`max_completion_tokens`, `stream_options.include_usage`, min-budget exhaustion errors, missing `CF-Connecting-IP`, and doc/folder typos. No backend or Flutter code written; Phase 1 still awaiting owner approval. |
| 2026-12-09 | Final Phase 1 consistency pass: unified timeout policy and terminology (`60 s` default / `120 s` provisional ceiling non-streaming overall; `60 s` default / `1–120 s` per-provider attempt; `30 s` default / `5–120 s` stream idle; `10 min` default & provisional ceiling stream max; Cloudflare platform caps unverified until Phase 2; marked pending owner approval in D5/D15); explicitly documented that per-isolate pre-auth IP limiting is not global DDoS/invocation-exhaustion protection and kept Edge WAF + Workers `ratelimit` binding unverified; documented `usage_daily` long-term D1 storage growth under D4; regenerated handoff docs, `SHA256SUMS`, `FILE_MANIFEST.md`, and `RelayNest_Antigravity_Migration.zip`. Phase 1 remains unapproved; Phase 2 remains blocked. |
| 2026-12-09 | Phase 1 explicitly approved by owner (`D1–D16`); Phase 2 Step 1 Pre-Implementation Audit completed. Verified Cloudflare Free Plan docs (`10 ms` CPU, `100k` req/day, `50` subrequests, `100k` D1 writes/day, `1k` KV writes/day, Workers `ratelimits` binding supported on Free) and confirmed `workerd` (`wrangler` / `@cloudflare/vitest-pool-workers`) throws `Unsupported platform: android arm64 LE` on Termux. Requested owner permission before running `pnpm install`. |
| 2026-12-09 | Phase 2 backend implemented in `backend/` with owner-approved dependencies (`hono@4.13.24`, `zod@3.25.76`, `typescript@^5.9.3`, `vitest@^3.2.4`, `@cloudflare/workers-types@4.20260702.1`). Implemented D1 schema/seeds (`migrations/0001_init.sql`, `0002_seed_defaults.sql`), AES-256-GCM AAD credential vault (`v1`/`v2`), SSRF/header guards, adapters (`openai-compatible`, `openrouter`, `groq`, `cerebras`, `gemini`, `generic-http`), capability-aware routing/fallback/streaming, D1 rate limiters + pre-auth in-memory admin limiter, `/v1/*` + `/admin/v1/*` + `/health` routes, hourly/daily cron maintenance, `backend/README.md`, and 6 Vitest suites (`tests/*.test.ts`). Verified `pnpm typecheck` (0 errors) and `pnpm test` (**6 test files, 22/22 passed**, `node:sqlite` D1 + memory KV + mock `fetch` harness). Unverified until Linux CI / live CF env: `workerd` pool execution (`vitest.workers.config.ts`) and live Cloudflare billing/CPU telemetry. `docs/00-master-spec.md` SHA-256 unchanged (`cd563628a2f70467258a357a45fc02c19390159953bb8a6558793975471ef1ef`). |
| 2026-12-09 | Resolved stale historical wording in §4/§4.6/§7/§8 of `PROGRESS.md` (labeled as historical Phase 1 snapshots rather than erased), re-verified `pnpm typecheck` and `pnpm test`, scanned for secrets, and prepared owner review archive `RelayNest_Phase_2_Backend_Review.zip` (+ `FILE_MANIFEST.txt` inside archive and `PHASE_2_REVIEW_HANDOFF.txt` at repo root). Phase 3 remains not started; no deployment performed. |
| 2026-12-10 | Phase 2.1 hardening completed: added `0003_circuit_window.sql` (`providers.last_failure_at`), atomic `recordFailureAtomic` circuit breaker honoring `circuit_window_seconds` & half-open double cooldown, strict 12-byte IV & tag-length check in `decryptAesGcm`, `Content-Type` JSON enforcement, `BackupService` SSRF allowlist + FK/floor checks + single `db.batch()` atomicity, full 27-setting validation in `SettingsService`, `security.d1_write_guard_enabled` telemetry shedding, `metrics.refresh_interval_seconds` cooldown, `AlertsService.evaluatePercentageThreshold` wiring in `QuotaService` & `CronService`, and expanded Vitest suites to **6 files / 25 tests passing** on `node:sqlite`. `workerd` / live D1 checks remain **NOT VERIFIED**. Reports written: `RELAYNEST_PHASE_2_1_FINAL_REPORT.md`, `RELAYNEST_PHASE_2_1_CHANGELOG.md`, `RELAYNEST_PHASE_2_1_TEST_RESULTS.md`. |
| 2026-12-10 | Phase 2.2 independent review remediation completed: `BackupService` now validates all imported settings (including `alerts.thresholds`) via `SettingsService.validateSettingValue()` in both dry-run and actual import and enforces a `403` trust boundary on `security.provider_host_allowlist` unless `allow_allowlist_change=true` is explicitly passed; `SettingsService.updateSettings()` validates all keys first and writes atomically via `SettingsRepository.setJsonBatch()`; `validateProviderUrl()` hardened against trailing-dot hostnames, octal/hex/shortened IPv4 literals, and single-label hosts with Cloudflare Workers DNS rebinding limitation documented; `ExecutionService` streaming fixed so timeout/error SSE events write directly to the downstream output stream (never re-parsed by `translator.writable`), pre-first-byte `AbortSignal` cancels `reader`, and mid-stream `client_disconnected` closes cleanly; `wrangler` (`^4.172.1`) and `@cloudflare/vitest-pool-workers` (`^0.12.21`) added with `.github/workflows/backend-ci.yml` for Linux CI (`workerd` remains blocked on `android arm64 LE` locally); `pnpm typecheck` (0 errors) and `pnpm test` (**7 files, 32/32 tests passing** on `node:sqlite`) passed. Reports written: `RELAYNEST_PHASE_2_2_FINAL_REPORT.md`, `RELAYNEST_PHASE_2_2_CHANGELOG.md`, `RELAYNEST_PHASE_2_2_TEST_RESULTS.md`. Phase 3 remains NOT STARTED pending independent approval. |
| 2026-12-10 | Phase 2.3 consistency & edge-case verification completed: verified `BackupService`, `SettingsService.updateSettings()`, `ssrf.ts`, `rate-limit.service.ts`, and `execution.service.ts` against all review findings; added `ip6-localhost` / `ip6-loopback` SSRF blocks, downstream `output.readable` cancellation propagation to upstream `reader`, and `tests/phase23-regression.test.ts` (spoofed IP ignore in production, IPv6 localhost blocks, downstream cancellation, no duplicate `[DONE]`, mid-stream error closure). Verified `pnpm typecheck` (0 errors) and `pnpm test` (**8 files, 35/35 tests passing** on `Node v26.13.1` / `pnpm 12.22.0` / `node:sqlite`). `workerd` CI remains **NOT VERIFIED** locally (`android arm64 LE`) and `.github/workflows/backend-ci.yml` push via PAT is blocked without `workflow` scope. Live Cloudflare D1/KV remains **NOT VERIFIED**. Reports written: `RELAYNEST_PHASE_2_3_FINAL_REPORT.md`, `RELAYNEST_PHASE_2_3_CHANGELOG.md`, `RELAYNEST_PHASE_2_3_TEST_RESULTS.md`. |
| 2026-12-10 | Final Phase 2 Verification pass: removed stale Phase 2.1 current-status statements in `PROGRESS.md`; added zero-dependency Public Suffix validation (`backend/src/utils/public-suffix.ts`) wired into `SettingsService.validateSettingValue()` and `ssrf.ts` (`matchesAllowlist`), rejecting public-suffix/multi-tenant wildcards (`*.co.uk`, `*.org.uk`, `*.com.au`, `*.co.jp`, `*.workers.dev`, `*.github.io`, `*.s3.amazonaws.com`, etc.) with regression tests (`pnpm typecheck`: 0 errors; `pnpm test`: **8 files, 36/36 tests passing**; Worker ESM bundle `494.4kb`). Linux GitHub Actions CI (requires `workflow`-scoped PAT/push) and live Cloudflare staging (D1/KV/`RATE_LIMITER`) remain **NOT VERIFIED** pending credentials; see `RELAYNEST_PHASE_2_FINAL_APPROVAL_REPORT.md`. |
| 2026-12-10 | **Gate 1 Linux Workerd CI PASSED** (Run [`48460225545`](https://github.com/HAVENORA1/RelayNest/actions/runs/48460225545) on commit `b49777e5d27a54560c65381cbc2480a81d12b7c4`; later runs [`48461148650`](https://github.com/HAVENORA1/RelayNest/actions/runs/48461148650) and [`48476749313`](https://github.com/HAVENORA1/RelayNest/actions/runs/48476749313)): configured `pnpm-workspace.yaml` (`workerd: false`, `sharp: false`, `esbuild: true`), aligned `wrangler.toml` `compatibility_date = "2026-03-01"`, upgraded `tests/workers/workerd-smoke.test.ts` + `vitest.workers.config.ts` (migrations `0001`–`0003`, `UPDATE RETURNING`, FKs, `batch()`, KV, `RATE_LIMITER`, `/health`, `/admin/v1/session` `401`/`200` with `rna_` token, Web Crypto AES-256-GCM). Verified `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm test` (`8 files, 36/36`), `pnpm test:workers` (`1 file, 3/3` inside real `workerd`), and `wrangler deploy --dry-run` (`510.48 KiB / gzip 95.23 KiB`). Created `RELAYNEST_PHASE_2_FINAL_VERIFICATION_REPORT.md`. Phase 3 remains NOT STARTED. |
| 2026-12-10 | **Gate 2 Live Cloudflare Staging Verification PASSED** (Run [`48476748448`](https://github.com/HAVENORA1/RelayNest/actions/runs/48476748448) on commit `4cae97653145dbb3cd0aefff3f2aa5220599740a`, alongside CI Run [`48476749313`](https://github.com/HAVENORA1/RelayNest/actions/runs/48476749313) and prior Run [`48461148650`](https://github.com/HAVENORA1/RelayNest/actions/runs/48461148650)): provisioned isolated staging resources (`relaynest-db-staging` `fa9d6e73-3dd8-401d-84df-969e2a84912e`, `relaynest-kv-staging` `da6b62e6f1d946bd95a5526730ad1541`, `[env.staging]` `relaynest-staging` on `test33y.workers.dev` with `RATE_LIMITER` `5/10s`). Verified D1 migrations `0001`–`0003`, `UPDATE RETURNING`, `SQLITE_CONSTRAINT_FOREIGNKEY`, atomic `db.batch()` settings commit + `ux_fallback_groups_public` failure rollback, KV REST (`HTTP 404` after expiry) & Worker/Wrangler write/read/delete/list `[]`, and `RATE_LIMITER` allow (`200` on 1–6) -> deny (`429 rate_limited` on 7–8) -> `13s` window recovery (`200`). Cleaned up temporary staging data and deleted GitHub Actions secrets. Created `RELAYNEST_CLOUDFLARE_STAGING_VERIFICATION_REPORT.md` and updated `RELAYNEST_PHASE_2_FINAL_VERIFICATION_REPORT.md`. Phase 3 remains NOT STARTED pending independent final approval. |
| 2026-12-10 | **Commit Integrity & Tree Equivalence Verification COMPLETED:** Verified byte-for-byte identity across all **113 files** in `backend/` (tree OID `e323d7a4998cd6ce9aab633dbe720a0d23768c29`) and `.github/` (tree OID `2bde4fb6e9604e72b63a54f29349369a123335b4`), plus `docs/` (`c7de5a27d349145b798868bbb7b52e1921f07d20`) and `.gitignore` (`b85c515f37a4d564a5932304797673ae1a643859`), between `4cae97653145dbb3cd0aefff3f2aa5220599740a` (Staging Run `48476748448`) and `78ca1cf73763b7f066600244d1305b9653b5a3bd` (CI Run [`48477236600`](https://github.com/HAVENORA1/RelayNest/actions/runs/48477236600)). Created `RELAYNEST_COMMIT_INTEGRITY_VERIFICATION.md` with full 113-file SHA-256 manifest, updated reports, and switched GitHub push workflow to incremental child commits on top of `78ca1cf73763b7f066600244d1305b9653b5a3bd` (no root-commit reset). |
