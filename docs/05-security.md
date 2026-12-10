# RelayNest — Security and Secret Management

- **Document:** Phase 1 design deliverable
- **Status:** Draft for owner review
- **Date:** 2026-12-09

---

## 1. Threat model (summary)

| Threat | Impact | Mitigation |
|---|---|---|
| Stolen/lost phone | Admin access to gateway config | Admin token stored in Android Keystore; token revocable by rotating the Worker secret; app has no provider keys |
| Open-proxy abuse of gateway | Free quota burn, provider bans | RelayNest keys required, per-key rate limits, body limits, no anonymous access |
| Provider key exfiltration | Provider account compromise | Keys encrypted at rest, decrypted only in memory, never returned by any endpoint, redacted from logs/errors |
| SSRF via custom provider URL | Internal network probing | HTTPS-only, IP-literal block, private/metadata host block, redirects disabled, optional host allowlist |
| Log leakage | Secret exposure | Structured logging with strict redaction; no request/response bodies or auth headers logged |
| Brute force | Unauthorized access | 256-bit tokens, per-IP/key rate limits, generic 401 responses |
| Supply-chain attack | Code execution in Worker | Minimal dependencies, lockfile, pinned versions, review on update |
| Cloudflare account compromise | Full control | Scoped analytics token only, Worker secrets, no account token in the app |
| D1 data theft | Config + encrypted credentials | Credentials AES-256-GCM encrypted; RelayNest keys stored as hashes only |
| Backup leakage | Config exposure | Non-secret export by default; encrypted full backup with owner password |

The system is single-owner in v1. There is no public signup, so account-enumeration and multi-tenant isolation are out of scope until a future version.

---

## 2. Secret inventory

| Name | Where stored | Purpose | Rotation |
|---|---|---|---|
| Provider API keys | D1, AES-256-GCM encrypted | Upstream provider auth | Delete/re-add credential in app |
| RelayNest keys (`rn_...`) | Only SHA-256 hash in D1 | External client auth | Revoke/rotate in app |
| Admin token (`rna_...`) | Owner's Android Keystore + SHA-256 hash in Worker secret | Owner admin auth | Generate new token, update `OWNER_ADMIN_TOKEN_HASH`, enter new token in app |
| `CREDENTIAL_ENCRYPTION_KEY` | Worker secret | Encrypt provider credentials at rest | Key-version rotation runbook (§5.4) |
| `OWNER_ADMIN_TOKEN_HASH` | Worker secret | Verify admin token | Regenerate token + hash |
| `CF_ANALYTICS_TOKEN` (optional) | Worker secret | Read-only Cloudflare analytics | Revoke/recreate scoped token |
| `CF_ACCOUNT_ID` (optional) | Wrangler var | Analytics query scope | n/a |

Never committed to git: `.dev.vars`, `.env`, real keys, keystores, `wrangler.toml` secrets. `.gitignore` covers these.

---

## 3. Authentication

### 3.1 External clients (gateway keys)

- Format `rn_` + 32 random bytes base64url (43 chars).
- The Worker computes `SHA-256(key)` and looks it up in `gateway_clients.key_hash` (unique index).
- The database never stores plaintext keys; only the hash, a display fingerprint (`key_prefix` + `key_last4`), and metadata.
- Plaintext is returned exactly once at creation/rotation; the UI warns and offers copy.
- Revoked/disabled keys return the same generic `401 invalid_api_key` (no state leakage).
- Per-key rate limit (default 60/min) protects against abuse.

### 3.2 Owner admin token

- Format `rna_` + 32 random bytes base64url.
- The owner generates it locally and sets **only its SHA-256 hash** as a Worker secret.
- Every `/admin/v1/*` request is verified by hashing the presented token and comparing in constant time with `OWNER_ADMIN_TOKEN_HASH`.
- Tokens are accepted only over HTTPS; no cookies, no query-string tokens.
- On first app launch the token is entered manually and stored in Android Keystore-backed secure storage.

Generation (run locally, never commit the output):

```bash
# 1) Create the admin token (keep this private, paste into the app)
TOKEN="rna_$(openssl rand -base64 32 | tr -d '=' | tr '+/' '-_')"
printf '%s\n' "$TOKEN"

# 2) Compute the hash for the Worker secret
printf '%s' "$TOKEN" | sha256sum
# → set the hash:  pnpm wrangler secret put OWNER_ADMIN_TOKEN_HASH
```

There is **no public/hard-coded admin password**, and no admin token can be recovered from the backend; losing it requires generating a new one.

### 3.3 Separation

- `rn_...` keys are rejected on `/admin/v1/*`.
- `rna_...` tokens are rejected on `/v1/*`.
- Neither is accepted in URL query parameters.

---

## 4. Encryption of provider credentials

### 4.1 Algorithm

- AES-256-GCM via WebCrypto (`crypto.subtle`).
- Key: 32 random bytes, provided as base64 in `CREDENTIAL_ENCRYPTION_KEY` (Worker secret).
- IV: 12 random bytes per encryption operation.
- Additional authenticated data (AAD): `relaynest:credential:<provider_id>:<credential_id>` — binds ciphertext to its row and prevents swapping.
- Stored format: `v1.<iv_base64url>.<ciphertext_base64url>` (ciphertext includes the GCM tag).

### 4.2 Rules

- Decrypt only inside `execution.service` / connection-test service, immediately before the provider call.
- Never include decrypted secrets in logs, errors, responses, audit metadata, or KV.
- Credential list/detail responses include only `label`, `key_fingerprint` (SHA-256 prefix), flags, and timestamps.
- Test connection uses the decrypted secret in memory and discards it after the request.
- Credential deletion removes the ciphertext row; there is no server-side plaintext copy to purge.

### 4.3 Key versions

`credentials.encryption_key_version` records which key encrypted the row. A future rotation can keep an old key available for decryption while re-encrypting rows with the new key. Decryption selects the key by version; unknown versions fail safely (credential marked invalid, never silently used).

### 4.4 Rotation runbook (planned)

1. Generate a new 32-byte key and set `CREDENTIAL_ENCRYPTION_KEY_V2` (Worker secret) alongside the old one.
2. Set `CREDENTIAL_ENCRYPTION_ACTIVE_VERSION=2`.
3. Run the admin-triggered re-encryption job (batched) that decrypts with v1 and re-encrypts with v2.
4. Verify all rows report version 2.
5. Remove the v1 secret.

This job is a Phase 2/3 hardening item; the version column exists from day one so no migration is needed.

---

## 5. Secret redaction

Central redaction utility applied to all logs and safe error metadata:

- Authorization headers, `x-api-key`, `x-goog-api-key`, cookies: always `[REDACTED]`.
- Patterns: values starting with `rn_`, `rna_`, `sk-`, `gsk_`, `AIza`, long base64/hex strings in secret-named fields.
- Provider error bodies are never forwarded raw; only a safe message/code is extracted.
- Request bodies are not logged. If diagnostics need a shape, log field names only.
- `audit_events.safe_metadata_json` contains ids/labels/flags only.

---

## 6. Input validation and SSRF protection

### 6.1 Schema validation

- All bodies validated with zod: types, string lengths, enums, numeric ranges.
- Unknown gateway fields rejected (allowlist), not ignored.
- Conflicting `max_tokens` and `max_completion_tokens` values, or `stream_options` passed when `stream !== true`, are rejected with `400 invalid_request`; unknown `stream_options` keys return `400 unsupported_parameter`.
- Admin JSON shapes are strict; extra fields rejected.
- Text content limited (messages ≤ 200, total text length configurable, default 100k chars).

### 6.2 Body limits

- Gateway: 2 MiB default.
- Admin: 256 KiB default.
- Limit enforced before JSON parse; `413 payload_too_large`.

### 6.3 Provider URL validation (SSRF)

Applied at create/update **and** before every outbound call:

- Scheme must be `https` (http allowed only for `ENVIRONMENT=development` and `localhost`).
- No credentials in URL (`user:pass@`).
- No IP literals (IPv4/IPv6) anywhere; hostnames only.
- Block `localhost`, `*.localhost`, `*.local`, `*.internal`, `*.home.arpa`, `metadata.google.internal`, `169.254.169.254`, and common metadata names.
- Port must be empty or 443 (dev exception for localhost).
- `redirect: 'manual'` on all provider fetches; any 3xx is rejected as a provider error.
- Optional setting: provider hostname allowlist.
- DNS-rebinding cannot be fully prevented from a Worker, so the paired mitigations are: URL rules, redirects disabled, no owner-supplied secrets in headers beyond auth, and the fact that only the owner can configure providers.

### 6.4 Header safety

- Extra provider headers are allowlisted by name pattern; block hop-by-hop and dangerous headers (`host`, `connection`, `content-length`, `transfer-encoding`, `upgrade`, `te`, `trailer`, `proxy-*`, `keep-alive`, `expect`, `cookie`, `set-cookie`, `authorization` unless used by the auth strategy).
- `Set-Cookie` is never forwarded to clients.
- Client-supplied headers are not forwarded to providers.

---

## 7. Rate limiting and abuse protection

All RelayNest **post-auth** and **gateway** rate limiting uses the atomic D1 fixed-window store (`rate_limit_windows`), never `COUNT(*)` over `usage_events` and never KV counters. Unauthenticated `/admin/v1/*` requests **never write to D1**.

### 7.1 Gateway (per RelayNest key)

| Scope | Default | Store |
|---|---|---|
| Per-minute | 60/min (per-key override) | `rate_limit_windows`, scope `gw:<client_id>` (`expires_at = window_end + grace`) |
| Optional daily emergency cap | disabled by default | second atomic window, scope `gw_daily:<client_id>` (`expires_at = utc_day_end + grace`) |

- One UPSERT increments and checks atomically; concurrent requests cannot bypass it, and fallback attempts/retries do not consume extra slots.
- Authentication runs first; validation runs after the limiter, so rejected-by-validation requests still consume a slot (they are real incoming requests).
- Limit-rejected requests do not increment the counter and do not create a `gateway_requests` row; they appear only in Worker logs/analytics.
- Active `gw_daily:` windows carry `expires_at` at the end of the UTC day plus grace buffer (`600 s`), so cron cleanup (`WHERE expires_at < ?`) never removes an active daily cap while cleaning up expired minute windows.
- If the limiter store is unavailable, the gateway **fails closed** with `503 service_unavailable`.
- Cost: one D1 row write per accepted request (two if the optional daily cap is enabled).

### 7.2 Admin (zero-D1-write pre-auth + atomic D1 post-auth)

#### Evaluated Cloudflare Free-Plan options for pre-auth `/admin/v1/*`

1. **D1 per-IP pre-auth window (`admin_ip:` in D1) — Rejected:** Strongly consistent across PoPs, but allows any unauthenticated IP flood or distributed scan to burn D1's Free daily row-write budget and starve the entire gateway (`503`).
2. **KV per-IP counter — Rejected:** Eventual consistency (~60 s) allows races, and KV Free daily write limits (historically ~1k/day) are even easier to exhaust than D1.
3. **Cloudflare Workers Rate Limiting binding (`ratelimit`) — Optional / unverified for Free Plan:** Zero-D1-write edge-local binding if available and Free-plan compatible; **cannot be assumed** until verified against current Cloudflare documentation in Phase 2.
4. **Cloudflare Edge WAF Rule + Worker Bounded In-Memory Pre-Auth Limiter — Chosen v1 design:**

| Layer | Default | Scope / Store | D1 Writes | Purpose |
|---|---|---|---|---|
| Optional Edge WAF / Rate Limit | Owner-configured (Phase 3; **availability/quotas on Free unverified**) | Cloudflare Edge on `/admin/v1/*` | **0** | Drop abusive IP floods at the edge before Worker execution |
| Worker Pre-Auth Per-IP | 300/min (`30/min` missing IP in prod) | Bounded per-isolate in-memory map (`admin_ip:<ip>`) | **0** | Throttle tight single-isolate loops without D1 write exhaustion (**not** global DDoS protection) |
| Token Verification | — | In-memory `SHA-256` + constant-time compare vs Worker secret | **0** | Verify 256-bit `rna_` token with zero DB queries |
| Post-Auth Global | 120/min | Atomic D1 `rate_limit_windows` (`admin:global`) | **1** (accepted only) | Protect D1/admin operations only after valid `rna_` auth |

#### Pre-auth behavior, missing IP handling, and failure modes

- **Bounded memory protection:** The Worker per-isolate map caps tracked IP keys (e.g., max 2,000 entries with expired/oldest eviction) so spoofed or distributed IP floods cannot cause Worker out-of-memory errors.
- **Missing `CF-Connecting-IP`:** In `production`, `X-Forwarded-For` and `X-Real-IP` are **ignored** (spoofable); requests missing `CF-Connecting-IP` share bucket `admin_ip:unknown` with a stricter cap (`admin.missing_ip_rate_limit_per_min`, default `30/min`) and emit a safe warning log. In `development` / `test` (`wrangler dev`, Vitest), fallback order is `CF-Connecting-IP` → `X-Real-IP` / first `X-Forwarded-For` → `admin_ip:local` at `admin.ip_rate_limit_per_min` (`300/min`).
- **When Edge rate limiting is unavailable or unconfigured:** Pre-auth **fails open at the edge layer** (does not block the owner in `wrangler dev`, tests, or Free plans without WAF rules) and falls back to the Worker's bounded per-isolate IP limiter plus 256-bit `rna_` constant-time verification. Alternative fail-closed / `ratelimit`-binding options are listed in `docs/09-risks-decisions.md` (`D16`) for owner approval.
- **Post-auth fail-closed:** `admin:global` in D1 runs **only after** `rna_` verification succeeds and **fails closed** (`503 service_unavailable`) if D1 is unreachable.
- **Known limitations:** The Worker in-memory pre-auth limiter is per-isolate (not globally shared across Cloudflare PoPs and resets on cold start). **It is NOT global DDoS protection and does NOT prevent distributed Worker invocation exhaustion** unless a Cloudflare Edge WAF rule drops floods first — and Cloudflare Edge WAF availability/quotas on the Free plan as well as Workers `ratelimit` binding compatibility remain **unverified Phase 2/3 checks** (never claimed available on Free without evidence). It never weakens security against brute force because `rna_` has 256 bits of entropy, and it guarantees **0 D1 writes** from unauthenticated traffic.
- **Isolation:** Admin buckets are independent from gateway key quotas; admin traffic never consumes gateway limits.

### 7.3 Provider limits

- Provider rate limits are handled separately by credential cooldown and provider circuit breakers (`docs/06-routing.md`).
- RelayNest never bypasses provider limits, never pools credentials to evade them, and treats provider `Retry-After`/documented reset data as authoritative.
- Cloudflare-level WAF/rate limiting is optional defense in depth; RelayNest's own limiter is authoritative for its keys.
- Fixed-window limitation: a burst of up to ~2× the configured rate is possible across a 60 s boundary. This is documented; Phase 2 must reproduce it in tests before any enforcement claim. No sliding-window log is kept in v1 to avoid per-request row growth.

---

## 8. CORS and browser exposure

- No CORS headers by default; the Android app and SDK clients are native.
- If browser use is ever required, an explicit allowlist setting will be added; wildcard CORS will not be enabled.
- No cookies, no browser session auth, no CSRF surface.

---

## 9. Audit logging

Write endpoints (`POST/PATCH/DELETE` under `/admin/v1`) record:

```json
{ "actor": "owner", "action": "provider.create", "resource_type": "provider",
  "resource_id": "…", "safe_metadata_json": "{\"name\":\"Groq\"}", "created_at": 1765284000000 }
```

Never recorded: secrets, tokens, credential ciphertext, raw provider bodies, full request payloads.

Audit retention default 180 days, configurable.

---

## 10. Backup and restore security

- Default export contains **non-secret configuration only**: providers, models, policies, settings, key labels (no hashes, no plaintext keys).
- Encrypted full backup (optional, later Phase 3):
  - Owner sets a backup password (never stored).
  - Key derivation: PBKDF2-SHA256, random 16-byte salt, 210 000 iterations → 256-bit key.
  - AES-256-GCM with random 12-byte IV.
  - Format: `rnbackup1.<salt>.<iv>.<ciphertext>` (base64url parts).
  - Passwords/keys are never logged or stored; a lost password makes the backup unrecoverable (documented in the UI).
- Import validates schema version, sizes, enums, and duplicates; preview/dry-run supported; failures roll back within a D1 batch.

---

## 11. Cloudflare-side security

- Use a dedicated Cloudflare API token for deployment with the minimum scopes needed.
- Analytics token (optional) is `Account Analytics:Read` only, stored as a Worker secret, never in the APK.
- No Cloudflare account-wide API key is ever used.
- Worker secrets are set via `wrangler secret put`; `.dev.vars` stays local and git-ignored.
- Billing safeguards: no paid bindings/services in v1; plan status is visible in the app but never auto-upgraded.

---

## 12. Android app security

- Only the admin token is stored on-device, in Keystore-backed secure storage (`flutter_secure_storage`).
- `android:allowBackup="false"` for the app so the token is not cloud-backed (Phase 3).
- No provider keys, no RelayNest key plaintext after the one-time reveal screen, no chat data.
- Screenshot protection for the one-time key reveal screen (FLAG_SECURE) is a Phase 3 nice-to-have; documented as optional.
- Logout clears the token; re-login requires pasting the token again.
- The APK is built from a private repo via GitHub Actions; release signing keys are stored as encrypted GitHub secrets, never committed.

---

## 13. Dependency and supply-chain policy

- Minimal runtime dependencies (`hono`, `zod` only at Phase 1 design).
- Lockfiles committed; versions pinned; `pnpm audit` in CI.
- No dependency with post-install scripts executing network operations.
- Dependabot/renovate optional later; security updates reviewed manually.
- No telemetry or third-party analytics SDKs in the mobile app.

---

## 14. Incident runbooks (summary)

| Incident | Action |
|---|---|
| Provider key leaked | Delete credential in app, create new key at provider, re-add; check audit/usage for misuse |
| RelayNest key leaked | Revoke key, create new key, update clients |
| Admin token leaked | Generate new `rna_` token, update `OWNER_ADMIN_TOKEN_HASH` secret, update app |
| Encryption key leaked | Rotate keys (§4.4) and rotate all provider credentials |
| Cloudflare token leaked | Revoke token in Cloudflare dashboard; create scoped replacement |
| Suspected abuse | Check `gateway_requests` by client/model and `usage_events` by provider, revoke keys, lower rate limits, disable providers; rate-limited rejections appear in Worker logs/analytics. For `/admin/v1/*` pre-auth floods, enable/tighten a Cloudflare Edge WAF rule (0 D1 writes consumed by pre-auth traffic) |
| D1 data loss/corruption | Restore from backup/export; never claim saved data without verification |
