PROJECT BUILD SPECIFICATION
Project Name: RelayNest
Tagline: One Gateway. Multiple AI Providers. Full Control.
Document Type: Master Engineering Prompt for DeepSeek
Target: Lightweight Android API Management App + Cloud API Aggregator
Primary User: Single owner/operator
Future Direction: Architected for multi-user expansion, but multi-user features are NOT part of the initial release.

============================================================
0. ROLE AND EXECUTION RULES
============================================================

Act as a senior software architect, backend engineer, Android engineer, security engineer, and QA lead.

Build this project carefully and incrementally. Reliability and correctness are more important than speed or visual effects.

CRITICAL RULES:
1. Do not skip requirements, invent provider capabilities, or silently change the architecture.
2. Do not generate a fake/demo implementation and describe it as production-ready.
3. Do not hard-code provider quotas, rate limits, reset times, model names, or pricing as if they were guaranteed facts.
4. Provider limits and Cloudflare limits can change. Make limits configurable and obtain live/official data where supported.
5. Distinguish clearly between:
   - Provider-reported quota/usage
   - Cloudflare-reported usage
   - Locally estimated usage
   - Unknown/unavailable values
   Never present estimates as official remaining quota.
6. Never automatically switch to a paid plan, paid provider, paid model, or paid resource. Paid usage must be disabled by default and must require an explicit owner action.
7. Never bypass provider rate limits, account restrictions, anti-abuse controls, or Terms of Service. Multiple credentials may be managed only where their use is permitted by the relevant provider.
8. Do not expose provider API keys in the APK, logs, analytics, client responses, or public repository.
9. Do not put Cloudflare account tokens or privileged Cloudflare credentials in the APK.
10. Do not make the mobile app responsible for hosting a 24/7 server. The backend is deployed to Cloudflare; the app is only a management client.
11. Before writing the full implementation, produce the architecture, dependency map, data model, API contract, deployment plan, and test plan. Identify any ambiguity rather than guessing.
12. Implement in phases. After each phase, run the relevant tests and report exactly what passed, failed, or remains incomplete.
13. Keep the Android app lightweight. There must be NO AI chat interface, no chat history, no prompt composer, and no conversational UI.
14. Do not add unrelated features, subscriptions, ads, social features, or unnecessary libraries.
15. If a requested feature cannot be implemented reliably using an official provider API, show it as “Not available from provider” or “Estimated”; do not fake it.

============================================================
1. PRODUCT VISION
============================================================

Create “RelayNest”, a lightweight Android application for managing a unified AI API gateway.

The system combines multiple AI API providers behind one stable API base URL. The Android app is a control panel only. It allows the owner to configure providers, credentials, models, routing policies, and monitor usage.

The system must support:
- Custom provider configuration
- Multiple permitted credentials/accounts under one provider
- Model configuration
- Unified API gateway
- Automatic provider/key selection
- Rate-limit/error fallback
- Usage and quota monitoring
- Cloudflare hosting usage monitoring
- Warnings before configured limits are reached
- Configuration backup and restore
- Secure credential handling
- A future-compatible architecture for multiple users, without implementing user registration/login in v1

The owner will use the system primarily from their own Android phone.

============================================================
2. PRODUCT NAME AND BRANDING
============================================================

App name: RelayNest
Tagline: One Gateway. Multiple AI Providers. Full Control.

Brand direction:
- Modern, minimal, technical, trustworthy.
- Lightweight visual identity suitable for a small Android app.
- Suggested logo: a central gateway/node connected to three smaller provider nodes, forming a clean network symbol.
- Use a simple geometric icon; avoid robot faces, chat bubbles, or copied provider logos.
- App icon must remain legible at small sizes.
- Suggested colors: deep navy/charcoal background, cyan or teal accent, neutral white/grey text.
- Provide light and dark themes.
- Use original branding only. Do not imitate Cloudflare, OpenRouter, Groq, Gemini, or other provider trademarks.

============================================================
3. HIGH-LEVEL ARCHITECTURE
============================================================

Use a client-server architecture:

A. Android management application
- Flutter
- Lightweight screens and forms
- Calls only the RelayNest backend for management and gateway operations
- Does not store provider API keys in plain text
- Does not call AI providers directly

B. Backend API gateway
- Cloudflare Workers
- TypeScript
- Modular provider adapter layer
- Routing engine
- Credential pool manager
- Usage and health tracking
- Authentication for the owner’s app and external API clients
- Strict request validation and error normalization

C. Persistent storage
- Cloudflare D1 for relational configuration, provider records, credential metadata, routing policies, usage summaries, and audit records.
- Cloudflare KV only for suitable cache/configuration use cases where its consistency and limits are acceptable.
- Cloudflare Secrets / Worker secrets for deployment-level secrets.
- If user-supplied provider credentials must be stored in D1, encrypt them before storage using a server-side encryption key held as a Worker secret. Never store plaintext credentials.
- Do not assume KV is suitable for secrets or strongly consistent counters.

D. Monitoring
- Cloudflare Workers observability/analytics where available
- Cloudflare platform usage data where accessible through supported APIs
- Internal counters for gateway-observed requests and token usage
- D1/KV operation counters for the app’s own operations
- Clearly label the source and confidence of every metric

IMPORTANT:
The Android app is not a server. It does not need to remain open. Cloudflare runs the deployed Worker when requests arrive. No phone or personal computer needs to stay on 24/7.

============================================================
4. REQUIRED APPLICATION SECTIONS
============================================================

The Android app must contain these sections only where useful:

4.1 Dashboard
- Total configured providers
- Enabled providers
- Total credential entries
- Healthy, degraded, rate-limited, and disabled providers
- Recent gateway requests
- Estimated/observed token usage
- Hosting usage overview
- Warning and critical alerts
- Last successful backend health check
- Last metrics refresh time

4.2 Provider Manager
- Add custom provider
- Edit provider
- Delete provider
- Enable/disable provider
- Test connection
- View provider health
- View supported API format
- Configure provider base URL
- Configure provider-specific headers
- Configure model list
- Configure request path and API format where needed
- Set provider priority
- Set fallback eligibility
- Show provider-specific documentation URL (optional)

4.3 Credential / Account Manager
- Add multiple credentials for the same provider, where permitted by provider rules
- Assign a friendly label to each credential (e.g. “My OpenRouter key 1”)
- Never show the full stored key after saving; show only a masked value and a short fingerprint
- Test credential
- Enable/disable credential
- Revoke/delete credential from RelayNest storage
- Record last-used time and last error
- Track usage per credential when observable
- Never assume separate credentials have additive or transferable quotas
- Never rotate credentials to evade a provider’s limits or account restrictions

4.4 Model Manager
- Add/edit/remove model IDs
- Associate models with a provider and credential eligibility policy
- Mark model as free/paid/unknown based on owner-configured metadata and/or verified provider information
- Default to “unknown” if pricing cannot be verified
- Optional context-length metadata, but do not invent it
- Model availability test
- Allow an alias such as “auto” only as a RelayNest routing alias, not as a real provider model ID

4.5 Routing Settings
- Auto routing on/off
- Manual provider/model selection
- Provider priority order
- Credential selection policy
- Round-robin selection among eligible credentials
- Least-recently-used or least-observed-usage policy
- Fallback on retryable errors
- Per-provider retry limits
- Request timeout
- Cooldown after rate-limit response
- Circuit breaker for repeatedly failing providers
- Maximum fallback attempts
- Prevent retry loops
- Do not retry non-retryable client errors
- Never silently route a paid model/provider when free-only mode is enabled

4.6 Usage Monitor
For each provider, model, and credential where possible:
- Request count
- Successful request count
- Failed request count
- Rate-limit response count
- Input tokens
- Output tokens
- Total tokens
- Last used time
- Last error
- Provider-reported limits, if available
- Locally observed usage
- Reset time, only if confirmed by provider
- Remaining quota, only if directly reported or accurately calculable from a verified limit

4.7 Hosting Monitor
Show Cloudflare hosting usage separately from AI provider usage.

Track/display, where data is available:
- Workers request count
- Worker errors
- Worker CPU time/duration metrics where supported
- D1 storage and operations
- KV storage and operations
- Current plan
- Configured plan limits
- Usage percentage
- Remaining quota, only when a reliable limit and usage measurement are available
- Metrics source
- Last updated timestamp
- Reset time, only where the platform documents it

Do not assume every Cloudflare resource exposes exact real-time remaining quota through an API. Some metrics may be delayed, sampled, unavailable, or visible only in the Cloudflare dashboard. For each metric use one of these statuses:
- LIVE / PROVIDER-REPORTED
- CLOUDFLARE-REPORTED
- LOCALLY-OBSERVED
- ESTIMATED
- UNAVAILABLE

If exact Cloudflare usage cannot be obtained programmatically, show a link/instruction to the Cloudflare dashboard and label the app-side value as an estimate. Never fabricate a number.

4.8 Alerts
Configurable thresholds, default:
- 70%: Notice
- 80%: Warning
- 90%: Critical
- 95%: Emergency warning
- 100%: Limit reached

These are RelayNest warning thresholds, not provider or Cloudflare rules.

Alerts should cover:
- Provider rate limit
- Credential failure
- Provider unavailable
- Usage threshold reached
- Cloudflare resource threshold reached
- Database/storage issue
- Backend health check failure
- Invalid model or unsupported API format

4.9 Settings
- Backend URL
- App authentication credential management
- Routing defaults
- Free-only mode (ON by default)
- Warning thresholds
- Metrics refresh interval
- Request timeout
- Backup/export
- Restore/import
- App theme
- About/version
- Diagnostics and safe log export

============================================================
5. FEATURES EXPLICITLY EXCLUDED FROM V1
============================================================

Do NOT build:
- AI chat UI
- Chat history
- Prompt composer
- Image generation UI
- Voice chat
- Public user registration
- Public user login
- Social sharing
- Subscription/payment system
- Advertising
- Public provider marketplace
- Unnecessary background services
- A local 24/7 server on Android
- A paid plan auto-upgrade mechanism

The backend should be designed so multi-user support can be added later, but do not build a full multi-user product now.

============================================================
6. CUSTOM PROVIDER CONFIGURATION
============================================================

Provider configuration must be modular and validated.

Minimum fields:
- Provider display name
- Provider identifier (unique internal ID)
- Base URL (HTTPS required in production)
- API format / adapter type
- Authentication method
- API key or credential reference
- Default request path, if required
- Custom headers
- Model IDs
- Enabled/disabled status
- Priority
- Timeout
- Retry policy
- Fallback eligibility
- Free/paid/unknown classification per model, where configured

Supported adapter types should include:
1. OpenAI-compatible Chat Completions style API
2. OpenAI-compatible Responses API only if implemented and tested separately
3. Gemini-style API only if implemented and tested separately
4. Generic custom HTTP adapter with explicit request/response mapping

Do not claim universal compatibility. Providers differ in endpoints, authentication, request bodies, streaming formats, model IDs, error responses, and usage reporting.

For every adapter:
- Implement request translation
- Implement response translation
- Implement streaming only if fully supported and tested
- Implement error normalization
- Extract token usage when returned
- Detect rate limits from documented status codes/headers
- Preserve provider request IDs where safe
- Add unit tests with mocked responses

============================================================
7. UNIFIED API GATEWAY CONTRACT
============================================================

Provide one stable base URL, for example:

https://<owner-domain-or-worker-subdomain>/v1

Expose only endpoints that are implemented and tested. Initial target:
- POST /v1/chat/completions (OpenAI-compatible gateway)
- GET /v1/models
- GET /health
- GET /v1/health (if needed)
- Optional owner-only management endpoints under a separate protected namespace

The gateway must accept:
- RelayNest API key (not the provider API key)
- model name or “auto”
- messages/request payload
- supported optional parameters
- streaming flag only if streaming is implemented

Security:
- External client sends a RelayNest-issued API key.
- Backend authenticates the RelayNest key.
- Backend selects provider credentials internally.
- Provider keys are never returned to the caller.
- Management endpoints require a separate owner authentication mechanism.
- Do not use one public, hard-coded admin password.
- Apply request size limits, validation, rate limiting, and abuse protection.
- Do not expose internal provider error details or secrets.

Model routing:
- “auto” selects from eligible models according to routing policy.
- Explicit model ID selects the configured provider/model mapping.
- If model mapping is ambiguous, return a clear error rather than guessing.
- GET /v1/models must list only models enabled for the caller and current routing configuration.

Error handling:
Return normalized, documented errors with:
- error code
- safe message
- retryable true/false
- provider/model reference when safe
- request/correlation ID

Never include API keys, secret headers, encryption keys, or raw sensitive provider payloads in errors.

============================================================
8. ROUTING, FAILOVER, AND MULTI-CREDENTIAL LOGIC
============================================================

Implement a deterministic routing engine.

Suggested flow:
1. Authenticate the RelayNest client.
2. Validate request size and schema.
3. Resolve requested model or “auto”.
4. Build eligible provider/model/credential candidates.
5. Remove disabled, unhealthy, cooling-down, unsupported, or disallowed paid candidates.
6. Select candidate according to configured strategy.
7. Send request through the correct adapter.
8. Record request outcome and usage.
9. If a retryable failure occurs, apply bounded fallback.
10. Return normalized response.
11. Stop after the configured maximum attempts.

Fallback-eligible conditions may include:
- Provider rate limit (e.g. 429)
- Provider temporary unavailability (selected 5xx responses)
- Connection timeout
- Temporary network failure

Do not automatically fallback for:
- Invalid client request
- Unsupported parameters
- Invalid model
- Authentication error caused by the RelayNest client
- Policy/security rejection
- Non-retryable provider errors

Credential pool:
- Multiple credentials may be stored for a provider if provider terms permit.
- Each credential has its own health and observed usage record.
- Round robin is an optional distribution policy, not a way to bypass limits.
- If a credential returns a rate-limit response, mark it cooling down according to response headers/documented reset data when available.
- Do not assume quota reset time if the provider does not report it.
- Never repeatedly retry the same failed credential in a loop.
- Never combine or advertise separate account quotas as one guaranteed quota.
- Do not use credentials belonging to another person without explicit authorization.
- Respect provider account restrictions and anti-abuse rules.

Idempotency:
- Do not automatically replay requests that may have side effects unless safe.
- For chat completion-style inference, retry only within a bounded policy and warn that a retry may incur another provider request if the first provider processed it but the response was lost.
- Avoid duplicate usage accounting where possible.

============================================================
9. USAGE ACCOUNTING AND QUOTA ACCURACY
============================================================

This is a critical reliability requirement.

Keep separate measurements:
A. Gateway-observed requests
B. Provider-reported token usage
C. Locally estimated token usage (only if provider does not return usage)
D. Provider-reported quota/rate limit
E. Cloudflare-reported platform usage
F. RelayNest’s own D1/KV operation counters

For each number store:
- value
- unit
- source
- timestamp
- confidence/status
- applicable period
- reset time, if confirmed

Do not show a single “remaining quota” number unless it is based on a verified limit and reliable usage measurement.

If provider does not expose quota:
- show “Quota not exposed by provider”
- show locally observed request/token usage
- do not infer official remaining quota

Token accounting:
- Prefer provider-returned usage fields.
- Support provider-specific usage field mappings.
- If estimating tokens, label as estimate and explain the method.
- Do not treat characters or words as exact tokens.
- Record prompt/input and completion/output tokens separately where possible.

Cloudflare usage:
- Do not hard-code old Free Plan limits into the app.
- Use current official plan information and platform APIs where available.
- Make limits configurable and timestamp the last verification.
- If Cloudflare Analytics data is delayed or unavailable, display “Data delayed/unavailable”.
- Do not claim exact remaining quota if Cloudflare does not expose it.
- Do not rely only on the gateway’s own request counter to represent all Worker requests, because health checks, management calls, retries, and other routes may also consume Worker requests.
- Make a clear distinction between Worker requests, subrequests, CPU time, D1 operations, KV operations, and storage capacity.

============================================================
10. CLOUDFLARE DEPLOYMENT AND COST SAFETY
============================================================

Use Cloudflare Workers as the serverless backend. Do not require a machine or phone to run continuously.

Use:
- Cloudflare Workers for API gateway
- D1 for relational data
- KV only where appropriate
- Worker Secrets for deployment secrets
- Cloudflare observability/analytics where available

Deployment must be documented step by step.

Free-first requirement:
- Design for Cloudflare Free plan where technically feasible.
- Verify current plan limits from official Cloudflare documentation at implementation time.
- Do not assume plan limits are permanent.
- Do not enable paid services by default.
- Do not automatically upgrade, subscribe, or purchase.
- Avoid paid-only features in the required v1 path.
- If a feature requires a paid plan, identify it clearly and provide a free alternative or mark it optional.
- Configure billing safeguards where available.
- Do not promise that every workload will remain free under all usage patterns.

Quota handling:
- Track resource usage and warn before limits.
- If the exact quota is unavailable through an API, show the Cloudflare dashboard as the source of truth.
- At configured emergency thresholds, reduce nonessential polling/logging and protect capacity for gateway traffic.
- Do not claim the app can prevent all platform-level quota exhaustion.
- If the Free Plan limit is reached, return a safe service-unavailable/limit-reached response. Do not silently incur charges.

Do not create multiple Cloudflare accounts as a quota-evasion mechanism. Do not build automatic cross-account quota pooling. A future multi-environment deployment may be supported for legitimate redundancy, but it must comply with Cloudflare terms and must not be presented as a way to multiply Free Plan quotas.

============================================================
11. SECURITY REQUIREMENTS
============================================================

Security is mandatory.

- HTTPS only in production.
- Strong owner authentication.
- Separate owner management token from external RelayNest API keys.
- Generate cryptographically secure RelayNest client keys.
- Store only a hash of RelayNest client keys where practical; show plaintext only once at creation.
- Encrypt provider credentials at rest using authenticated encryption (e.g. AES-GCM) with encryption key stored as a Worker secret.
- Include key versioning and a rotation procedure.
- Never log plaintext provider keys or authorization headers.
- Redact sensitive request fields.
- Validate URLs to reduce SSRF risk.
- Restrict custom headers to safe configurable values; block dangerous hop-by-hop headers.
- Prevent arbitrary internal network access.
- Apply payload size limits.
- Apply per-client rate limits.
- Add CORS restrictions for management APIs where relevant.
- Add audit logs for configuration changes without recording secrets.
- Secure backup exports; never export plaintext secrets by default.
- Provide a safe credential deletion/revocation workflow.
- Use least-privilege Cloudflare tokens for deployment.
- Never place Cloudflare API tokens in the APK.
- Add dependency scanning and keep dependencies minimal.

============================================================
12. DATA MODEL
============================================================

Design and document D1 schema with migrations. Suggested tables:

providers:
- id
- name
- base_url
- adapter_type
- auth_type
- enabled
- priority
- timeout_ms
- fallback_enabled
- created_at
- updated_at

credentials:
- id
- provider_id
- label
- encrypted_secret
- key_fingerprint
- enabled
- health_status
- cooldown_until
- last_used_at
- last_error_code
- created_at
- updated_at

models:
- id
- provider_id
- model_id
- display_name
- cost_class (free/paid/unknown)
- enabled
- metadata_json
- created_at
- updated_at

routing_policies:
- id
- name
- selection_strategy
- free_only
- max_fallback_attempts
- request_timeout_ms
- retry_policy_json
- created_at
- updated_at

gateway_clients:
- id
- label
- key_hash
- enabled
- created_at
- last_used_at

usage_events:
- id
- request_id
- provider_id
- credential_id
- model_id
- status
- input_tokens
- output_tokens
- total_tokens
- token_source
- duration_ms
- error_code
- created_at

usage_daily:
- date
- provider_id
- credential_id
- request_count
- success_count
- failure_count
- input_tokens
- output_tokens
- total_tokens

hosting_metrics:
- id
- metric_name
- metric_value
- unit
- source
- status
- period_start
- period_end
- observed_at

audit_events:
- id
- actor
- action
- resource_type
- resource_id
- safe_metadata_json
- created_at

This schema is a starting point. Review indexes, foreign keys, retention, privacy, and D1 limits before finalizing. Do not store unnecessary personal data.

============================================================
13. BACKEND MODULE STRUCTURE
============================================================

Use a modular, maintainable folder structure similar to:

backend/
  src/
    index.ts
    routes/
      health.routes.ts
      gateway.routes.ts
      models.routes.ts
      admin.providers.routes.ts
      admin.credentials.routes.ts
      admin.models.routes.ts
      admin.usage.routes.ts
      admin.hosting.routes.ts
      admin.settings.routes.ts
    adapters/
      adapter.interface.ts
      openai-compatible.adapter.ts
      gemini.adapter.ts
      generic-http.adapter.ts
    services/
      provider.service.ts
      credential.service.ts
      model.service.ts
      routing.service.ts
      fallback.service.ts
      usage.service.ts
      quota.service.ts
      hosting-metrics.service.ts
      encryption.service.ts
      auth.service.ts
      health.service.ts
    repositories/
      providers.repository.ts
      credentials.repository.ts
      models.repository.ts
      usage.repository.ts
      settings.repository.ts
    middleware/
      auth.middleware.ts
      rate-limit.middleware.ts
      validation.middleware.ts
      request-id.middleware.ts
      error.middleware.ts
    schemas/
    utils/
    migrations/
  tests/
  wrangler.toml
  package.json
  tsconfig.json
  README.md
  .dev.vars.example

Never commit .dev.vars, real API keys, Cloudflare secrets, or production credentials.

============================================================
14. ANDROID APP STRUCTURE
============================================================

Use Flutter with a small dependency footprint.

Suggested structure:

mobile/
  lib/
    main.dart
    app/
      app.dart
      routes.dart
      theme.dart
    core/
      api/
      auth/
      security/
      models/
      utils/
    features/
      dashboard/
      providers/
      credentials/
      models/
      routing/
      usage/
      hosting_monitor/
      alerts/
      settings/
      backup_restore/
    shared/
      widgets/
      components/
  test/
  pubspec.yaml

UI requirements:
- Responsive Android layout
- Simple navigation
- Fast loading
- No chat screen
- No heavy animations
- No unnecessary background polling
- Refresh button and configurable refresh interval
- Show stale-data timestamp
- Clear error/loading/empty states
- Confirm destructive actions
- Mask secrets
- Do not store provider keys in ordinary local preferences
- Store only the minimum owner session material using Android secure storage
- If the app is reinstalled, the backend configuration must remain intact

============================================================
15. BACKUP AND RESTORE
============================================================

Provide:
- Export non-secret configuration
- Optional encrypted full backup, only after the owner sets a backup password
- Import with schema/version validation
- Preview before applying imported configuration
- Duplicate detection
- Rollback if import fails
- Never export plaintext provider keys by default
- Document that a lost encryption key/password may make an encrypted backup unrecoverable

============================================================
16. RELIABILITY AND FAILURE BEHAVIOR
============================================================

The system must fail safely.

Examples:
- Backend unavailable: show connection error; do not erase configuration.
- Provider unavailable: try eligible fallback within the configured maximum.
- All providers unavailable: return normalized error.
- Invalid API key: disable or flag the affected credential; do not expose the secret.
- Rate limited: apply cooldown using documented reset data if available.
- D1 unavailable: avoid pretending that data was saved; return safe error.
- KV unavailable: use a safe fallback only if correctness is not compromised.
- Metrics unavailable: show unavailable/stale, not zero.
- Unknown quota: show unknown, not 100% remaining.
- Free-only mode: never choose a paid/unknown model unless the owner explicitly changes the policy.
- Cloudflare quota exhausted: stop safely; never auto-upgrade or incur charges.
- App offline: display last cached metrics with the timestamp and “stale” label.

Use:
- Bounded retries
- Exponential backoff with jitter where appropriate
- Circuit breakers
- Request IDs
- Structured safe logs
- Timeouts
- Schema validation
- Database migrations
- Graceful degradation

Do not let monitoring failures take down the core gateway. Monitoring should be best-effort and isolated from the inference request path wherever possible.

============================================================
17. TESTING REQUIREMENTS
============================================================

Create automated tests before calling the project complete.

Backend tests:
- Provider CRUD
- Credential encryption/decryption
- Secret redaction
- Authentication
- OpenAI-compatible adapter request/response mapping
- Other adapters independently
- Model listing
- Auto routing
- Manual routing
- Round robin
- Least-used strategy
- Rate-limit fallback
- Timeout fallback
- Non-retryable error handling
- Retry cap / no infinite loop
- Free-only enforcement
- Usage accounting
- Unknown quota display
- Metrics stale/unavailable handling
- D1 migration tests
- Request validation
- SSRF protection
- Rate limiting

Mobile tests:
- Provider add/edit/delete
- Credential masking
- Connection test
- Routing configuration
- Usage dashboard
- Hosting dashboard
- Alert thresholds
- Backup/restore validation
- Offline/stale metrics
- Authentication expiry

Integration tests:
- APK/backend authentication
- Backend/provider mock integration
- One provider succeeds
- First provider rate-limited and fallback succeeds
- All providers fail safely
- Provider usage reported correctly
- Cloudflare metrics unavailable without crashing the app

Use mock provider servers for tests. Never use real provider keys in automated tests or screenshots.

============================================================
18. IMPLEMENTATION PHASES
============================================================

Do not attempt to generate the entire project in one uncontrolled code dump. Build in these phases:

PHASE 1 — Architecture and contracts
- Confirm stack and deployment model
- Draw architecture and request flow
- Define endpoint contracts
- Define adapter interface
- Define D1 schema and migrations
- Define security model
- Define quota/metrics truth model
- List known limitations

PHASE 2 — Backend foundation
- Create Worker project
- Add environment configuration
- Add health endpoint
- Add authentication
- Add D1 migrations
- Add encryption service
- Add safe error handling and request IDs

PHASE 3 — Provider and credential management
- Provider CRUD
- Credential CRUD
- Encryption at rest
- Connection testing
- Model configuration
- Validation and audit events

PHASE 4 — Gateway and adapters
- Implement first OpenAI-compatible adapter
- Implement /v1/models
- Implement /v1/chat/completions
- Add request/response normalization
- Add provider-specific usage extraction
- Add mock tests

PHASE 5 — Routing and fallback
- Auto routing
- Manual routing
- Credential selection
- Rate-limit cooldown
- Circuit breaker
- Bounded fallback
- Free-only protection
- No quota-evasion behavior

PHASE 6 — Usage and hosting monitoring
- Gateway request/token counters
- Provider usage status
- Cloudflare metrics integration where officially supported
- D1/KV usage tracking
- Data source labels
- Stale/unavailable states
- Warning thresholds
- Dashboard links for metrics not exposed by APIs

PHASE 7 — Flutter management app
- Dashboard
- Provider Manager
- Credential Manager
- Model Manager
- Routing Settings
- Usage Monitor
- Hosting Monitor
- Alerts
- Settings
- Backup/restore

PHASE 8 — Deployment
- Create Cloudflare resources
- Configure secrets securely
- Apply migrations
- Deploy Worker
- Configure app backend URL
- Test health and gateway endpoints
- Build Android APK
- Provide install instructions

PHASE 9 — Hardening and release
- Full automated test suite
- Security review
- Rate-limit/fallback review
- Free-plan cost-safety review
- Performance review
- Documentation
- Release checklist

At the end of each phase, provide:
- Files created/modified
- Commands to run
- Tests performed
- Test results
- Known limitations
- Exact next step

============================================================
19. REQUIRED DELIVERABLES
============================================================

Deliver:
1. Complete backend source code
2. Complete Flutter Android application source code
3. D1 SQL migrations
4. Provider adapter interface and implemented adapters
5. Environment variable example file with placeholders only
6. Wrangler configuration
7. Automated tests
8. README with exact setup instructions
9. Cloudflare deployment guide
10. Android APK build guide
11. API documentation with request/response examples
12. Security and secret-management guide
13. Backup/restore guide
14. Troubleshooting guide
15. Known limitations list

Do not claim that an APK or backend is complete unless it has actually been built and tested. If you cannot execute a build, say so clearly and provide exact commands for the owner to run.

============================================================
20. ACCEPTANCE CHECKLIST
============================================================

The project is accepted only when all applicable items are satisfied:

[ ] Android app has no AI chat interface.
[ ] Android app is a management client, not a server.
[ ] Backend works independently of the phone being online.
[ ] One stable RelayNest API base URL is available.
[ ] External client uses a RelayNest API key, not a provider key.
[ ] Provider keys never appear in APK source or client responses.
[ ] Custom providers can be added and tested.
[ ] Multiple permitted credentials can be managed per provider.
[ ] Provider adapters are modular.
[ ] Model list is configurable.
[ ] Auto and manual routing work.
[ ] Fallback is bounded and does not loop.
[ ] Rate-limit cooldown is handled safely.
[ ] Free-only mode prevents unintended paid routing.
[ ] Provider-reported usage is distinguished from estimates.
[ ] Cloudflare usage is distinguished from local counters.
[ ] Unknown metrics are shown as unknown/unavailable, not fabricated.
[ ] Hosting warning thresholds work.
[ ] Metrics failures do not crash the gateway.
[ ] Configuration persists in backend storage.
[ ] Backup/restore validates data and protects secrets.
[ ] No automatic paid upgrade or charge is possible by default.
[ ] Deployment instructions are reproducible.
[ ] Tests pass or remaining failures are explicitly documented.

============================================================
21. FIRST RESPONSE REQUIRED FROM YOU
============================================================

Before generating code, respond with these items:

A. Your understanding of the project in your own words.
B. Final architecture diagram (text diagram is acceptable).
C. Complete request flow from Android app to backend to provider and back.
D. Proposed D1 schema and migration plan.
E. Provider adapter interface design.
F. Security and secret-storage design.
G. Cloudflare usage/metrics plan, including which metrics are official, local, estimated, or unavailable.
H. List of implementation risks and how you will prevent failures.
I. Exact phased implementation plan.
J. Any decisions that genuinely require owner confirmation.

Do not start dumping all source files until the architecture and contracts have been reviewed. If something is technically impossible or unsupported, explain it and propose a safe alternative instead of pretending it works.

FINAL PRIORITY:
Correctness > reliability > security > maintainability > lightweight mobile experience > visual polish.
