# RelayNest — Project Context

- **Purpose:** self-contained context for a new developer/agent taking over in Google Antigravity.
- **Snapshot date:** 2026-12-09
- **Current phase:** Phase 1 — Architecture and technical design
- **Gate status:** **NOT APPROVED.** Phase 2 implementation must not start until the owner explicitly says “Phase 1 approved” (or equivalent written approval).
- **Implementation state:** documentation only. No backend or mobile source code, package manifests, migrations, tests, or deployment configuration exist yet.
- **Authoritative status file:** `PROGRESS.md`.

---

## 1. What RelayNest is

RelayNest is a single-owner AI API gateway plus a Flutter Android **management app**:

1. It exposes **one stable OpenAI-compatible base URL**:
   `https://<worker>.<subdomain>.workers.dev/v1`
2. External clients authenticate with **RelayNest-issued keys** (`rn_...`), never with provider keys.
3. The Cloudflare Worker routes requests across configured free-tier providers (initially OpenRouter, Groq, Google Gemini, Cerebras, plus custom OpenAI-compatible providers).
4. The Android app is a control panel: providers, credentials, fallback groups, models, routing, API keys, usage, hosting metrics, alerts, settings, and backup/restore.
5. The app has **no chat UI, no prompt composer, and no chat history**. This is a confirmed owner requirement and a hard scope constraint.

The project is deliberately split into three phases with owner gates:

| Phase | Scope | Status |
|---|---|---|
| 1 | Architecture, schema, API contract, security, routing, monitoring, tests design | Documents complete with review corrections; awaiting approval |
| 2 | Cloudflare Workers backend + automated tests | Blocked |
| 3 | Flutter Android app, GitHub Actions APK, deployment, delivery | Blocked |

---

## 2. Owner-confirmed requirements (non-negotiable)

These were explicitly confirmed on 2026-12-09:

1. **Management-only Android app.** No AI chat UI, no prompt composer, no conversation history.
2. **Cloudflare Free plan + `*.workers.dev`** to start. No paid upgrade, paid binding, or paid resource may be enabled without explicit owner approval.
3. **GitHub Actions APK build** from a **dedicated new GitHub account and private repository** in Phase 3. Do not use or assume HAVENORA1. The account does not exist yet; do not wait for it.
4. **Initial providers:** OpenRouter, Groq, Google Gemini, Cerebras (free tiers).
5. **Mandatory unified access:**
   - One base URL for clients.
   - RelayNest-generated `rn_...` keys with create, list, revoke, and rotate; plaintext shown exactly once.
   - Provider keys remain encrypted on the backend and are never returned to clients or the app.
   - V1 endpoints: `POST /v1/chat/completions`, `GET /v1/models`, `GET /health`, `GET /v1/health`.
6. **Honest data only.** Every metric carries its source, status, coverage, and observation time. Unknown/stale data is shown as `UNAVAILABLE`/`STALE`, never as zero or a fabricated quota.
7. **No automatic paid fallback.** Free-only is ON by default and cannot be changed silently.

Additional accepted architecture decisions: see §7 and `docs/09-risks-decisions.md` §3.

---

## 3. Current gate and what it means

- Phase 1 documents were reviewed independently. The review accepted the overall architecture and the mandatory key system, but found four issues (rate-limiter/accounting, D1 write budget, fallback compatibility, local metrics) plus a timeout ambiguity.
- All four corrections and the timeout clarification have been applied to the Markdown design set. They are summarized in `PROGRESS.md` §4 and `HANDOFF.md` §4.
- The owner has **not** approved Phase 1. The owner explicitly withholds approval until the correction report is reviewed.
- Until approval:
  - Do not create `backend/` or `mobile/` source.
  - Do not run `npm create`, `flutter create`, or scaffold generators.
  - Do not write migrations, tests, or deployment files.
  - Do not create a GitHub repository or deploy anything.
  - Documentation edits are allowed only to answer owner review comments; record them in `PROGRESS.md`.
- Approval must be explicit. “Looks good”, silence, or the existence of corrected docs is **not** approval. Record the owner's exact approval phrase and date in `PROGRESS.md` before starting Phase 2.

---

## 4. Architecture at a glance

```
External OpenAI-compatible client
  │  Authorization: Bearer rn_...
  ▼
Cloudflare Worker  (TypeScript, Hono, Zod)
  ├─ /v1/chat/completions   gateway (auth → limiter → validation → routing → adapter fetch)
  ├─ /v1/models             cached public model/group list
  ├─ /health, /v1/health    liveness/readiness
  └─ /admin/v1/*            owner API (rna_ admin token)
        │
        ├─ D1 (SQLite): providers, credentials (encrypted), fallback groups, models,
        │   routing policies, gateway keys (hashed), request ledger, attempt ledger,
        │   atomic rate-limit windows, usage, quotas, alerts, audit, settings
        ├─ KV: `/v1/models` cache only (never counters or security decisions)
        └─ Provider APIs: OpenRouter, Groq, Gemini, Cerebras, custom OpenAI-compatible

Flutter Android management app
  └─ talks only to /admin/v1 with the owner admin token; no provider keys, no chat UI
```

**Stack:** Cloudflare Workers, D1, KV, TypeScript, Hono, Zod, Vitest (Phase 2); Flutter/Dart (Phase 3).
**Deployment target:** Free plan, `*.workers.dev`.
**Prefixes:** `/v1` gateway, `/admin/v1` admin, `/health` and `/v1/health` health.
**Repository layout (future):** `backend/`, `mobile/`, `docs/`; only `docs/` exists now.

---

## 5. Key flows

### 5.1 Gateway request

1. Assign `X-Request-Id` (`req_<uuid>`).
2. Authenticate `rn_...` key by SHA-256 hash lookup in `gateway_clients`; reject missing/unknown/revoked/disabled keys with `401 invalid_api_key` before any limiter count.
3. Acquire **one** atomic rate-limit slot for the key (`rate_limit_windows`, scope `gw:<client_id>`) after authentication and before body-size/schema validation.
4. Enforce body size (default 2 MiB), then validate the OpenAI-compatible request with Zod.
5. Resolve the requested `model` to an explicit fallback group (`fallback_groups.public_id`) or `auto`.
6. Build the eligible candidate list: group membership, adapter∩model capabilities (`400`), free-only policy (`503 free_only`), health/cooldown/circuit (`503`), timeout budget.
7. Select by policy (`priority`, `round_robin`, `least_recently_used`, `least_observed_usage`) and execute at most 3 attempts by default (schema max 5), only within the same group.
8. Write **one** `gateway_requests` row per accepted request and **one** `usage_events` row per provider attempt.
9. Return normalized response/error with `X-Request-Id` and, where safe, `X-RelayNest-Provider` / `X-RelayNest-Upstream-Model`.

Rate-limited rejections do **not** increment the window and do **not** create a ledger row; they are visible only in Worker logs/analytics. If the limiter store is unavailable, the gateway fails closed with `503 service_unavailable`.

### 5.2 RelayNest key lifecycle

- Create: generate `rn_` + 32 cryptographically random bytes (base64url); store only SHA-256 hash, prefix/last4, label, flags, timestamps; return plaintext once.
- List: masked only.
- Revoke: immediate; revoked keys fail before the limiter.
- Rotate: revoke old, create new, reveal new plaintext once.
- External client config: base URL `https://<worker>.<subdomain>.workers.dev/v1`, API key `rn_...`.

### 5.3 Admin access

- Owner admin token format `rna_...`; only its SHA-256 hash is stored in a Worker secret (`OWNER_ADMIN_TOKEN_HASH`).
- Android app stores the token in `flutter_secure_storage`; `allowBackup=false`.
- Admin rate limits are separate from gateway quotas and never burn D1 writes pre-auth:
  - optional Edge WAF rule on `/admin/v1/*` (Phase 3; availability/quotas on Free unverified)
  - Worker pre-auth per-IP: 300/min (`admin_ip:<ip>` in bounded per-isolate memory; `30/min` on `admin_ip:unknown` in prod when `CF-Connecting-IP` is absent; **0 D1 writes**; **not** global DDoS or invocation-exhaustion protection)
  - post-auth global: 120/min (`admin:global` atomic D1)
- Admin writes are audited with safe metadata only (never secrets or raw request bodies).

---

## 6. Data model summary

16 tables in the design schema (`docs/02-database.md` §3; the SQL block was applied cleanly to a local SQLite database as a syntax/schema check, not as D1 verification):

| Group | Tables |
|---|---|
| Configuration | `providers`, `credentials`, `fallback_groups`, `models`, `routing_policies`, `settings` |
| Gateway access | `gateway_clients`, `gateway_requests`, `rate_limit_windows` |
| Usage/monitoring | `usage_events`, `usage_daily`, `quota_snapshots`, `hosting_metrics` |
| Operations | `alert_events`, `audit_events`, `rotation_state` |

Key relationships and rules:

- A `models` row is a provider-specific member of one `fallback_groups` row; `ux_models_group_provider_upstream` allows the same `(provider_id, upstream_model_id)` in separate groups (e.g. shared pool + dedicated pinned group), while fallback is strictly intra-group.
- `fallback_groups.public_id` is the unique gateway-facing model id. Matching upstream model names/ids never creates a fallback pool.
- `gateway_requests` = one row per accepted client request; `usage_events` = one row per provider attempt.
- `rate_limit_windows` uses `(scope, window_start)` with `expires_at` (`window_end + 600 s grace`) and an atomic UPSERT; active `gw_daily:` windows are preserved across minute cleanup.
- Usage history is not foreign-keyed to providers/credentials so it survives deletions.
- Provider credentials are AES-256-GCM encrypted (`encrypted_secret`) with versioned keys; plaintext never leaves the Worker.

---

## 7. Critical decisions D1–D16 (recommended, pending owner approval)

Full rationale: `docs/09-risks-decisions.md` §3.

| # | Decision | Summary |
|---|---|---|
| D1 | Admin auth | `rna_` high-entropy bearer token; SHA-256 hash in Worker secret; token in Android Keystore |
| D2 | Model naming/fallback *(pending)* | Explicit fallback groups (`public_id`); `ux_models_group_provider_upstream` allows shared + pinned groups; `auto` deduplication; no name-based fallback |
| D3 | Streaming | Non-streaming first; streaming enabled per adapter/model only after tests; clear error otherwise |
| D4 | Retention *(growth noted)* | Requests/usage events 90 d, `hosting_metrics` 30 d (keep latest), audit 180 d, alerts 90 d, `rate_limit_windows` via `expires_at`, `usage_daily` kept forever (long-term D1 storage growth noted) |
| D5 | Defaults *(pending)* | Free-only ON, priority routing, 3 attempts (schema max 5), `60 s` default / `5–120 s` overall, `60 s` default / `1–120 s` per-attempt, `30 s` default / `5–120 s` stream idle, `10 min` default / `1–10 min` stream max, 60 req/min gateway, 120/min admin D1 + 300/min per-isolate IP (`30/min` missing-IP prod), 2 MiB body |
| D6 | Metrics | Optional Cloudflare Analytics; local D1-observed metrics labelled with coverage/time; in-memory counters TEMPORARY; unavailable/stale never zero; plan limits unverified |
| D7 | V1 API | Text chat completions + models + health; unsupported fields & conflicting `max_tokens`/`max_completion_tokens` rejected explicitly |
| D8 | Deployment | `*.workers.dev` now; custom domain later |
| D9 | GitHub | Local git now; dedicated GitHub account/private repo/Actions in Phase 3; never assume HAVENORA1 |
| D10 | APK signing | Release keystore in Phase 3; GitHub encrypted secrets; documented offline backup |
| D11 | Device token storage | `flutter_secure_storage`; `allowBackup=false` |
| D12 | Rate limiting | Atomic D1 fixed-window UPSERT with `expires_at` per key (`gw:`, optional `gw_daily:`, post-auth `admin:global`); fail closed (`503`) |
| D13 | Accounting | One `gateway_requests` row per accepted request + one `usage_events` row per attempt; rate-limited rejections not in D1 |
| D14 | D1 write budget | Recalculated across `N = 0..5`: default `N = 3` (~15–17 / ~19–21 steady) and schema-max `N = 5` (~23–26 / ~29–32 steady); assumptions vs estimates vs unverified limits; 5% reserve; no auto paid upgrade |
| D15 | Timeouts *(pending)* | Non-streaming `60 s` default / `120 s` ceiling overall; `60 s` default / `1–120 s` per-attempt; `remaining <= 0` → `504`, low-budget after failure → last normalized error; streaming `30 s` idle / `10 min` max; platform caps unverified until Phase 2 |
| D16 | Pre-auth admin limiting *(pending)* | Option A recommended: optional Edge WAF (unverified) + bounded per-isolate memory IP limiter (**not** global DDoS/invocation-exhaustion protection) + in-memory `rna_` verify (0 D1 writes; edge fail-open) vs fail-closed vs Workers `ratelimit` binding (unverified) |

---

## 8. Invariants that must survive implementation

1. `docs/00-master-spec.md` is a **verbatim** copy of the owner's spec. Never edit it. Its SHA-256 is `cd563628a2f70467258a357a45fc02c19390159953bb8a6558793975471ef1ef`.
2. No implementation before explicit Phase 1 approval.
3. One public base URL and RelayNest-issued `rn_...` keys. Clients never receive provider keys.
4. Provider credentials encrypted at rest; masked in API responses; never logged.
5. Free-only is the default and paid models are never selected as a silent fallback.
6. Fallback only within an explicit compatibility group; every requested capability/parameter must be supported by both adapter and model; unknown = unsupported.
7. Never silently drop parameters, truncate output, disable streaming, or switch to a non-streaming/incompatible model.
8. One rate-limit slot per authenticated gateway request, independent of attempts; atomic store; fail closed; admin buckets separate.
9. One `gateway_requests` row per accepted request; one `usage_events` row per attempt.
10. D1 capacity is planned at worst-case fallback, not best case; historical Cloudflare limits are not guaranteed.
11. Metrics preserve `source`, `status`, `coverage`, `observed_at`; persistent D1 observation is not official Cloudflare usage; in-memory counters are temporary.
12. Missing/stale data is `UNAVAILABLE`/`STALE`, never `0`.
13. Overall deadline vs per-attempt timeout semantics are enforced as in `docs/06-routing.md` §9.
14. No chat UI, no prompt composer, no conversation history in the Android app.
15. No automatic paid upgrade, paid binding, or paid resource.
16. No secrets in git, docs, logs, error responses, or the migration ZIP.

---

## 9. Capacity and monitoring reality

- D1 row writes are the binding constraint before Worker request count on the Free plan.
- Worst-case gateway request: default `N = 3` attempts ≈ **15–17 row writes** before cleanup (**19–21** steady-state); schema-max `N = 5` attempts ≈ **23–26 row writes** before cleanup (**29–32** steady-state with `+(N+1)` deletes); post-limiter `N = 0` rejections = **2** writes (**~3** steady-state).
- At an **illustrative unverified** 100,000 rows/day and 5% post-auth admin/cron reserve (`95,000`), realistic steady capacity at `N = 3` is roughly **5k–16k accepted requests/day** (typical **8k–12k/day**), dropping to **~3.0k–4.1k/day** under sustained 5-attempt worst-case fallback. The theoretical single-attempt ceiling is ~23.8k/day and must not be used as a planning number.
- Indefinite `usage_daily` retention (`D4`) causes monotonic long-term D1 storage growth and is monitored against Free D1 limits.
- Historical Cloudflare limits are explicitly **not guaranteed current**. Verify them from official Cloudflare documentation and local D1 instrumentation in Phase 2.
- Persistent local metrics come from committed D1 rows; they can be incomplete after crashes/write failures. Temporary in-memory counters are per-isolate and cannot be aggregated. Neither is official Cloudflare account usage.

---

## 10. Security and secrets

- Provider keys: AES-256-GCM encrypted in D1, versioned key, AAD; never returned after save.
- RelayNest gateway keys: only SHA-256 hash stored; plaintext revealed once at creation/rotation.
- Admin token: only SHA-256 hash in Worker secret; high-entropy `rna_...`; sent over HTTPS only.
- Worker secrets: `CREDENTIAL_ENCRYPTION_KEY`, `OWNER_ADMIN_TOKEN_HASH`, optional `CF_ANALYTICS_TOKEN`.
- CORS denied by default; no cookies; no browser sessions.
- SSRF controls for provider URLs; HTTPS only; no private/localhost targets.
- Audit logs contain safe metadata only.
- The migration package contains **no** `.env`, keys, passwords, tokens, or provider credentials.

---

## 11. Repository, environment, and source-of-truth

**Current repository:** `/data/user/0/ai.antigem/files/home/projects/relaynest`
**Local git:** initialized; base commit `26c1a13` (`Phase 1: architecture, schema, API contract, security, routing, monitoring, tests, roadmap`); no remote configured. The review-correction edits and handoff documents are part of the working tree snapshot delivered in the migration ZIP.

**Environment facts (this machine):**
- Node, npm, pnpm, Java, git, curl available.
- Flutter/Dart **not installed**; Android SDK only partial (no local APK build).
- `gh` not logged in; no GitHub account configured.
- SQLite is available for local schema checks.

**Source-of-truth order when documents conflict:**
1. `docs/00-master-spec.md` (owner spec; immutable)
2. Owner's explicit written decisions/approvals (recorded in `PROGRESS.md`)
3. `docs/09-risks-decisions.md` and the other design docs
4. `PROGRESS.md` status/handoff notes
5. This context file / `HANDOFF.md`
6. `NEXT_AGENT_PROMPT.md`, `MIGRATION_GUIDE.md`, `FILE_MANIFEST.md`

If a conflict is material, stop and ask the owner; do not silently choose.

---

## 12. Glossary

| Term | Meaning |
|---|---|
| Gateway request | One authenticated client request, regardless of retries/fallbacks |
| Provider attempt | One call to one provider/model/credential |
| Fallback group | Explicit owner-declared set of interchangeable models, addressed by `public_id` |
| Capability floor | Group-level required capabilities every member must satisfy |
| Effective capability | Adapter capability AND model manifest; unknown = false |
| `rn_` | Prefix of RelayNest gateway API keys |
| `rna_` | Prefix of the owner admin token |
| `local_d1_observed` | Persistent local metric derived from committed D1 rows; not official Cloudflare usage |
| `local_memory_observed` | Per-isolate temporary counter; never aggregated or used for enforcement |
| Free-only | Policy that only `cost_class = 'free'` members are eligible |
| Write budget | Planned D1 row writes/day, computed at worst-case fallback and including admin/cron reserve |
| Gate | Explicit owner approval required before the next phase |

---

## 13. Known limitations (documented, not hidden)

1. Fixed 60 s rate-limit windows allow a burst of up to ~2× the configured rate across a boundary.
2. Rate-limited rejections are not stored in D1; they are visible only in Worker logs/analytics.
3. Local request/attempt metrics can be incomplete after a crash or failed D1 write.
4. Fallback correctness depends on owner-declared capabilities; RelayNest cannot prove behavioral identity.
5. Cloudflare execution limits, Edge WAF free-tier availability, Workers `ratelimit` binding compatibility, and D1 delete-billing semantics are unverified Phase 2/3 checks.
6. D1 UPSERT `RETURNING` behavior and whether a blocked limiter UPSERT counts as a write are unverified; Phase 2 checks.
7. Pre-auth `/admin/v1/*` uses 0 D1 writes, but a per-isolate in-memory IP limiter is NOT global DDoS protection and does NOT prevent distributed Worker invocation exhaustion across PoPs/isolates.
8. No implementation or executed tests exist yet; the test matrix is a design, not evidence.
9. `docs/02-database.md` SQL was checked with local SQLite for syntax/schema only; D1 behavior must still be verified.
10. Unified timeout defaults/ceilings (`60 s` default / `120 s` provisional ceiling overall; `60 s` default / `1–120 s` per-attempt; `30 s` default idle; `10 min` default & provisional ceiling stream max) are recommended Phase 1 values pending explicit owner approval (`D5`, `D15`) and Cloudflare platform verification.
