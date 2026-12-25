# Telemetry Capability Matrix & Management API Compatibility Matrix

---

## 1. Telemetry Capability Matrix — By Collection Mechanism

Verified against `CLIProxyAPI v8.1.38` (`sdk/pluginapi/types.go`, `internal/redisqueue/plugin.go`, `internal/api/handlers/management/api_key_usage.go`, `internal/api/handlers/management/usage.go`).

| Telemetry Field | Native Usage Observer Plugin (`usage.handle`, Preferred) | HTTP/RESP Usage Queue (`observability/usage/queue` & RESP) | In-Memory API Key Buckets (`/observability/usage/api-keys`) | In-Flight Snapshot (`/observability/requests/in-flight`) | Notes & Handling |
|---|---|---|---|---|---|
| `RequestID` (UUID v4) | **Yes** (authoritative dedup key) | **Yes** (`request_id`) | No | **Yes** | Primary idempotency key for deduplication across retries/replays. |
| `TraceID` / `SelectionID` | **Yes** (`TraceID`, `SelectionID`) | Partial (`request_id` only) | No | Partial | Enables correlating multi-attempt retries & provider failover chains. |
| `RequestedAt` / Timestamp | **Yes** (`time.Time`, ns precision) | **Yes** (`timestamp`, RFC 3339) | Bucketed only | Start time | Normalized to UTC ISO-8601 + integer epoch ms. |
| `Latency` | **Yes** (`time.Duration`, ns) | **Yes** (`latency_ms`) | No | Elapsed | Converted to `latency_ms` (integer). |
| `TTFT` (Time to First Token) | **Yes** (`time.Duration`, ns) | **No** (omitted in queue payload) | No | No | Marked `NULL` (not `0`) when collected via Queue mode or non-streaming. |
| `Stream` / `Generate` | **Yes** (`Stream`, `Generate`) | `Generate` only | No | Yes | Distinguishes streaming vs non-streaming and generation vs count_tokens. |
| `Provider` / `ExecutorType` / `BaseURL` | **Yes** (all 3) | `provider` only | `provider`, `base_url` | `provider` | Used with `tokenAccountingSemanticsFor` to normalize token buckets. |
| `Model` / `Alias` / `ResponseModel` | **Yes** (all 3!) | `model`, `alias` | No | `model` | Detects requested alias vs executed model vs upstream-reported model substitution. |
| `APIKey` / `IsNativeKey` / `AccessProvider` | **Yes** (all 3) | `api_key` | `api_key` (upstream) | No | **NEVER persisted raw.** Plugin/Collector immediately hashes via `HMAC-SHA256(server_salt, APIKey)` → `client_key_hash`. |
| `AuthID` / `AuthIndex` / `AccountID` / `AuthType` | **Yes** (all 4) | `auth_index`, `auth_type`, `source` | `base_url\|api_key` | `auth_id` | Bound via time-windowed `account_subscription_links` so credential rotation/deletion preserves history. |
| `SessionID` / `ParentSessionID` | **Yes** | No | No | No | Secondary correlation for agentic multi-turn sessions (e.g., Claude Code, Codex, OpenCode). |
| `ReasoningEffort` | **Yes** | No | No | No | Captures `low`/`medium`/`high`/`xhigh` effort tiers when requested. |
| `ServiceTier` / `EffectiveServiceTier` / `ResponseServiceTier` | **Yes** (all 3) | No | No | No | Required for OpenAI Priority/Flex and Anthropic fast-mode pricing multipliers. |
| `InputTokens` / `OutputTokens` / `TotalTokens` | **Yes** | **Yes** | No | No | Normalized via canonical v2 breakdown; missing counts flagged `token_quality = 'missing'`. |
| `CachedTokens` / `CacheReadTokens` / `CacheCreationTokens` | **Yes** (+ `5m` and `1h` TTL splits!) | `cached_tokens` only | No | No | Critical for Claude prompt-caching cost accuracy (1.25× 5m write vs 2.0× 1h write vs 0.1× read). |
| `ReasoningTokens` | **Yes** | **Yes** | No | No | Handled per-provider (subset vs separate) — never blindly added to `TotalTokens`. |
| Modality Tokens (`Text`/`Image`/`Audio`/`Video`/`File`) | **Yes** (optional pointers) | No | No | No | Stored as optional JSON extension for multimodal pricing schedules. |
| `Failed` & `Failure` (`StatusCode`, `Body`) | **Yes** (sanitized status + truncated safe error class) | `failed` boolean (`errors` channel for details) | `failed` count | Status | Plugin strips tokens/secrets from `Failure.Body` and truncates to 256 bytes (status code + error type preserved). |
| `ResponseHeaders` | **Yes** (allowlisted headers only) | Optional subset | No | No | Plugin filters strictly to safe rate-limit/quota/request-id headers (`Retry-After`, `x-ratelimit-*`, `anthropic-ratelimit-*`, `x-request-id`, `openai-processing-ms`). |
| Delivery Reliability | **High** (bounded in-memory ring buffer + disk WAL spool + retry) | **Best-Effort / Lossy** (in-memory FIFO, 60–3600s TTL, destructive pop, pub/sub drops when disconnected) | Volatile in-memory | Live snapshot | Queue mode explicitly badged **Best-Effort (Non-Lossless)** in Collection Health UI. |

---

## 2. Telemetry & Token Accounting Capability Matrix — By Provider

Verified directly against `CLIProxyAPI v8.1.38` (`sdk/cliproxy/usage/accounting.go`) and `Management-Center v1.29.9` (`src/features/quota/providers/`).

| Provider / Channel | Token Accounting Semantics (Verified in `accounting.go`) | Cache Read / Write Breakdown | Reasoning Token Reporting | Quota Visibility Mechanism | Quota Provenance Tier |
|---|---|---|---|---|---|
| **Anthropic / Claude** (`claude`, `anthropic`) | **`Independent`** — `Input` (uncached) + `CacheRead` + `CacheWrite` + `Output` + `Reasoning` = `Total` | Full (`cache_read`, `cache_creation_5m`, `cache_creation_1h`) | Reported in output/thinking stream | Proxied OAuth profile/usage via `/v8/management/requests/api-call` + `anthropic-ratelimit-*` headers | `Provider-Reported` (5h & 7d rolling windows) + `Local Count` |
| **OpenAI / Codex** (`openai`, `codex`) | **`Subset`** — `CacheRead ⊆ Input`; `Reasoning ⊆ Output`; `Total = Input + Output` | `cached_tokens` (read) | `reasoning_tokens` (subset of output) | Codex OAuth usage endpoint via `requests/api-call` + `x-ratelimit-*` headers | `Provider-Reported` (Codex Plus/Pro) / `Local Count` (API PAYG) |
| **Google Gemini / Vertex / AI Studio / Antigravity** (`gemini`, `vertex`, `aistudio`, `antigravity`, `googleUltra`) | **`SeparateReasoning`** — `CacheRead ⊆ Input`; `Reasoning` (`thoughtsTokenCount`) is **separate** from `Output` (`candidatesTokenCount`); `Total = Input + Output + Reasoning` | `cached_tokens` (context caching) | Separate `thoughtsTokenCount` | Antigravity & Google Ultra quota adapters via `requests/api-call` | `Provider-Reported` (Antigravity / Ultra) / `Local Count` (AI Studio / Vertex) |
| **OpenAI-Compatible PAYG** (`openrouter`, `deepseek`, `qwen`, `xai`, `kimi`, custom) | **`Subset`** (default for `openaicompatexecutor`) | Provider-dependent (`cached_tokens` when returned) | Provider-dependent (`reasoning_tokens` on R1/Grok/QwQ) | xAI / Kimi quota endpoints where supported; otherwise `Unknown` | `Provider-Reported` (xAI, Kimi) / `Unknown` (generic compat) |
| **GitHub Copilot / Devin / Meta / Plugin Providers** | Provider-specific or `Unknown` (uses `TokenBreakdown.Quality`) | Partial / provider-dependent | Partial | Native Management-Center adapters + `/v8/management/plugins/:id/quota` | `Provider-Reported` (via plugin/adapter) or `Unknown` |

### Edge-Case Telemetry Normalization Rules
1. **Streaming Requests:** Usage arrives on the terminal SSE/WebSocket chunk; `TTFT` measures request-start to first content/delta chunk. Aborted streams record `Failed = true`, partial `Latency`, and `token_quality = 'missing'` if upstream omitted final usage.
2. **Failed & Cancelled Requests:** Recorded with `failed = true`, HTTP `status_code` (e.g., `429`, `529`, `502`, `499`), zero billable tokens unless upstream explicitly reported prompt tokens on partial stream abort.
3. **Retries & Provider Failover:** Multiple attempts sharing the same `TraceID` generate distinct `RequestID`s. Analytics tracks both *execution attempts* (for provider error/latency health and actual token consumption) and *logical requests* (grouped by `TraceID`) so failover cost is never lost and request counts stay transparent.
4. **Model Substitutions:** Stored as three distinct columns: `requested_alias`, `executed_model`, and `response_model`. When `requested_alias != executed_model` or `executed_model != response_model`, `is_substituted = true` and pricing applies to `response_model ?? executed_model`.
5. **Missing Token Counts:** Never coerced to zero-cost `complete`. Flagged `token_quality = 'missing'` or `'inconsistent'` and excluded from pricing coverage denominator with explicit UI warning.
6. **Duplicate Events:** Deduplicated on `(proxy_instance_id, request_id)` via `INSERT OR IGNORE` / `ON CONFLICT DO NOTHING` in Analytics Service.

---

## 3. Management API Compatibility Matrix (`/v8/management` vs `/v0/management`)

CLIProxyAPI has announced retirement of `/v0/management` for **January 1, 2027**. Our frontend and collector implement a **single centralized `ManagementApiAdapter`** (`packages/api-client/`) — version-specific URL paths never appear in UI components.

| Capability Domain | Primary Target: `/v8/management` (`v8.0+`, verified `v8.1.38`) | Legacy Fallback: `/v0/management` (`v6.x–v7.x`, deprecated Jan 1 2027) | Adapter Behavior |
|---|---|---|---|
| **Capability Detection** | `GET /v8/management/config` (200 OK) | `GET /v0/management/config` (200 OK when v8 returns 404) | Cached per connection session; displays deprecation warning banner if server is v0-only. |
| **Configuration Read / Patch / YAML** | `GET/PUT/PATCH /config`, `GET/PUT /config.yaml`, `GET/PUT/PATCH/DELETE /config/*path` | `GET /config`, `GET/PUT /config.yaml`, flat per-key endpoints (`/debug`, `/usage-statistics-enabled`, `/api-keys`, etc.) | Adapter normalizes hierarchical v8 config JSON and legacy flat v0 JSON into a single typed `ProxyConfig` model. |
| **Credentials / Auth Files** | `GET/POST/DELETE /credentials`, `PATCH /credentials/status`, `PATCH /credentials/fields`, `POST /credentials/refresh`, `POST /credentials/verify`, `GET /credentials/models`, `GET /credentials/download` | `GET/POST/DELETE /auth-files`, `PATCH /auth-files/status`, `PATCH /auth-files/fields`, `POST /auth-files/refresh`, `GET /auth-files/download`, `POST /vertex/import` | Transparent method dispatch; `/credentials/verify` disabled gracefully on v0. |
| **OAuth Flows** | Unified `GET/POST /oauth/auth-url`, `GET/POST /oauth/callback`, `GET /oauth/status`, `DELETE /oauth/session`, `POST /oauth/import`, `/oauth/siwc/*` | Provider-specific `GET /anthropic-auth-url`, `/codex-auth-url`, `/antigravity-auth-url`, `/get-auth-status`, `POST /oauth-callback` | Adapter maps provider ID to unified v8 endpoint or legacy provider-specific v0 URL. |
| **Observability & Usage Queue** | `GET/DELETE /observability/logs`, `/observability/logs/errors`, `/observability/usage/api-keys`, `/observability/usage/queue`, `/observability/requests/in-flight` | `GET/DELETE /logs`, `/request-error-logs`, `/usage`, `/usage/queue` (version-dependent) | `in-flight` live activity gracefully falls back to recent-request stream on v0 servers. |
| **Routing & Cooldowns** | `POST /routing/cooldown/reset`, `DELETE /routing/session-affinity`, `GET /routing/model-definitions/:channel`, `POST /models/refresh` | `POST /reset-quota` (where present) | Unsupported v8-only routing actions show disabled tooltip with required minimum version. |
| **Plugins & Plugin Routes** | `GET /plugins`, `DELETE /plugins/:id`, `GET /plugins/store`, `POST /plugins/store/:id/install`, `GET/POST/DELETE /plugins/:id/quota`, `ANY /plugin-routes/:id/*subpath` | `GET /plugins` (v7+), custom `/v0/management/*` plugin routes | Plugin store & quota endpoints gated by detected server capability headers. |
| **Server Metadata & Proxy Call** | `GET /server/server-id`, `GET /server/latest-version`, `POST /requests/api-call` | `GET /latest-version`, `POST /api-call` | Uniform response normalization. |

### Verified CLIProxyAPI Version Compatibility Targets
| CLIProxyAPI Version | Management API | Native Plugin Support | Custom `management.html` | Support Tier |
|---|---|---|---|---|
| **`v8.1.38` (verified)** | `/v8/management` + `/v0/management` | C ABI v1/v2, Schema v16 (except `_no-plugin`) | Yes (`management.panel-github-repository`) | **Tier 1 — Primary Verified** |
| **`v8.0.x – v8.1.x`** | `/v8/management` + `/v0/management` | C ABI v1, Schema v1–v16 | Yes | **Tier 1 — Supported** |
| **`v7.x` (pre-v8 legacy)** | `/v0/management` only | Partial (varies by minor) | Yes (`remote-management.panel-github-repository`) | **Tier 2 — Legacy Adapter (until Jan 1, 2027)** |
| **Home / Cluster-managed node** | Local Management API disabled (`404`) | Plugin executes per node if enabled | N/A on managed worker | **Read-Only Telemetry via Plugin → Central Analytics** |
