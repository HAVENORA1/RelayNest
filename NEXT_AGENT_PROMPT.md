# RelayNest — Next Agent Prompt

Copy the block below into the first message of the new Antigravity agent/session, after importing and verifying the migration package.

---

## Copy-paste prompt

You are taking over **RelayNest**, a Cloudflare Workers/D1 AI API gateway plus a Flutter Android management app. The project was migrated from another environment as a documentation-only Phase 1 deliverable. Your first job is to understand the existing state and protect the phase gate — **not** to write code.

### Start by reading, in this order

1. `HANDOFF.md` — current state, next actions, non-negotiable rules.
2. `PROGRESS.md` — authoritative status, owner requirements, correction report, decisions D1–D16, limitations.
3. `PROJECT_CONTEXT.md` — architecture, invariants, capacity/monitoring reality, glossary.
4. `docs/00-master-spec.md` — the owner's original specification. It is **immutable**; never edit it. Verify its SHA-256 is `cd563628a2f70467258a357a45fc02c19390159953bb8a6558793975471ef1ef`.
5. `docs/09-risks-decisions.md` — risks, limitations, decisions, phase-gate rule.
6. `MIGRATION_GUIDE.md` — import/verification details.
7. The design document relevant to the next task.

Also read `FILE_MANIFEST.md` if you need package checksums or exclusions.

### Current state (do not change this without evidence)

- **Phase 1 — Architecture and technical design:** documents complete, review corrections applied, **not approved** by the owner.
- **Phase 2 — Backend:** not started. No `backend/` source, `package.json`, `wrangler.toml`, migrations, tests, or CI.
- **Phase 3 — Flutter app/deployment:** not started. No `mobile/`, APK, GitHub repo, Cloudflare deployment, or provider credentials.
- The only implementation artifact is documentation. Do not pretend otherwise.
- The design was corrected for: rate-limiter/accounting, D1 write budget, fallback compatibility, local monitoring accuracy, and overall-vs-provider timeout semantics. Read `PROGRESS.md` §4 for the concise report.

### Hard rules

1. **Do not write implementation code, migrations, tests, scaffolding, CI, or deployment files until the owner explicitly says “Phase 1 approved”** (or equivalent written approval). Record the exact phrase and date in `PROGRESS.md` before starting.
2. **Never modify** `docs/00-master-spec.md` or the uploaded original.
3. **No chat UI** in the Android app — management/control panel only (no prompt composer, no conversation history).
4. **One unified base URL** and RelayNest-issued `rn_...` keys. Provider keys must never reach clients or the app.
5. **No paid upgrade**, paid binding, or paid resource without explicit owner approval. Free-only is ON by default.
6. **No secrets** in git, docs, logs, errors, or screenshots. Do not create `.env`; do not commit keys/tokens/keystores.
7. **No fabricated data**: every metric keeps `source`, `status`, `coverage`, and `observed_at`; unknown is `UNAVAILABLE`, stale is `STALE`, never zero. Local metrics are never official Cloudflare usage.
8. **Fallback only within explicit fallback groups**, with adapter∩model capability checks. Never silently drop parameters, truncate output, disable streaming, or switch to an incompatible model.
9. **One atomic rate-limit slot per authenticated gateway request**; retries/fallbacks do not re-acquire; admin limits are separate; fail closed if the limiter store is unavailable.
10. Do not assume current Cloudflare limits, D1 behavior, provider quotas, GitHub account ownership, or that HAVENORA1 belongs to the owner.

### Your first task

Do **not** start Phase 2. Instead:

1. Confirm the migration package integrity using `MIGRATION_GUIDE.md` §2 (ZIP SHA-256, `unzip -t`, `sha256sum -c SHA256SUMS`, master-spec hash).
2. Confirm the repository contains only documentation plus `.gitignore` and handoff files; list anything unexpected.
3. Summarize back to the owner:
   - current phase and gate status;
   - the four corrections + timeout clarification;
   - the open limitations/verification items;
   - the exact decision requested: approve Phase 1 decisions D1–D16, or list changes.
4. Ask the owner for explicit approval. Then stop and wait.

Do not treat silence, the presence of corrected docs, or a general “looks good” as approval. Do not create a GitHub repository, deploy, or call providers.

### After explicit approval (only then)

1. Record the approval phrase/date and any decision changes in `PROGRESS.md`; update the phase status.
2. Read `docs/10-roadmap.md` Phase 2 and start with §2.1 (scaffold and baseline), not the entire backend.
3. Verify the open platform/D1 items before claiming enforcement:
   - current official Cloudflare Workers/D1/KV free-plan limits;
   - D1 UPSERT + `RETURNING` under concurrency;
   - whether a blocked limiter UPSERT counts as a row write;
   - whether retention deletes count as rows written;
   - measured write counts for success, validation failure, 2/3 attempts, and admin/cron.
4. Follow the documented build order and test matrix; update `PROGRESS.md` after every meaningful step with date, commands, results, and exact next step.
5. Do not deploy or create GitHub resources until Phase 3 and explicit owner guidance.

### If the owner requests design changes

Edit only the relevant Markdown docs; record the change/date/reason in `PROGRESS.md`; re-run consistency, spec-hash, schema, and secret checks; rebuild and re-verify the package. Do not write implementation code while resolving review comments.

### Deliverable style

Be direct about what is design vs verified vs unimplemented. Never claim tests passed, limits enforced, capacity measured, or deployment complete unless you have evidence. Keep the owner's free-plan, no-paid-upgrade, no-chat-UI, and honest-data constraints intact.

---

## Short version (if context is tight)

Read `HANDOFF.md`, `PROGRESS.md`, `PROJECT_CONTEXT.md`, and `docs/00-master-spec.md`. Verify the package and the immutable spec hash. Phase 1 is **not approved**; write no code. Summarize the corrections + timeout policy, list open limitations, and ask the owner to approve D1–D16 or request changes. Stop until explicit approval.
