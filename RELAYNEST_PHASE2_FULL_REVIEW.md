# RelayNest — Phase 2 Backend Comprehensive Code Review Report

- **Project Directory:** `/data/user/0/ai.antigem/files/home/projects/relaynest`
- **Backend Directory:** `/data/user/0/ai.antigem/files/home/projects/relaynest/backend`
- **Generated:** `2026-12-09`
- **Scope:** Phase 2 Backend (`backend/`) source code, SQL migrations/seeds, Vitest suites, TypeScript/Wrangler config.
- **Status Summary:** Application code implemented and passing local `pnpm typecheck` and `pnpm test` (`6` test files, `22/22` tests on `node:sqlite` harness). Linux CI `workerd` tests and live Cloudflare deployment checks remain **NOT RUN / PENDING**. Phase 3 (`mobile/`, deployment) has **NOT** started.

---

## 1. Complete Backend Directory Tree

Verified via `find . -not -path './node_modules*' -not -path './.git*' | sort` inside `backend/` (`node_modules/` excluded):

```text
.
./.dev.vars.example
./README.md
./migrations
./migrations/0001_init.sql
./migrations/0002_seed_defaults.sql
./package.json
./pnpm-lock.yaml
./pnpm-workspace.yaml
./src
./src/adapters
./src/adapters/adapter.interface.ts
./src/adapters/cerebras.adapter.ts
./src/adapters/gemini.adapter.ts
./src/adapters/generic-http.adapter.ts
./src/adapters/groq.adapter.ts
./src/adapters/index.ts
./src/adapters/normalize.ts
./src/adapters/openai-compatible.adapter.ts
./src/adapters/openrouter.adapter.ts
./src/adapters/streaming.ts
./src/container.ts
./src/index.ts
./src/middleware
./src/middleware/auth.middleware.ts
./src/middleware/cors.middleware.ts
./src/middleware/error.middleware.ts
./src/middleware/rate-limit.middleware.ts
./src/middleware/request-id.middleware.ts
./src/middleware/validation.middleware.ts
./src/repositories
./src/repositories/alerts.repository.ts
./src/repositories/audit.repository.ts
./src/repositories/credentials.repository.ts
./src/repositories/fallback-groups.repository.ts
./src/repositories/keys.repository.ts
./src/repositories/models.repository.ts
./src/repositories/providers.repository.ts
./src/repositories/rate-limit.repository.ts
./src/repositories/routing.repository.ts
./src/repositories/settings.repository.ts
./src/repositories/usage.repository.ts
./src/routes
./src/routes/admin
./src/routes/admin/alerts.routes.ts
./src/routes/admin/audit.routes.ts
./src/routes/admin/backup.routes.ts
./src/routes/admin/credentials.routes.ts
./src/routes/admin/dashboard.routes.ts
./src/routes/admin/diagnostics.routes.ts
./src/routes/admin/groups.routes.ts
./src/routes/admin/hosting.routes.ts
./src/routes/admin/keys.routes.ts
./src/routes/admin/models.routes.ts
./src/routes/admin/providers.routes.ts
./src/routes/admin/routing.routes.ts
./src/routes/admin/session.routes.ts
./src/routes/admin/settings.routes.ts
./src/routes/admin/usage.routes.ts
./src/routes/gateway.routes.ts
./src/routes/health.routes.ts
./src/routes/models.routes.ts
./src/schemas
./src/schemas/admin.schema.ts
./src/schemas/gateway.schema.ts
./src/services
./src/services/alerts.service.ts
./src/services/audit.service.ts
./src/services/auth.service.ts
./src/services/backup.service.ts
./src/services/cache.ts
./src/services/credential.service.ts
./src/services/cron.service.ts
./src/services/encryption.service.ts
./src/services/execution.service.ts
./src/services/fallback-group.service.ts
./src/services/fallback.service.ts
./src/services/gateway-key.service.ts
./src/services/health.service.ts
./src/services/hosting-metrics.service.ts
./src/services/model.service.ts
./src/services/provider.service.ts
./src/services/quota.service.ts
./src/services/rate-limit.service.ts
./src/services/routing.service.ts
./src/services/settings.service.ts
./src/services/usage.service.ts
./src/types.ts
./src/utils
./src/utils/crypto.ts
./src/utils/errors.ts
./src/utils/redact.ts
./src/utils/ssrf.ts
./src/utils/time.ts
./src/utils/tokens.ts
./tests
./tests/adapters.test.ts
./tests/admin-crud.test.ts
./tests/crypto-security.test.ts
./tests/fixtures
./tests/fixtures/providers
./tests/fixtures/providers/cerebras.json
./tests/fixtures/providers/gemini.json
./tests/fixtures/providers/generic-http.json
./tests/fixtures/providers/groq.json
./tests/fixtures/providers/openai-compatible.json
./tests/fixtures/providers/openrouter.json
./tests/helpers
./tests/helpers/d1-sqlite.ts
./tests/helpers/kv-memory.ts
./tests/helpers/mock-fetch.ts
./tests/helpers/node-sqlite.d.ts
./tests/helpers/test-env.ts
./tests/migrations.test.ts
./tests/rate-limit-and-budget.test.ts
./tests/routing-fallback.test.ts
./tsconfig.json
./tsconfig.test.json
./vitest.config.ts
./vitest.workers.config.ts
./wrangler.toml
```

---

## 2. All Implemented API Endpoints & File Locations

Global middleware applied in `backend/src/index.ts`:
- `requestIdMiddleware` (`backend/src/middleware/request-id.middleware.ts`) — sets `req_<uuid>`, `requestStartMs`, and echoes `x-request-id`.
- `corsMiddleware` (`backend/src/middleware/cors.middleware.ts`) — denies `OPTIONS` (`403 forbidden`), emits zero `Access-Control-Allow-Origin` headers.
- `handleAppError` (`backend/src/middleware/error.middleware.ts`) — converts `RelayNestError` and unexpected errors into `{ error: { code, message, type, param, retryable, request_id, ... } }`.

All `/admin/v1/*` routes mount this middleware chain (`backend/src/index.ts`):
`createPreAuthAdminRateLimitMiddleware(preAuthLimiter)` -> `createAdminAuthMiddleware()` -> `createPostAuthAdminRateLimitMiddleware()`.

### Public, Health & Gateway Routes

| Method & Path | Route File | Middleware | Service / Action | Automated Route Test Coverage |
|---|---|---|---|---|
| `GET /health`, `GET /v1/health` | `backend/src/routes/health.routes.ts` | Global only | `HealthService.check` (`SELECT 1`, 0 D1 writes) | **Tested** (`admin-crud.test.ts`: 200 OK & 503 degraded) |
| `GET /v1/models` | `backend/src/routes/models.routes.ts` | Gateway `rn_` auth | `RoutingService.listPublicModels` (KV read-through + D1 fallback) | **Tested** (`admin-crud.test.ts`, `crypto-security.test.ts`, `rate-limit-and-budget.test.ts`) |
| `POST /v1/chat/completions` | `backend/src/routes/gateway.routes.ts` | Gateway `rn_` auth -> `gw:` D1 limiter -> bounded JSON + Zod | `ExecutionService.executeChatCompletion` (JSON & SSE) | **Tested** (`crypto-security.test.ts`, `routing-fallback.test.ts`, `rate-limit-and-budget.test.ts`) |

### Admin Control Plane (`/admin/v1/*`)

| Method & Path | Route File | Primary Service / Method | Automated Route Test Coverage |
|---|---|---|---|
| `GET /admin/v1/session` | `backend/src/routes/admin/session.routes.ts` | Returns `{ authenticated: true, role: 'owner', app_version, environment, time }` | **Tested** (`admin-crud.test.ts`, `rate-limit-and-budget.test.ts`) |
| `GET /admin/v1/dashboard` | `backend/src/routes/admin/dashboard.routes.ts` | Aggregates providers, masked credentials+quotas, keys, groups, models, routing, `usage_today`, recent requests, hosting, alerts, `gateway_base_url` | **Tested** (`admin-crud.test.ts`) |
| `GET /admin/v1/diagnostics` | `backend/src/routes/admin/diagnostics.routes.ts` | Safe runtime bindings, encryption versions, temporary isolate counter | **Tested** (`admin-crud.test.ts`) |
| `GET /admin/v1/providers` | `backend/src/routes/admin/providers.routes.ts` | `ProviderService.list` | **Untested via HTTP** (used indirectly / service implemented) |
| `GET /admin/v1/providers/:id` | `backend/src/routes/admin/providers.routes.ts` | `ProviderService.getById` | **Untested via HTTP** |
| `POST /admin/v1/providers` | `backend/src/routes/admin/providers.routes.ts` | `ProviderService.create` | **Tested** (`admin-crud.test.ts`: 201, 409; `crypto-security.test.ts`: 413) |
| `PATCH /admin/v1/providers/:id` | `backend/src/routes/admin/providers.routes.ts` | `ProviderService.update` | **Untested** |
| `DELETE /admin/v1/providers/:id` | `backend/src/routes/admin/providers.routes.ts` | `ProviderService.delete` | **Untested** |
| `POST /admin/v1/providers/:id/test` | `backend/src/routes/admin/providers.routes.ts` | `ProviderService.testConnection` | **Untested via HTTP** (`OpenRouterAdapter.testConnection` unit-tested in `adapters.test.ts`) |
| `GET /admin/v1/providers/:id/remote-models` | `backend/src/routes/admin/providers.routes.ts` | `ProviderService.listRemoteModels` | **Untested** |
| `GET /admin/v1/providers/:providerId/credentials` | `backend/src/routes/admin/credentials.routes.ts` | `CredentialService.listByProvider` | **Tested** (`admin-crud.test.ts`) |
| `POST /admin/v1/providers/:providerId/credentials` | `backend/src/routes/admin/credentials.routes.ts` | `CredentialService.add` | **Tested** (`admin-crud.test.ts`) |
| `PATCH /admin/v1/credentials/:id` | `backend/src/routes/admin/credentials.routes.ts` | `CredentialService.update` | **Untested** |
| `DELETE /admin/v1/credentials/:id` | `backend/src/routes/admin/credentials.routes.ts` | `CredentialService.delete` | **Untested** |
| `POST /admin/v1/credentials/:id/test` | `backend/src/routes/admin/credentials.routes.ts` | `CredentialService.testCredential` | **Tested** (`admin-crud.test.ts`) |
| `GET /admin/v1/quotas` | `backend/src/routes/admin/credentials.routes.ts` | `QuotaService.listCredentialQuotas` | **Untested via HTTP** (exercised inside `GET /dashboard`) |
| `GET /admin/v1/groups` | `backend/src/routes/admin/groups.routes.ts` | `FallbackGroupService.list` | **Untested via HTTP** |
| `GET /admin/v1/groups/:id` | `backend/src/routes/admin/groups.routes.ts` | `FallbackGroupService.getDetail` | **Untested** |
| `POST /admin/v1/groups` | `backend/src/routes/admin/groups.routes.ts` | `FallbackGroupService.create` | **Tested** (`admin-crud.test.ts`: 201 & 422 reserved `auto`) |
| `PATCH /admin/v1/groups/:id` | `backend/src/routes/admin/groups.routes.ts` | `FallbackGroupService.update` | **Tested** (`admin-crud.test.ts`: 422 floor tightening rejection) |
| `DELETE /admin/v1/groups/:id` | `backend/src/routes/admin/groups.routes.ts` | `FallbackGroupService.delete` | **Untested** |
| `GET /admin/v1/models` | `backend/src/routes/admin/models.routes.ts` | `ModelService.list` (`?provider_id`, `?group_id`) | **Untested via HTTP** |
| `POST /admin/v1/models` | `backend/src/routes/admin/models.routes.ts` | `ModelService.create` | **Tested** (`admin-crud.test.ts`: 201, 422 floor, 422 `generic_http` mapping) |
| `PATCH /admin/v1/models/:id` | `backend/src/routes/admin/models.routes.ts` | `ModelService.update` | **Untested** |
| `DELETE /admin/v1/models/:id` | `backend/src/routes/admin/models.routes.ts` | `ModelService.delete` | **Untested** |
| `POST /admin/v1/models/:id/test` | `backend/src/routes/admin/models.routes.ts` | `ModelService.testAvailability` | **Tested** (`admin-crud.test.ts`) |
| `GET /admin/v1/keys` | `backend/src/routes/admin/keys.routes.ts` | `GatewayKeyService.list` | **Tested** (`admin-crud.test.ts`) |
| `POST /admin/v1/keys` | `backend/src/routes/admin/keys.routes.ts` | `GatewayKeyService.create` | **Tested** (`admin-crud.test.ts`) |
| `POST /admin/v1/keys/:id/revoke` & `DELETE /admin/v1/keys/:id` | `backend/src/routes/admin/keys.routes.ts` | `GatewayKeyService.revoke` | **Untested via HTTP** (`rotate` revoke behavior tested in `admin-crud.test.ts`) |
| `POST /admin/v1/keys/:id/rotate` | `backend/src/routes/admin/keys.routes.ts` | `GatewayKeyService.rotate` | **Tested** (`admin-crud.test.ts`) |
| `GET /admin/v1/routing`, `PATCH /admin/v1/routing` | `backend/src/routes/admin/routing.routes.ts` | `RoutingService.getActivePolicy`, `updatePolicy` | **Tested** (`PATCH` tested in `admin-crud.test.ts`; `GET /routing` untested directly, covered in `GET /dashboard`) |
| `GET /admin/v1/usage/summary`, `GET /admin/v1/usage/events` | `backend/src/routes/admin/usage.routes.ts` | `UsageService.summarize`, `listEvents` | **Untested via HTTP** |
| `GET /admin/v1/hosting`, `POST /admin/v1/hosting/refresh` | `backend/src/routes/admin/hosting.routes.ts` | `HostingMetricsService.getHostingReport`, `refreshFromCloudflareAnalytics` | **Untested via HTTP** (`getHostingReport` tested at service level in `rate-limit-and-budget.test.ts`; `refreshFromCloudflareAnalytics` **untested**) |
| `GET /admin/v1/alerts`, `POST /admin/v1/alerts/:id/ack` (`/acknowledge`), `POST /admin/v1/alerts/:id/resolve` | `backend/src/routes/admin/alerts.routes.ts` | `AlertsService.list`, `acknowledge`, `resolve` | **Untested via HTTP** |
| `PATCH /admin/v1/alerts/thresholds` | `backend/src/routes/admin/alerts.routes.ts` | Validates monotonic percentages, updates `alerts.thresholds` | **Tested** (`admin-crud.test.ts`) |
| `GET /admin/v1/settings`, `PATCH /admin/v1/settings` | `backend/src/routes/admin/settings.routes.ts` | `SettingsService.getAll`, `updateSettings` | **Tested** (`PATCH` invalid key tested in `admin-crud.test.ts`; valid `PATCH`/`GET` untested via HTTP) |
| `GET /admin/v1/backup/export`, `POST /admin/v1/backup/import` | `backend/src/routes/admin/backup.routes.ts` | `BackupService.exportNonSecret`, `importNonSecret` | **Tested** (`admin-crud.test.ts`: export, `dry_run=true`, `dry_run=false`) |
| `GET /admin/v1/audit` | `backend/src/routes/admin/audit.routes.ts` | `AuditService.list` | **Tested** (`admin-crud.test.ts`) |

---

## 3. D1 Database Schema & Migration Summary

### `backend/migrations/0001_init.sql` (272 lines — 16 tables, 25 indexes)

1. `providers`: Upstream config, `adapter_type IN ('openai_compatible','gemini','generic_http')`, `auth_type IN ('bearer','x_goog_api_key','custom_header')`, `timeout_ms BETWEEN 1000 AND 120000`, `fallback_enabled IN (0,1)`, circuit state (`health_status`, `consecutive_failures`, `circuit_open_until`, `last_error_code`, `last_health_check_at`). Index: `idx_providers_enabled_priority`.
2. `credentials`: `provider_id` FK (`ON DELETE CASCADE`), `encrypted_secret`, `encryption_key_version`, `key_fingerprint`, `enabled`, `health_status`, `cooldown_until`, `consecutive_failures`, `last_used_at`, `last_error_code`, `last_tested_at`. Indexes: `idx_credentials_provider`, `idx_credentials_cooldown`.
3. `fallback_groups`: `public_id` unique (`ux_fallback_groups_public`), `display_name`, `required_capabilities_json`, `enabled`. Index: `idx_fallback_groups_enabled`.
4. `models`: `provider_id` FK (`ON DELETE CASCADE`), `group_id` FK (`ON DELETE CASCADE`), `upstream_model_id`, `cost_class IN ('free','paid','unknown')`, `capabilities_json`, `context_length`, `max_output_tokens`, `metadata_json`. Composite unique index `ux_models_group_provider_upstream(group_id, provider_id, upstream_model_id)` + `idx_models_group_enabled`, `idx_models_provider_enabled`.
5. `routing_policies`: `selection_strategy IN ('priority','round_robin','least_recently_used','least_observed_usage')`, `free_only`, `auto_routing_enabled`, `max_total_attempts BETWEEN 1 AND 5`, `max_per_provider_attempts BETWEEN 1 AND 2`, `request_timeout_ms BETWEEN 5000 AND 120000`, `cooldown_seconds BETWEEN 5 AND 86400`, `circuit_failure_threshold BETWEEN 1 AND 50`, `circuit_window_seconds`, `circuit_cooldown_seconds`.
6. `gateway_clients`: `key_hash` unique (`ux_gateway_clients_hash`), `key_prefix`, `key_last4`, `enabled`, `rate_limit_per_min` (`NULL OR >= 1`), `last_used_at`, `revoked_at`. Index: `idx_gateway_clients_enabled`.
7. `gateway_requests`: Request-level ledger (`status IN ('success','client_error','provider_error','no_provider','service_error')`, `attempts`, `error_code`, `duration_ms`). Indexes: `idx_gateway_requests_client_time`, `idx_gateway_requests_created`.
8. `rate_limit_windows`: `PRIMARY KEY (scope, window_start)`, `expires_at`, `count`, `updated_at`. Index: `idx_rate_limit_windows_expires`.
9. `usage_events`: Per-attempt ledger (`request_id`, `attempt_no`, `token_source IN ('provider_reported','estimated','unavailable')`, tokens, latency). Indexes: 5 indexes (`created`, `client_time`, `provider_time`, `model_time`, `request`).
10. `usage_daily`: `PRIMARY KEY (date, provider_id, credential_id)` separating `provider_*_tokens` vs `estimated_*_tokens`, attempt counts, `provider_rate_limit_count`. Index: `idx_usage_daily_provider`.
11. `quota_snapshots`: Per-credential observed quota (`metric IN ('requests','tokens')`, `period IN ('minute','day','month','unknown')`, `source IN ('provider_header','provider_api')`). Index: `idx_quota_snapshots_latest`.
12. `hosting_metrics`: Worker/D1/KV/local telemetry rows (`status IN ('live','cloudflare_reported','locally_observed','estimated','unavailable','stale','temporary')`). Index: `idx_hosting_metrics_latest`.
13. `alert_events`: `severity IN ('notice','warning','critical','emergency','limit_reached')`, `dedupe_key`, `acknowledged_at`, `resolved_at`. Indexes: `idx_alert_events_open`, `idx_alert_events_dedupe`.
14. `settings`: Key/JSON store (`key PRIMARY KEY`, `value_json`, `updated_at`).
15. `audit_events`: Control-plane audit log (`safe_metadata_json`). Indexes: `idx_audit_events_created`, `idx_audit_events_resource`.
16. `rotation_state`: Round-robin cursor state (`scope PRIMARY KEY`, `last_index`, `updated_at`).

### `backend/migrations/0002_seed_defaults.sql` (70 lines)

- Idempotent `INSERT OR IGNORE` seeding active routing policy `id = 'default'` (`priority`, `free_only = 1`, `auto_routing_enabled = 1`, `max_total_attempts = 3`, `max_per_provider_attempts = 1`, `request_timeout_ms = 60000`, `cooldown_seconds = 60`, `circuit_failure_threshold = 5`, `circuit_window_seconds = 300`, `circuit_cooldown_seconds = 300`).
- Idempotent `INSERT OR IGNORE` seeding 29 settings keys (`alerts.thresholds`, rate limits, body limits, stream timeouts, retention days, `security.*`, `plan.workers`/`plan.d1`/`plan.kv` with `verified: false`, `platform.max_request_duration_ms`/`platform.max_stream_duration_ms` with `verified: false`, and `backup.schema_version = 1`).
- **Verified locally** on `node:sqlite`; **unverified** on live Cloudflare D1 (`PRAGMA foreign_keys` runtime behavior & `rows_written` billing).

---

## 4. Provider Adapter Implementation Details

Resolved in `backend/src/adapters/index.ts` via `resolveAdapter(adapterType, baseUrl, providerName)`:
- **`OpenAICompatibleAdapter`** (`backend/src/adapters/openai-compatible.adapter.ts`): `POST /chat/completions`, `GET /models`, `Bearer` auth, supports `temperature`, `top_p`, `max_tokens`, `stop`, `presence_penalty`, `frequency_penalty`, `seed`, `user`, SSE streaming via `createOpenAISseTranslator`, omits `usage` if upstream omits it. **Tested** (unit + E2E Gateway HTTP).
- **`OpenRouterAdapter`** (`backend/src/adapters/openrouter.adapter.ts`): Extends `OpenAICompatibleAdapter`; extracts `x-ratelimit-limit/remaining/reset` headers; overrides `testConnection` to hit `GET /key` (extracting `data.limit` and `data.limit_remaining` with `source: 'provider_api'`); infers `costClassHint` from `/models` `pricing`. **Tested** (`adapters.test.ts`, `admin-crud.test.ts`, `routing-fallback.test.ts`).
- **`GroqAdapter`** (`backend/src/adapters/groq.adapter.ts`): Extends `OpenAICompatibleAdapter`; parses Go-style durations (`2m30s`, `45s`, `1m15s`) in `x-ratelimit-reset-requests` / `x-ratelimit-reset-tokens` on 200 quota headers and 429 fallback `Retry-After`. **Tested** (`adapters.test.ts`).
- **`CerebrasAdapter`** (`backend/src/adapters/cerebras.adapter.ts`): Extends `OpenAICompatibleAdapter`; extracts `x-ratelimit-limit-requests-day`, `x-ratelimit-remaining-requests-day`, `x-ratelimit-reset-requests-day`, and `x-ratelimit-*-tokens-minute`. **Tested** (`adapters.test.ts` including stream without usage).
- **`GeminiAdapter`** (`backend/src/adapters/gemini.adapter.ts`): Maps `systemInstruction` + alternating `user`/`model` `contents` + `generationConfig`, `x-goog-api-key` header (or configured auth), `:generateContent` and `:streamGenerateContent?alt=sse`, strips `models/` prefix on `GET /models`, maps Gemini statuses (`RESOURCE_EXHAUSTED`, `UNAUTHENTICATED`, `PERMISSION_DENIED`, `DEADLINE_EXCEEDED`, `UNAVAILABLE`, `INVALID_ARGUMENT`). **Unit-tested in `adapters.test.ts`; untested end-to-end via `POST /v1/chat/completions`.**
- **`GenericHttpAdapter`** (`backend/src/adapters/generic-http.adapter.ts`): Renders template placeholders (`model`, `messages`, `prompt`, `last_user_message`, `system_prompt`, `max_tokens`, `temperature`, `top_p`, `stop`, `stream`), evaluates response dot/bracket paths via prototype-safe `lookupPath` (blocks `__proto__`, `constructor`, `prototype`), `streaming = false`. **Unit-tested in `adapters.test.ts`; untested via `POST /v1/chat/completions` JSON response parsing.**

---

## 5. Admin Authentication & Client API-Key Security

- **Admin Auth (`rna_`)** — `backend/src/services/auth.service.ts:62-95`:
  - Checks `env.OWNER_ADMIN_TOKEN_HASH` matches `/^[0-9a-f]{64}$/` (otherwise `503 service_unavailable`).
  - Requires `Bearer rna_...` length `>= 16`.
  - Computes SHA-256 hex digest and compares using constant-time byte XOR `constantTimeEqual` (`backend/src/utils/crypto.ts:45-56`).
  - Performs **zero D1 reads/writes**. **Tested** (`crypto-security.test.ts`, `admin-crud.test.ts`, `rate-limit-and-budget.test.ts`).
- **Gateway Client Keys (`rn_`)** — `backend/src/services/auth.service.ts:15-56`, `gateway-key.service.ts`, `keys.repository.ts`:
  - Requires `Bearer rn_...` length `>= 16`, hashes with `sha256Hex`, looks up `gateway_clients` by `key_hash`.
  - Plaintext `rn_` key is generated using 256-bit `crypto.getRandomValues` (`generatePrefixedKey`), returned **only once** at `POST /admin/v1/keys` or `POST /admin/v1/keys/:id/rotate`.
  - `list()` selects only masked metadata (`id, label, key_prefix, key_last4, enabled, rate_limit_per_min, created_at, last_used_at, revoked_at`), excluding `key_hash`.
  - `rotate()` uses `KeysRepository.rotateAtomic` (`db.batch` updating old key `enabled = 0, revoked_at` and inserting replacement).
  - Cross-token separation (`rn_` rejected `401` on `/admin/v1/*`, `rna_` rejected `401` on `/v1/*`) verified in `crypto-security.test.ts`.
- **Log & Audit Redaction** — `backend/src/utils/redact.ts`: Redacts bearer/provider tokens (`rn_`, `rna_`, `sk-`, `gsk_`, `AIza`, `Bearer ...`) and sensitive object keys in `safeLog` and `AuditService.record`.
- **SSRF & Header Filtering** — `backend/src/utils/ssrf.ts`: Enforces HTTPS port 443 in non-dev, rejects embedded credentials, IP literals, loopback/metadata hostnames/suffixes, optional `hostAllowlist`, and blocks forbidden override headers (`host`, `authorization`, `cookie`, `x-forwarded-for`, `cf-connecting-ip`, `true-client-ip`, `x-real-ip`, `forwarded`, `proxy-*`, `sec-*`). All outbound `fetch()` calls set `redirect: 'manual'`.

---

## 6. AES-256-GCM Encryption Implementation

Implemented in `backend/src/utils/crypto.ts:69-157` and `backend/src/services/encryption.service.ts:1-57`:
- **Key Management:** `EncryptionService` loads `CREDENTIAL_ENCRYPTION_KEY` (version `1`) and optional `CREDENTIAL_ENCRYPTION_KEY_V2` (version `2`), selecting `CREDENTIAL_ENCRYPTION_ACTIVE_VERSION` (default `1`). Rejects non-32-byte keys cleanly (`importAesGcmKey`).
- **AAD Binding:** `EncryptionService.buildAad(providerId, credentialId)` produces `relaynest:credential:${providerId}:${credentialId}`, binding ciphertext to its owning provider and credential IDs.
- **Encryption:** Generates fresh 96-bit random IV (`new Uint8Array(12)` + `crypto.getRandomValues`) per encryption and outputs `v${keyVersion}.${toBase64Url(iv)}.${toBase64Url(ciphertextAndTag)}`.
- **Decryption:** Parses `v<ver>.<iv>.<ct>`, looks up matching key version in `keysByVersion`, decrypts with `crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData })`, throws safe `500 service_unavailable` on mismatch/tamper without leaking secret material.
- **Fingerprinting:** `computeKeyFingerprint` outputs `sha256:${hash.slice(0, 12)}`.
- **Verified** in `crypto-security.test.ts` (v1/v2 rotation, tampered AAD, tampered IV, missing version). *(Note: an explicit key re-encryption migration command from `v1` to `v2` is not implemented as an Admin endpoint — new writes use `activeVersion` while existing `v1` rows remain decryptable.)*

---

## 7. Routing, Fallback, Retry & Circuit-Breaker Logic

Implemented across `RoutingService` (`src/services/routing.service.ts`), `FallbackService` (`src/services/fallback.service.ts`), and `ExecutionService` (`src/services/execution.service.ts`):
1. **Group / Auto Resolution & Precedence (`RoutingService.resolveCandidates`):**
   - `model: "auto"` checks `policy.auto_routing_enabled === 1` else `400 auto_routing_disabled`.
   - Named group checks enabled `fallback_groups` (`404 model_not_found` if missing/disabled), then enabled members (`503 no_provider_available` if 0 enabled members).
   - Evaluates **all enabled members** against `GroupRequiredCapabilities` + `ProviderAdapter.capabilities` + `ModelCapabilities` + `max_output_tokens`: rejects `400 streaming_not_supported` or `400 no_compatible_candidate` **before** policy checks.
   - Filters `policy.free_only === 1` (`cost_class === 'free'`), else `503 no_provider_available` (`reason: 'free_only'`).
   - Excludes providers with open circuit (`circuit_open_until > now`), `invalid` credentials, and credentials in cooldown (`cooldown_until > now`), returning `503 no_provider_available` with `retry_after_seconds` from earliest `cooldown_until`/`circuit_open_until`.
   - Deduplicates `"auto"` candidates by `${provider_id}::${upstream_model_id}::${credential_id}`.
   - Sorts via `priority`, `round_robin` (`rotation_state` atomic increment), `least_recently_used` (`last_used_at`), or `least_observed_usage` (`usage_daily` today).
2. **Attempt Execution, Fallback, Timeouts & Streaming (`ExecutionService.executeChatCompletion`):**
   - Enforces `max_total_attempts` (`1..5`), `max_per_provider_attempts` (`1..2`), and skips candidates with `fallback_enabled !== 1` on `attempts >= 1`.
   - Deadline budget: `effectiveOverallTimeoutMs = min(policy.request_timeout_ms, verifiedPlatformRequestCap ?? Infinity)`. Before each attempt, checks `remainingBudget <= 0` (`504 provider_timeout`) and `< min_attempt_budget_ms` (`504` on attempt 0; stops fallback loop otherwise, surfacing last normalized error). Per-attempt timer = `min(provider.timeout_ms, remainingBudget)`.
   - Non-retryable upstream errors (`400`/`404`/etc.) abort fallback immediately (`502 provider_error`). Auth errors (`401`/`403`) mark credential `invalid` (and if all attempts failed with auth errors -> `502 provider_auth_error`).
   - Streaming waits for `reader.read()` first chunk before returning HTTP 200; pre-first-byte failure falls back to next candidate. Once first chunk arrives, both pre-stream timers clear and `StreamTranslationHooks.onError` / mid-stream read catch emits normalized `encodeSseErrorEvent` without switching providers.
3. **Cooldown & Circuit Breaker (`FallbackService.recordFailure`):**
   - `429` / `RESOURCE_EXHAUSTED`: sets credential `health_status = 'cooldown'` until `Retry-After` clamped `[5s, 86400s]` or exponential backoff `min(3600, clamp(cooldown_seconds * min(8, 2^(failures-1))))` + raises deduped `provider_rate_limited` alert.
   - Retryable outages/5xx/timeouts: sets credential `degraded`, increments provider `consecutive_failures`, opens `circuit_open_until` when `nextProvFailures >= circuit_failure_threshold` (or doubles `circuit_cooldown_seconds` up to 3600s if `wasHalfOpenProbe`), raising deduped `provider_unavailable` alert.

---

## 8. Rate-Limiting Implementation

Implemented in `backend/src/repositories/rate-limit.repository.ts`, `backend/src/services/rate-limit.service.ts`, and `backend/src/middleware/rate-limit.middleware.ts`:
1. **Gateway Request Limiter (`enforceGatewayLimit`):**
   - Executes on `POST /v1/chat/completions` **after** `rn_` auth and **before** body-size/schema validation (`gateway.routes.ts` / `rate-limit.middleware.ts`). Uses `client.rateLimitPerMin ?? gateway.default_rate_limit_per_min` (`60`).
   - Atomic D1 UPSERT on `rate_limit_windows` (`scope = gw:<client_id>`, `expires_at = minStart + 60000 + graceMs`) with `WHERE rate_limit_windows.count < ? RETURNING count`. Rejected calls (`null`) return `429 rate_limited` + `Retry-After`. D1 errors **fail closed** (`503 service_unavailable`).
   - Optional daily emergency limiter (`gw_daily:<client_id>`, `expires_at = dayStart + 86400000 + graceMs`) when `gateway.daily_rate_limit_per_key > 0`.
2. **Pre-Auth Admin Limiter (`enforcePreAuthAdminIp` + `InMemoryIpLimiter`):**
   - Runs **before** `rna_` auth on `/admin/v1/*`, performing **0 D1 reads/writes**.
   - In `production`, uses `CF-Connecting-IP` (`limit = 300`); if missing, logs warning and falls back to `admin_ip:unknown` (`limit = 30`), ignoring spoofable headers. In `development`/`test`, falls back to `X-Real-IP` / `X-Forwarded-For` / `local`.
   - Optionally calls `env.RATE_LIMITER.limit({ key: scope })` first (failing open on binding error so unavailable edge binding does not lock out admin), then checks bounded per-isolate `InMemoryIpLimiter` (`maxEntries = 2000` with expired-window sweep + LRU eviction).
3. **Post-Auth Admin Global Limiter (`enforcePostAuthAdminGlobal`):**
   - Runs after `rna_` authentication via atomic D1 `scope = 'admin:global'` (`120/min` default), failing closed `503`.
4. **Cleanup:** `CronService.runHourly` runs `DELETE FROM rate_limit_windows WHERE rowid IN (SELECT rowid FROM rate_limit_windows WHERE expires_at < ? LIMIT 5000)`, preserving active `gw_daily:` rows.

---

## 9. Usage Tracking & Monitoring

- **Request vs Attempt Accounting (`usage.repository.ts`, `usage.service.ts`, `gateway.routes.ts`, `execution.service.ts`):**
  - `gateway_requests`: 1 row per post-limiter gateway request (`attempts = 0` on 413/400/404 validation rejections before provider call; exact attempt count on executed requests; `0` rows on `401` / `429`).
  - `usage_events`: 1 row per upstream provider attempt (success or failure), recording `token_source` (`provider_reported`, `estimated` via UTF-8 `chars / 4`, or `unavailable`).
  - `usage_daily`: Batch-upserted atomically alongside `usage_events` per `(date, provider_id, credential_id)` separating `provider_*_tokens` and `estimated_*_tokens`. All post-response D1 ledger/health/quota writes are best-effort so D1 failure after an upstream 200 response still returns 200 to the client.
- **Quota Snapshots (`quota.service.ts`):** Saves header/API quota snapshots throttled (`usage.repository.ts`), and lists per-credential snapshots without combining separate credentials or fabricating missing limits (`unavailable` when absent).
- **Hosting Metrics & Truth Model (`hosting-metrics.service.ts`, `dashboard.routes.ts`):**
  - Every metric carries explicit `source`, `status` (`cloudflare_reported`, `locally_observed`, `estimated`, `temporary`, `stale`, `unavailable`), `coverage`, and `observed_at`.
  - Unconfigured Cloudflare analytics returns `value: null, status: 'unavailable'` (never `0`). `d1_rows_written` and `kv_operations` explicitly report `unavailable` with note referencing Cloudflare dashboard. `isolate_pre_auth_diagnostic` reports `temporary` (when seen) or `unavailable`.
- **Retention (`cron.service.ts`):** Cleans `rate_limit_windows` hourly and old `usage_events` (90d), `gateway_requests` (90d), `hosting_metrics` (30d while preserving the latest snapshot per `metric_name`), `audit_events` (180d), resolved `alert_events` (90d), and `quota_snapshots` (7d) daily at `00:xx UTC`. `usage_daily` has no automated deletion.

---

## 10. Important Source-Code Excerpts from Critical Modules

### A. `backend/src/index.ts` (Middleware Order & Cron Entrypoint)

```ts
  app.use('*', requestIdMiddleware);
  app.use('*', corsMiddleware);
  app.onError(handleAppError);

  // Public health routes (0 D1 writes)
  app.route('/', createHealthRoutes());

  // Gateway routes (Bearer rn_...)
  app.route('/', createModelsRoutes());
  app.route('/', createGatewayRoutes());

  // Admin routes: pre-auth IP rate limit -> admin Bearer rna_... auth -> post-auth D1 global rate limit
  const admin = new Hono<{ Bindings: Env; Variables: AppVariables }>();
  admin.use('*', createPreAuthAdminRateLimitMiddleware(preAuthLimiter));
  admin.use('*', createAdminAuthMiddleware());
  admin.use('*', createPostAuthAdminRateLimitMiddleware());
```

### B. `backend/src/utils/crypto.ts` (Constant-Time Compare & AES-GCM AAD Encrypt/Decrypt)

```ts
export function constantTimeEqual(a: string, b: string): boolean {
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  const maxLen = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < maxLen; i++) {
    const x = i < aBytes.length ? aBytes[i]! : 0;
    const y = i < bBytes.length ? bBytes[i]! : 0;
    diff |= x ^ y;
  }
  return diff === 0;
}

export async function encryptAesGcm(
  plaintext: string,
  base64Key: string,
  aad: string,
  keyVersion = 1,
): Promise<string> {
  const keyBytes = fromBase64(base64Key);
  const key = await importAesGcmKey(keyBytes);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);

  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(aad) },
    key,
    encoder.encode(plaintext),
  );
  return `v${keyVersion}.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(encrypted))}`;
}
```

### C. `backend/src/repositories/rate-limit.repository.ts` (Atomic D1 Fixed Window)

```ts
  async acquireSlot(
    scope: string,
    windowStart: number,
    expiresAt: number,
    limit: number,
    now: number,
  ): Promise<number | null> {
    const row = await this.db
      .prepare(
        `INSERT INTO rate_limit_windows (scope, window_start, expires_at, count, updated_at)
         VALUES (?, ?, ?, 1, ?)
         ON CONFLICT(scope, window_start) DO UPDATE SET
           count = count + 1,
           updated_at = excluded.updated_at
         WHERE rate_limit_windows.count < ?
         RETURNING count`,
      )
      .bind(scope, windowStart, expiresAt, now, limit)
      .first<{ count: number }>();

    if (!row) return null;
    return Number(row.count);
  }
```

### D. `backend/src/services/routing.service.ts` (Precedence Filter Order)

```ts
    if (compatibleMembers.length === 0) {
      if (req.stream && (onlyStreamingMissing || (missingUnion.has('streaming') && missingUnion.size === 1))) {
        throw new RelayNestError({
          httpStatus: 400,
          code: 'streaming_not_supported',
          ...
        });
      }
      throw new RelayNestError({
        httpStatus: 400,
        code: 'no_compatible_candidate',
        ...
      });
    }

    const policyMembers =
      policy.free_only === 1
        ? compatibleMembers.filter((c) => c.member.cost_class === 'free')
        : compatibleMembers;

    if (policyMembers.length === 0) {
      throw new RelayNestError({
        httpStatus: 503,
        code: 'no_provider_available',
        ...,
        reason: 'free_only',
      });
    }
```

### E. `backend/src/middleware/validation.middleware.ts` (Pre-Parse Byte Limit)

```ts
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new RelayNestError({ httpStatus: 413, code: 'payload_too_large', ... });
        }
        chunks.push(value);
      }
    }
  } ...
```

---

## 11. Security Risks & Possible Vulnerabilities

Observed directly from reading `backend/src/`:

1. **SSRF Lexical Validation vs Runtime DNS Resolution (`src/utils/ssrf.ts`, `src/services/backup.service.ts:118-120`):**
   - `validateProviderUrl` checks hostnames lexically (blocking IP literals, `localhost`, `.internal`, `.local`, embedded credentials, non-443 ports), and adapters pass `redirect: 'manual'`. Because Cloudflare Workers lack raw DNS lookup inspection before `fetch()`, a public domain resolving to a private IP (or DNS rebinding) relies on Cloudflare Workers' runtime egress isolation and optional `security.provider_host_allowlist` (which defaults to `[]`).
   - `BackupService.importNonSecret` calls `validateProviderUrl(p.base_url, { environment: this.env.ENVIRONMENT })` **without loading `security.provider_host_allowlist`**, allowing backup import to bypass an active host allowlist.
2. **Pre-Auth Admin Limiter Non-Globality & Shared `unknown` Bucket (`src/services/rate-limit.service.ts:22-275`, `wrangler.toml:23-27`):**
   - By design (D16 Option A, 0 D1 writes), `InMemoryIpLimiter` only throttles within a single Cloudflare Worker isolate and resets on eviction/deploy; it does **not** protect against distributed Worker invocation exhaustion across PoPs.
   - `wrangler.toml` keeps `[[ratelimits]]` (`RATE_LIMITER`) commented out until live Free-plan verification, and `rate-limit.service.ts:243-262` fails open if `RATE_LIMITER` is absent or errors.
   - If `CF-Connecting-IP` is stripped/missing in `production`, all requests share the single `admin_ip:unknown` (`30/min`) bucket.
3. **Lack of Content-Type Check & Non-Transactional Backup Tail (`src/middleware/validation.middleware.ts`, `src/services/backup.service.ts:284-308`):**
   - `readBoundedJsonBody` reads bytes without enforcing `Content-Type: application/json` (safe because `JSON.parse()` rejects invalid syntax and CORS forbids browser preflight, though strict header validation is absent).
   - `BackupService.importNonSecret` commits `providers`, `fallback_groups`, `models`, and `settings` in `db.batch()`, then updates `routing_policy` in a second unbatched query (partial state possible if D1 fails between the two steps).
4. **Mutable Platform Limits via Admin Settings (`src/schemas/admin.schema.ts:290-291`, `src/services/settings.service.ts:108-156`):**
   - `platform.max_request_duration_ms` and `platform.max_stream_duration_ms` are listed in `ALLOWED_EDITABLE_SETTING_KEYS` and have no server-side schema guard preventing the authenticated admin from setting `{ "value": 999999999, "verified": true }` via `PATCH /admin/v1/settings`.
5. **Gateway Rate-Limit Burst & Concurrency Race on Circuit Counter (`src/repositories/rate-limit.repository.ts`, `src/services/fallback.service.ts:124-146`):**
   - Fixed 60 s windows allow up to ~2x burst across a minute boundary (documented design limitation).
   - `FallbackService.recordFailure` reads `providers.findById` and writes `consecutive_failures = currentFailures + 1`, rather than an atomic SQL increment (`consecutive_failures + 1`), creating a lost-update race under concurrent provider failures.

---

## 12. All Automated Test Names & Actual Results

All tests ran via `pnpm test` (`vitest run`) against the **local `node:sqlite` (`DatabaseSync(':memory:')`) D1 + in-memory KV + mock `fetch` harness**:

### `tests/migrations.test.ts` — `D1 Migrations & Constraints` (`2/2 PASSED`)
1. `applies 0001_init.sql and 0002_seed_defaults.sql cleanly and is idempotent on re-run of seeds` — **PASSED**
2. `enforces CHECK and UNIQUE constraints across providers, models, routing_policies, and gateway_clients` — **PASSED**

### `tests/crypto-security.test.ts` — `Security, Cryptography, SSRF & Boundary Protections` (`4/4 PASSED`)
3. `encrypts/decrypts credentials with AES-256-GCM AAD, key rotation v1->v2, and fails on tampered AAD or IV` — **PASSED**
4. `computes safe non-reversible fingerprints, constant-time comparisons, and redacted logs` — **PASSED**
5. `blocks SSRF targets, credentials in URLs, private/metadata IPs, http in prod, and forbidden headers` — **PASSED**
6. `enforces rn_ vs rna_ token isolation, deny-by-default CORS, and pre-parse 413 body guards` — **PASSED**

### `tests/adapters.test.ts` — `Provider Adapters & Stream Translation` (`6/6 PASSED`)
7. `OpenAI-Compatible adapter translates requests, usage present/absent, errors, and SSE streams` — **PASSED**
8. `OpenRouter adapter tests /key quota extraction & x-ratelimit headers` — **PASSED**
9. `Groq adapter parses duration reset headers on 429 & quota headers` — **PASSED**
10. `Cerebras adapter extracts daily request / minute token headers & streams cleanly without usage` — **PASSED**
11. `Google Gemini adapter maps systemInstruction/roles, errors, /models discovery, and SSE streams` — **PASSED**
12. `Generic HTTP adapter renders templates safely and maps JSON responses without streaming` — **PASSED**

### `tests/admin-crud.test.ts` — `Admin API CRUD, Masking, Dashboard, Alerts, Audit & Backup` (`1/1 PASSED`)
13. `manages providers, masked credentials, fallback groups, models, gateway keys, routing, alerts, settings & backup` — **PASSED**

### `tests/routing-fallback.test.ts` — `Capability-Aware Routing, Fallback, Cooldown, Circuit Breaker & Timeouts` (`5/5 PASSED`)
14. `enforces exact error precedence, parameter validation (max_tokens conflict, stream_options), and skips incompatible candidates cleanly` — **PASSED**
15. `performs 429 fallback, cooldown tracking, 401 credential_invalid alerting, circuit breaker, and non-retryable 400 stop` — **PASSED**
16. `handles streaming pre-first-byte fallback AND mid-stream SSE error event without switching providers` — **PASSED**
17. `respects timeout precedence (abort slow upstream provider and fallback when budget remains)` — **PASSED**
18. `supports round_robin, least_recently_used, least_observed_usage, auto dedupe, and fallback_enabled=false` — **PASSED**

### `tests/rate-limit-and-budget.test.ts` — `Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention` (`4/4 PASSED`)
19. `enforces 60/min gateway rate limit across 100 concurrent requests & consumes 1 slot regardless of 3 fallback attempts` — **PASSED**
20. `fails closed (503) when D1 rate limiter fails, returns 200 if D1 fails AFTER upstream response, and survives KV failure` — **PASSED**
21. `keeps pre-auth admin rate limiting strictly zero D1 writes, bounds LRU memory, and fails closed on post-auth admin global limit` — **PASSED**
22. `tracks D1 WriteStats within docs/02-database.md budgets for N=0,1,2,3,5 attempts and runs cron retention safely` — **PASSED**

**Total:** `6` test files passed (`6`), `22` tests passed (`22`), `0` failed, `0` skipped.

---

## 13. Exact `pnpm typecheck` Output

Executed in `/data/user/0/ai.antigem/files/home/projects/relaynest/backend`:

```text
Command exited with code 0.

Command output:
$ tsc -p tsconfig.json --noEmit && tsc -p tsconfig.test.json --noEmit
```

---

## 14. Exact `pnpm test` Output

Executed in `/data/user/0/ai.antigem/files/home/projects/relaynest/backend`:

```text
Command exited with code 0.

Command output:
$ vitest run

 RUN  v3.2.7 /data/user/0/ai.antigem/files/home/projects/relaynest/backend

 ✓ tests/adapters.test.ts (6 tests) 141ms
 ✓ tests/migrations.test.ts (2 tests) 72ms
 ✓ tests/crypto-security.test.ts (4 tests) 295ms
 ✓ tests/admin-crud.test.ts (1 test) 595ms
   ✓ Admin API CRUD, Masking, Dashboard, Alerts, Audit & Backup > manages providers, masked credentials, fallback groups, models, gateway keys, routing, alerts, settings & backup  588ms
stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > fails closed (503) when D1 rate limiter fails, returns 200 if D1 fails AFTER upstream response, and survives KV failure
{"level":"warn","event":"usage_attempt_write_failed","time":"2026-12-09T08:30:29.001Z","requestId":"req_99ca132b-4ffe-44e6-b4d6-e09879455cc1","attemptNo":1,"error":"Simulated D1 storage unavailable"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > fails closed (503) when D1 rate limiter fails, returns 200 if D1 fails AFTER upstream response, and survives KV failure
{"level":"warn","event":"gateway_request_ledger_write_failed","time":"2026-12-09T08:30:29.017Z","requestId":"req_99ca132b-4ffe-44e6-b4d6-e09879455cc1","error":"Simulated D1 storage unavailable"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > fails closed (503) when D1 rate limiter fails, returns 200 if D1 fails AFTER upstream response, and survives KV failure
{"level":"warn","event":"kv_read_failed","time":"2026-12-09T08:30:29.041Z","key":"models:public:v1","error":"Simulated KV unavailable"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > fails closed (503) when D1 rate limiter fails, returns 200 if D1 fails AFTER upstream response, and survives KV failure
{"level":"warn","event":"kv_write_failed","time":"2026-12-09T08:30:29.045Z","key":"models:public:v1","error":"Simulated KV unavailable"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > keeps pre-auth admin rate limiting strictly zero D1 writes, bounds LRU memory, and fails closed on post-auth admin global limit
{"level":"warn","event":"missing_cf_connecting_ip","time":"2026-12-09T08:30:29.062Z","environment":"production"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > keeps pre-auth admin rate limiting strictly zero D1 writes, bounds LRU memory, and fails closed on post-auth admin global limit
{"level":"warn","event":"missing_cf_connecting_ip","time":"2026-12-09T08:30:29.065Z","environment":"production"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > keeps pre-auth admin rate limiting strictly zero D1 writes, bounds LRU memory, and fails closed on post-auth admin global limit
{"level":"warn","event":"missing_cf_connecting_ip","time":"2026-12-09T08:30:29.068Z","environment":"production"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > keeps pre-auth admin rate limiting strictly zero D1 writes, bounds LRU memory, and fails closed on post-auth admin global limit
{"level":"warn","event":"missing_cf_connecting_ip","time":"2026-12-09T08:30:29.070Z","environment":"production"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > keeps pre-auth admin rate limiting strictly zero D1 writes, bounds LRU memory, and fails closed on post-auth admin global limit
{"level":"warn","event":"missing_cf_connecting_ip","time":"2026-12-09T08:30:29.073Z","environment":"production"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > keeps pre-auth admin rate limiting strictly zero D1 writes, bounds LRU memory, and fails closed on post-auth admin global limit
{"level":"warn","event":"missing_cf_connecting_ip","time":"2026-12-09T08:30:29.077Z","environment":"production"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > keeps pre-auth admin rate limiting strictly zero D1 writes, bounds LRU memory, and fails closed on post-auth admin global limit
{"level":"warn","event":"missing_cf_connecting_ip","time":"2026-12-09T08:30:29.083Z","environment":"production"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > keeps pre-auth admin rate limiting strictly zero D1 writes, bounds LRU memory, and fails closed on post-auth admin global limit
{"level":"warn","event":"missing_cf_connecting_ip","time":"2026-12-09T08:30:29.085Z","environment":"production"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > keeps pre-auth admin rate limiting strictly zero D1 writes, bounds LRU memory, and fails closed on post-auth admin global limit
{"level":"warn","event":"missing_cf_connecting_ip","time":"2026-12-09T08:30:29.089Z","environment":"production"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > keeps pre-auth admin rate limiting strictly zero D1 writes, bounds LRU memory, and fails closed on post-auth admin global limit
{"level":"warn","event":"missing_cf_connecting_ip","time":"2026-12-09T08:30:29.095Z","environment":"production"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > keeps pre-auth admin rate limiting strictly zero D1 writes, bounds LRU memory, and fails closed on post-auth admin global limit
{"level":"warn","event":"missing_cf_connecting_ip","time":"2026-12-09T08:30:29.101Z","environment":"production"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > keeps pre-auth admin rate limiting strictly zero D1 writes, bounds LRU memory, and fails closed on post-auth admin global limit
{"level":"warn","event":"missing_cf_connecting_ip","time":"2026-12-09T08:30:29.105Z","environment":"production"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > keeps pre-auth admin rate limiting strictly zero D1 writes, bounds LRU memory, and fails closed on post-auth admin global limit
{"level":"warn","event":"missing_cf_connecting_ip","time":"2026-12-09T08:30:29.109Z","environment":"production"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > keeps pre-auth admin rate limiting strictly zero D1 writes, bounds LRU memory, and fails closed on post-auth admin global limit
{"level":"warn","event":"missing_cf_connecting_ip","time":"2026-12-09T08:30:29.115Z","environment":"production"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > keeps pre-auth admin rate limiting strictly zero D1 writes, bounds LRU memory, and fails closed on post-auth admin global limit
{"level":"warn","event":"missing_cf_connecting_ip","time":"2026-12-09T08:30:29.119Z","environment":"production"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > keeps pre-auth admin rate limiting strictly zero D1 writes, bounds LRU memory, and fails closed on post-auth admin global limit
{"level":"warn","event":"missing_cf_connecting_ip","time":"2026-12-09T08:30:29.123Z","environment":"production"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > keeps pre-auth admin rate limiting strictly zero D1 writes, bounds LRU memory, and fails closed on post-auth admin global limit
{"level":"warn","event":"missing_cf_connecting_ip","time":"2026-12-09T08:30:29.126Z","environment":"production"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > keeps pre-auth admin rate limiting strictly zero D1 writes, bounds LRU memory, and fails closed on post-auth admin global limit
{"level":"warn","event":"missing_cf_connecting_ip","time":"2026-12-09T08:30:29.131Z","environment":"production"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > keeps pre-auth admin rate limiting strictly zero D1 writes, bounds LRU memory, and fails closed on post-auth admin global limit
{"level":"warn","event":"missing_cf_connecting_ip","time":"2026-12-09T08:30:29.136Z","environment":"production"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > keeps pre-auth admin rate limiting strictly zero D1 writes, bounds LRU memory, and fails closed on post-auth admin global limit
{"level":"warn","event":"missing_cf_connecting_ip","time":"2026-12-09T08:30:29.140Z","environment":"production"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > keeps pre-auth admin rate limiting strictly zero D1 writes, bounds LRU memory, and fails closed on post-auth admin global limit
{"level":"warn","event":"missing_cf_connecting_ip","time":"2026-12-09T08:30:29.144Z","environment":"production"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > keeps pre-auth admin rate limiting strictly zero D1 writes, bounds LRU memory, and fails closed on post-auth admin global limit
{"level":"warn","event":"missing_cf_connecting_ip","time":"2026-12-09T08:30:29.149Z","environment":"production"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > keeps pre-auth admin rate limiting strictly zero D1 writes, bounds LRU memory, and fails closed on post-auth admin global limit
{"level":"warn","event":"missing_cf_connecting_ip","time":"2026-12-09T08:30:29.154Z","environment":"production"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > keeps pre-auth admin rate limiting strictly zero D1 writes, bounds LRU memory, and fails closed on post-auth admin global limit
{"level":"warn","event":"missing_cf_connecting_ip","time":"2026-12-09T08:30:29.158Z","environment":"production"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > keeps pre-auth admin rate limiting strictly zero D1 writes, bounds LRU memory, and fails closed on post-auth admin global limit
{"level":"warn","event":"missing_cf_connecting_ip","time":"2026-12-09T08:30:29.164Z","environment":"production"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > keeps pre-auth admin rate limiting strictly zero D1 writes, bounds LRU memory, and fails closed on post-auth admin global limit
{"level":"warn","event":"missing_cf_connecting_ip","time":"2026-12-09T08:30:29.170Z","environment":"production"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > keeps pre-auth admin rate limiting strictly zero D1 writes, bounds LRU memory, and fails closed on post-auth admin global limit
{"level":"warn","event":"missing_cf_connecting_ip","time":"2026-12-09T08:30:29.177Z","environment":"production"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > keeps pre-auth admin rate limiting strictly zero D1 writes, bounds LRU memory, and fails closed on post-auth admin global limit
{"level":"warn","event":"missing_cf_connecting_ip","time":"2026-12-09T08:30:29.181Z","environment":"production"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > keeps pre-auth admin rate limiting strictly zero D1 writes, bounds LRU memory, and fails closed on post-auth admin global limit
{"level":"warn","event":"missing_cf_connecting_ip","time":"2026-12-09T08:30:29.185Z","environment":"production"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > keeps pre-auth admin rate limiting strictly zero D1 writes, bounds LRU memory, and fails closed on post-auth admin global limit
{"level":"warn","event":"missing_cf_connecting_ip","time":"2026-12-09T08:30:29.189Z","environment":"production"}

stderr | tests/rate-limit-and-budget.test.ts > Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > keeps pre-auth admin rate limiting strictly zero D1 writes, bounds LRU memory, and fails closed on post-auth admin global limit
{"level":"warn","event":"missing_cf_connecting_ip","time":"2026-12-09T08:30:29.194Z","environment":"production"}

 ✓ tests/rate-limit-and-budget.test.ts (4 tests) 1721ms
   ✓ Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention > enforces 60/min gateway rate limit across 100 concurrent requests & consumes 1 slot regardless of 3 fallback attempts  1207ms
 ✓ tests/routing-fallback.test.ts (5 tests) 1918ms
   ✓ Capability-Aware Routing, Fallback, Cooldown, Circuit Breaker & Timeouts > enforces exact error precedence, parameter validation (max_tokens conflict, stream_options), and skips incompatible candidates cleanly  356ms
   ✓ Capability-Aware Routing, Fallback, Cooldown, Circuit Breaker & Timeouts > respects timeout precedence (abort slow upstream provider and fallback when budget remains)  1062ms

 Test Files  6 passed (6)
      Tests  22 passed (22)
   Start at  14:00:23
   Duration  6.44s (transform 2.45s, setup 0ms, collect 11.24s, tests 4.74s, environment 9ms, prepare 2.48s)
```

---

## 15. Unverified `workerd` / Linux CI Checks (NOT RUN / PENDING)

Because the development host runs `aarch64 Android` (Termux) and `workerd` throws `Unsupported platform: android arm64 LE` during `postinstall`, the following checks have **NOT RUN / PENDING**:

1. **`pnpm test:workers` (`vitest.workers.config.ts`):** `@cloudflare/vitest-pool-workers` and `wrangler` are not installed/runnable on Termux (`wrangler.toml` and `vitest.workers.config.ts` await Linux/macOS/Windows CI execution).
2. **Real Cloudflare D1 Semantics:** Verification of `PRAGMA foreign_keys` runtime enforcement in production D1, exact D1 `rows_written` billing on blocked `ON CONFLICT DO UPDATE ... WHERE ... RETURNING` (`rate-limit.repository.ts`), and `DELETE` retention billing.
3. **Real Cloudflare Workers Platform Constraints:** Actual Worker CPU consumption against the `10 ms` Free-plan CPU cap (notably AES-GCM + PBKDF/SHA-256 + Zod validation + SSE streaming under load), `50` subrequest limit per invocation, and real HTTP streaming wall-clock behavior (`platform.max_request_duration_ms` / `platform.max_stream_duration_ms` remain `verified: false`).
4. **Workers Rate Limiting Binding & WAF:** `env.RATE_LIMITER` (`[[ratelimits]]`, commented out in `wrangler.toml:24-27`) and Cloudflare Edge WAF behavior under a real Free-plan deployment remain unverified.
5. **Cloudflare Analytics GraphQL (`HostingMetricsService.refreshFromCloudflareAnalytics`):** Neither executed against a live `CF_ANALYTICS_TOKEN` account nor mocked/tested in Vitest yet.

---

## 16. Known Bugs & Incomplete Features

Identified by direct inspection of `backend/src/`, `backend/migrations/`, and `backend/tests/`:

1. **`routing_policies.circuit_window_seconds` is stored/editable but unused (`src/services/fallback.service.ts:124-146`):**
   - Schema (`0001_init.sql:98`) and `RoutingUpdateSchema` (`src/schemas/admin.schema.ts:241`) expose `circuit_window_seconds` (`300`), yet `providers` has no failure-window timestamp column and `FallbackService.recordFailure` increments `consecutive_failures` monotonically without expiring stale failures after `circuit_window_seconds`.
2. **`security.d1_write_guard_enabled` setting is seeded/editable but unimplemented (`migrations/0002_seed_defaults.sql:64`, `src/schemas/admin.schema.ts:286`):**
   - `grep` across `src/` confirms zero code reads or enforces `security.d1_write_guard_enabled`.
3. **`AlertsService.evaluatePercentageThreshold` is dead/unwired (`src/services/alerts.service.ts:54-99`):**
   - The threshold alert helper is implemented on `AlertsService`, **but never invoked** anywhere in `CronService`, `HostingMetricsService`, or `QuotaService`. Threshold percentage alerts (`notice`/`warning`/`critical`/`emergency`/`limit_reached`) will not fire automatically.
4. **`metrics.refresh_interval_seconds` is seeded/editable but unused (`migrations/0002_seed_defaults.sql:56`):**
   - No runtime scheduler/cache TTL consumes it (`wrangler.toml:30` hardcodes hourly `"0 * * * *"`).
5. **`SettingsService.validateSettingValue` validates only 3 of 27 editable keys (`src/services/settings.service.ts:108-156`):**
   - Only `gateway.stream_max_duration_ms`, `gateway.stream_idle_timeout_ms`, and `gateway.min_attempt_budget_ms` have server-side type/range checks; remaining 24 editable keys rely on callers/UI and fall back on read (`getNumber`/`getBoolean`) if invalid types are saved.
6. **`BackupService.importNonSecret` Validation Gaps (`src/services/backup.service.ts:112-314`):**
   - Does not pass `security.provider_host_allowlist` to `validateProviderUrl` during import, does not verify `dry_run` foreign-key references against pre-existing DB rows, does not enforce `ModelService` capability floor / `generic_http` schema checks on imported models, and updates `routing_policy` outside `this.db.batch(statements)`.
7. **Concurrent Failure Counter Race (`src/services/fallback.service.ts:124-146`):**
   - Non-atomic read-modify-write of `providers.consecutive_failures` may drop increments under concurrent failures.
8. **Fallback Default Stale Threshold Mismatch (`src/routes/admin/dashboard.routes.ts:53` vs `0002_seed_defaults.sql:57`):**
   - `dashboard.routes.ts` falls back to `3600` seconds while `0002_seed_defaults.sql` and `hosting-metrics.service.ts` use `120` seconds (no effect when `0002_seed_defaults.sql` is applied, minor inconsistency if row is missing).
9. **Untested Implemented Code Paths (Gap Summary):**
   - **Routes untested via HTTP integration:** `PATCH`/`DELETE /admin/v1/providers/:id`, `GET /admin/v1/providers/:id`, `POST /admin/v1/providers/:id/test`, `GET /admin/v1/providers/:id/remote-models`, `PATCH`/`DELETE /admin/v1/credentials/:id`, `GET /admin/v1/quotas`, `GET`/`DELETE /admin/v1/groups/:id`, `PATCH`/`DELETE /admin/v1/models/:id`, `POST /admin/v1/keys/:id/revoke` (`DELETE /keys/:id`), `GET /admin/v1/usage/summary`, `GET /admin/v1/usage/events`, `GET`/`POST /admin/v1/hosting`, `/hosting/refresh`, `GET /admin/v1/alerts`, `/alerts/:id/ack`, `/alerts/:id/resolve`, `GET /admin/v1/settings`, and `GET /admin/v1/routing` directly.
   - **Execution/Streaming edge paths untested:** `stream_idle_timeout_ms` abort, `stream_max_duration_ms` cap, `requestSignal` client disconnect abort mid-stream, `remainingBudget <= 0` / `< min_attempt_budget_ms` exhaustion error paths, half-open probe double circuit multiplier (`wasHalfOpenProbe`), end-to-end HTTP routing through `GeminiAdapter` and `GenericHttpAdapter`, `HostingMetricsService.refreshFromCloudflareAnalytics`, and Worker `scheduled()` entrypoint (`src/index.ts:107-120`).
10. **Phase 3 Not Started (Expected Exclusion):**
    - `mobile/` (Android Flutter operator panel) and Cloudflare deployment scripts are intentionally absent in Phase 2.
