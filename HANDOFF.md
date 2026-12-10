# RelayNest — Handoff

- **Date:** 2026-12-09
- **Handoff from:** original design/review environment
- **Handoff to:** next developer/agent in Google Antigravity
- **Project root:** `/data/user/0/ai.antigem/files/home/projects/relaynest` (source environment)
- **Migration package:** `RelayNest_Antigravity_Migration.zip` (project root; import with `MIGRATION_GUIDE.md`)
- **Current phase:** Phase 1 — Architecture and technical design
- **Gate:** **Phase 1 is NOT approved.** Do not write implementation code, migrations, tests, or deployment files yet.
- **Implementation state:** documentation only. `backend/` and `mobile/` do not exist.

---

## 1. Read in this order

1. **`PROGRESS.md`** — authoritative status, owner requirements, correction report, decisions, remaining limitations.
2. **`PROJECT_CONTEXT.md`** — full context, architecture, invariants, capacity/monitoring reality, glossary.
3. **`docs/00-master-spec.md`** — the owner's original specification, verbatim and immutable.
4. **`docs/09-risks-decisions.md`** — risks, limitations, decisions D1–D16 awaiting approval, phase-gate rule.
5. **`MIGRATION_GUIDE.md`** — package import, verification, and first-run checklist.
6. The design doc relevant to your next task (e.g. `docs/02-database.md` before schema work).

Do not start with code. There is no code to run.

---

## 2. One-paragraph summary

RelayNest is a Cloudflare Workers/D1 AI API gateway that exposes one OpenAI-compatible base URL and RelayNest-issued `rn_...` keys, routing across free-tier OpenRouter, Groq, Gemini, and Cerebras behind explicit capability-checked fallback groups. A Flutter Android app manages configuration and monitoring only — it has no chat UI. Phase 1 produced the architecture, schema, API contract, security model, routing/fallback rules, monitoring truth model, test matrix, and risk/decision register. An independent review accepted the architecture and mandatory key system, then found four correctness issues and a timeout ambiguity. All five were corrected in the Markdown docs without writing code. The owner has not yet approved Phase 1.

---

## 3. What is complete

- 11 design documents: `docs/00-master-spec.md` through `docs/10-roadmap.md`.
- `README.md` — project overview and index.
- `PROGRESS.md` — phase status, confirmed requirements, correction report, decisions D1–D16, environment facts, handoff protocol, changelog.
- Review and consistency corrections applied (details in `PROGRESS.md` §4):
  1. **Rate limiting/accounting:** atomic D1 fixed-window limiter with `expires_at` (preserving `gw_daily:`); one slot per authenticated gateway request; zero-D1-write pre-auth admin IP limiting (`D16` Option A: optional Edge WAF unverified + bounded per-isolate memory map, **not** global DDoS protection, + post-auth `admin:global` in D1); `gateway_requests` separate from `usage_events`; tests designed.
  2. **D1 write budget:** recalculated across `N = 0..5` (default `N = 3`: ~15–17 writes, ~19–21 steady-state; schema-max `N = 5`: ~23–26 writes, ~29–32 steady-state); assumptions vs estimates vs unverified Cloudflare limits separated; `usage_daily` indefinite retention long-term D1 growth noted; paid upgrades disabled.
  3. **Fallback compatibility & KV invalidation:** explicit `fallback_groups` with unique `public_id`; `ux_models_group_provider_upstream` allowing shared + pinned group membership without cross-group fallback; adapter∩model capability checks before `free_only`; `auto` deduplication; KV `models:public:v1` invalidated across provider/model/group/routing/backup writes.
  4. **Monitoring accuracy & retention:** persistent `local_d1_observed` vs temporary `local_memory_observed`; `source`/`status`/`coverage`/`observed_at` preserved; `UNAVAILABLE`/`STALE` instead of zero; `hosting_metrics` 30d retention keeping latest snapshot; never official Cloudflare usage.
  5. **Timeouts & API contract:** unified timeout policy pending owner approval (`60 s` default / `120 s` provisional ceiling non-streaming overall; `60 s` default / `1–120 s` per-provider attempt; `30 s` default / `5–120 s` stream idle; `10 min` default & provisional ceiling stream max; Cloudflare platform caps unverified until Phase 2); `max_tokens`/`max_completion_tokens` conflict, `stream_options.include_usage`, min-budget exhaustion precedence, and missing `CF-Connecting-IP` clarified.
- Schema SQL block applied cleanly to local SQLite for syntax/schema validation: **16 tables**. This is not D1 verification.
- Master spec checksum verified:
  `cd563628a2f70467258a357a45fc02c19390159953bb8a6558793975471ef1ef`
  (matches the uploaded original; do not modify either copy).
- Phase 1 documentation review ZIP created earlier:
  `RelayNest_Phase1_Documentation_Review.zip` (73,171 bytes, 13 files, byte-identical copies; it predates the corrections and is not the migration package).
- Migration package prepared with handoff docs, manifest, and checksums (verify with `MIGRATION_GUIDE.md`).

---

## 4. Correction report (concise)

The independent review blocked approval on these points. The design now answers them as follows:

| Issue | Correction now in the docs |
|---|---|
| **1. Rate limiting counted attempts, not requests; pre-auth admin D1 DoS risk** | One atomic `rate_limit_windows` UPSERT with `expires_at` per accepted gateway request (`gw:<client_id>`, optional `gw_daily:` preserved across 600 s minute grace cleanup). Retries/fallbacks never re-acquire. Pre-auth `/admin/v1/*` uses 0 D1 writes (optional Edge WAF unverified + bounded per-isolate memory IP limiter, **not** global DDoS/invocation-exhaustion protection, + in-memory 256-bit `rna_` verify); post-auth `admin:global` uses D1. Fail closed (`503`) if D1 limiter unavailable. Tests cover concurrency, `gw_daily:`, missing `CF-Connecting-IP`, and 0-D1-write pre-auth (`docs/08-testing.md` §3.10). |
| **2. D1 write budget was too optimistic** | Recalculated across `N = 0..5`: default `N = 3` is ~15–17 writes (~19–21 steady-state); schema-max `N = 5` is ~23–26 writes (~29–32 steady-state). Capacity separates assumptions, estimates (~5k–16k/day realistic at `N = 3`; ~3.0k–4.1k/day at `N = 5`), and unverified Cloudflare limits (illustrative 100k, 5% reserve). `usage_daily` kept forever (`D4`) with long-term D1 storage growth noted; `hosting_metrics` 30d retention added. Paid upgrades remain disabled. |
| **3. Fallback pools based on same `public_id` / SQL `cost_class` filter** | Gateway ids are explicit `fallback_groups.public_id`; `ux_models_group_provider_upstream` allows shared + pinned groups independently without cross-group fallback; `auto` deduplicates `(provider_id, upstream_model_id, credential_id)`. Candidate SQL returns all enabled members so `adapter ∩ model` capability checks (`400`) run before `free_only` (`503`). KV `models:public:v1` invalidates on provider, model, group, routing (`free_only`), and backup writes. |
| **4. Local counters were presented as reliable/account-wide** | Persistent local metrics are `local_d1_observed` from committed D1 rows; they survive restarts but can be incomplete. In-memory counters are `local_memory_observed`, per-isolate, `TEMPORARY`, never aggregated. Missing/stale data is `UNAVAILABLE`/`STALE`, never `0`. `hosting_metrics` retained 30d (latest kept). Local metrics are never official Cloudflare usage and never trigger “0%” alerts. `source`, `status`, `coverage`, `observed_at` are preserved end to end. |
| **5. Timeout interaction and API edge cases were ambiguous** | Unified policy pending owner approval (`D5`, `D15`): `60 s` default (`5–120 s` range, `120 s` ceiling) non-streaming overall; `60 s` default (`1–120 s`) per-attempt; effective = `min(provider, remaining)`; `2 s` min budget; `remaining <= 0` → `504`, low-budget after upstream failure → last normalized error; streaming clears both pre-stream timers (`30 s` idle, `10 min` default/ceiling max stream); Cloudflare platform caps unverified until Phase 2. |

**Implemented?** No. These are design corrections only. All claims about enforcement, concurrency, D1 write counts, `RETURNING`, and platform limits remain **unverified until Phase 2 tests pass**.

---

## 5. What is NOT done (do not assume otherwise)

- No `backend/` source, `package.json`, `wrangler.toml`, migrations, tests, or CI.
- No `mobile/` Flutter app, Android project, screens, or APK.
- No Cloudflare account, Worker, D1 database, KV namespace, secrets, or deployment.
- No GitHub account, private repository, Actions workflow, keystore, or release.
- No provider credentials or live provider calls.
- No executed test suite. `docs/08-testing.md` is a design matrix, not evidence.
- No Phase 1 approval.

---

## 6. The only valid next actions

### If the owner approves Phase 1

The owner must explicitly say **“Phase 1 approved”** (optionally listing changes to D1–D16). Then:

1. Record the exact approval phrase, date, and any decision changes in `PROGRESS.md`; change phase status to approved.
2. Re-read `docs/10-roadmap.md` Phase 2 and start with §2.1 (scaffold/baseline), not with the whole backend.
3. Before enforcing limits, verify the open Phase 2 items:
   - current Cloudflare Workers/D1/KV free-plan limits from official docs;
   - D1 UPSERT + `RETURNING` behavior under concurrency;
   - whether a blocked limiter UPSERT counts as a D1 row write;
   - whether D1 counts retention deletes as rows written;
   - real write counts for success, validation failure, 2/3 attempts, and admin/cron.
4. Follow the build order and tests in `docs/10-roadmap.md`; update `PROGRESS.md` after every meaningful step.
5. Do not deploy, create GitHub resources, or enable paid services until Phase 3 and explicit owner guidance.

### If the owner requests changes

1. Edit only the relevant Markdown design docs.
2. Update `PROGRESS.md` §4/§8 with the change, date, and reason.
3. Re-run consistency checks:
   - master spec checksum unchanged;
   - no stale limiter/fallback/metrics claims;
   - schema SQL still applies in SQLite;
   - no secrets.
4. Rebuild the migration package (`MIGRATION_GUIDE.md` §8) and re-verify it.
5. Do not write implementation code while resolving review comments.

### If the owner is silent

Do nothing code-related. Ask for the explicit Phase 1 decision and stop.

---

## 7. Non-negotiable rules for the next agent

1. **Never modify** `docs/00-master-spec.md` or the uploaded original.
2. **Never start Phase 2 without explicit owner approval recorded in `PROGRESS.md`.**
3. **No chat UI** in the Android app — management/control panel only.
4. **No paid upgrade**, paid binding, or paid resource without explicit owner approval. Free-only is ON by default.
5. **One unified base URL** and **RelayNest `rn_...` keys**; provider keys never reach clients or the app.
6. **No secrets** in git, docs, logs, errors, screenshots, or ZIPs. Do not create `.env` or commit credentials.
7. **No fabricated data**: metrics carry source/status/coverage/observed_at; unknown is `UNAVAILABLE`, stale is `STALE`, never zero.
8. **Fallback only within explicit groups**, with adapter∩model capability checks; never silently drop parameters or switch models.
9. **One rate-limit slot per gateway request**, atomic and fail-closed; admin limits are separate.
10. **Do not assume** current Cloudflare limits, D1 behavior, provider quotas, GitHub account ownership, or that HAVENORA1 belongs to the owner.

---

## 8. Verification evidence

| Check | Result |
|---|---|
| Master spec SHA-256 | `cd563628a2f70467258a357a45fc02c19390159953bb8a6558793975471ef1ef` — matches original |
| Design docs count | 11 (`docs/00`–`docs/10`) |
| Schema check | SQL block applies cleanly to local SQLite; 16 tables; no foreign-key violations in the empty schema |
| Review ZIP | `RelayNest_Phase1_Documentation_Review.zip` — 73,171 bytes; 13 files; byte-identical to pre-correction docs; untracked |
| Migration package | `RelayNest_Antigravity_Migration.zip` — verify with `MIGRATION_GUIDE.md` §2; SHA-256 sidecar and delivery report |
| Implementation code | None (by design) |
| Phase 1 approval | Not given |
| Secrets scan | No real keys/tokens in the packaged files; placeholders only |

---

## 9. Known limitations and open questions

1. Fixed-window limiter permits a ~2× burst across a 60 s boundary.
2. Rate-limited rejections are not in D1; only Worker logs/analytics.
3. Local metrics can be incomplete after a crash or D1 write failure.
4. Capability declarations are owner-maintained; behavioral identity cannot be proven by RelayNest.
5. Current Cloudflare execution limits, Edge WAF free-tier availability, Workers `ratelimit` binding compatibility, D1 delete billing, UPSERT `RETURNING`, and blocked-UPSERT write accounting are unverified Phase 2/3 checks.
6. Pre-auth `/admin/v1/*` performs 0 D1 writes, but a per-isolate in-memory IP limiter is NOT global DDoS protection and does not prevent distributed Worker invocation exhaustion across PoPs/isolates.
7. No implementation tests have run; the matrix is design-only.
8. Free-plan capacity is a real constraint; worst-case 5-attempt fallback (~23–26 / ~29–32 writes) reduces D1 daily capacity proportionally, and indefinite `usage_daily` retention (`D4`) causes long-term monotonic storage growth.
9. The package excludes the source environment's `.git` directory and the pre-correction review artifacts; the live project retains them. See `FILE_MANIFEST.md`.
10. The owner has not chosen final values for every editable setting (including timeouts in `D5`/`D15`, uniqueness `D2`, and pre-auth policy `D16`); defaults in the docs are recommendations, not approvals.

---

## 10. Document map

| File | Use |
|---|---|
| `README.md` | Short overview and index |
| `PROGRESS.md` | Authoritative status, requirements, correction report, decisions, next steps |
| `PROJECT_CONTEXT.md` | Full context, architecture, invariants, glossary |
| `HANDOFF.md` | This file; immediate state and next actions |
| `MIGRATION_GUIDE.md` | Import/verify the package in Antigravity |
| `NEXT_AGENT_PROMPT.md` | Copy-paste prompt for the next agent |
| `FILE_MANIFEST.md` | Package contents, sizes, checksums, exclusions |
| `docs/00-master-spec.md` | Owner spec, verbatim, immutable |
| `docs/01-architecture.md` | System/backend/Android architecture, flows, layout |
| `docs/02-database.md` | D1 schema, migrations plan, retention, limiter, write budget |
| `docs/03-api-contract.md` | Gateway/admin API, key lifecycle, errors, limits, timeouts |
| `docs/04-adapters.md` | Adapter interface, provider mappings, capability model |
| `docs/05-security.md` | Threat model, auth, encryption, SSRF, redaction, rate limits |
| `docs/06-routing.md` | Fallback groups, eligibility, strategies, cooldown, circuit, timeouts |
| `docs/07-monitoring.md` | Usage/quota truth model, hosting metrics, alerts |
| `docs/08-testing.md` | Test matrix, including limiter/accounting/write-budget/timeout tests |
| `docs/09-risks-decisions.md` | Risks, limitations, D1–D16, phase-gate rule |
| `docs/10-roadmap.md` | Three-phase build plan and gates |
