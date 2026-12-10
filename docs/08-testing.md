# RelayNest — Testing Strategy

- **Document:** Phase 1 design deliverable
- **Status:** Draft for owner review
- **Date:** 2026-12-09

---

## 1. Principles

1. Tests run against mocked providers; **no real provider keys** in any test, fixture, screenshot, or CI log.
2. Every phase ends with executed tests and a report of pass/fail/untested items.
3. “Complete” is never claimed for code that was not built or tested.
4. Critical paths (auth, key handling, encryption, routing/fallback, free-only, usage accounting) have both happy-path and adversarial tests.
5. Tests are deterministic: fixed clocks where needed, injected fetch, seeded fixtures.

---

## 2. Test levels

| Level | Tooling | Scope |
|---|---|---|
| Unit | Vitest | Pure functions: crypto format, routing sort, error classification, rate-limit math, redaction, validation schemas |
| Adapter contract | Vitest + fixtures | Request building, response parsing, streaming translation, usage extraction, error mapping per provider |
| Worker integration | `@cloudflare/vitest-pool-workers` + local D1/KV | Routes, middleware, D1 migrations, auth, CRUD, gateway behavior with mocked `fetch` |
| Security | Vitest + integration | SSRF rules, header filtering, body limits, secret leakage scans, auth separation |
| Mobile unit/widget | `flutter test` | Screens, state, masking, one-time key reveal, stale/offline states, confirmation dialogs |
| End-to-end (manual + scripted smoke) | Deployed Worker + real/mocked provider | Real client config, real key creation, real provider call by owner |
| CI | GitHub Actions (Phase 3) | Backend tests on push; APK build artifact |

---

## 3. Backend test matrix (mapped to spec §17)

### 3.1 Providers and models

- [ ] Provider CRUD validation (HTTPS, unique names, enum fields)
- [ ] Provider delete cascades credentials/models (or explicit cleanup)
- [ ] Provider connection test success/failure with mocked endpoints
- [ ] Fallback group CRUD (unique `public_id`, required capability floor, member validation)
- [ ] Model CRUD, duplicate prevention within a group (`group_id + provider_id + upstream_model_id`); same `(provider_id, upstream_model_id)` allowed across separate independent groups (e.g. shared pool + dedicated one-member pinned group)
- [ ] Adding a model whose capabilities do not satisfy the group floor is rejected
- [ ] Model availability test
- [ ] Remote model listing parsing (OpenAI-compatible + Gemini shapes)
- [ ] Cost class defaults to `unknown`
- [ ] No fabricated context length/pricing

### 3.2 Credentials and encryption

- [ ] AES-GCM encrypt/decrypt round trip; wrong AAD/IV/tag fails safely
- [ ] Stored format version parsing; unknown version fails safely
- [ ] Fingerprint generation is stable and does not reveal the secret
- [ ] Credential create response contains no secret
- [ ] Credential list/detail contains no secret or ciphertext
- [ ] E2E: add credential → test → success/failure → health update
- [ ] Delete credential removes the row

### 3.3 Authentication and RelayNest keys

- [ ] Gateway key create: plaintext returned once, hash stored, prefix/last4 correct
- [ ] Gateway key verify: valid, disabled, revoked, malformed, wrong prefix
- [ ] Key rotation revokes old key and returns a new one
- [ ] Admin token hash verification, constant-time comparison
- [ ] Admin token cannot access `/v1/*`; gateway key cannot access `/admin/v1/*`
- [ ] Missing/invalid auth → 401 without detail leakage
- [ ] Rate limit per key enforced (429 + Retry-After); details in §3.10

### 3.4 Adapters

For each adapter (`openai_compatible`, `gemini`, `generic_http` where applicable):

- [ ] Build request: URL, auth header, body mapping
- [ ] Parse success response: text, finish reason, model, id
- [ ] Usage extraction: present and absent
- [ ] 429 with/without `Retry-After`
- [ ] 401/403 → credential invalid
- [ ] 400/404/413/422 → non-retryable
- [ ] 500/503 → retryable
- [ ] Timeout/network error
- [ ] Malformed JSON / oversized body → safe error
- [ ] Stream translation (only for adapters marked streaming-capable): well-formed chunks, malformed chunk, mid-stream error, `[DONE]`
- [ ] No secret appears in any error message

### 3.5 Routing, fallback groups, and capabilities

- [ ] Explicit fallback-group resolution; unknown/disabled group → 404 `model_not_found`
- [ ] `auto` resolution with auto routing ON; OFF → 400 `auto_routing_disabled`
- [ ] Fallback only between members of the **same** explicit group
- [ ] Same upstream model id in different groups never falls back across groups; `auto` deduplicates by `(provider_id, upstream_model_id, credential_id)` when a model belongs to multiple groups
- [ ] `providers.fallback_enabled = 0` can serve attempt 1 (e.g. one-member pinned group) and is skipped as a secondary fallback target (`attempt >= 2`)
- [ ] Enabled group with zero enabled models on enabled providers → `503 no_provider_available`
- [ ] `GET /v1/models` reflects `free_only` / `auto_routing_enabled` and invalidates KV `models:public:v1` on provider, model, fallback-group, routing-policy, and backup-import writes
- [ ] `max_tokens` and `max_completion_tokens`: equal values accepted, conflicting values → `400 invalid_request`
- [ ] `stream_options.include_usage`: rejected when `stream = false`; unknown sub-keys → `400 unsupported_parameter`; when upstream stream omits usage, no fake usage chunk is emitted and internal record uses `estimated`/`unavailable`
- [ ] Group required-capability floor is enforced when adding/updating members
- [ ] Two-layer capability check: adapter capability AND model manifest; unknown capability fails closed
- [ ] Each requested parameter tested: `temperature`, `top_p`, `max_tokens`, `stop`, `presence_penalty`, `frequency_penalty`, `seed`, `user`, message roles
- [ ] Gemini candidate is ineligible for `presence_penalty`/`frequency_penalty`/`seed` when the adapter lacks them; request fails with `no_compatible_candidate` if no member supports them
- [ ] `stream=true` with no streaming-capable member → 400 `streaming_not_supported` before any fetch
- [ ] Mixed group: a streaming request skips non-streaming members and never receives a non-streaming downgrade
- [ ] `max_tokens` above a known `max_output_tokens`, or unknown output limit when a limit is requested, makes the candidate ineligible
- [ ] No compatible candidate → 400 `no_compatible_candidate` with safe `missing_features`; zero provider fetches
- [ ] Compatible members exist but free-only excludes every one → 503 `no_provider_available` with `reason: "free_only"`, not `400 no_compatible_candidate`
- [ ] Capability failure while an incompatible member is cooling down → still `400 no_compatible_candidate`, not `503`
- [ ] Free compatible members exist but all are cooling down/circuit-open → 503 with retry info, not `400 no_compatible_candidate`
- [ ] No silently dropped parameters; request/response bodies preserve the requested feature set
- [ ] Priority ordering and deterministic tie-break
- [ ] Least-recently-used ordering
- [ ] Least-observed-usage ordering (with empty `usage_daily`)
- [ ] Round-robin cursor increments and wraps correctly per group
- [ ] Free-only: paid and unknown excluded; paid never called
- [ ] Free-only OFF: paid eligible when configured
- [ ] 429 cooldown set from `Retry-After`; clamp; fallback to next group member
- [ ] Provider attempt timeout with remaining overall budget → fallback
- [ ] Overall request deadline reached → 504, no new attempt
- [ ] Remaining budget below `min_attempt_budget_ms` → no new attempt
- [ ] `provider.timeout_ms` longer than remaining overall budget → effective timeout is the remainder, not the provider value
- [ ] Provider timeout shorter than overall budget → next attempt gets the leftover budget
- [ ] Fallback attempts do not acquire additional rate-limit slots
- [ ] 503 provider → fallback
- [ ] 400 provider → no fallback
- [ ] Provider 401/403 → credential flagged, fallback attempted, exhaustion → `provider_auth_error`
- [ ] Max total attempts cap; no infinite loop
- [ ] Per-provider attempt cap respected
- [ ] Circuit breaker opens after threshold, blocks candidates, half-open probe closes/reopens
- [ ] No eligible candidates → 503 with retry info
- [ ] Streaming: no fallback after first byte; pre-stream fallback works; idle-timeout closes the stream
- [ ] Concurrent requests do not corrupt cooldown/circuit state or rate-limit windows (covered with real concurrency in §3.10)

### 3.6 Usage and quotas

- [ ] Provider-reported token extraction per adapter
- [ ] Estimated token path labelled `estimated`
- [ ] One `gateway_requests` row per accepted request; one `usage_events` row per provider attempt
- [ ] Three-attempt fallback produces 3 attempt rows and 1 gateway-request row
- [ ] Validation failure after the limiter writes a `gateway_requests` row with `attempts = 0`
- [ ] Rate-limited rejection writes no `gateway_requests` row and no usage rows
- [ ] Daily upsert increments attempts/success/failure/provider-rate-limit counts
- [ ] Gateway requests vs attempts displayed separately with coverage labels
- [ ] Unavailable quota displays “not exposed”, not 0/100%
- [ ] Quota snapshot only from documented provider data
- [ ] Retention cleanup deletes only old rows, in batches, including `gateway_requests` and `hosting_metrics` (preserving latest snapshot per `metric_name`)
- [ ] Metrics source/status/observed_at/coverage labels preserved end to end
- [ ] Stale local metrics show `STALE` with original timestamp; D1 failure shows `UNAVAILABLE`

### 3.7 Hosting monitor

- [ ] No analytics token → `unavailable`, dashboard link, no crash
- [ ] Mocked Cloudflare analytics success → `cloudflare_reported`
- [ ] Analytics failure → stale/unavailable, gateway unaffected
- [ ] Plan limits are configurable and shown as unverified until confirmed
- [ ] Threshold alerts fire at 70/80/90/95/100 with dedupe
- [ ] Persistent `local_d1_observed` metrics survive isolate restart; values are sourced from D1, not memory
- [ ] In-memory `local_memory_observed` counters disappear after restart and show `UNAVAILABLE`, not 0
- [ ] Local counters never masquerade as account-wide Cloudflare usage
- [ ] A stale local metric keeps its original `observed_at` and shows `STALE`
- [ ] A D1 query failure shows `UNAVAILABLE`, not 0

### 3.8 Security and robustness

- [ ] SSRF: http, IP literal, localhost, `.local`, metadata hosts, userinfo, non-443 port, redirects → rejected
- [ ] Custom headers: blocked hop-by-hop/dangerous names
- [ ] Body limits: 413 before parsing
- [ ] Unknown fields rejected (gateway and admin)
- [ ] Secret redaction in logs and errors (scan captured output for fake secrets)
- [ ] Audit event written on writes; no secret content
- [ ] CORS: no wildcard headers
- [ ] D1 failure on auth/limiter path → 503, no unverified traffic; D1 failure after a successful provider response only loses the metric row and does not change the inference response
- [ ] KV failure → falls back to D1, no failure
- [ ] Invalid JSON / huge strings / wrong types → 400/413, no 500

### 3.9 Migrations

- [ ] Fresh local D1: all migrations apply cleanly
- [ ] Re-running migrations is safe
- [ ] Schema constraints enforced (unique, checks, FK)
- [ ] Seed defaults present exactly once
- [ ] Backup export/import round trip on non-secret config
- [ ] Import validation rejects malformed/duplicate/unknown-version data

### 3.10 Rate limiter, accounting, write-budget, and timeout tests

**Atomic rate limiter**

- [ ] 100 concurrent requests against a 60/min key → exactly 60 accepted, 40 `429`, final window count = 60
- [ ] Concurrent requests never over-count one request; no duplicate slot acquisition within a single request
- [ ] A request with 3 provider attempts consumes exactly 1 slot
- [ ] A validation failure after the limiter consumes 1 slot and writes one `gateway_requests` row (`attempts = 0`)
- [ ] An authentication failure consumes 0 slots and writes no ledger row
- [ ] A rate-limited rejection does not increment the window, does not write `gateway_requests`, and does not write `usage_events`
- [ ] Two different keys have independent windows (scope isolation)
- [ ] Fixed-window boundary test: requests at the end of one window and the start of the next are counted separately; the documented ~2× burst is reproduced, not hidden
- [ ] Cleanup deletes only expired windows (`expires_at < now`); active minute windows and active `gw_daily:` UTC-day windows survive 600 s minute-window cleanup
- [ ] Limiter store failure on D1 gateway / post-auth admin paths → `503 service_unavailable`, no provider call, no unverified traffic
- [ ] Admin pre-auth IP limiter writes **0** D1 rows on `401`/`429`, bounds in-memory IP map size via eviction, and returns `429` with `Retry-After`
- [ ] Missing `CF-Connecting-IP`: `production` ignores spoofed `X-Forwarded-For`/`X-Real-IP` and uses `admin_ip:unknown` with `admin.missing_ip_rate_limit_per_min`; `development`/`test` falls back cleanly (`X-Real-IP` / `X-Forwarded-For` → `admin_ip:local`)
- [ ] Admin post-auth global D1 bucket (`admin:global`) is independent of gateway buckets, fails closed (`503`), and returns `429` with `Retry-After`
- [ ] No `COUNT(*)` over `usage_events` exists in the limiter path (code/query review)

**Request vs attempt accounting**

- [ ] Single success → 1 `gateway_requests` row, 1 `usage_events` row
- [ ] Two-attempt fallback → 1 `gateway_requests` row, 2 `usage_events` rows
- [ ] Three-attempt exhaustion → 1 `gateway_requests` row, 3 `usage_events` rows
- [ ] Non-retryable provider error after one attempt → 1 `gateway_requests` row, 1 `usage_events` row (the normal return path does not skip the ledger)
- [ ] `400 no_compatible_candidate`, `400 streaming_not_supported`, `404 model_not_found`, and `503 no_provider_available` after the limiter → 1 `gateway_requests` row, 0 attempt rows
- [ ] Oversized body (`413`) after the limiter → 1 slot consumed, 1 `gateway_requests` row with `attempts = 0`
- [ ] Streaming success and mid-stream failure → 1 `gateway_requests` row each, attempt row per provider call
- [ ] Dashboard gateway count and attempt count never use the same denominator
- [ ] `X-Request-Id` matches both tables for the same request

**D1 write-budget instrumentation**

- [ ] Local D1 instrumentation counts rows written for: single success, two attempts, three attempts, schema-max five attempts, validation failure (`2`, steady-state `3`), oversized body, auth failure (`0`), gateway rate-limited rejection (`0` expected), and pre-auth admin `401`/`429` (`0`)
- [ ] Measured counts match the planning table in `docs/02-database.md` §7 (including `N = 5` worst case) within the documented assumptions
- [ ] A rate-limited rejection changes no row and is expected to write zero D1 rows; the actual D1 write counter is recorded (if it counts the attempted UPSERT, the discrepancy is documented)
- [ ] If D1 counts deletes as rows written, retention cleanup (`usage_events`, `gateway_requests`, `hosting_metrics`) is measured and included; if not, the difference is documented
- [ ] Post-auth admin CRUD and hourly cron writes (including `hosting_metrics` cleanup) are measured separately and fit the 5% reserve in the planning scenario

**Timeout semantics**

- [ ] Provider timeout 30 s, overall 60 s → attempt ends at 30 s; next attempt receives the remaining ~30 s
- [ ] Provider timeout 120 s, overall 60 s → effective attempt timeout is 60 s, not 120 s
- [ ] Three attempts with a 60 s overall budget: total wall time never exceeds the deadline (plus bounded shutdown)
- [ ] Remaining budget below `min_attempt_budget_ms` after an upstream `429`/`503` (with `remaining > 0`) → no new attempt, returns last attempt's normalized error (`502 provider_error`), not `504`
- [ ] Remaining budget `<= 0` (overall deadline elapsed) or `< min_attempt_budget_ms` before attempt 1 → `504 provider_timeout`
- [ ] Streaming: pre-first-byte timeout is fallback-eligible; post-first-byte clears both overall deadline and per-attempt timer, and idle timeout closes without fallback
- [ ] Max stream duration aborts the stream
- [ ] Client disconnect aborts the upstream fetch
- [ ] Config validation rejects a timeout/stream cap above the verified platform maximum
- [ ] No background provider call continues after the response deadline

---

## 4. Mobile test matrix (Phase 3)

- [ ] First-run setup: backend URL + admin token validation, invalid token error
- [ ] Token stored securely; logout clears it
- [ ] Dashboard renders counts, connection info, alerts; stale badge offline
- [ ] Provider add/edit/delete/test flows and validation errors
- [ ] Credential add: secret masked after save; no secret displayed anywhere
- [ ] Fallback group add/edit/delete; member model add/edit/delete/test; capability warnings
- [ ] Routing policy editing incl. free-only confirmation
- [ ] API Keys: create → one-time reveal → copy; list masked; revoke; rotate → one-time reveal
- [ ] Usage monitor: provider/model/credential/day grouping, source/status/observed_at labels; gateway requests vs attempts
- [ ] Hosting monitor: unavailable/stale/temporary states render correctly; local metrics never labelled as Cloudflare account usage
- [ ] Alerts thresholds edit; ack/resolve
- [ ] Backup export/import preview and error handling
- [ ] Destructive actions require confirmation
- [ ] No chat/prompt UI anywhere
- [ ] Theme light/dark

---

## 5. End-to-end acceptance tests (after deployment)

1. `GET /health` returns 200.
2. Create provider + credential with a real free-tier key; connection test passes.
3. Create a fallback group and add at least one member model from two providers; `GET /v1/models` lists the group id (with RelayNest key).
4. `POST /v1/chat/completions` non-streaming returns a valid OpenAI response.
5. Streaming request works for a streaming-enabled model (if enabled).
6. Fallback: force a 429/timeout on the first member (or invalidate its credential) → the second member of the **same group** serves the request; 2 attempts, 1 gateway request.
7. Capability safety: request a parameter/streaming mode that no group member supports → clear `400 no_compatible_candidate` or `streaming_not_supported`; no provider call and no silent drop.
8. Free-only: a paid group member is not listed and cannot be called.
9. Rate limit: send 61 authenticated requests in one minute to a 60/min key → the 61st gets `429`; no extra `gateway_requests` row for the rejection.
10. Revoke RelayNest key → subsequent calls 401.
11. Dashboard shows matching gateway-request and attempt counts, with source/status/observed_at labels.
12. Hosting monitor shows Cloudflare-reported data only if analytics is configured; otherwise Unavailable. Local metrics are labelled LOCALLY-OBSERVED/STALE, never Cloudflare account usage.
13. App offline → shows stale cached dashboard with original timestamps, no crash.
14. Reinstall app → backend configuration intact; token re-entry works.

Record the results in `PROGRESS.md`; never mark an item passed without evidence.

---

## 6. Test data and secrets

- Fake keys only: `rn_test_...`, `sk-test-...`, provider fixtures with obvious placeholders.
- Mock provider responses in `backend/tests/fixtures/providers/<provider>/*.json`.
- CI logs scanned for patterns (`rn_`, `rna_`, `sk-`, `gsk_`, `AIza`) as a guard.
- Screenshots and docs never contain real credentials.

---

## 7. CI plan (Phase 2 backend, Phase 3 full)

```yaml
# .github/workflows/ci.yml (design)
- pnpm install --frozen-lockfile
- pnpm typecheck
- pnpm test            # vitest (workers pool, local D1/KV)
- pnpm test:coverage   # optional gate on critical modules
```

Phase 3 adds an Android job:

```yaml
- flutter pub get
- flutter analyze
- flutter test
- flutter build apk --release   # signing via GitHub secrets
- upload artifact: relaynest-<version>.apk
```

Build failures are reported, not hidden. An APK is only claimed “built” when the workflow artifact exists and was installed/tested.

---

## 8. Definition of done (per phase)

A phase is done only when:

1. All planned items are implemented (or explicitly deferred with owner approval).
2. Relevant tests are written and executed.
3. `PROGRESS.md` records commands, results, known failures, and the next step.
4. No secrets are present in the repository, logs, or artifacts.
5. The owner has reviewed and approved the phase gate (Phase 1 explicitly requires approval before Phase 2).
