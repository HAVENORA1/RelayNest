# RelayNest — Risks, Limitations, and Owner Decisions

- **Document:** Phase 1 design deliverable
- **Status:** Draft for owner review
- **Date:** 2026-12-09

---

## 1. Implementation risks and mitigations

| # | Risk | Impact | Mitigation | Phase |
|---|---|---|---|---|
| R1 | Workers Free CPU time (historically 10 ms/invocation, unverified) may be tight for crypto + validation + streaming rewriting | Requests fail/timeout on free plan | Minimal deps, small payloads, no per-request heavy logging, measure p50/p95 CPU in Phase 2; reduce/disable streaming or document paid-plan need; never auto-upgrade | 2 |
| R2 | D1 Free daily row-write limit (illustrative ~100k/day, unverified) caps gateway volume; default 3-attempt ceiling is ~15–17 writes (~19–21 steady-state, ~5k–16k realistic req/day) and schema-max 5-attempt ceiling is ~23–26 writes (~29–32 steady-state, ~3.0k–4.1k req/day) | Capacity ceiling | Full `N = 0..5` budget in `docs/02-database.md` §7; throttled `last_used_at`/quota writes; retention; zero-D1-write pre-auth admin; dashboard warning; paid plan is owner's explicit choice | 2 |
| R3 | KV Free write limits (~1k/day historically) | Cache invalidation storms could fail | KV used only for model cache; never counters; invalidate on config/policy writes only; D1 fallback | 2 |
| R4 | Worker subrequest limits | Fallback chains or health checks could hit limits | Default 3 attempts (schema max 5), 1 fetch/attempt; monitoring isolated; no fan-out | 2 |
| R5 | Cloudflare Analytics API availability/plan/permissions vary | Hosting metrics missing | Treat as optional; show UNAVAILABLE + dashboard link; never estimate | 2 |
| R6 | Provider APIs/model IDs/limits change frequently | Broken mappings | Owner-configurable models; connection tests; adapter contract tests; no hard-coded quotas; verify docs at implementation | 2–3 |
| R7 | Streaming translation (Gemini) and chunk rewriting are complex | Corrupt streams | Non-streaming first; streaming gated per adapter/model only after tests; clear `streaming_not_supported` otherwise | 2 |
| R8 | Multiple credentials can violate provider terms if used to evade limits | Account bans | UI copy and docs: only permitted credentials; no quota pooling; cooldown respects provider limits; no cross-account evasion features | 2–3 |
| R9 | Building Flutter/Android in Termux is heavy; environment lacks Flutter/Android SDK | APK cannot be built locally | GitHub Actions builds the APK (Phase 3); local work limited to code/tests; owner creates dedicated GitHub account/repo | 3 |
| R10 | Release signing and sideload distribution | APK install/update issues | Generate keystore in Phase 3, store base64 in GitHub encrypted secrets, document backup of keystore; debug-signed fallback only for testing | 3 |
| R11 | Secret/key rotation complexity | Lockout or leaked keys | Documented runbooks; versioned credential encryption; revoke/rotate in app; admin token regenerable | 2–3 |
| R12 | D1 transaction/foreign-key behavior differences from SQLite | Partial writes | Use D1 batch for atomic multi-statement ops; explicit child cleanup; migration tests | 2 |
| R13 | Clock/timezone drift in reset calculations | Wrong cooldown/reset labels | All times UTC ms; reset only from provider data; clamp cooldowns; display timestamps | 2 |
| R14 | Provider free tiers can change or disappear | Unexpected failures | Configurable models/cost class; alerts; no promises about free availability in UI | ongoing |
| R15 | Single admin token model (no sessions/2FA) | Token theft = full control | 256-bit token, Keystore storage, revocable via secret rotation, rate limits, HTTPS only | 2–3 |
| R16 | Android app expects backend reachability; offline UX | Confusing errors | Stale-cache labels, clear connection errors, no destructive actions offline | 3 |
| R17 | Large usage tables slow dashboards | Slow app | Indexed queries, daily aggregates, pagination, retention | 2 |
| R18 | Worker body/response size limits for very large contexts | 413/truncation | Body limit 2 MiB, clear errors, document limits | 2 |
| R19 | Fallback group misconfiguration (owner declares models interchangeable when they are not) | Wrong model answers or missing features | Explicit group membership + required capability floor + per-request adapter∩model checks; no name-based fallback; admin validation and tests | 2 |
| R20 | Fixed-window limiter allows up to ~2× burst across a boundary | Short burst above intended rate | Documented limitation; atomic per-window limit; optional edge rate limiting; sliding log rejected for D1 write cost | 2 |
| R21 | Local metrics are incomplete (crash, D1 write failure, pre-ledger rejection) | Misleading dashboard if treated as account usage | Persistent vs in-memory distinction; coverage/source/observed_at fields; UNAVAILABLE/STALE instead of zero; never official Cloudflare usage | 2–3 |
| R22 | Cloudflare platform wall-clock/CPU/stream limits may be lower than recommended timeouts (`60 s` default / `120 s` ceiling overall; `60 s` / `1–120 s` per-attempt; `30 s` idle; `10 min` stream max) | Request cut off or streaming disabled | Verify current platform limits in Phase 2 (`platform.max_request_duration_ms`, `platform.max_stream_duration_ms`); lower defaults or disable unsupported streaming on Free; no paid auto-upgrade | 2 |
| R23 | Distributed pre-auth `/admin/v1/*` flood when Edge WAF is unavailable or unconfigured | Worker invocation exhaustion; per-isolate memory limiter is **not** global DDoS protection | Pre-auth uses 0 D1 writes (bounded LRU memory map + 256-bit `rna_` SHA-256 verify in memory); optional Edge WAF in Phase 3 & Workers `ratelimit` binding in Phase 2 are unverified checks (never claimed available on Free without evidence) | 2–3 |

---

## 2. Known limitations (v1, by design)

1. Text-only chat completions; no tools/function calling, vision, audio, embeddings, or Responses API.
2. No chat interface in the Android app (management only, per spec).
3. Single owner; no multi-user accounts, roles, or tenant isolation.
4. Streaming only for providers/models where it is implemented and tested; otherwise disabled with a clear error.
5. Cloudflare hosting metrics depend on optional API access; otherwise dashboard-only.
6. Provider quotas are shown only when the provider reports them; many free tiers do not.
7. Free-plan capacity is bounded by Cloudflare limits; no automatic paid fallback.
8. No automatic model discovery/validation beyond optional remote model listing; the owner configures mappings.
9. No request/response content logging (privacy) — debugging relies on ids, timings, and safe error codes.
10. Generic HTTP adapter is experimental and limited to JSON, non-streaming, POST.
11. No background polling/service in the app; monitoring freshness depends on app refresh or hourly cron.
12. APK is sideloaded, not Play Store distributed.
13. The per-key limiter uses fixed 60 s windows; a client can burst up to almost 2× the configured rate across a window boundary.
14. Rate-limited rejections are not stored in D1 (to avoid write amplification); they are visible only in Worker logs/analytics, not the app's request ledger.
15. Local request/attempt metrics are RelayNest-observed and may be incomplete after a crash or D1 write failure; they are never official Cloudflare account usage.
16. Fallback requires the owner to define an explicit group and keep member capabilities accurate; RelayNest cannot prove two provider models are behaviorally identical.
17. Unified timeout values are **recommended Phase 1 defaults/ceilings pending explicit owner approval (`D5`, `D15`)** because `docs/00-master-spec.md` does not specify numeric timeouts: `60 s` default (range `5–120 s`, provisional policy ceiling `120 s`) for non-streaming overall timeout; `60 s` default (range `1–120 s`) for per-provider attempt timeout; `30 s` default (range `5–120 s`) for streaming idle timeout; and `10 min` default and provisional policy ceiling (range `1–10 min`) for streaming maximum duration. Cloudflare platform execution caps (`platform.max_request_duration_ms`, `platform.max_stream_duration_ms`, CPU/subrequests) remain **unverified until Phase 2** and override any higher policy cap.
18. Pre-auth `/admin/v1/*` performs zero D1 writes, preventing D1 write exhaustion from unauthenticated floods. However, a per-isolate in-memory IP limiter is **NOT global DDoS protection**, resets on cold start/eviction, and **does NOT prevent distributed Worker invocation exhaustion** across PoPs/isolates.
19. Atomic D1 UPSERT behavior, `RETURNING` support, and whether D1 bills blocked UPSERTs or retention deletes as rows written must be verified in Phase 2 before enforcement or capacity claims are made.
20. Raising `max_total_attempts` from the default `3` to the schema maximum `5` increases worst-case D1 writes per request to ~23–26 (~29–32 steady-state), reducing Free-plan daily request capacity proportionally.
21. Cloudflare Edge WAF free-tier rule availability/quotas and Workers `ratelimit` binding compatibility with the Free plan are **unverified Phase 2/3 checks**; neither is assumed or claimed available on the Free plan without evidence.
22. Retaining `usage_daily` indefinitely (`D4`) causes monotonic long-term D1 storage growth (1 row per active `(UTC date, provider_id, credential_id)` per day); over multiple years or frequent credential churn it must be monitored against D1 Free storage limits.

---

## 3. Decisions requiring owner approval

Recommended defaults are marked below, and **every decision (`D1`–`D16`) remains pending explicit owner approval**. Phase 2 starts only after the owner approves (or changes) these. `D13`–`D16` reflect the Phase 1 review and documentation-consistency corrections. Because `docs/00-master-spec.md` does not specify numeric timeout values, the timeout defaults and policy ceilings in `D5` and `D15` explicitly await owner confirmation.

| # | Decision | Recommended | Alternative | Why |
|---|---|---|---|---|
| D1 | Owner admin authentication | High-entropy bearer token `rna_...`; SHA-256 hash stored in Worker secret; app stores token in Android Keystore | Passphrase + PBKDF2 per request | Avoids CPU-heavy KDF on every request; 256-bit token is brute-force infeasible; rotation is explicit |
| D2 | Model naming, fallback groups, and uniqueness *(pending approval)* | Explicit fallback groups (`public_id`); `models` unique per `(group_id, provider_id, upstream_model_id)` so the same provider+model can sit in both a shared group and a one-member pinned group; `auto` deduplicates by `(provider_id, upstream_model_id, credential_id)` | Keep global `UNIQUE(provider_id, upstream_model_id)` and disallow reusing a model in a pinned group | Resolves the schema-vs-pinning conflict cleanly without extra DB columns while keeping fallback strictly intra-group |
| D3 | Streaming | Implement non-streaming first; enable streaming per adapter only after tests; Gemini translation gated | All streaming from day one | Correctness over completeness; avoids corrupt streams |
| D4 | Retention *(daily aggregate growth noted; pending approval)* | `usage_events` 90d, `gateway_requests` 90d, `hosting_metrics` 30d (keep latest per metric), audit 180d, alerts 90d, `rate_limit_windows` via `expires_at` (`600 s` grace, preserves active `gw_daily:`), `usage_daily` kept indefinitely (`forever`) | Add retention cap (e.g. 365–730d) or yearly rollup for `usage_daily` | Bounds raw event tables while preserving long-term trend history; **note:** indefinite `usage_daily` causes monotonic long-term D1 storage growth (monitored against D1 Free limits; default left unchanged pending owner approval) |
| D5 | Operational & timeout defaults *(pending approval)* | free-only ON, priority routing, 3 attempts (schema max 5), non-streaming overall timeout **60 s** default (`5–120 s` range, `120 s` provisional ceiling), per-provider attempt timeout **60 s** default (`1–120 s` range), streaming idle timeout **30 s** default (`5–120 s` range), streaming max duration **10 min** default & provisional ceiling (`1–10 min` range), 60 req/min gateway, 120/min admin D1 + 300/min per-isolate IP (`30/min` missing-IP prod), 2 MiB body | Different defaults/ceilings (e.g. 30 s overall or 5 min stream default) | Safe, predictable defaults; `00-master-spec.md` fixes no numbers, so defaults and upper bounds require owner confirmation and Phase 2 Cloudflare platform verification |
| D6 | Hosting and local metrics | Optional Cloudflare Analytics; local D1-observed metrics are labelled with coverage and timestamp; in-memory counters are TEMPORARY only; missing/stale data shows UNAVAILABLE/STALE; plan limits editable and unverified | Treat local counters as complete/account-wide | Spec forbids fabricated quotas; local observation is not official account usage |
| D7 | v1 API surface | OpenAI-compatible text chat + models + health; reject unsupported parameters and conflicting `max_tokens`/`max_completion_tokens` explicitly | Broad OpenAI surface | Prevents fake compatibility; robust v1 |
| D8 | Deployment target | `*.workers.dev` subdomain now; custom domain later | Custom domain immediately | No DNS dependency for v1 |
| D9 | GitHub | Start locally now (done); dedicated GitHub account + private repo + Actions in Phase 3 per owner's instruction | Use another account | Owner requested separation; **HAVENORA1 must not be assumed to belong to the owner** |
| D10 | APK signing | Generate a release keystore in Phase 3; store base64 in GitHub encrypted secrets; document offline backup | Debug signing | Proper upgrade path; debug only for local tests |
| D11 | Admin token storage on device | `flutter_secure_storage` + `allowBackup=false` | Plain preferences | Token is a full-control credential |
| D12 | Gateway & post-auth D1 rate limiting | Atomic D1 fixed-window UPSERT with `expires_at` (`gw:<client_id>`, optional `gw_daily:<client_id>`, post-auth `admin:global`); one slot per authenticated gateway request; fail closed (`503`) if D1 unavailable | `COUNT(*)` over usage events or KV counters | Correct under concurrency, retries, validation failures, and fallback attempts; preserves active `gw_daily:` windows across 600 s minute cleanup |
| D13 | Request vs attempt accounting | One `gateway_requests` row per accepted request (including validation failures) + one `usage_events` row per provider attempt; rate-limited rejections are logged but not written to D1 | Count usage rows as client requests | Eliminates double-counting from fallback and gives honest client/provider views |
| D14 | D1 write budget | Plan on both default `N = 3` (~15–17 writes, ~19–21 steady-state) and schema-max `N = 5` (~23–26 writes, ~29–32 steady-state), separate assumptions vs estimates vs unverified platform limits, reserve 5% for post-auth admin/cron, keep all paid upgrades disabled | Assume only a few writes/request | Prevents optimistic Free-tier capacity claims; D1 row writes bind before Worker requests |
| D15 | Timeout semantics & platform limits *(pending approval)* | Non-streaming overall `request_timeout_ms` (`60 s` default, `120 s` provisional ceiling) shared across whole request; per-provider `providers.timeout_ms` (`60 s` default, `1–120 s`); effective = `min(provider, remaining)`; `remaining <= 0` → `504`, while `0 < remaining < min_attempt_budget_ms` (`2 s`) after an upstream error returns last attempt's normalized error; streaming clears both pre-stream timers after first byte and enforces `30 s` idle / `10 min` max duration; Cloudflare platform caps (`platform.max_request_duration_ms`, `platform.max_stream_duration_ms`) unverified until Phase 2 | Independent per-attempt timers or lower default caps | Prevents stacked attempts from exceeding deadlines without hiding upstream `429`/`503` errors, and clamps all ceilings to verified Cloudflare Free limits |
| D16 | Pre-auth `/admin/v1/*` rate limiting *(pending approval)* | **Option A (Recommended):** Optional Cloudflare Edge WAF rule (Phase 3, unverified on Free) + always-on bounded per-isolate in-memory IP limiter (`300/min`, `30/min` missing-IP prod fallback, 0 D1 writes) + in-memory SHA-256 `rna_` verify; fails open at edge if Edge WAF unavailable. **Explicit caveat:** per-isolate memory limiter is **NOT** global DDoS protection and does **NOT** prevent distributed Worker invocation exhaustion | **Option B:** Fail closed without Edge WAF (risks owner lockout in dev/Free) / **Option C:** Adopt Workers `ratelimit` binding only if verified Free-compatible in Phase 2 | Prevents pre-auth D1 write-exhaustion DoS without locking the owner out when Edge WAF is unconfigured/unavailable, while keeping Edge WAF & `ratelimit` binding unverified until Phase 2/3 |

Owner can approve all with a single “approved”, or list changes.

---

## 4. Assumptions

1. Owner has (or will create) a Cloudflare account on the Free plan.
2. Owner will create a dedicated GitHub account and private repository in Phase 3.
3. Owner supplies free-tier provider keys and accepts their Terms of Service.
4. Android phone supports the APK's minimum SDK (to be chosen in Phase 3; target Android 8+ / API 26+).
5. External clients support a custom OpenAI-compatible base URL.
6. The Worker's public URL is stable (`*.workers.dev`).
7. Cloudflare limits referenced in docs are re-verified from official documentation during Phase 2 and are stored as editable settings, never hard-coded facts.

---

## 5. Spec §21 first-response mapping

| Spec item | Where satisfied |
|---|---|
| A. Understanding in own words | `README.md`, `docs/01-architecture.md` |
| B. Architecture diagram | `docs/01-architecture.md` §2 |
| C. Request flow | `docs/01-architecture.md` §5 |
| D. D1 schema + migrations | `docs/02-database.md` |
| E. Adapter interface | `docs/04-adapters.md` |
| F. Security/secret design | `docs/05-security.md` |
| G. Hosting/metrics plan | `docs/07-monitoring.md` |
| H. Risks | this document §1 |
| I. Phased plan | `docs/10-roadmap.md` |
| J. Owner decisions | this document §3 |

---

## 6. Phase-gate rule

- **Phase 1 ends here.** No backend implementation code has been written.
- Phase 2 starts only after explicit owner approval of this design set.
- Any design change during Phase 2 is recorded in `PROGRESS.md` with date and reason before implementation.
