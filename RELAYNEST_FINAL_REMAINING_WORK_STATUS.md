# RelayNest — Final Remaining Work Status

- **Updated:** 2026-12-14
- **Backend Production URL:** `https://relaynest.bhoukal.workers.dev` (`HAVENORA1/RelayNest` `main` @ `81c0cb0` + status doc sync)
- **Mobile Production Branch (`HAVENORA1/Tikala`):** `main` (`7d048b3` + status doc sync)
- **Protected Immutable Baselines:**
  - `docs/00-master-spec.md` SHA-256: `cd563628a2f70467258a357a45fc02c19390159953bb8a6558793975471ef1ef` (unchanged)
  - Migrations `0001_init.sql`–`0004_d1_write_budget.sql`: unchanged byte-for-byte

---

## 1. Completed Milestones (`Stages 0–7` + `Phase 4.1–4.5`)

| Scope | Repository / Target | Status | Evidence |
|---|---|---|---|
| **Backend Core + Account Architecture + Stage 7A** | `HAVENORA1/RelayNest` `main` | **COMPLETE & MERGED** | CI Runs [`49082521003`](https://github.com/HAVENORA1/RelayNest/actions/runs/49082521003), [`49133169829`](https://github.com/HAVENORA1/RelayNest/actions/runs/49133169829), [`49192706462`](https://github.com/HAVENORA1/RelayNest/actions/runs/49192706462) |
| **Live Cloudflare Staging Verification (`0005` + E2E)** | `relaynest-staging.bhoukal.workers.dev` | **COMPLETE & CLEANED** | Run [`49130107241`](https://github.com/HAVENORA1/RelayNest/actions/runs/49130107241) (`ALL_STAGING_ACCOUNT_E2E_CHECKS_PASSED` on historical `relaynest-staging.test33y.workers.dev`; renamed 2026-12-14 to `bhoukal.workers.dev`, `/health` `200` verified) |
| **Android Stages 0–7 + Account UI + Signed Release** | `HAVENORA1/Tikala` `main` | **COMPLETE & SIGNED** | CI Run [`49133204688`](https://github.com/HAVENORA1/Tikala/actions/runs/49133204688) + Signed Release Run [`49191604893`](https://github.com/HAVENORA1/Tikala/actions/runs/49191604893) (`app-release.apk` & `app-release.aab`) |
| **Live Cloudflare Production Deployment** | `https://relaynest.bhoukal.workers.dev` | **LIVE & VERIFIED** | Runs [`49198873232`](https://github.com/HAVENORA1/RelayNest/actions/runs/49198873232) & [`49206496774`](https://github.com/HAVENORA1/RelayNest/actions/runs/49206496774) PASS (`relaynest-db` `708abd70-...`, `KV` `53dc0e43-...`, `RATE_LIMITER`, `0001`–`0005` + 5 triggers, secrets set, `/health` & `/admin/v1/diagnostics` verified) |

---

## 2. Remaining Owner Actions (App Device Test & Provider Onboarding Only)

1. **Install & Connect Signed Android App on Physical Phone:**
   - Install `RelayNest_app-release.apk` (`Run 49191604893`, Artifact `16709440168`) and connect to `https://relaynest.bhoukal.workers.dev` using your `rna_...` owner token (`~/.config/relaynest/production-secrets/owner-admin-token.txt`).
   - Verify 5-tab navigation ergonomics, hardware back button, keyboard overlap, and `FLAG_SECURE` screenshot blocking.
2. **Production Hardening & Live AI Provider Setup (Inside App):**
   - Configure `security.provider_host_allowlist` (e.g., `["api.openrouter.ai", "api.groq.com", "generativelanguage.googleapis.com", "api.cerebras.ai"]`) and optionally `security.d1_write_guard_enabled`.
   - Add live AI Provider Accounts, encrypted Credentials, Fallback Groups, and Models, test connections, issue an `rn_...` gateway key, and export an initial Backup v2 JSON.
3. **Optional Cloudflare Hosting Analytics (`CF_ACCOUNT_ID` + `CF_ANALYTICS_TOKEN`):**
   - Only needed if you want `/admin/v1/hosting/refresh` to pull Cloudflare Account Analytics metrics.
4. **Offline Backup of Production Secrets:**
   - Save an offline copy of `~/.config/relaynest/production-secrets/` (`owner-admin-token.txt`, `credential-encryption-key.txt`) alongside your Google Drive keystore backup.
