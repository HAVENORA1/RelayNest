# RelayNest

**One Gateway. Multiple AI Providers. Full Control.**

RelayNest is a lightweight system that combines multiple AI providers behind one stable, OpenAI-compatible API, plus a Flutter Android **management app** (control panel — not a chat app).

---

## Status

- **Phase 1 — Architecture & design:** ✅ complete with owner-review and documentation-consistency corrections, awaiting final approval.
- **Phase 2 — Backend:** not started (requires approval).
- **Phase 3 — Android app, deployment, delivery:** not started.

Current state and handoff notes: [`PROGRESS.md`](PROGRESS.md).

### Handoff and migration

- [`HANDOFF.md`](HANDOFF.md) — immediate state, correction report, next actions, non-negotiable rules.
- [`PROJECT_CONTEXT.md`](PROJECT_CONTEXT.md) — full context, architecture, invariants, glossary.
- [`MIGRATION_GUIDE.md`](MIGRATION_GUIDE.md) — Antigravity import, verification, troubleshooting.
- [`NEXT_AGENT_PROMPT.md`](NEXT_AGENT_PROMPT.md) — copy-paste prompt for the next agent.
- [`FILE_MANIFEST.md`](FILE_MANIFEST.md) — package contents, sizes, and checksums.

**Start with `HANDOFF.md`.** Phase 1 is not approved; do not write implementation code yet.

---

## What the system will do

- Serve one OpenAI-compatible base URL: `https://<worker>.<subdomain>.workers.dev/v1`
- Issue RelayNest API keys (`rn_...`) that external clients use instead of provider keys
- Route/fallback across OpenRouter, Groq, Gemini, Cerebras, and custom providers
- Keep provider keys encrypted on the backend; never expose them to the app or clients
- Enforce free-only mode by default; never auto-enable paid services
- Report usage/quota with honest source labels (provider-reported / Cloudflare-reported / locally observed / estimated / unavailable)

The Android app manages providers, credentials, fallback groups, models, routing, API keys, usage, hosting metrics, alerts, settings, and backups.

---

## Documentation

| Doc | Content |
|---|---|
| [`docs/01-architecture.md`](docs/01-architecture.md) | System, backend, Worker, Android architecture; flows; folders; dependencies |
| [`docs/02-database.md`](docs/02-database.md) | D1 schema, migrations, retention, queries, KV strategy |
| [`docs/03-api-contract.md`](docs/03-api-contract.md) | Unified gateway contract, RelayNest key lifecycle, admin API, errors |
| [`docs/04-adapters.md`](docs/04-adapters.md) | Adapter interface, provider mappings, streaming, error classification |
| [`docs/05-security.md`](docs/05-security.md) | Threat model, auth, encryption, SSRF, redaction, rotation runbooks |
| [`docs/06-routing.md`](docs/06-routing.md) | Explicit fallback groups, capability checks, eligibility, strategies, cooldown, circuit breaker, timeouts |
| [`docs/07-monitoring.md`](docs/07-monitoring.md) | Usage/quota truth model, persistent vs in-memory local metrics, hosting metrics, alerts, dashboard shape |
| [`docs/08-testing.md`](docs/08-testing.md) | Test strategy and acceptance matrix |
| [`docs/09-risks-decisions.md`](docs/09-risks-decisions.md) | Risks, limitations, decisions awaiting approval |
| [`docs/10-roadmap.md`](docs/10-roadmap.md) | Three-phase plan, gates, handoff protocol |
| [`docs/00-master-spec.md`](docs/00-master-spec.md) | Owner's original specification (verbatim copy) |

---

## Repository layout

```
relaynest/
├── PROGRESS.md        # phase status + handoff
├── README.md
├── docs/              # Phase 1 design (current)
├── backend/           # Phase 2 (Cloudflare Worker, TypeScript)
└── mobile/            # Phase 3 (Flutter app)
```

`backend/` and `mobile/` are created in their respective phases; no implementation code exists yet.

---

## Working principles

1. Correctness > reliability > security > maintainability > lightweight UX > visual polish.
2. Never fabricate quotas, usage, or “remaining limit”.
3. Never auto-switch to paid plans/models; free-only is the default.
4. Provider keys never appear in the APK, logs, errors, or responses.
5. Bounded retries; no rate-limit evasion; respect provider Terms of Service.
6. Fallback only within explicit, capability-checked groups; no silent model/parameter downgrade.
7. No chat UI in the management app; the backend works without the phone online.
