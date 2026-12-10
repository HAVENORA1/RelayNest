# RelayNest Backend (Cloudflare Worker)

> **One Gateway. Multiple AI Providers. Full Control.**

This directory contains the Phase 2 TypeScript/Hono Cloudflare Worker backend for **RelayNest**, implementing the OpenAI-compatible AI gateway (`POST /v1/chat/completions`, `GET /v1/models`), health endpoints (`GET /health`, `GET /v1/health`), private owner Admin API (`/admin/v1/*`), AES-GCM credential vault, capability-aware fallback routing, D1 persistence, KV model-catalog read-through cache, and hourly cron maintenance.

## Stack

- **Runtime:** Cloudflare Workers (Free-Plan budget aware: 10 ms CPU/invocation, 50 subrequests, 100k D1 writes/day, 1k KV writes/day)
- **Language / Framework:** TypeScript (`^5.9.3`), Hono (`4.13.24`), Zod (`3.25.76`)
- **Database / Cache:** Cloudflare D1 (`DB`), Cloudflare KV (`KV`, used only for `models:public:v1` read-through cache)
- **Test Runner:** Vitest (`^3.2.4`)

## Directory Layout

- `migrations/` — D1 SQL migrations (`0001_init.sql`, `0002_seed_defaults.sql`, `0003_circuit_window.sql`)
- `src/adapters/` — Provider adapters (`openai-compatible`, `openrouter`, `groq`, `cerebras`, `gemini`, `generic-http`) + SSE normalization
- `src/middleware/` — Request ID, strict deny-by-default CORS, error envelope normalization, gateway/admin auth, rate limiting, bounded body/pagination validation
- `src/repositories/` — Parameterized D1 SQL repositories and atomic batch operations
- `src/routes/` — Health, public `/v1/*`, and `/admin/v1/*` routes
- `src/schemas/` — Strict Zod schemas (`gateway.schema.ts`, `admin.schema.ts`)
- `src/services/` — Encryption vault, routing/fallback execution, quota snapshots, hosting metrics, backup/restore, alerts, cron
- `src/utils/` — Errors, crypto/AES-GCM, SSRF guard, secret redaction, time helpers, token estimator
- `tests/` — Vitest suites backed by an in-memory `node:sqlite` D1 harness + mock `fetch`

## Environment & Secrets

See `.dev.vars.example` for local development variables:

- `CREDENTIAL_ENCRYPTION_KEY` (required): Base64-encoded 32-byte AES-256 key (`v1`)
- `CREDENTIAL_ENCRYPTION_KEY_V2` (optional): Base64-encoded 32-byte AES-256 key (`v2`) for rotation
- `CREDENTIAL_ENCRYPTION_ACTIVE_VERSION` (optional): `'1'` or `'2'`
- `OWNER_ADMIN_TOKEN_HASH` (required): Lowercase hex SHA-256 of the owner admin token (`rna_...`)
- `ENVIRONMENT` (optional): `'production'` | `'development'` | `'test'`
- `PUBLIC_BASE_URL` (optional): Public Worker origin returned in dashboard `gateway_base_url`
- `CF_ANALYTICS_TOKEN`, `CF_ACCOUNT_ID` (optional): Read-only Cloudflare Analytics GraphQL credentials

## Commands

```bash
pnpm typecheck     # tsc --noEmit (src + tests)
pnpm test          # vitest run (node:sqlite D1 + in-memory KV + mock fetch)
pnpm test:workers  # vitest run -c vitest.workers.config.ts (Linux/macOS/Windows CI via workerd)
```

> **Note on Termux (`android-arm64`) vs Linux CI (`workerd`):**
> `workerd` does not distribute `android-arm64` binaries (`Error: Unsupported platform: android arm64 LE`), so local Termux verification runs Vitest against `tests/helpers/d1-sqlite.ts` (`node:sqlite` / SQLite 3.54.1). Real `workerd` verification executes in Linux GitHub Actions CI via `.github/workflows/backend-ci.yml` (`wrangler@^4.172.1`, `@cloudflare/vitest-pool-workers@^0.12.21`, `vitest.workers.config.ts`, `tests/workers/workerd-smoke.test.ts`), passing cleanly in Run [`48460225545`](https://github.com/HAVENORA1/RelayNest/actions/runs/48460225545) (`8/8` Node files / `36/36` tests, `1/1` `workerd` file / `3/3` tests, `wrangler deploy --dry-run` `510.48 KiB`). **Live hosted Cloudflare staging (D1/KV/`RATE_LIMITER`) remains NOT VERIFIED.**

## Security & Runtime Notes (Phase 2.2)

- **Backup Import Trust Boundary & Settings Validation:** `BackupService.importNonSecret()` validates all imported settings (including `alerts.thresholds`) via `SettingsService.validateSettingValue()` during both `dry_run=true` and `dry_run=false`. An imported `security.provider_host_allowlist` cannot silently replace the active D1 allowlist; modifying it requires explicit `allow_allowlist_change=true` (`POST /admin/v1/backup/import?allow_allowlist_change=true`), otherwise it is rejected with `403 forbidden`.
- **Atomic Settings Updates:** `SettingsService.updateSettings()` validates all keys and values first, then writes all updates in a single `D1Database.batch()` transaction (`SettingsRepository.setJsonBatch()`).
- **SSRF & Cloudflare Workers DNS Limitation:** `validateProviderUrl()` and `public-suffix.ts` (`validateAllowlistPattern()`) block IP literals (including octal/hex/shortened IPv4), `ip6-localhost`/`ip6-loopback`, trailing-dot bypasses (`localhost.`, `metadata.google.internal.`), single-label internal hostnames, public-suffix/multi-tenant allowlist wildcards (`*.com`, `*.co.uk`, `*.org.uk`, `*.com.au`, `*.co.jp`, `*.workers.dev`, `*.github.io`, `*.s3.amazonaws.com`), non-HTTPS, non-443 ports, and redirects (`redirect: 'manual'`). Because Cloudflare Workers `fetch()` does not expose pre-connect DNS resolution or resolved socket IP addresses to application JS, **DNS rebinding is not prevented at the Worker layer**; configuring `security.provider_host_allowlist` in production is strongly recommended.
- **Pre-Auth Admin Rate Limiting (`RATE_LIMITER`):** `enforcePreAuthAdminIp()` performs **zero D1 writes** and ignores client-supplied `x-forwarded-for`/`x-real-ip` headers in `production`. If `env.RATE_LIMITER` is absent or throws an error, it **fails open at the edge** and falls back to the bounded per-isolate `InMemoryIpLimiter` (which is not global DDoS protection across PoPs/isolates).

## Key API Endpoints

- `GET /health`, `GET /v1/health` — Public health status (0 D1 writes)
- `GET /v1/models` — Gateway-authenticated (`rn_...`) eligible public model groups (`auto` + configured group `public_id`s)
- `POST /v1/chat/completions` — Gateway-authenticated (`rn_...`) OpenAI-compatible chat completions (non-streaming & SSE streaming)
- `GET /admin/v1/session` — Owner admin token verification (`rna_...`)
- `GET /admin/v1/dashboard` — Aggregated operator dashboard snapshot with explicit truth-model source/status labels
- `GET/POST/PATCH/DELETE /admin/v1/providers`, `POST /admin/v1/providers/:id/test`, `GET /admin/v1/providers/:id/remote-models`
- `GET/POST /admin/v1/providers/:providerId/credentials`, `PATCH/DELETE /admin/v1/credentials/:id`, `POST /admin/v1/credentials/:id/test`, `GET /admin/v1/quotas`
- `GET/POST/GET-detail/PATCH/DELETE /admin/v1/groups`, `/admin/v1/groups/:id`
- `GET/POST/PATCH/DELETE /admin/v1/models`, `POST /admin/v1/models/:id/test`
- `GET/POST /admin/v1/keys`, `POST /admin/v1/keys/:id/revoke`, `DELETE /admin/v1/keys/:id`, `POST /admin/v1/keys/:id/rotate`
- `GET/PATCH /admin/v1/routing`
- `GET /admin/v1/usage/summary`, `GET /admin/v1/usage/events`
- `GET /admin/v1/hosting`, `POST /admin/v1/hosting/refresh`
- `GET /admin/v1/alerts`, `POST /admin/v1/alerts/:id/ack`, `POST /admin/v1/alerts/:id/resolve`, `PATCH /admin/v1/alerts/thresholds`
- `GET/PATCH /admin/v1/settings`
- `GET /admin/v1/backup/export`, `POST /admin/v1/backup/import?dry_run=true|false[&allow_allowlist_change=true]`
- `GET /admin/v1/audit`
- `GET /admin/v1/diagnostics`
