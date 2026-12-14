# RelayNest — Production Readiness & Deployment Runbook

- **Updated:** 2026-12-14
- **Target Branch:** `HAVENORA1/RelayNest` `main`
- **Target Plan:** Cloudflare Workers Free Plan (`workers.dev`, D1, KV)
- **Migrations Included:** `0001_init.sql` through `0005_accounts.sql`

---

## 1. Current Production Readiness State

| Component | Status | Notes |
|---|---|---|
| **Backend Codebase (`main`)** | **READY** | Account Architecture + Stage 7 hardening merged to `main`; verified in `RelayNest Backend CI` and live staging E2E (`Run 49130107241`). |
| **Staging Verification** | **VERIFIED** | `0005_accounts.sql` applied on `relaynest-db-staging`; live E2E passed (`RATE_LIMITER`, Account CRUD, Credential AES-256-GCM + reassign, Model eligibility, SSRF allowlist, Backup v2 + atomic rollback, KV cache). |
| **Android Release Signing (`HAVENORA1/Tikala`)** | **CONFIGURED** | Release keystore generated outside git; Gradle release signing + `mobile-release.yml` configured on `main`. |
| **Production Cloudflare Resources** | **PENDING OWNER ACTION** | `backend/wrangler.toml` top-level `relaynest-db` (`database_id`) and `KV` (`id`) still hold `00000000-...` placeholders; `PUBLIC_BASE_URL` is commented out; production Worker secrets are not provisioned yet. |
| **Production Deploy Workflow** | **READY (GATED)** | `.github/workflows/production-deploy.yml` defaults to `preflight_only` and fails closed unless placeholders are replaced and `confirm_production_deploy == 'DEPLOY_PRODUCTION'`. |

---

## 2. One-Time Production Provisioning Steps (Owner Action)

Run these commands from `~/projects/relaynest-backend/backend` using a Cloudflare account authenticated via `wrangler login` or `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`:

### Step 1: Create Production D1 Database & KV Namespace

```bash
pnpm exec wrangler d1 create relaynest-db
pnpm exec wrangler kv namespace create KV
```

Copy the returned `database_id` and KV `id` into top-level `backend/wrangler.toml`:
- `[[d1_databases]]` → `database_id = "<YOUR_PROD_D1_UUID>"`
- `[[kv_namespaces]]` → `id = "<YOUR_PROD_KV_ID>"`

### Step 2: Configure Production `[vars]` and Edge `[[ratelimits]]`

In top-level `backend/wrangler.toml`:
1. Set `PUBLIC_BASE_URL = "https://relaynest.<your-subdomain>.workers.dev"` (uncomment and match your `workers.dev` subdomain).
2. Optionally set `CF_ACCOUNT_ID = "<YOUR_CLOUDFLARE_ACCOUNT_ID>"` if enabling Cloudflare Hosting Analytics refresh.
3. Uncomment the pre-auth edge rate limiter binding (verified on Free Plan in staging):
   ```toml
   [[ratelimits]]
   name = "RATE_LIMITER"
   namespace_id = "1001"
   simple = { limit = 300, period = 60 }
   ```
4. Commit and push the updated `backend/wrangler.toml` to `main`.

### Step 3: Provision Production Worker Secrets (Never Commit)

Generate strong independent secrets (never reuse staging secrets or passwords):

```bash
# 1. Generate owner admin token (save rna_... securely in your password manager!)
PROD_ADMIN="rna_$(python3 -c 'import secrets; print(secrets.token_hex(24))')"
PROD_ADMIN_HASH="$(printf '%s' "$PROD_ADMIN" | sha256sum | awk '{print $1}')"

# 2. Generate 32-byte AES-256-GCM encryption key for provider credentials
PROD_ENC_KEY="$(python3 -c 'import os,base64; print(base64.b64encode(os.urandom(32)).decode())')"

# 3. Upload secrets to production Worker
printf '%s' "$PROD_ADMIN_HASH" | pnpm exec wrangler secret put OWNER_ADMIN_TOKEN_HASH
printf '%s' "$PROD_ENC_KEY" | pnpm exec wrangler secret put CREDENTIAL_ENCRYPTION_KEY

# Optional: Cloudflare Account Analytics:Read token for /admin/v1/hosting/refresh
# printf '%s' "$CF_ANALYTICS_TOKEN" | pnpm exec wrangler secret put CF_ANALYTICS_TOKEN
```

### Step 4: Deploy via GitHub Actions (`production-deploy.yml`)

1. Run preflight first (`mode: preflight_only`) to confirm `prod_config_ready == true`, typecheck, Node tests, `workerd` tests, and Wrangler dry-run pass.
2. Trigger live deploy:
   ```bash
   gh workflow run production-deploy.yml -R HAVENORA1/RelayNest --ref main \
     -f mode=deploy_production \
     -f confirm_production_deploy=DEPLOY_PRODUCTION
   ```
   *(Or manually from CLI: `yes | pnpm exec wrangler d1 migrations apply relaynest-db --remote && pnpm exec wrangler deploy`.)*

---

## 3. Post-Deploy Production Verification & Security Checklist

1. **Health & Diagnostics:**
   - `GET https://relaynest.<subdomain>.workers.dev/health` returns `200` with `status: "ok"`.
   - `GET /admin/v1/diagnostics` (with `Bearer <PROD_ADMIN>`) confirms `environment: "production"`, `d1_configured: true`, `kv_configured: true`, `edge_rate_limiter_bound: true`, and `encryption.available_versions: [1]`.
2. **SSRF Defense-in-Depth (`security.provider_host_allowlist`):**
   - Set `security.provider_host_allowlist` via `PATCH /admin/v1/settings` (or RelayNest Mobile → Settings) to your approved upstream hostnames (for example `["api.openrouter.ai", "api.groq.com", "generativelanguage.googleapis.com", "api.cerebras.ai"]`).
3. **D1 Free-Plan Write Guard (`security.d1_write_guard_enabled`):**
   - Enable `security.d1_write_guard_enabled` if expecting high gateway traffic to protect the `100,000` rows_written/day D1 Free Plan cap.
4. **Connect Signed Android App (`RelayNest`):**
   - Install signed `app-release.apk` on a physical Android device, enter production `https://relaynest.<subdomain>.workers.dev` URL + `rna_...` owner admin token, verify `FLAG_SECURE`, hardware back navigation, Provider/Account/Credential/Model setup, and issue your first `rn_...` gateway key.
5. **Initial Clean Backup v2 Snapshot:**
   - Capture an initial `GET /admin/v1/backup/export` (`schema_version: 2`) snapshot for recovery (note: provider API keys and `rn_` gateway keys are never exported and must be stored separately).
