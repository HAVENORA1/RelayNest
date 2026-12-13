# RelayNest — Routing, Failover, and Rate-Limit Handling

- **Document:** Phase 1 design deliverable
- **Status:** Draft for owner review
- **Date:** 2026-12-09

---

## 1. Principles

1. Deterministic: same configuration + same state → same candidate order.
2. Bounded: every request has a maximum attempt count; no retry loops.
3. Honest: no paid/unknown model is ever selected when free-only mode is on.
4. Provider-respecting: no limit evasion, no credential pooling to multiply quotas.
5. Safe failures: when nothing eligible exists, return a clear normalized error, not a hang or a random guess.
6. Capability-safe: fallback happens only inside an explicit fallback group and only when the candidate supports every requested feature; an incompatible model is never selected silently.
7. Accounted: one gateway request is not one provider attempt; request accounting and attempt accounting are separate.
8. Observed: every attempt is recorded with its outcome, provider, credential, model, and duration.

---

## 2. Request lifecycle

```
1. Authenticate RelayNest key (401 on failure; no provider calls, no rate-limit count)
2. Acquire the atomic per-key rate-limit slot exactly once
   (429 if already at limit; a rejected request does not increment the window)
3. Enforce body-size guard and validate body/schema/size (400/413; the request still
   counts as one accepted gateway request because the limiter already ran)
4. Resolve the gateway-facing model id to an explicit fallback group:
     explicit group public_id → enabled members of that group on enabled providers
     "auto"                   → enabled members across enabled groups (if auto_routing_enabled = 1, else 400 auto_routing_disabled)
     unknown/disabled group   → 404 model_not_found
     enabled group w/ 0 enabled models on enabled providers → 503 no_provider_available
5. Apply capability checks and eligibility filters in error-precedence order (see §3)
6. If enabled members exist but none is compatible with the requested features
   → 400 no_compatible_candidate (or 400 streaming_not_supported) (no provider call)
   If compatible members exist but none passes free-only / transient health
   → 503 no_provider_available (no provider call)
7. Sort compatible candidates by active strategy (§4); for "auto", deduplicate by
   (provider_id, upstream_model_id, credential_id)
8. attempts = 0
9. while candidates remain and attempts < max_total_attempts
   and remaining request budget >= min_attempt_budget_ms:
     a. pick next eligible candidate (respecting per-provider attempt cap;
        if attempts >= 1, require providers.fallback_enabled = 1)
     b. decrypt credential, execute adapter call with effective timeout
        = min(provider.timeout_ms, remaining overall budget)
     c. record attempt (usage event + daily aggregate)
     d. on success → update health, exit to step 11
     e. on retryable failure → update cooldown/circuit, continue
     f. on non-retryable failure → exit to step 11 with the normalized error
10. All attempts exhausted or overall deadline/minimum budget reached → normalized error
    (see §5.4 and §9.1)
11. Write exactly one gateway_requests row for the accepted request (best-effort),
    on every exit path after the limiter.

Every exit after step 2 — success, validation error, no-compatible/no-provider error,
non-retryable provider error, exhaustion, or streaming completion — must pass through
step 11. The row is written best-effort; a Worker crash can lose it, but no normal
return path may skip it.
```

Streaming requests stop after step 9d's first byte: no further candidates are attempted once a stream has started. The provider-attempt timer is replaced by idle/max-stream timers after the first byte; see §9.

---

## 3. Eligibility filters (in order)

A candidate (model row + provider + credential) must pass all:

| # | Filter | Source |
|---|---|---|
| 1 | Provider enabled | `providers.enabled = 1` |
| 2 | Model enabled | `models.enabled = 1` |
| 3 | Group enabled and requested | `fallback_groups.enabled = 1`; explicit `public_id` or `auto` |
| 4 | Model is a member of the requested group | `models.group_id = fallback_groups.id` |
| 5 | Account enabled & circuit closed (and not held by another Worker's active half-open probe lease) | `accounts.enabled = 1`, `accounts.health_status != 'invalid'`, `(circuit_open_until IS NULL OR circuit_open_until <= now)`, no unexpired foreign `half_open_probe_token` |
| 6 | Model-account eligibility | `models.eligibility_mode = 'all_provider_accounts'` OR `(model_id, account_id)` exists in `model_account_eligibility` |
| 7 | Credential enabled | `credentials.enabled = 1` |
| 8 | Credential not cooling down | `cooldown_until IS NULL OR cooldown_until <= now` |
| 9 | Credential health not invalid | `health_status != 'invalid'` |
| 10 | Provider circuit not open | `circuit_open_until IS NULL OR circuit_open_until <= now` |
| 11 | Free-only policy | if `free_only = 1`: `cost_class = 'free'` only (paid **and unknown** excluded) |
| 12 | Group capability floor | model capabilities satisfy `fallback_groups.required_capabilities_json` |
| 13 | Requested feature compatibility | effective capabilities (adapter ∩ model) cover text chat, every requested parameter, roles, and streaming if requested |
| 14 | Output limit compatibility | if `max_tokens` (or normalized `max_completion_tokens`) is requested, `max_output_tokens` must be known and ≥ requested; unknown limit is ineligible |
| 15 | Fallback eligibility (attempts ≥ 2) | `providers.fallback_enabled = 1` required when selecting a secondary fallback attempt (`attempts >= 1`); `fallback_enabled = 0` providers may serve attempt 1 (e.g. a pinned one-member group) only |

Unknown/disabled values fail closed. Missing health data does not block a candidate (it is `unknown`, not `invalid`). Missing capability data **does** block the candidate: an unknown capability is treated as `false`.

**Error precedence.** To keep the failure reason honest, evaluate in this order:

0. **Group resolution.** Unknown/disabled group → `404 model_not_found` (`auto` with `auto_routing_enabled = 0` → `400 auto_routing_disabled`). An enabled group that has zero enabled models on enabled providers → `503 no_provider_available`.
1. **Capability/policy compatibility** over all enabled members of the requested group (ignoring `free_only` and transient cooldown/circuit). If no member — free or paid — supports the request, return `400 no_compatible_candidate` (or `400 streaming_not_supported` for `stream=true`).
2. **Free-only policy.** If compatible members exist but none is `free`, return `503 no_provider_available` with `reason: "free_only"`. This is a policy block, not a capability failure.
3. **Transient health.** If free compatible members exist but all are cooling down, circuit-open, or have no enabled valid credential, return `503 no_provider_available` with `retry_after_seconds` when known.

A capability problem must never be reported as a temporary outage, and a free-only block must never be reported as `no_compatible_candidate`.

### 3.1 Two-layer capability check

Capability compatibility is the intersection of:

1. **Adapter capabilities** — what RelayNest's translation code implements and has tested (e.g. Gemini mapping does not implement presence/frequency penalties).
2. **Model capabilities** — what the owner declared/verified for that provider + upstream model in `models.capabilities_json`.

A feature is available only if **both** layers say `true`. A provider accepting an arbitrary parameter is not evidence that the model supports it. This is why the `models` manifest and `fallback_groups.required_capabilities_json` are explicit owner configuration, not inferred from model names.

If a request asks for `stream = true`, the candidate must have `streaming: true` in both layers. If no candidate in the group qualifies, return `400 streaming_not_supported` (or `400 no_compatible_candidate` when the missing feature is a parameter). Never replace a streaming request with a non-streaming candidate, and never drop a requested parameter.

---

## 4. Selection strategies

All strategies end with a deterministic tie-break: `provider.priority ASC, then candidate id ASC`.

### 4.1 `priority` (default)

1. Sort providers by `priority` (lower = higher priority), then id.
2. Within a provider, sort credentials by `last_used_at ASC` (never-used first), then id.
3. Pick the first eligible candidate.

### 4.2 `least_recently_used`

Sort all candidates by `credential.last_used_at ASC` (nulls first), then provider priority, then id.

### 4.3 `least_observed_usage`

Sum today's attempts from `usage_daily` per credential; pick the smallest, then provider priority, then id. Missing rows count as 0.

### 4.4 `round_robin`

- A `rotation_state` row per scope (`rr:<group_public_id>` or `rr:auto`) is incremented once per gateway request (only when this strategy is active).
- Candidate ordering uses **Account-first 3-tier fairness**: 1 primary slot per unique `account.id` is rotated/sorted ahead of intra-account secondary credentials/models so multi-credential Accounts never starve single-credential Accounts.
- `per_provider_attempts` obeys `routing_policies.max_per_provider_attempts` (1–5), allowing healthy sibling Accounts on the same provider to fail over cleanly without evading quota rules.
- This is a distribution policy, not a quota multiplier. It is never used to evade provider limits.

### 4.5 Manual selection and group reuse

- Requesting an explicit fallback-group `public_id` selects only that group's compatible members. It is not a promise that a specific provider will answer.
- Create a dedicated one-member group when the owner wants to pin a specific provider/model combination. Because `models` enforces uniqueness per `(group_id, provider_id, upstream_model_id)`, the same `(provider_id, upstream_model_id)` may belong to both a shared multi-provider group and a separate one-member pinned group.
- Groups remain strictly independent and never fall back into each other.
- `auto` requires `routing_policies.auto_routing_enabled = 1`; when disabled, `auto` returns `400 auto_routing_disabled` with a link to `/v1/models`. When the same `(provider_id, upstream_model_id)` appears in multiple enabled groups, `auto` deduplicates compatible candidates by `(provider_id, upstream_model_id, credential_id)` so the same upstream model+credential is never retried twice.

---

## 5. Fallback rules

### 5.1 Retryable (fallback allowed)

| Condition | Provider / Worker signal | Side effects |
|---|---|---|
| Rate limited | HTTP 429 | Credential cooldown (using provider reset data when documented), alert |
| Provider outage | 500, 502, 503, 504, 529 | Provider/consecutive failure counters, circuit evaluation |
| Timeout | fetch abort / DEADLINE_EXCEEDED | Attempt recorded as `provider_timeout` |
| Network failure | TypeError/connection reset | Attempt recorded as `network_error` |
| Provider auth failure | 401, 403 | Credential marked `invalid`, alert; try next credential/provider |
| Malformed empty 2xx | adapter parse failure | Treated as provider error; retryable (bounded) |

### 5.2 Non-retryable (no fallback)

| Condition | Result |
|---|---|
| RelayNest client auth/validation/rate limit | Client error (401/400/429); no provider call |
| Provider 400/402/404/413/422 | `502 provider_error`, `retryable: false` (translation/mapping/non-retryable billing problem) |
| Provider policy block (451 or explicit policy rejection) | `502 provider_error`, `retryable: false` |
| Streaming started (first byte sent) | Emit SSE error, close; no switch |
| Unknown non-retryable 4xx | `502 provider_error`, `retryable: false` |

Client retryability is separate from routing retryability: provider 401/403 is retryable **internally** but surfaces as `502 provider_auth_error` with `retryable: false` so the owner fixes credentials instead of clients hammering.

### 5.3 Attempt accounting

- Fallback is allowed **only among members of the same `fallback_group`**. There is no name-based, same-upstream-id, or cross-group fallback.
- Each attempt gets its own `usage_events` row with `attempt_no`.
- `usage_daily` counts attempts per provider/credential — this matches provider-side usage better than counting client requests.
- `gateway_requests` has **one row per accepted gateway request** (not per attempt); the dashboard shows gateway requests separately from attempts.
- A request that fails over from Groq to Cerebras produces 2 attempt rows but 1 gateway-request row; this is visible and expected.
- Rate limiting is acquired once per gateway request, before validation and before any attempt; fallbacks never consume additional rate-limit slots.
- A rate-limited rejection does not increment the window and does not create a `gateway_requests` or `usage_events` row; it appears only in Worker logs/analytics. Whether D1 counts the blocked limiter UPSERT as a row write is verified in Phase 2.

### 5.4 Exhaustion outcomes

| Situation | Response |
|---|---|
| No eligible candidates at all after policy/health filters | `503 no_provider_available`; include `retry_after_seconds` if the earliest cooldown/circuit end is known. If free-only excluded every otherwise compatible member, include a safe `reason: "free_only"` hint (the request is compatible; no free provider is eligible) |
| Candidates exist, but none supports the requested features | `400 no_compatible_candidate`; include safe `missing_features`, never a provider list |
| Candidates existed, last failure retryable and overall deadline elapsed (`remaining <= 0`) | `504 provider_timeout`; `retryable: true` |
| Candidates existed, last failure retryable and `0 < remaining < min_attempt_budget_ms` (or max attempts reached) | Last attempt's normalized error (`502 provider_error` or `504 provider_timeout`); `retryable: true` |
| All attempted credentials invalid | `502 provider_auth_error`; `retryable: false` |
| Mixed failures where the final one is non-retryable | Return that normalized error |

The error includes `request_id`; the app correlates it with `gateway_requests` and `usage_events`.

---

## 6. Cooldown after rate limits

Algorithm:

1. On a provider 429 (or documented rate-limit status):
   - Parse `Retry-After` (delta-seconds or HTTP-date) when present.
   - Else parse documented rate-limit reset headers for that provider/credential.
   - Clamp to `[5 s, 24 h]`.
   - If nothing is documented/available: use policy `cooldown_seconds` (default 60 s).
2. Set `credentials.cooldown_until = now + duration`; set `last_error_code = 'rate_limited'`; increment `provider_rate_limit_count` for daily usage (one row write, included in the D1 budget).
3. Do **not** assume quota reset windows the provider does not report.
4. The credential becomes eligible again automatically after the deadline; a connection test can verify earlier if the provider allows it.
5. Repeated 429s increase the cooldown with bounded exponential backoff (×2, max 1 h) to avoid hammering; the base value is preserved for provider-reported resets.
6. An alert is created (`provider_rate_limited`) with the credential label and reset time when known.

---

## 7. Circuit breaker (Account-scoped + Provider-level escalation)

State stored on both `accounts` and `providers`:

- `consecutive_failures`, `circuit_open_until`, `health_status`, plus `accounts.half_open_probe_token` and `accounts.half_open_probe_expires_at` for exclusive half-open probing.

Rules:

1. Retryable provider/account failures (`5xx`, timeout, network error) increment the **Account** failure counter within `circuit_window_seconds` (default 300 s) without tripping sibling Accounts on the same provider.
2. `429` rate limits and `401`/`403` authentication errors remain isolated to the failing Credential (or single Account when explicit), never escalating the Provider circuit.
3. If an Account reaches `consecutive_failures >= circuit_failure_threshold` → open that Account's circuit (`circuit_open_until = now + circuit_cooldown_seconds`, `health_status = 'cooldown'`).
4. **Provider-level circuit escalation:**
   - Single-account provider (`total_capable_accounts <= 1`): Provider circuit mirrors the Account circuit.
   - Multi-account provider (`total_capable_accounts >= 2`): Provider circuit opens ONLY when `intact_siblings === 0` (every circuit-capable Account on that provider is currently open/cooldown).
5. **Half-open concurrency & token fencing:** When `circuit_open_until <= now`, `tryAcquireHalfOpenProbe()` grants a single time-bounded probe lease (`half_open_probe_token`, `half_open_probe_expires_at`) atomically; concurrent Workers seeing an active foreign lease skip/defer that Account without wasting upstream requests. Success resets Account + Provider health only if `half_open_probe_token` matches (`WHERE health_status != 'cooldown' OR half_open_probe_token = ?`); crash recovery reclaims expired leases; `401`/`429` releases the probe lease immediately so sibling credentials on the Account remain reachable.

---

## 8. Free-only protection

- Policy `free_only = 1` by default and cannot be silently changed.
- Only `cost_class = 'free'` group members are eligible.
- `unknown` is excluded when free-only is on (fail closed).
- `paid` is never selected, even as a last resort.
- Changing `free_only` requires an explicit admin request, an audit event, and a confirmation in the app.
- `GET /v1/models` reflects the policy (groups with no `free` eligible member are not listed while `free_only` is on, and KV cache `models:public:v1` is invalidated when `free_only` or groups/models/providers change).
- Cost class is owner-configured metadata; RelayNest never guesses free/paid from model names.

---

## 9. Timeout semantics (provider vs. overall)

All numeric defaults and configurable ceilings in this section are **recommended Phase 1 values pending explicit owner approval (`D5`, `D15`)**, because `docs/00-master-spec.md` leaves numeric timeouts to design confirmation.

### 9.1 Non-streaming overall timeout and per-provider attempt timeout

- **Non-streaming overall request timeout (`routing_policies.request_timeout_ms`):** recommended default **`60 s`** (`60,000 ms`), configurable range **`5–120 s`**, provisional policy ceiling **`120 s`** (clamped by verified `platform.max_request_duration_ms` in Phase 2). The deadline starts when the Worker begins processing, so authentication, rate limiting, validation, and all provider attempts share the same budget.
- **Per-provider attempt timeout (`providers.timeout_ms`):** recommended default **`60 s`** (`60,000 ms`), configurable range **`1–120 s`**. Hard cap for **one provider attempt**.
- For each attempt:
  - `remaining_budget = deadline - now`
  - `effective_attempt_timeout = min(providers.timeout_ms, remaining_budget)`
- **Minimum attempt budget (`gateway.min_attempt_budget_ms`):** recommended default **`2 s`** (`2,000 ms`), range `1–10 s`. An attempt is started only if `remaining_budget >= min_attempt_budget_ms`. If not, no new provider call is made.
- The Worker aborts the provider fetch with a combined abort signal: the effective per-attempt timer, the overall deadline, and client disconnect all abort it. A provider attempt timeout with budget remaining is retryable/fallback-eligible; the overall deadline being reached (`remaining_budget <= 0`) is final (`504 provider_timeout`).
- A fallback or retry never extends the overall deadline. Retries are attempted only while the remaining budget allows a meaningful attempt.
- **Minimum-budget vs. deadline exhaustion error rule:**
  - If `remaining_budget <= 0`: return **`504 provider_timeout`** (`retryable: true`).
  - If `0 < remaining_budget < min_attempt_budget_ms` **after at least one attempt ran and failed**: return the **last attempt's normalized error** (e.g., `502 provider_error` after an upstream `429`/`503`, `502 provider_auth_error` if all attempted credentials were invalid, or `504 provider_timeout` if that attempt itself timed out).
  - If `0 < remaining_budget < min_attempt_budget_ms` **before attempt 1 could start** (e.g. due to local CPU/D1 latency): return `504 provider_timeout`; if no candidate was ever eligible for policy/health reasons, return `503 no_provider_available`.

### 9.2 Streaming timeouts

- `routing_policies.request_timeout_ms` (`60 s` default, `5–120 s` range) applies to receiving the response **headers/first byte**. Before the first byte, a timeout is a normal pre-stream failure and fallback is allowed.
- After the first byte:
  - **both** the pre-stream `request_timeout_ms` deadline and the per-attempt provider timer are cleared/replaced;
  - **Streaming idle timeout (`gateway.stream_idle_timeout_ms`):** recommended default **`30 s`** (`30,000 ms`), configurable range **`5–120 s`**, aborts a stalled stream;
  - **Streaming maximum duration (`gateway.stream_max_duration_ms`):** recommended default **`10 min`** (`600,000 ms`), configurable range **`1–10 min`**, provisional policy ceiling **`10 min`** (clamped by verified `platform.max_stream_duration_ms` in Phase 2);
  - no fallback is attempted, because the client has already received partial data.
- Client disconnect aborts the upstream fetch and stops usage recording for the remaining stream.
- Mid-stream idle/timeout/error produces an SSE error event, then closes the stream. It is never silently converted into a different model.

### 9.3 Cloudflare platform execution limits

- Workers CPU time is consumed by parsing, validation, crypto, routing, and stream rewriting, but **not** by waiting on provider I/O. Wall-clock/execution duration and CPU limits are distinct constraints.
- RelayNest does **not** assume or claim specific current Cloudflare limits in this design. Both the `120 s` overall/attempt policy ceiling and the `10 min` streaming maximum duration ceiling are **provisional RelayNest policy caps**, pending verification of current Cloudflare Free-plan limits in Phase 2.
- Verified `platform.max_request_duration_ms` and `platform.max_stream_duration_ms` settings (marked `verified: false` initially) are populated in Phase 2 from official Cloudflare documentation. Configuration validation refuses policy values above verified platform maximums (`min(policy_cap, verified_platform_cap)`).
- If verified platform caps are lower than the recommended defaults (`60 s` / `10 min`), defaults are reduced accordingly in Phase 2, and unsupported streaming durations are reduced or disabled rather than auto-upgrading to a paid plan. RelayNest never relies on background work continuing after the response.
- Workers subrequest limits are respected: one provider fetch per attempt, max 3 attempts by default (schema max 5). No fan-out, no hedging, no post-response provider calls.

---

## 10. Streaming interaction

- If `stream = true`, every selected candidate must have `streaming: true` in both the model manifest and adapter capabilities. If none does → `400 streaming_not_supported` before any provider call.
- Candidate selection happens once; after the first bytes are sent, no fallback.
- A pre-stream provider error is handled exactly like non-streaming fallback, within the remaining timeout budget.
- Mid-stream errors are sent as an SSE error event, then the stream closes. Usage is recorded for what was actually received (provider-reported if the stream included usage, otherwise estimated/unavailable).
- For `auto` + streaming, the first compatible candidate is used; there is no mid-stream model switch.

---

## 11. Idempotency and duplicate side effects

- Chat completions are treated as non-idempotent inference calls.
- A retry may cause a second provider request if the first request was processed but the response was lost; this is inherent and documented.
- Bounded retries limit the risk; streaming never retries after bytes.
- Usage accounting records each attempt, so duplicate provider usage is visible rather than hidden.
- No client-provided idempotency key replay logic in v1.

---

## 12. Defaults (editable in the app)

| Setting | Default | Range |
|---|---|---|
| Selection strategy | `priority` | enum |
| Free-only | ON | bool |
| Max total attempts | 3 | 1–5 |
| Max attempts per provider | 1 | 1–2 |
| Non-streaming overall request timeout | 60 s *(recommended, pending approval)* | 5–120 s (provisional ceiling 120 s; clamped by verified platform cap) |
| Per-provider attempt timeout | 60 s *(recommended, pending approval)* | 1–120 s; runtime effective = `min(provider.timeout_ms, remaining_overall_budget)` |
| Minimum attempt budget | 2 s | 1–10 s |
| Streaming idle timeout | 30 s *(recommended, pending approval)* | 5–120 s |
| Streaming maximum duration | 10 min *(recommended, pending approval)* | 1–10 min (provisional ceiling 10 min; clamped by verified platform cap) |
| Cooldown after 429 | 60 s | 5 s–24 h |
| Circuit failure threshold | 5 | 1–50 |
| Circuit window | 300 s | 60 s–1 h |
| Circuit open duration | 300 s | 30 s–1 h |
| Auto routing | ON | bool |
| Gateway rate limit | 60/min | 1–1000 (optional daily cap off) |
| Rate-limit cleanup grace | 600 s | 60–3600 s after window end |
| Admin post-auth limit | 120/min | 10–2000 (atomic D1 `admin:global`) |
| Admin pre-auth per-IP limit | 300/min per isolate | 30–5000 (in-memory, 0 D1 writes; `30/min` missing-IP prod fallback) |
| Hosting metrics retention | 30 d | 7–365 d (retains latest per metric) |

---

## 13. Worked scenarios

### Scenario A — simple success

`llama-3.3-70b-chat` group → member on Groq, credential healthy → 200; one `gateway_requests` row, one `usage_events` attempt, daily aggregate +1 success.

### Scenario B — Groq 429, Cerebras in the same fallback group

Attempt 1: Groq member → 429 with `Retry-After: 30` → credential cooldown 30 s, attempt recorded. Attempt 2: Cerebras member of the **same group**, capability-compatible → 200. Client receives success; `X-RelayNest-Provider: cerebras`; 2 attempt rows, 1 gateway-request row.

### Scenario C — all providers cooling down

No eligible candidates → `503 no_provider_available` with `retry_after_seconds` = earliest cooldown end. No provider calls are made.

### Scenario D — free-only vs paid

Only a `paid` member matches → candidate list empty under free-only → `503 no_provider_available` (with a hint in the app's diagnostics), **not** a paid call.

### Scenario E — provider returns 400

Provider rejects the translated request with 400 → no fallback → `502 provider_error`, `retryable: false`; the owner sees a redacted diagnostic code and can fix the model mapping.

### Scenario F — no compatible candidate

The group has two free members, but both are Gemini-backed and the request asks for `seed` (not supported by the Gemini adapter). No candidate is compatible → `400 no_compatible_candidate` with `missing_features: ["seed"]`, before any provider call. There is no silent drop of `seed` and no switch to a different group.

### Scenario G — rate-limited before provider execution

Key limit is 60/min. The 61st authenticated request in the same 60 s window gets `429 rate_limited`; it does not increment the window, does not write `gateway_requests`, and makes no provider call. The first 60 requests each acquire exactly one slot regardless of how many fallback attempts they use.

### Scenario H — timeout budget

Overall deadline 60 s, first provider timeout 45 s. Attempt 1 times out at 45 s; 15 s remain. A second provider with `timeout_ms = 60 s` gets an effective timeout of 15 s. If Attempt 1 timed out at 58.5 s (leaving only 1.5 s < 2 s minimum budget), no second attempt is started and Attempt 1's `504 provider_timeout` is returned (or if Attempt 1 returned `429` at 58.5 s while `remaining > 0`, `502 provider_error` is returned).

---

## 14. Explicit non-goals

- No quota-evasion rotation across accounts.
- No automatic provider-wide credential harvesting.
- No multi-provider simultaneous racing (hedged requests) in v1; failures are handled sequentially to control cost and free-tier usage.
- No fallback outside the explicit group, and no silent downgrade to a model that would drop parameters, truncate output, or disable streaming.
