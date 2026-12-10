# RelayNest — Live Cloudflare Staging Verification Report (Phase 2)

**Project:** RelayNest ("One Gateway. Multiple AI Providers. Full Control.")  
**Phase:** 2 — Backend & Infrastructure Verification (Gate 2: Live Cloudflare Staging)  
**Verified Staging Commit SHA:** `4cae97653145dbb3cd0aefff3f2aa5220599740a`  
**Audited Report Commit & Byte-for-Byte Tree Match:** `78ca1cf73763b7f066600244d1305b9653b5a3bd` (provably shares identical `backend` tree OID `e323d7a4998cd6ce9aab633dbe720a0d23768c29` and `.github` tree OID `2bde4fb6e9604e72b63a54f29349369a123335b4` across all 113 files — see `RELAYNEST_COMMIT_INTEGRITY_VERIFICATION.md`)  
**Staging Verification Workflow Run:** https://github.com/HAVENORA1/RelayNest/actions/runs/48476748448  
**Matching Linux Workerd CI Runs:**
- Baseline Final Verification Commit (`da1f3b396d8623ad2a70f95df4ca71a32ce5aae8`): https://github.com/HAVENORA1/RelayNest/actions/runs/48461148650  
- Staging Config Commit (`4cae97653145dbb3cd0aefff3f2aa5220599740a`): https://github.com/HAVENORA1/RelayNest/actions/runs/48476749313  
- Report Commit (`78ca1cf73763b7f066600244d1305b9653b5a3bd`): https://github.com/HAVENORA1/RelayNest/actions/runs/48477236600  
**Phase 3 Status:** NOT STARTED (Strictly blocked pending independent final review and approval)

---

## 1. Staging Resource Identifiers (Zero Production Impact, Zero Secrets)

All tests executed exclusively against freshly created, isolated staging resources configured under `[env.staging]` in `backend/wrangler.toml`:

- **Staging Worker:** `relaynest-staging` (`https://relaynest-staging.test33y.workers.dev`)
- **Cloudflare `workers.dev` Subdomain:** `test33y.workers.dev`
- **Staging D1 Database:** `relaynest-db-staging` (`database_id: fa9d6e73-3dd8-401d-84df-969e2a84912e`, Region: `APAC`, Colo: `SIN`)
- **Staging KV Namespace:** `relaynest-kv-staging` (`id: da6b62e6f1d946bd95a5526730ad1541`)
- **Staging `RATE_LIMITER` Binding:** `name = "RATE_LIMITER"`, `namespace_id = "1001"`, `simple = { limit = 5, period = 10 }`
- **Cleanup & Secret Hygiene:** Temporary GitHub Actions secrets (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`) were deleted immediately after verification completed. Ephemeral Worker secrets (`OWNER_ADMIN_TOKEN_HASH`, `CREDENTIAL_ENCRYPTION_KEY`) were generated in memory, masked in CI, and never committed. All temporary D1 rows (`providers`, `fallback_groups`, `gateway_clients`, `audit_events`, `rate_limit_windows`) and KV keys were cleaned up and settings restored to defaults (`60`, `120`).

---

## 2. PASS / FAIL / NOT VERIFIED Matrix

| Verification Area | Status | Evidence / Execution Timestamp (UTC) |
|---|---|---|
| Separate Staging Resources Provisioned (D1, KV, Worker, `RATE_LIMITER`) | **PASS** | Created `relaynest-db-staging`, `relaynest-kv-staging`, and deployed `relaynest-staging` (`2026-12-10T04:45:27Z` – `05:06:22Z`). Zero production resources modified. |
| D1 Migrations `0001_init.sql`, `0002_seed_defaults.sql`, `0003_circuit_window.sql` | **PASS** | Applied remotely via `wrangler d1 migrations apply relaynest-db-staging --remote --env staging` (`2026-12-10T04:54:31Z`); `wrangler d1 migrations list` confirmed `No migrations to apply!`; `providers.last_failure_at` (`INTEGER`) confirmed. |
| D1 `UPDATE ... RETURNING` & `UPSERT RETURNING` | **PASS** | `INSERT ... ON CONFLICT DO UPDATE RETURNING` -> `{"key":"staging.ret_test","value_json":"\"v1\""}` (`rows_written: 2`), `UPDATE ... RETURNING` -> `{"key":"staging.ret_test","value_json":"\"v2\""}` (`rows_written: 1`) on `APAC` primary (`2026-12-10T04:54:36Z`–`04:54:38Z`, re-verified in Run `48476748448`). |
| D1 Foreign Key Enforcement | **PASS** | `INSERT INTO models ... VALUES ('m_fk_bad', 'missing_p', 'missing_g', ...)` failed as expected with `FOREIGN KEY constraint failed: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_FOREIGNKEY) [code: 7500]` (`2026-12-10T04:54:40Z`, re-verified in Run `48476748448`). |
| D1 `db.batch()` Atomicity (Commit & Rollback) | **PASS** | **Commit (`2026-12-10T05:05:54Z`):** `PATCH /admin/v1/settings` updated two settings atomically (`200`, `77` & `144`). **Rollback (`2026-12-10T05:05:58Z`):** `POST /admin/v1/backup/import?dry_run=false` with valid provider `StagingShouldRollback` + conflicting `ux_fallback_groups_public` returned `500` and `GET /admin/v1/providers` confirmed `PROVIDERS_AFTER_ROLLBACK: []`. |
| Staging KV Write / Read / Delete / Confirm Deletion | **PASS** | **REST Check (`04:46:36Z`–`04:47:58Z`):** wrote `relaynest_staging_kv_check_1796877996`, read back `MATCH=true`, deleted (`keys count: 0`), confirmed `HTTP 404 (code 10009, key not found)` after edge cache expiry (`04:47:58Z`). **Worker + Wrangler (`05:06:12Z`–`05:06:21Z`):** `GET /v1/models` (`200`) populated `models:public:v1` (`WORKER_KV_POPULATED: {"status":200,"hasObjectList":true}`), `DELETE /admin/v1/groups/:id` invalidated cache, and `wrangler kv key put/get/delete/list` returned `GOT_VAL=ok_20261210T050617Z` and final empty list `[]`. |
| Staging `RATE_LIMITER` Allow / Deny / Recovery | **PASS** | Against `https://relaynest-staging.test33y.workers.dev/admin/v1/session` (`limit = 5, period = 10`, POP `DFW`): requests `1–6` (`05:05:23.198Z`–`05:05:27.478Z`) returned `200`, requests `7–8` (`05:05:27.597Z`, `05:05:27.714Z`) returned `429 rate_limited`, and after waiting `13s` (`05:05:41.556Z`) request recovered with `200`. |
| Live Upstream AI Provider `/v1/chat/completions` Calls | **NOT VERIFIED** | Requires real third-party provider API keys (OpenRouter/Groq/Gemini/Cerebras), intentionally not added in Phase 2 staging; adapter & streaming logic verified via CI mock suites. |
| Production Deployment & Phase 3 Flutter App | **NOT VERIFIED / NOT STARTED** | Strictly held pending independent Phase 2 final approval. |

---

## 3. Observed Execution Logs (Sanitized Evidence Excerpts)

### 3.1 `RATE_LIMITER` Burst, Edge `429`, and 10s Window Recovery (`2026-12-10T05:05:22Z`–`05:05:41Z`, Run `48476748448`)
```json
HEALTH: {"status":200,"body":{"status":"ok","version":"0.1.0","time":"2026-12-10T05:05:22.257Z","request_id":"req_b52c80b2-ea3e-41a9-afd8-d772fd74586e"},"cfRay":"a679b6d1ef3f55d3-DFW"}
BURST: [
  {"i":1,"t":"2026-12-10T05:05:23.198Z","status":200,"cfRay":"a679b6d3a95655d3-DFW","code":"ok"},
  {"i":2,"t":"2026-12-10T05:05:24.017Z","status":200,"cfRay":"a679b6d8bf0d55d3-DFW","code":"ok"},
  {"i":3,"t":"2026-12-10T05:05:24.812Z","status":200,"cfRay":"a679b6ddcceb55d3-DFW","code":"ok"},
  {"i":4,"t":"2026-12-10T05:05:25.603Z","status":200,"cfRay":"a679b6e2cb4b55d3-DFW","code":"ok"},
  {"i":5,"t":"2026-12-10T05:05:26.677Z","status":200,"cfRay":"a679b6e7b8e655d3-DFW","code":"ok"},
  {"i":6,"t":"2026-12-10T05:05:27.478Z","status":200,"cfRay":"a679b6ee790655d3-DFW","code":"ok"},
  {"i":7,"t":"2026-12-10T05:05:27.597Z","status":429,"cfRay":"a679b6f37ed155d3-DFW","code":"rate_limited"},
  {"i":8,"t":"2026-12-10T05:05:27.714Z","status":429,"cfRay":"a679b6f42f8b55d3-DFW","code":"rate_limited"}
]
RECOVERED: {"t":"2026-12-10T05:05:41.556Z","status":200,"cfRay":"a679b7466d75ee9e-DFW","body":{"data":{"authenticated":true,"role":"owner","app_version":"0.1.0","environment":"staging"}}}
```
*Note:* On Cloudflare Workers Rate Limiting bindings, counters sync asynchronously across workers within a PoP, explaining why request 6 passed (`200`) slightly above the nominal `5` limit before `429 rate_limited` engaged on requests 7–8 and recovered cleanly (`200`) after the `10s` period elapsed.

### 3.2 Live Staging D1 `db.batch()` Atomicity & Rollback (`2026-12-10T05:05:54Z`–`05:05:58Z`, Run `48476748448`)
```text
PATCH_SETTINGS: {"status":200,"gwLimit":77,"adminLimit":144}
SEED_GROUP: {"status":201,"id":"grp_b225d461-a447-4968-a131-f212aced76d0"}
FAIL_BATCH_IMPORT: {"status":500,"body":{"error":{"code":"service_unavailable","message":"Unexpected internal error.","type":"api_error","param":null,"retryable":false,"request_id":"req_7c848d3b-08ee-4e09-bfc8-5d2b3037516c"}}}
PROVIDERS_AFTER_ROLLBACK: []
```

### 3.3 Live Staging KV Population, Cache Invalidation, and Wrangler CLI Verification
```text
GATEWAY_V1_MODELS: {"status":200,"body":{"object":"list","data":[{"id":"auto","object":"model","created":1796879171,"owned_by":"relaynest"}]}}
WORKER_KV_POPULATED: {"status":200,"hasObjectList":true}
CLEANUP_STATUSES: {"delKey":200,"delGrp":200,"restoreSettings":200}
Writing the value "ok_20261210T050617Z" to key "staging_cli_kv_1796879177" on namespace id: "da6b62e6f1d946bd95a5526730ad1541".
GOT_VAL=ok_20261210T050617Z
Deleting the key "staging_cli_kv_1796879177" on namespace id: "da6b62e6f1d946bd95a5526730ad1541".
[]
```

---

## 4. Remaining Limitations

1. **Eventual Consistency on Cloudflare Edge Bindings:** Both Cloudflare KV deletes (up to ~60s read-cache expiry observed via `MAA`/`DEL` POPs before returning `404`) and Cloudflare `RATE_LIMITER` counters (eventual per-PoP sync; fail-open on binding absence/error) behave according to documented Cloudflare Free-plan semantics rather than strict global strong consistency.
2. **D1 Blocked-UPSERT Billing Counter:** D1 `rows_written` billing under blocked `WHERE count < limit` rate-limit UPSERTs still requires checking account analytics metrics over higher volume in production.
3. **DNS Rebinding & Per-Isolate Memory Limiter Fallback:** Documented in `backend/README.md` and `backend/src/utils/ssrf.ts`; DNS rebinding is mitigated via `security.provider_host_allowlist` + PSL checks, HTTPS-only, port 443, and `redirect: 'manual'`.
4. **Live Upstream AI Provider Keys:** Real third-party LLM provider chat completions (`OpenRouter`, `Groq`, `Gemini`, `Cerebras`) remain pending Phase 3 owner configuration.
