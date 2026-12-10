# RelayNest — System Architecture

- **Document:** Phase 1 design deliverable
- **Status:** Draft for owner review
- **Date:** 2026-12-09
- **Scope:** Architecture only. No implementation code in this phase.
- **Source of truth:** `docs/00-master-spec.md` (verbatim copy of the owner's specification).

---

## 1. Goals and non-goals

### 1.1 Goals

1. One stable, OpenAI-compatible gateway base URL: `https://<worker>.<subdomain>.workers.dev/v1`.
2. Combine multiple AI providers (OpenRouter, Groq, Google Gemini, Cerebras initially, plus custom providers) behind that one API.
3. RelayNest-issued API keys (`rn_...`) for external clients; provider keys never leave the backend.
4. A lightweight Flutter Android **management app** (not a chat app) for configuration and monitoring.
5. Deterministic routing, bounded fallback, rate-limit cooldown, circuit breaking, free-only protection.
6. Honest usage and quota reporting: every number carries a source and confidence label.
7. Free-Cloudflare-first design; no automatic paid upgrade, ever.
8. Security-first handling of provider credentials and RelayNest keys.
9. Architecture that can later support multiple users, without implementing multi-user features in v1.

### 1.2 Non-goals (v1)

- AI chat UI, chat history, prompt composer, image/voice generation UI.
- Public registration/login, subscriptions, payments, ads, social features.
- Running a 24/7 server on the phone.
- Provider marketplace or automatic provider discovery.
- Paid plan automation of any kind.
- Multi-tenant billing, quotas, or team management (architected for later, not built).

---

## 2. System context

```
                    HTTPS + RelayNest key (rn_...)             ┌─────────────────────────────────────────┐
 External AI client ─────────────────────────────────────────▶│        RelayNest Gateway Worker         │
 (OpenAI-compatible app / SDK / tool)                         │        Cloudflare Workers (TypeScript)  │
                    ◀─────────────────────────────────────────│                                         │
                    OpenAI-shaped JSON / SSE                   │  ┌───────────────────────────────────┐  │
                                                               │  │ Auth → Limit → Validate → Route   │  │
 RelayNest Android app ───────────────────────────────────────▶│  │ → Adapt → Execute → Normalize → Record    │  │
 (Flutter management client)        HTTPS + admin token       │  └───────────────────────────────────┘  │
                    ◀─────────────────────────────────────────│                                         │
                    Admin JSON (`/admin/v1/*`)                  └───────┬─────────────────┬───────────────┘
                                                                       │                 │
                                                        D1 (config, usage)      KV (optional cache)
                                                        Worker Secrets (keys)   optional Cron + Analytics
                                                                       │
                                                                       ▼ HTTPS, provider key decrypted
                                                                       │ in memory only
                                        ┌──────────────┬───────────────┼──────────────┬───────────────┐
                                        ▼              ▼               ▼              ▼               ▼
                                   OpenRouter        Groq           Gemini        Cerebras      Custom providers
```

Key point: **the Android app is a control panel and never hosts the gateway.** The Worker runs when a request arrives; no phone or PC needs to stay online.

---

## 3. Components

| Component | Technology | Responsibility |
|---|---|---|
| Gateway Worker | Cloudflare Workers, TypeScript | `/v1/*` OpenAI-compatible API, `/health`, routing, adapters, usage recording |
| Admin API | Same Worker, `/admin/v1/*` | Owner-only configuration and monitoring API |
| Android app | Flutter | Manage providers/credentials/fallback groups/models/routing/keys, view usage and hosting metrics |
| D1 | Cloudflare D1 (SQLite) | Providers, credentials (encrypted), fallback groups/models, policies, RelayNest keys (hashed), gateway request ledger, atomic rate-limit windows, usage, alerts, audit, settings |
| KV | Cloudflare KV | Read-through cache for `/v1/models` only (optional; correctness never depends on it) |
| Worker Secrets | Cloudflare Secrets | Encryption key, owner admin token hash, optional Cloudflare analytics token |
| Cron Trigger | Workers scheduled handler | Hourly metric refresh, daily retention cleanup, optional alert evaluation |
| Cloudflare Analytics API | GraphQL (optional) | Worker request/error/CPU metrics, only when a scoped token is configured |
| Provider adapters | TypeScript modules | Translate requests/responses/errors for OpenAI-compatible, Gemini, generic HTTP providers |

---

## 4. Backend architecture (Cloudflare Worker)

### 4.1 Request pipeline

Every request passes through a fixed pipeline:

```
request
  → request-id middleware        (assign req_<uuid>, echo X-Request-Id)
  → CORS middleware              (deny by default; no browser clients required)
  → route match                  (/v1/*, /admin/v1/*, /health)
  → admin pre-auth IP limiter    (admin routes only; bounded per-isolate in-memory window, 0 D1 writes; optional Cloudflare Edge WAF in front)
  → auth middleware              (rn_ gateway key OR rna_ admin token)
  → rate-limit middleware        (gateway per-key OR admin post-auth global; atomic D1 window)
  → body-size guard              (default 2 MiB gateway / 256 KiB admin; after the limiter so oversized gateway requests are counted)
  → schema validation            (zod)
  → service layer
  → repository layer (D1) / adapter layer (provider fetch)
  → normalized response / normalized error
```

The gateway limiter runs **once per authenticated incoming request**, before body-size/schema validation. It is independent of provider attempts: retries, fallbacks, and adapter retries never acquire another rate-limit slot. Limit-rejected requests do not increment the window and do not write a request-ledger row. Unauthenticated `/admin/v1/*` requests never touch D1 (preventing pre-auth D1 write-exhaustion attacks).

Monitoring and metrics collection are **best-effort and isolated**: a failure in usage recording must never fail an inference request (record errors are logged safely and the response still returns). The D1 rate-limiter (gateway per-key and post-auth admin) is the exception: if it cannot atomically verify the limit, the Worker fails closed with `503 service_unavailable`.

### 4.2 Layers and modules

```
routes/            HTTP concerns only: parse, validate, call service, shape response
middleware/        auth, rate limit, validation, request id, error normalization
services/          business logic: routing, fallback, execution, usage, quota, keys, alerts...
adapters/          provider protocol translation (no D1 access)
repositories/      all SQL, prepared statements, migrations
schemas/           zod request/response schemas
utils/             crypto helpers, redaction, time, SSE utilities
```

No cross-layer shortcuts: routes never talk to D1 directly; adapters never read storage; services orchestrate.

### 4.3 Bindings and configuration

| Binding | Type | Purpose |
|---|---|---|
| `DB` | D1 | All relational data |
| `KV` | KV namespace | `/v1/models` cache only |
| `CREDENTIAL_ENCRYPTION_KEY` | Secret | AES-256-GCM key for provider credentials |
| `OWNER_ADMIN_TOKEN_HASH` | Secret | SHA-256 hash of the owner admin token |
| `CF_ANALYTICS_TOKEN` | Secret (optional) | Account Analytics:Read token for hosting metrics |
| `CF_ACCOUNT_ID` | Var (optional) | Cloudflare account ID for analytics queries |
| `ENVIRONMENT` | Var | `development` / `production` |
| `PUBLIC_BASE_URL` | Var (optional) | Exact public gateway base URL shown in the app; derived from request origin if unset |

Secrets are set with `wrangler secret put` and never committed. See `docs/05-security.md`.

### 4.4 Cloudflare plan sensitivity

The design targets the Free plan. Known planning constraints (to be re-verified against official docs during Phase 2, never hard-coded as facts):

- Worker CPU time per invocation is limited (historically 10 ms on Free). The request path avoids heavy libraries, per-chunk JSON work is minimized, and CPU is measured in Phase 2.
- D1 free daily row-write limits bound the number of gateway requests/day. The budget is dominated by the per-request rate-limit window, the gateway request-ledger row, and two rows per provider attempt (`usage_events` + `usage_daily`), plus health/cooldown/alert/admin writes across up to 3 default (or 5 schema-maximum) attempts. Worst-case fallback and steady-state cleanup are calculated in `docs/02-database.md` §7; this is a real capacity limit, not hidden.
- KV free daily write limits make KV unsuitable for per-request counters. KV is used only as a low-write cache.
- Free plan subrequest limits are respected: at most one provider fetch per attempt, with a bounded maximum number of attempts (default 3, schema maximum 5).

If a feature cannot run reliably on the Free plan, it is marked optional or "unavailable" rather than silently consuming paid resources.

---

## 5. Request flows

### 5.1 Gateway inference flow (`POST /v1/chat/completions`)

1. Client sends `Authorization: Bearer rn_...` + OpenAI-style JSON.
2. Worker assigns `X-Request-Id` and checks the request envelope (method, content type). Body size is checked after the limiter.
3. Gateway key is hashed (SHA-256) and looked up in `gateway_clients`; revoked/disabled keys are rejected with `401 invalid_api_key` **before** any rate-limit count.
4. Atomic per-key rate limit is acquired once (default 60 req/min, configurable): one D1 UPSERT increments and checks the current fixed window. If the limit is already reached, return `429` without incrementing or writing a ledger row. If the limiter store fails, fail closed with `503 service_unavailable`.
5. Body size and schema are validated. Validation failures still count as one accepted gateway request (the limiter already ran); they are recorded with `status = 'client_error'` and `attempts = 0`.
6. Requested model resolves to a **fallback group** (`fallback_groups.public_id`), or `auto`:
   - explicit group → all enabled member models of that group on enabled providers;
   - `auto` → requires `auto_routing_enabled = 1` (else `400 auto_routing_disabled`), gathering enabled member models across enabled groups (deduplicated per `(provider_id, upstream_model_id, credential_id)` after capability checks);
   - unknown/disabled group → `404 model_not_found`; enabled group with zero enabled models on enabled providers → `503 no_provider_available`.
7. Eligibility filters: provider enabled, credential enabled, model enabled, group membership, not in credential cooldown, not in provider circuit-open state, `cost_class` allowed by free-only policy, and **capability compatibility** (adapter capabilities ∩ model capabilities must cover every requested feature).
8. Selection strategy picks the first compatible candidate (priority / round-robin / least-recently-used / least-observed-usage). Error precedence is defined in `docs/06-routing.md` §3: capability failure → `400 no_compatible_candidate` (or `400 streaming_not_supported`); compatible members exist but free-only excludes all → `503 no_provider_available` with `reason: "free_only"`; compatible free members exist but are all cooling down/circuit-open → `503 no_provider_available` with retry info. No provider call is made in any of these cases.
9. Credential is decrypted in memory (AES-GCM), adapter builds the provider request, fetch executes with the **effective attempt timeout** = `min(provider.timeout_ms, remaining overall request budget)`.
10. Response is normalized to OpenAI shape; usage is extracted (provider-reported when present, otherwise `estimated`/`unavailable`).
11. Attempt outcome is recorded in `usage_events` and `usage_daily`; credential/provider health and quota snapshots are updated as needed.
12. On retryable failure (429, 5xx, timeout, network, 401/403), the next compatible fallback-eligible candidate **in the same fallback group** is tried, up to the bounded maximum and only if the remaining overall budget allows a new attempt.
13. Final normalized response or normalized error is returned with `X-Request-Id` and (where safe) `X-RelayNest-Provider` / `X-RelayNest-Upstream-Model`.

For every request that passed the limiter, exactly one `gateway_requests` row is written on every exit path — including 400/404/503 exits, non-retryable provider errors, exhaustion, and streaming completion — best-effort. A normal return path must not skip the ledger.

Streaming note: fallback is only possible **before the first byte is sent**; once the SSE stream starts, failures terminate the stream with an error event rather than silently switching providers.

### 5.2 Admin flow (Android app)

1. Owner enters backend root URL + admin token (`rna_...`) on first run; token is stored in Android Keystore via `flutter_secure_storage`.
2. App calls `GET /admin/v1/session` to verify connectivity and token validity.
3. Dashboard refresh calls `GET /admin/v1/dashboard`, which aggregates providers, credentials, usage, hosting metrics, and alerts.
4. CRUD actions call `/admin/v1/providers`, `/credentials`, `/groups`, `/models`, `/routing`, `/keys`, `/settings`.
5. Sensitive writes require confirmation; every configuration change writes a safe `audit_events` row (no secrets).
6. Destructive actions require explicit confirmation in the UI.

### 5.3 RelayNest key creation flow (mandatory feature)

1. Owner opens **API Keys** in the app and taps **Create key**.
2. `POST /admin/v1/keys` generates `rn_` + 32 cryptographically random bytes (base64url).
3. Worker stores only `SHA-256(key)`, a fingerprint, label, timestamps. Plaintext is returned **once** in the creation response.
4. App shows the key once with a copy button and a warning; it is never retrievable again.
5. External client is configured with:
   - Base URL: `https://<worker>.<subdomain>.workers.dev/v1`
   - API key: `rn_...`
6. Owner can revoke or rotate keys at any time:
   - Revoke → key stops working immediately.
   - Rotate → old key revoked, new key generated and shown once.

### 5.4 Provider connection test flow

1. Owner saves provider + credential.
2. `POST /admin/v1/providers/:id/test` or `/credentials/:id/test` performs a **cheap** provider-specific check:
   - OpenAI-compatible: `GET {base_url}/models` with the credential.
   - Gemini: `GET /v1beta/models` with the credential.
   - OpenRouter: `GET /api/v1/key` (also yields quota metadata when available).
3. Result updates health status, last-check timestamp, and safe error code only; no secrets or raw provider bodies are returned to the app.

---

## 6. Android application architecture

Flutter app, small dependency set, management-only.

```
lib/
  main.dart
  app/            app shell, routes, theme (light + dark)
  core/
    api/          ApiClient (admin endpoints), error mapping, request ids
    auth/         admin token storage + session check
    security/     secure storage wrapper (Keystore-backed)
    models/       data classes
    utils/        formatting, time, stale-data helpers
  features/
    dashboard/    counts, health summary, recent requests, alerts, connection info card
    providers/    list/create/edit/delete/test
    credentials/  list/create/disable/delete/test (masked)
    groups/       fallback groups: list/create/edit/delete, capability floor
    models/       list/create/edit/delete/test
    routing/      policy settings
    keys/         RelayNest API keys: list/create/revoke/rotate (one-time reveal + copy)
    usage/        provider/model/credential/day summaries
    hosting/      Cloudflare metrics with source labels
    alerts/       thresholds + active alerts
    settings/     backend URL, theme, thresholds, refresh interval, backup/restore
  shared/         widgets, progress bars, empty/error/stale states, confirm dialogs
```

Rules:

- No chat screen, no prompt composer, no provider calls from the app.
- Provider API keys are never displayed, stored, or cached by the app. Credential screens submit a new secret once and show only masked fingerprints afterward.
- The owner admin token is the only credential stored on-device, in Keystore-backed secure storage.
- Data refresh: manual refresh button + configurable interval (minimum 30 s), **no background services**, pause when app is not foreground.
- Last successful payloads are cached with a timestamp and shown as `STALE` when offline.
- No heavy animations or chart libraries; simple bars/progress indicators.
- Destructive actions (delete provider, revoke key, restore backup) require confirmation.

---

## 7. Cloudflare Workers architecture details

- **One Worker** serves gateway, admin, and health routes; one deployment per environment (`dev` local, `prod` remote).
- **wrangler.toml** defines D1 + KV bindings, compatibility date, cron triggers, and vars.
- **Cron:** hourly (`0 * * * *`); at hour 00 UTC it runs retention cleanup in addition to metrics refresh. Cron work is isolated in try/catch and never affects gateway requests.
- **Observability:** Workers observability enabled where free; the app's hosting monitor relies on optional Analytics API access, otherwise shows `UNAVAILABLE` with a dashboard link.
- **No Durable Objects, no Queues, no R2** in v1 (avoid paid-only or unnecessary services).
- **Statelessness:** all state is in D1/KV; a Worker instance can vanish at any time.
- **Deployment:** `wrangler deploy`; D1 migrations applied with `wrangler d1 migrations apply`.
- **Local development:** `wrangler dev` + local D1 + local KV; provider calls mocked in tests.

---

## 8. KV usage strategy

KV is a cache, never a source of truth.

| Key | Value | TTL | Invalidation |
|---|---|---|---|
| `models:public:v1` | JSON list for `GET /v1/models` | 300 s | Deleted on any provider, model, fallback-group, or routing-policy (`free_only` / `auto_routing_enabled`) write, and on non-dry-run backup import |
| `meta:build:v1` | build/version metadata for diagnostics | 3600 s | redeploy |

Explicitly **not** stored in KV:

- Provider credentials or any secret.
- RelayNest API key hashes (D1 only).
- Usage counters, quota numbers, cooldowns, circuit-breaker state (D1 only, correctness matters).
- Anything where eventual consistency (up to ~60 s) could cause wrong routing or security decisions.

If KV is unavailable, the Worker reads from D1 and continues; no user-visible failure.

---

## 9. Project folder structure

```
relaynest/
├── PROGRESS.md
├── README.md
├── .gitignore
├── docs/
│   ├── 00-master-spec.md
│   ├── 01-architecture.md
│   ├── 02-database.md
│   ├── 03-api-contract.md
│   ├── 04-adapters.md
│   ├── 05-security.md
│   ├── 06-routing.md
│   ├── 07-monitoring.md
│   ├── 08-testing.md
│   ├── 09-risks-decisions.md
│   └── 10-roadmap.md
├── backend/                      # created in Phase 2
│   ├── src/
│   │   ├── index.ts
│   │   ├── routes/
│   │   │   ├── health.routes.ts
│   │   │   ├── gateway.routes.ts
│   │   │   ├── models.routes.ts
│   │   │   └── admin/
│   │   │       ├── session.routes.ts
│   │   │       ├── dashboard.routes.ts
│   │   │       ├── providers.routes.ts
│   │   │       ├── credentials.routes.ts
│   │   │       ├── groups.routes.ts
│   │   │       ├── models.routes.ts
│   │   │       ├── keys.routes.ts
│   │   │       ├── routing.routes.ts
│   │   │       ├── usage.routes.ts
│   │   │       ├── hosting.routes.ts
│   │   │       ├── alerts.routes.ts
│   │   │       ├── settings.routes.ts
│   │   │       ├── backup.routes.ts
│   │   │       ├── audit.routes.ts
│   │   │       └── diagnostics.routes.ts
│   │   ├── middleware/
│   │   │   ├── request-id.middleware.ts
│   │   │   ├── error.middleware.ts
│   │   │   ├── auth.middleware.ts
│   │   │   ├── rate-limit.middleware.ts
│   │   │   ├── validation.middleware.ts
│   │   │   └── cors.middleware.ts
│   │   ├── services/
│   │   │   ├── routing.service.ts
│   │   │   ├── fallback.service.ts
│   │   │   ├── execution.service.ts
│   │   │   ├── provider.service.ts
│   │   │   ├── credential.service.ts
│   │   │   ├── model.service.ts
│   │   │   ├── fallback-group.service.ts
│   │   │   ├── gateway-key.service.ts
│   │   │   ├── usage.service.ts
│   │   │   ├── quota.service.ts
│   │   │   ├── hosting-metrics.service.ts
│   │   │   ├── alerts.service.ts
│   │   │   ├── encryption.service.ts
│   │   │   ├── auth.service.ts
│   │   │   ├── settings.service.ts
│   │   │   ├── backup.service.ts
│   │   │   ├── audit.service.ts
│   │   │   └── health.service.ts
│   │   ├── adapters/
│   │   │   ├── adapter.interface.ts
│   │   │   ├── openai-compatible.adapter.ts
│   │   │   ├── gemini.adapter.ts
│   │   │   ├── generic-http.adapter.ts
│   │   │   ├── normalize.ts
│   │   │   └── streaming.ts
│   │   ├── repositories/
│   │   │   ├── providers.repository.ts
│   │   │   ├── credentials.repository.ts
│   │   │   ├── models.repository.ts
│   │   │   ├── fallback-groups.repository.ts
│   │   │   ├── keys.repository.ts
│   │   │   ├── rate-limit.repository.ts
│   │   │   ├── routing.repository.ts
│   │   │   ├── usage.repository.ts
│   │   │   ├── settings.repository.ts
│   │   │   ├── alerts.repository.ts
│   │   │   └── audit.repository.ts
│   │   ├── schemas/
│   │   └── utils/
│   ├── migrations/
│   ├── tests/
│   ├── wrangler.toml
│   ├── package.json
│   ├── tsconfig.json
│   └── vitest.config.ts
├── mobile/                       # created in Phase 3
│   ├── lib/...
│   ├── test/
│   └── pubspec.yaml
└── .github/workflows/            # Phase 3 (CI + APK build)
```

Deviation from the spec's sample structure: migrations live in `backend/migrations/` (Wrangler convention) instead of `src/migrations/`, and admin routes are grouped under `routes/admin/`. No functional difference.

---

## 10. Dependency map

### 10.1 Backend runtime

| Dependency | Type | Purpose | Rationale |
|---|---|---|---|
| `hono` | runtime | HTTP routing, middleware composition | Tiny, Workers-native, no Node built-ins |
| `zod` | runtime | Request/response schema validation | Small, typed, precise error messages |

No ORM: D1 prepared statements behind repositories. No heavy SDKs; providers are called with `fetch`.

### 10.2 Backend development

| Dependency | Purpose |
|---|---|
| `wrangler` | Local dev + deploy + D1 migrations |
| `typescript` | Type safety |
| `vitest` | Unit/integration tests |
| `@cloudflare/vitest-pool-workers` | Tests inside the Workers runtime with real bindings |
| `@cloudflare/workers-types` | Runtime type definitions |

### 10.3 Mobile

| Dependency | Purpose |
|---|---|
| Flutter SDK | App framework |
| `http` | Minimal HTTP client |
| `flutter_secure_storage` | Keystore-backed admin token storage |
| `provider` | Lightweight state management |
| `intl` | Date/number formatting |
| `flutter_lints` (dev) | Lint rules |

No chart, analytics, ads, crash-reporting, or auth SDKs in v1.

### 10.4 External services

- Cloudflare Workers Free (gateway hosting)
- Cloudflare D1 Free (database)
- Cloudflare KV Free (model cache)
- Cloudflare API token (optional; Analytics:Read only)
- Provider APIs (owner-supplied free-tier credentials)

---

## 11. Environments

| Environment | Backend | Database | Provider calls |
|---|---|---|---|
| Local dev | `wrangler dev` | local D1 + KV | mocked in tests; manual real calls only by owner |
| Production | `wrangler deploy` | remote D1 + KV | real providers via owner credentials |

Production secrets are never present locally. `.dev.vars.example` contains placeholders only.

---

## 12. Architectural assumptions

1. Only the owner configures the system in v1; custom provider URLs are trusted owner input but still SSRF-validated.
2. External clients are OpenAI-compatible (SDKs, chat apps, CLI tools) and can set a custom base URL.
3. Free provider tiers are used within their Terms of Service; no quota evasion, no pooling across accounts to bypass limits.
4. Cloudflare free plan is the target; paid features are optional and require explicit owner action.
5. Streaming support is provider/model-gated: only enabled where tested; otherwise a clear error is returned.
6. The Android app is distributed as a sideloaded APK built by GitHub Actions; Play Store distribution is out of scope for v1.
7. Provider APIs, model IDs, limits, and pricing change; all such values are configuration, not hard-coded assumptions.
