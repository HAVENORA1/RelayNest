# RelayNest — Final Remaining Work Status

- **Updated:** 2026-12-14
- **Backend Production Branch (`HAVENORA1/RelayNest`):** `main` (`781003bf979d6e584848fc082e6dc0ba4f461787` + status doc sync)
- **Mobile Production Branch (`HAVENORA1/Tikala`):** `main` (`386b1ca69e7a4f254046460a7cbd9ae77af1d1de` + status doc sync)
- **Protected Immutable Baselines:**
  - `docs/00-master-spec.md` SHA-256: `cd563628a2f70467258a357a45fc02c19390159953bb8a6558793975471ef1ef` (unchanged)
  - Migrations `0001_init.sql`–`0004_d1_write_budget.sql`: unchanged byte-for-byte

---

## 1. Completed Milestones (`Stages 0–7` + `Phase 4.1–4.4`)

| Scope | Repository / Branch | Status | Evidence |
|---|---|---|---|
| **Backend Core + Account Architecture + Stage 7A** | `HAVENORA1/RelayNest` `main` | **COMPLETE & MERGED** | CI Runs [`49082521003`](https://github.com/HAVENORA1/RelayNest/actions/runs/49082521003), [`49133169829`](https://github.com/HAVENORA1/RelayNest/actions/runs/49133169829), [`49192105347`](https://github.com/HAVENORA1/RelayNest/actions/runs/49192105347) (`14` Node files / `66` tests, `1` `workerd` file / `5` tests, Wrangler dry-run PASS) |
| **Live Cloudflare Staging Verification (`0005` + E2E)** | `HAVENORA1/RelayNest` `relaynest-staging` | **COMPLETE & CLEANED** | Run [`49130107241`](https://github.com/HAVENORA1/RelayNest/actions/runs/49130107241) (`ALL_STAGING_ACCOUNT_E2E_CHECKS_PASSED` on `https://relaynest-staging.test33y.workers.dev`) |
| **Android Stages 0–7 + Account UI + Signed Release** | `HAVENORA1/Tikala` `main` | **COMPLETE & MERGED** | CI Run [`49133204688`](https://github.com/HAVENORA1/Tikala/actions/runs/49133204688) (debug) + Release Run [`49191604893`](https://github.com/HAVENORA1/Tikala/actions/runs/49191604893) (`flutter analyze` 0 issues, `125` tests, signed `app-release.apk` & `app-release.aab` verified) |
| **Production Deploy Workflow & Runbook** | `HAVENORA1/RelayNest` `main` | **READY (GATED)** | `.github/workflows/production-deploy.yml` + `PRODUCTION_DEPLOYMENT_RUNBOOK.md`; Preflight Run [`49192106638`](https://github.com/HAVENORA1/RelayNest/actions/runs/49192106638) PASS |

---

## 2. Remaining Owner Actions (Pending Explicit Provisioning / Physical Device)

1. **Provision Production Cloudflare Resources & Config (`backend/wrangler.toml`):**
   - Run `wrangler d1 create relaynest-db` and `wrangler kv namespace create KV`.
   - Replace `00000000-...` placeholder IDs in top-level `backend/wrangler.toml`, set `PUBLIC_BASE_URL`, optionally set `CF_ACCOUNT_ID`, and uncomment `[[ratelimits]]` (`limit = 300, period = 60`).
2. **Provision Production Worker Secrets:**
   - Set `OWNER_ADMIN_TOKEN_HASH` and `CREDENTIAL_ENCRYPTION_KEY` (and optional `CF_ANALYTICS_TOKEN`) via `wrangler secret put`.
3. **Execute First Live Production Deployment:**
   - Trigger `.github/workflows/production-deploy.yml` with `mode=deploy_production` and `confirm_production_deploy=DEPLOY_PRODUCTION` (or apply `0001`–`0005` + `wrangler deploy` directly).
4. **Physical Android Device Smoke Test & Live Provider Onboarding:**
   - Install signed `app-release.apk` (`Run 49191604893`, Artifact `16709440168`) on a physical Android phone, verify `FLAG_SECURE`, 5-tab `NavigationBar`, hardware back button, and live connection against the deployed Worker (`rna_...`), configure `security.provider_host_allowlist`, add live AI provider accounts/keys/models, and issue an `rn_...` gateway key.
5. **Offline Keystore Backup:**
   - Back up `~/.config/relaynest/android-signing/relaynest-release.jks` and `key.properties` to an encrypted offline location.
