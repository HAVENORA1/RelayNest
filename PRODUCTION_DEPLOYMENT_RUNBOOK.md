# RelayNest — Production Readiness & Deployment Runbook

- **Updated:** 2026-12-14
- **Target Branch:** `HAVENORA1/RelayNest` `main`
- **Live Production Worker:** `https://relaynest.bhoukal.workers.dev`
- **Target Plan:** Cloudflare Workers Free Plan (`workers.dev`, D1, KV)
- **Migrations Applied:** `0001_init.sql` through `0005_accounts.sql`

---

## 1. Current Production State (LIVE)

| Component | Status | Verified Details |
|---|---|---|
| **Backend Codebase (`main`)** | **LIVE** | Deployed from `HAVENORA1/RelayNest` `main` via Run [`49198873232`](https://github.com/HAVENORA1/RelayNest/actions/runs/49198873232) and updated to `bhoukal.workers.dev` (`81c0cb0`) via Run [`49206496774`](https://github.com/HAVENORA1/RelayNest/actions/runs/49206496774). |
| **Production D1 (`relaynest-db`)** | **PROVISIONED & MIGRATED** | `database_id = "708abd70-6798-455f-907e-0178840b7285"`; `0001`–`0005` migrations and 5 SQLite triggers verified. |
| **Production KV (`KV`)** | **PROVISIONED & BOUND** | `id = "53dc0e432e7849a48c2548d723cedcda"`. |
| **Edge Rate Limiter (`RATE_LIMITER`)** | **BOUND** | `namespace_id = "1001"`, `limit = 300`, `period = 60` (`diagnostics.bindings.edge_rate_limiter_bound: true`). |
| **Production Worker Secrets** | **CONFIGURED** | `OWNER_ADMIN_TOKEN_HASH` and `CREDENTIAL_ENCRYPTION_KEY` uploaded to Cloudflare Worker from private GitHub Secrets (`PROD_OWNER_ADMIN_TOKEN_HASH`, `PROD_CREDENTIAL_ENCRYPTION_KEY`); plaintext recovery files kept offline in `~/.config/relaynest/production-secrets/`. |
| **Live Endpoint Verification** | **PASS** | `GET /health` → `200 ok`; `GET /admin/v1/session` → `authenticated: true`; `GET /admin/v1/diagnostics` → `environment: "production"`, `d1_configured: true`, `kv_configured: true`, `edge_rate_limiter_bound: true`, `encryption.available_versions: [1]`; `GET /admin/v1/backup/export` & `POST /admin/v1/backup/import?dry_run=true` (`schema_version: 2`, `settings_count: 29`) PASS. |
| **Security Hardening Settings** | **APPLIED** | `security.provider_host_allowlist = ["openrouter.ai", "api.groq.com", "generativelanguage.googleapis.com", "api.cerebras.ai"]`, `security.d1_write_guard_enabled = true` verified live via `PATCH` + `GET /admin/v1/settings`. |
| **Android Release Signing (`HAVENORA1/Tikala`)** | **COMPLETE** | Signed `app-release.apk` (`1bebe8ef...`) & `app-release.aab` (`25b5a937...`) verified in Run [`49191604893`](https://github.com/HAVENORA1/Tikala/actions/runs/49191604893); keystore backed up to Google Drive. |

---

## 2. Re-Deploying Future Updates via GitHub Actions (`production-deploy.yml`)

1. Run preflight first (`mode: preflight_only`) to verify typecheck, Node tests, `workerd` tests, Wrangler dry-run, and `prod_config_ready == true`.
2. Deploy updates to `https://relaynest.bhoukal.workers.dev`:
   ```bash
   gh workflow run production-deploy.yml -R HAVENORA1/RelayNest --ref main \
     -f mode=deploy_production \
     -f confirm_production_deploy=DEPLOY_PRODUCTION
   ```
   *(Note: `.github/workflows/production-deploy.yml` applies any pending D1 migrations, verifies `0005` triggers, runs `wrangler deploy`, updates secrets if GitHub Secrets are set, checks `wrangler secret list`, and verifies `/health`.)*

---

## 3. Post-Deploy Owner Checklist (Inside RelayNest Mobile App)

1. **Connect Signed Release APK:**
   - Install `RelayNest_app-release.apk` (`SHA-256 1bebe8ef...`) and connect to `https://relaynest.bhoukal.workers.dev` with the `rna_...` owner admin token in `~/.config/relaynest/production-secrets/owner-admin-token.txt`.
2. **SSRF Defense-in-Depth (`security.provider_host_allowlist`):**
   - Pre-configured live to `["openrouter.ai", "api.groq.com", "generativelanguage.googleapis.com", "api.cerebras.ai"]`; update under **More → Settings** (or `PATCH /admin/v1/settings`) if adding extra provider domains.
3. **D1 Free-Plan Write Guard (`security.d1_write_guard_enabled`):**
   - Already enabled (`true`) live to protect the `100,000` `rows_written/day` D1 Free Plan cap.
4. **Optional Cloudflare Analytics (`CF_ACCOUNT_ID` + `CF_ANALYTICS_TOKEN`):**
   - Currently skipped/optional; set `CF_ACCOUNT_ID` in `backend/wrangler.toml` and `PROD_CF_ANALYTICS_TOKEN` in GitHub Secrets (with `Account Analytics:Read` permission) later if you want live `/admin/v1/hosting/refresh` metrics.
5. **AI Provider Onboarding & Backup Refresh:**
   - Add your Providers, Accounts, encrypted Credentials, Fallback Groups, Models, and issue an `rn_...` gateway key (clean baseline Backup v2 already saved offline in `~/.config/relaynest/production-secrets/clean-baseline-backup-v2.json`; export a fresh snapshot after onboarding providers).
   - Keep `~/.config/relaynest/production-secrets/` backed up offline alongside your Google Drive keystore copy.
