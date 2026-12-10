# RelayNest — Phased Roadmap

- **Document:** Phase 1 design deliverable
- **Status:** Draft for owner review
- **Date:** 2026-12-09

The project follows the owner's three-phase structure. Each phase has an explicit gate; nothing moves forward without the previous gate passing.

---

## Phase 1 — Architecture and technical design (current)

**Goal:** Freeze the architecture, contracts, schema, security model, and plan before implementation.

Deliverables:

- [x] Final system architecture (`01-architecture.md`)
- [x] Backend and Android application architecture (`01-architecture.md` §4, §6)
- [x] Cloudflare Workers architecture (`01-architecture.md` §7)
- [x] D1 database schema + migrations plan (`02-database.md`)
- [x] KV usage strategy (`01-architecture.md` §8, `02-database.md` §8)
- [x] Provider adapter architecture (`04-adapters.md`)
- [x] Unified API contract (`03-api-contract.md`)
- [x] Base URL and RelayNest API key design (`03-api-contract.md` §2)
- [x] Authentication and encryption strategy (`05-security.md`)
- [x] Routing and fallback logic (`06-routing.md`)
- [x] Usage monitoring architecture (`07-monitoring.md`)
- [x] Hosting monitoring architecture (`07-monitoring.md` §4)
- [x] Security model (`05-security.md`)
- [x] Error-handling strategy (`03-api-contract.md` §5, `04-adapters.md`)
- [x] Project folder structure (`01-architecture.md` §9)
- [x] Dependency map (`01-architecture.md` §10)
- [x] Testing strategy (`08-testing.md`)
- [x] Risks, limitations, owner decisions (`09-risks-decisions.md`)
- [x] Owner review & documentation corrections: zero-D1-write pre-auth admin limiting, `N = 0..5` D1 write budget, fallback-group uniqueness (`ux_models_group_provider_upstream`), `gw_daily:` `expires_at` cleanup, KV invalidation triggers, `hosting_metrics` retention, API clarifications
- [x] `PROGRESS.md` maintained; spec preserved verbatim
- [ ] **Owner approval of Phase 1 — required gate**

**Gate:** Owner reviews docs and approves decisions D1–D16 (or requests changes). No code written before this.

---

## Phase 2 — Backend development and testing

**Goal:** Working, tested Cloudflare Workers backend, deployed only when the owner is ready (deployment itself is Phase 3 per the owner's roadmap; local verification and dry-run happen here).

Build order is incremental; each step ships with tests and a short report.

### 2.1 Scaffold and baseline

- `backend/` project with TypeScript, Wrangler, Vitest, Workers pool
- `wrangler.toml` (D1/KV bindings, vars, cron placeholder)
- Health endpoint (`GET /health`, `GET /v1/health`) and request-id middleware
- Central error middleware + error envelope
- Body-size guard, CORS deny-by-default
- **Tests:** health, request ids, 404/405, error shape, body limit, typecheck

### 2.2 Database, settings, encryption

- Apply `0001_init.sql` + `0002_seed_defaults.sql` locally
- Repository layer (prepared statements)
- Fallback-group (`ux_models_group_provider_upstream`), model, gateway-request, and `rate_limit_windows` (`expires_at`) tables
- AES-256-GCM encryption service + versioned format + AAD
- Admin auth (hash secret, constant-time compare in memory, 0 D1 writes) + bounded per-isolate pre-auth IP limiter (with `CF-Connecting-IP` missing fallback)
- Settings service (thresholds, defaults, plan limits, timeout/platform caps)
- Verify current Cloudflare Free plan limits, Workers `ratelimit` binding availability, D1 `RETURNING` support, and D1 blocked-UPSERT/delete write-billing semantics
- Audit service
- **Tests:** migrations fresh/re-run, crypto round-trip/failure, admin auth, settings validation, atomic limiter UPSERT, pre-auth 0-D1-write IP limiter, D1 `RETURNING` and failed-write accounting

### 2.3 Providers, credentials, models

- CRUD endpoints and validation (HTTPS URL rules, enums, ranges)
- Credential encryption at rest, masked responses, fingerprint
- Provider/credential connection tests (OpenAI-compatible + Gemini endpoints)
- Remote model listing where supported
- Fallback group manager CRUD + capability floor
- Model manager CRUD + group membership + capability manifests + uniqueness rules
- **Tests:** CRUD, cascade/cleanup, secret non-leakage, URL/SSRF rules, capability-floor rejection, audit events

### 2.4 RelayNest API keys

- Key generation (`rn_` + 32 bytes), SHA-256 hash storage, fingerprint
- List (masked), create (plaintext once), revoke, rotate
- Gateway auth middleware + atomic per-key rate limiting (`gw:<client_id>`, optional `gw_daily:<client_id>`) + separate post-auth D1 `admin:global` & pre-auth zero-D1-write IP buckets
- **Tests:** lifecycle, revoked/disabled, hash lookup, one-time reveal, concurrent limiter test, `gw_daily:` cleanup preservation, pre-auth 0 D1 writes, request-vs-attempt accounting, auth separation

### 2.5 Adapters

- Adapter interface + normalization utilities
- `openai_compatible` adapter (OpenRouter, Groq, Cerebras configurations)
- `gemini` adapter (native request/response/error mapping)
- `generic_http` adapter (experimental mapping, validation)
- Mock fixtures for every provider
- **Tests:** full adapter matrix from `08-testing.md` §3.4

### 2.6 Gateway (non-streaming)

- `POST /v1/chat/completions` (non-streaming) + `max_tokens`/`max_completion_tokens` conflict checks
- `GET /v1/models` (+ KV `models:public:v1` cache invalidated on provider, model, fallback-group, routing-policy/`free_only`, and backup-import writes)
- Model resolution (`auto`, explicit fallback group, unknown)
- Response normalization + usage extraction
- **Tests:** success paths, validation errors, unknown group, usage present/absent, key auth

### 2.7 Routing and fallback

- Eligibility filters, group membership, two-layer capability checks, `auto` deduplication, `fallback_enabled` rules, strategies, deterministic sort
- Cooldown from provider reset data, circuit breaker
- Bounded fallback, free-only enforcement, manual/auto behavior
- Request-vs-attempt accounting, timeout budget & min-budget exhaustion precedence, exhaustion errors
- **Tests:** full routing/capability/timeout matrix (`08-testing.md` §3.5, §3.10)

### 2.8 Streaming (gated)

- SSE pass-through/rewrite for OpenAI-compatible adapters
- Gemini SSE translation (only if tests pass)
- Per-model `streaming` capability enforcement
- Mid-stream error handling
- **Tests:** chunk correctness, `[DONE]`, malformed chunks, no fallback after start; if tests fail → feature stays disabled and is documented

### 2.9 Usage, hosting, alerts, dashboard APIs

- Usage events + daily aggregation, gateway-request ledger, gateway-vs-attempt counts
- Quota snapshots from documented headers/API only
- Hosting metrics (optional Cloudflare Analytics; persistent D1-observed vs temporary in-memory counters; labels, stale states, `hosting_metrics` 30d retention keeping latest snapshot)
- Alerts thresholds + dedupe + ack/resolve
- Dashboard/admin endpoints (all §7.1 endpoints)
- Backup export/import (non-secret), audit listing, diagnostics
- **Tests:** `08-testing.md` §3.6–3.10 + migration tests

### 2.10 Hardening and local verification

- Full test suite + typecheck, coverage on critical modules
- Secret-redaction scan, dependency audit
- Free-plan CPU measurement notes (local/dev), capacity documentation
- Deployment dry-run instructions (actual deploy deferred to Phase 3 with owner)
- README + API docs finalized
- **Gate:** all backend tests pass (or failures explicitly documented and accepted by owner), no secrets, owner approves Phase 3.

---

## Phase 3 — Android app, deployment, final delivery

**Goal:** Flutter management app, GitHub Actions APK build, Cloudflare deployment, end-to-end test, final APK + source.

### 3.1 Flutter foundation

- App scaffold, theme (light/dark), navigation
- First-run setup: backend URL + admin token, session check, Keystore storage
- API client + typed models + error mapping
- **Tests:** setup flow, token storage, session validation, connection errors

### 3.2 Core screens

- Dashboard (counts, health, recent requests, connection info card)
- Provider Manager (CRUD + test)
- Credential Manager (masked, add/test/delete)
- Fallback Group Manager (members, capability floor, compatibility warnings)
- Model Manager (CRUD + test)
- Routing Manager
- **Tests:** widget tests for each flow

### 3.3 Gateway access + monitoring screens

- API Keys screen: create (one-time reveal + copy), list masked, revoke, rotate
- Usage Monitor (grouping, source labels)
- Hosting Monitor (status labels, stale/unavailable)
- Alerts (thresholds, ack/resolve)
- Settings (refresh interval, free-only confirm, backup/restore, diagnostics)
- **Tests:** one-time reveal, masking, stale states, confirmations, no chat UI

### 3.4 Backup/restore and polish

- Export non-secret config; optional encrypted full backup
- Import preview + validation + rollback
- Offline caching + stale labels
- Accessibility basics, no heavy animations
- **Tests:** backup round-trip, malformed import, offline

### 3.5 GitHub account, repo, Actions

Owner-guided, step by step (no assumptions about existing accounts):

1. Create the dedicated GitHub account (email, username, 2FA).
2. Create a **private** repository.
3. Add the repo as a remote and push the local project.
4. Add `.github/workflows/ci.yml` (backend tests) and `apk.yml` (Flutter build).
5. Configure signing secrets in the repo settings (base64 keystore + passwords), never committed.
6. Trigger the workflow; download the APK artifact.

**Gate:** workflow produces an installable APK artifact.

### 3.6 Cloudflare deployment (owner-guided)

1. Create/verify Cloudflare account on Free plan.
2. `wrangler login` (browser OAuth) or use a scoped API token (owner's choice).
3. Create D1 database + KV namespace; update `wrangler.toml`.
4. Set secrets: `CREDENTIAL_ENCRYPTION_KEY`, `OWNER_ADMIN_TOKEN_HASH` (owner generates token; it is entered into the app).
5. Apply migrations (remote), deploy Worker.
6. Run smoke tests on `/health`, key creation, provider test, chat completion.
7. Optional: Cloudflare Edge WAF Rate Limiting rule on `/admin/v1/*` and Cloudflare Analytics token for hosting metrics.

### 3.7 Connect and test end to end

- Install APK, enter backend URL + admin token
- Add providers/credentials/models (owner's free-tier keys)
- Create a RelayNest key; configure an external OpenAI-compatible client
- Run the full acceptance checklist (`08-testing.md` §5)
- Verify fallback, revoke/rotate, free-only, usage/hosting labels, offline stale behavior

### 3.8 Final delivery

- Final APK (artifact link + local path if downloaded)
- Complete source code (private repo)
- Updated docs: README, deployment guide, security guide, backup guide, troubleshooting, known limitations
- `PROGRESS.md` final status + open items
- Owner acceptance checklist signed off

---

## Phase gates and reporting

At the end of every sub-step, report:

- Files created/modified
- Commands run
- Tests performed + results (pass/fail)
- Known limitations / open questions
- Exact next step

No phase is marked complete without executed evidence. No secrets in reports.

---

## Handoff protocol (for any model/session continuing this project)

1. Read `PROGRESS.md` first.
2. Read `docs/00-master-spec.md` (verbatim owner spec) and the relevant design doc.
3. Check the current phase gate; **do not start Phase 2 before owner approval** (already granted only if `PROGRESS.md` says so).
4. Never modify the original uploaded spec; `docs/00-master-spec.md` is the preserved copy.
5. Update `PROGRESS.md` after every meaningful step (what was done, test results, next step).
6. Keep the three-phase structure and phase gates; record any design change with date/reason before implementing.
7. Never add paid services, fabricated quotas, or chat UI to v1.
