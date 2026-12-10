# RelayNest — Provider Adapter Architecture

- **Document:** Phase 1 design deliverable
- **Status:** Draft for owner review
- **Date:** 2026-12-09

---

## 1. Purpose

An adapter translates RelayNest's normalized chat request into a provider-specific HTTP call, and translates the provider's response, stream, usage, and errors back into RelayNest's normalized shapes. Adapters contain **no storage access and no secrets logging**.

Initial adapters:

1. `openai_compatible` — OpenRouter, Groq, Cerebras (and most future providers)
2. `gemini` — Google Generative Language API (native format)
3. `generic_http` — owner-defined request/response mapping, experimental

The spec's OpenAI **Responses API** adapter is intentionally out of scope for v1; it would be a separate adapter only if implemented and tested.

---

## 2. Normalized types (design)

```ts
export type AdapterType = 'openai_compatible' | 'gemini' | 'generic_http';

export interface NormalizedChatRequest {
  model: string;                    // resolved upstream model id
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  temperature?: number;
  topP?: number;
  maxTokens?: number;               // normalized from max_tokens / max_completion_tokens (conflicts rejected upstream)
  stop?: string[];
  presencePenalty?: number;
  frequencyPenalty?: number;
  seed?: number;
  stream: boolean;
  includeUsage: boolean;            // true only if stream = true and stream_options.include_usage = true
  user?: string;
}

export interface AdapterExecutionContext {
  provider: {
    id: string;
    baseUrl: string;
    authType: 'bearer' | 'x_goog_api_key' | 'custom_header';
    authHeaderName?: string | null;
    requestPath?: string | null;
    extraHeaders: Record<string, string>;
    timeoutMs: number;              // effective per-attempt timeout = min(providers.timeout_ms [60 s default, 1–120 s], remaining overall budget [60 s default, 5–120 s], verified platform cap)
  };
  credential: { plaintextSecret: string };
  requestId: string;
}

export interface ProviderCall {
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  body: unknown;
}

export interface UsageReport {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  source: 'provider_reported' | 'unavailable';
}

export interface NormalizedChoice {
  index: number;
  role: 'assistant';
  content: string;
  finishReason: string | null;
}

export interface NormalizedChatResult {
  id: string;
  upstreamModel: string;
  created: number;
  choices: NormalizedChoice[];
  usage: UsageReport | null;
  providerRequestId?: string;
}

export interface NormalizedProviderError {
  httpStatus: number;               // mapped status to return to the client
  providerStatus?: number;          // original provider HTTP status (internal only)
  providerCode?: string;            // safe code (internal only)
  messageSafe: string;
  retryable: boolean;               // routing-level retryability
  retryAfterSeconds?: number;       // from documented headers only
  credentialInvalid?: boolean;      // provider 401/403 → flag credential
}

export interface AdapterTestResult {
  ok: boolean;
  latencyMs: number;
  messageSafe: string;
  quotaSnapshot?: QuotaSnapshot;    // only when provider reports it
}

// What the adapter implementation can translate; not a claim about a specific model.
export interface AdapterCapabilities {
  textChat: boolean;
  streaming: boolean;               // true only after this adapter's streaming tests pass
  params: Record<string, boolean>;  // temperature, top_p, max_tokens, stop, presence_penalty, ...
  roles: Record<'system' | 'user' | 'assistant', boolean>;
}

export interface ProviderAdapter {
  readonly type: AdapterType;
  readonly capabilities: AdapterCapabilities;
  buildChatCall(ctx: AdapterExecutionContext, req: NormalizedChatRequest): ProviderCall;
  parseChatResult(ctx: AdapterExecutionContext, status: number,
                  headers: Headers, bodyText: string): NormalizedChatResult;
  classifyError(ctx: AdapterExecutionContext, status: number,
                 headers: Headers, bodyText: string): NormalizedProviderError;
  testConnection(ctx: AdapterExecutionContext): Promise<AdapterTestResult>;
  listRemoteModels?(ctx: AdapterExecutionContext): Promise<RemoteModel[]>;
  createStreamTranslator?(ctx: AdapterExecutionContext,
                          requestedModel: string): TransformStream<Uint8Array, Uint8Array>;
}
```

### 2.1 Two-layer capability model

A candidate is eligible for a request only if **both** layers support every requested feature:

1. **Adapter capabilities** — what RelayNest's translation code implements and has tested (e.g. Gemini translation does not implement presence/frequency penalties).
2. **Model capabilities** (`models.capabilities_json`) — what the owner has declared/verified for that specific provider + upstream model.

Effective capability = adapter capabilities **AND** model manifest. Missing/unknown values are treated as `false` (fail closed). This is why fallback pools are explicit `fallback_groups`: the owner declares the models interchangeable, and the per-request checks ensure no feature is silently lost.

Adapter capability matrix (design):

| Capability | `openai_compatible` | `gemini` | `generic_http` |
|---|---|---|---|
| text chat | yes | yes | declared per mapping |
| streaming | yes, gated by tests | yes, gated by tests | no (v1) |
| temperature / top_p / max_tokens / stop | pass-through | mapped | declared |
| presence_penalty / frequency_penalty / seed / user | pass-through | **not supported** (candidate ineligible) | declared |
| roles system/user/assistant | yes | mapped (`system`, `user`, `model`) | declared |

If a request requires a capability that no candidate in the group provides, RelayNest returns `400 no_compatible_candidate` before any provider call. The adapter never drops an unsupported parameter silently.

Design rules:

- `buildChatCall` is pure; the execution service performs the only `fetch`, applies the effective timeout (and streaming idle/max-duration timers per `docs/06-routing.md` §9), and never logs headers/bodies.
- Adapters return **safe** errors only; raw provider payloads are never surfaced.
- Streaming translators exist only for adapters that pass their tests for that mode.
- `testConnection` must be cheap (model listing or key-info endpoint), never a billable completion where avoidable.

---

## 3. Common execution pipeline

```
1. Resolve provider + model + credential; validate request features against the
   model manifest ∩ adapter capabilities (ineligible candidates are skipped)
2. Decrypt credential in memory (encryption service)
3. adapter.buildChatCall(...)
4. fetch(url, { headers, body, signal })  // combined abort: effectiveTimeoutMs, overall deadline, client disconnect
   (streaming replaces pre-first-byte timers with 30 s idle-chunk and 10 min max-stream caps after first byte)
5. On HTTP 2xx:
     adapter.parseChatResult(...)         → normalized result
     adapter usage extraction             → provider_reported | unavailable
6. On non-2xx or network error:
     adapter.classifyError(...)           → normalized error
     update credential/provider health   → cooldown / circuit logic
7. Record usage event + daily aggregate
8. Return normalized response or error
9. Zero the credential reference (GC; Workers isolates are short-lived)
```

Retry/fallback decisions are made by the routing layer using `retryable` and `credentialInvalid`; adapters do not loop.

---

## 4. OpenAI-compatible adapter

Used for OpenRouter, Groq, Cerebras, and similar providers.

### 4.1 Mapping

| Normalized field | Provider request |
|---|---|
| `model` | `model` = upstream model id |
| `messages` | `messages` (unchanged; text-only validated upstream) |
| temperature/top_p/max_tokens | same names (`max_tokens` and `max_completion_tokens` are normalized upstream; conflicting values fail with `400`) |
| stop | same |
| presence/frequency penalty, seed, user | same when provider supports; verified per provider at implementation |
| `stream` | `stream: true` |
| `includeUsage` | `stream_options: { include_usage: true }` when `stream = true`; if provider stream omits usage, no fake usage chunk is emitted |

Response mapping:

- `choices[i].message.content` → text; reasoning fields are ignored in v1 (not exposed unless explicitly supported later)
- `usage.prompt_tokens` / `completion_tokens` / `total_tokens` → `UsageReport` (`provider_reported`)
- `id` → provider request id (kept privately; RelayNest issues its own `chatcmpl-rn_...` id)

Auth:

- `bearer`: `Authorization: Bearer <secret>`
- `custom_header`: configured header name + secret

### 4.2 Provider references (verify against official docs during Phase 2)

| Provider | Base URL | Chat path | Models/list test | Notes |
|---|---|---|---|---|
| OpenRouter | `https://openrouter.ai/api/v1` | `/chat/completions` | `GET /api/v1/key` (key info + quota); `GET /models` may be public | Optional `HTTP-Referer` / `X-Title` headers; free models are marked by provider metadata |
| Groq | `https://api.groq.com/openai/v1` | `/chat/completions` | `GET /models` | Rate-limit headers are provider-reported where present |
| Cerebras | `https://api.cerebras.ai/v1` | `/chat/completions` | `GET /models` | Verify exact header/limits at implementation |

These are configuration examples, not hard-coded provider definitions. Model lists and limits are never assumed; the owner configures models and the app can fetch remote model lists for assistance.

### 4.3 Error classification

| Provider signal | Normalized |
|---|---|
| 429 | `retryable: true`; parse `Retry-After` (seconds or HTTP date) and documented reset headers |
| 500, 502, 503, 504 | `retryable: true` |
| 408 / network timeout / connection reset | `retryable: true` |
| 401, 403 | `credentialInvalid: true`, `retryable: true` at routing level (try another credential/provider); if exhausted → `502 provider_auth_error`, client retryable false |
| 400, 402, 404, 413, 422 | `retryable: false` (request, model, or non-retryable billing/quota rejection) |
| 451 / policy blocks | `retryable: false` |
| Unknown 4xx | `retryable: false` |
| Unknown 5xx | `retryable: true` |

Only documented/deterministic signals are used; no guessing based on message text beyond safe code extraction.

---

## 5. Gemini adapter (native API)

### 5.1 Request mapping

`POST https://generativelanguage.googleapis.com/v1beta/models/{upstreamModel}:generateContent`
Header: `x-goog-api-key: <secret>` (preferred) or configured auth method.

Body:

```json
{
  "systemInstruction": { "parts": [{ "text": "<system messages joined>" }] },
  "contents": [
    { "role": "user", "parts": [{ "text": "..." }] },
    { "role": "model", "parts": [{ "text": "..." }] }
  ],
  "generationConfig": {
    "temperature": 0.4,
    "topP": 0.9,
    "maxOutputTokens": 512,
    "stopSequences": ["..."]
  }
}
```

Mapping rules:

- `system` messages → `systemInstruction` (join multiple with `\n\n`).
- `assistant` role → `model` role.
- Consecutive same-role messages are merged into one `contents` entry (Gemini expects alternating turns; merging preserves context and avoids provider errors).
- Unsupported normalized fields (presence/frequency penalty, seed, user) make the Gemini candidate **ineligible** for that request. They are never dropped or distorted. If no other group member supports them, the request fails with `400 no_compatible_candidate`.
- Streaming path: `:streamGenerateContent?alt=sse`.

### 5.2 Response mapping

- Text: `candidates[0].content.parts[*].text` (concatenate text parts; ignore non-text parts in v1)
- `finishReason`: `STOP` → `stop`, `MAX_TOKENS` → `length`, `SAFETY`/`RECITATION`/`OTHER` → mapped safe values
- Usage: `usageMetadata.promptTokenCount` → input, `candidatesTokenCount` → output, `totalTokenCount` → total (`provider_reported`)
- Blocked prompt (`promptFeedback.blockReason`) → safe non-retryable error

### 5.3 Error mapping

Gemini error body: `{ "error": { "code": 429, "status": "RESOURCE_EXHAUSTED", "message": "..." } }`

| Gemini status | Normalized |
|---|---|
| `RESOURCE_EXHAUSTED` (429) | retryable, parse `Retry-After` when present |
| `UNAVAILABLE` (503), 500 | retryable |
| `UNAUTHENTICATED`, `PERMISSION_DENIED` | credentialInvalid, routing retry |
| `INVALID_ARGUMENT` (400) | non-retryable |
| `NOT_FOUND` (404) | non-retryable |
| `DEADLINE_EXCEEDED` (504) | retryable |

### 5.4 Streaming translation

`streamGenerateContent?alt=sse` emits `data: {...}` chunks. The translator converts each into OpenAI chunk shape with a stable `chatcmpl-rn_...` id, rewritten `model`, cumulative text deltas, and a final `[DONE]`. This translator is enabled only after automated tests pass; otherwise Gemini models declare `streaming: false` in their capability manifest.

---

## 6. Generic HTTP adapter (experimental)

Purpose: allow a provider whose API is not OpenAI-shaped without writing new code, using explicit, stored mapping metadata.

`models.metadata_json` / provider metadata may define:

```json
{
  "request": {
    "path": "/v1/generate",
    "body": {
      "prompt": "{{messages}}",
      "max_new_tokens": "{{max_tokens}}"
    }
  },
  "response": {
    "text_path": "output[0].text",
    "usage": { "input": "usage.in", "output": "usage.out" }
  },
  "error": { "message_path": "error.message", "code_path": "error.code" }
}
```

Constraints:

- Template variables are allowlisted (`model`, `messages`, `max_tokens`, `temperature`, `top_p`, `stop`, `stream`).
- Path lookups are simple dot/bracket access, no arbitrary code.
- Only POST is supported; response must be JSON (streaming disabled in v1).
- Validation at save time; malformed mapping is rejected.
- Marked **experimental** in the app; owner-controlled only.

If a provider cannot be expressed safely this way, RelayNest shows “Not supported” rather than pretending.

---

## 7. Usage extraction rules

1. Prefer provider-returned token fields (adapter-specific mapping).
2. If absent → `token_source = estimated` with a documented heuristic (UTF-8 character count / 4, labelled as an estimate), or `unavailable` if estimation is disabled.
3. Never present estimated tokens as provider-reported.
4. Store input/output/total per event; daily aggregates keep provider vs estimated columns separate.
5. Provider quota/rate-limit headers, when documented, are stored separately as `quota_snapshots` (`provider_header` / `provider_api`).

---

## 8. Adapter testing contract

Each adapter must have mocked-response tests covering:

- Successful non-streaming mapping (request body + response parsing)
- Capability matrix: unsupported requested parameter/streaming makes the candidate ineligible; nothing is silently dropped
- Usage extraction (present / absent)
- Streaming translation (when enabled) including malformed chunks
- 429 with and without `Retry-After`
- 401/403 credential invalidation
- 400/404 non-retryable mapping
- 500/503 retryable mapping
- Timeout/network error
- Oversized or malformed provider body (safe error, no crash)
- Secret redaction in every error path

Fixtures live in `backend/tests/fixtures/` with fake keys only. **No real provider keys in tests or screenshots.**
