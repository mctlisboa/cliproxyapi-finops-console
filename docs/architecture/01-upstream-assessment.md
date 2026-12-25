# Upstream Repository Assessment, No-Fork Feasibility & Plugin Compatibility Report

**Assessment Date:** 2026-12-25  
**Mandatory UI Skill Installed:** `gravity-ui` from `https://github.com/gravity-ui/skills` (commit `8df02e7a55e6e0441cbd758ca2b0c48541cb8f9c`, verified at `.agents/skills/gravity-ui/SKILL.md` and `skills-lock.json`).

---

## 1. Upstream Repository Inventory (Verified Against Source)

| Attribute | Core Proxy (`router-for-me/CLIProxyAPI`) | Existing Panel (`router-for-me/Cli-Proxy-API-Management-Center`) |
|---|---|---|
| **Branch / Tag Inspected** | `main` / `v8.1.38` (latest stable release) | `main` / `v1.29.9` (latest stable release) |
| **Verified Commit SHA** | `41c5a70` | `98adea3` |
| **Release Published** | `2026-12-25T12:49:10Z` | `2026-12-22T03:58:29Z` |
| **Go / JS Toolchain** | Go `1.26.10` (`module github.com/router-for-me/CLIProxyAPI/v8`), CGO (`CGO_ENABLED=1`) for plugin-enabled builds | Bun `1.4.3`, React `19.3.1`, TypeScript `6.0.3`, Vite `8.3.5`, `vite-plugin-singlefile` `2.3.4` |
| **Supported Management APIs** | `/v8/management/*` (primary) and `/v0/management/*` (deprecated; scheduled retirement Jan 1, 2027) | Targets `/v8/management` (`MANAGEMENT_API_PREFIX = '/v8/management'`); probes `/v0/management/config` via `legacyBackendProbe.ts` for legacy detection |
| **Native Plugin ABI / Schema** | C ABI `ABIVersion = 1` (`cliproxy_plugin_init`) and ABI v2 (`cliproxy_plugin_init_v2`); RPC JSON `SchemaVersion = 16` | Detects `supportsPlugin` from backend response headers / capabilities; renders `/plugins`, `/plugins?view=store`, and `/plugin-pages/:pluginId/:menuIndex` |
| **Release Distribution Assets** | `darwin_{amd64,aarch64}`, `linux_{amd64,aarch64}` (GLIBC 2.17 baseline, CGO=1), `linux_{amd64,aarch64}_no-plugin` (CGO=0 static), `freebsd_amd64` (CGO=1), `freebsd_aarch64_no-plugin` (CGO=0), `windows_{amd64,aarch64}` | Single self-contained `management.html` asset |
| **Configuration Schema** | `config-version: 8` hierarchical YAML (`models`, `server`, `management`, `access`, `routing`, `requests`, `client`, `upstream`, `oauth`, `multimedia`, `observability`, `plugins`) | Reads/edits full JSON config tree & raw `/v8/management/config.yaml` via CodeMirror |
| **Authentication Mechanism** | Bearer Management Secret Key (`management.secret-key`, hashed on startup, IP-ban after 5 consecutive failures; localhost-only unless `management.allow-remote: true`) | Stores base URL + optional obfuscated management key in browser `localStorage` |

> **Deployed User Instance Note:** No live deployed CLIProxyAPI instance was provided in this isolated workspace. All runtime compatibility assumptions requiring live verification against the user's deployed binary (exact OS/arch, glibc version, `plugins.enabled`, `management.allow-remote`, and Home/cluster mode status) are flagged explicitly under *Assumptions Requiring Runtime Validation*.

---

## 2. Explicit Discrepancies Resolved Between Documentation and Source Code

| Topic | Documentation (`help.router-for.me`) | Verified `v8.1.38` Source Code | Architectural Impact |
|---|---|---|---|
| **UsageRecord Schema** | Docs (`plugin/usage-plugin`) show 16 basic fields + 5 token fields (`InputTokens`, `OutputTokens`, `ReasoningTokens`, `CachedTokens`, `TotalTokens`). | `sdk/pluginapi/types.go` (`v8.1.38`) exposes **32 fields** including `RequestID` (UUID v4), `TraceID`, `SelectionID`, `BaseURL`, `IsNativeKey`, `AccessProvider`, `SessionID`, `ParentSessionID`, `AccountID`, `EffectiveServiceTier`, `ResponseServiceTier`, `ResponseModel`, `Generate`, `Stream`, plus `UsageDetail` with `CacheReadTokens`, `CacheCreationTokens`, `CacheCreation5mTokens`, `CacheCreation1hTokens`, and per-modality token counters (`Text/Image/Audio/Video/File`). | Enables exact 5m vs 1h Anthropic prompt-cache creation pricing, service-tier pricing, model substitution detection (`Alias` vs `Model` vs `ResponseModel`), and session grouping without upstream patches. |
| **Redis RESP Usage Queue Status** | `config.example.yaml:1518` comments `# The local Redis RESP usage output is disabled.` while docs describe RESP `LPOP`/`RPOP`/`SUBSCRIBE usage` on port 8317. | `internal/api/protocol_multiplexer.go:181-182` and `internal/api/redis_queue_protocol.go` **actively implement** RESP multiplexing (`AUTH`, `LPOP`, `RPOP`, `SUBSCRIBE usage`, plus undocumented `SUBSCRIBE errors` channel), disabled **only** when `cfg.Home.Enabled` (cluster Home mode) or Management API is disabled, and populated when `observability.usage.usage-statistics-enabled: true`. | Queue collector works on `_no-plugin` standalone binaries, but is disabled in Home/cluster mode and still destructive/lossy on disconnects. |
| **Panel Asset Download Limit** | Comment in `internal/managementasset/updater.go:34` says `// 10 MB safety limit`. | Actual constant is `maxAssetDownloadSize = 50 << 20` (**50 MiB**). | Gravity UI single-file `management.html` (typically 2–6 MiB gzipped/inlined) comfortably fits well below the 50 MiB ceiling. |
| **Home / Cluster Mode Management Routes** | Docs do not prominently highlight route suppression in Home mode. | `internal/api/server_management.go` (`managementAvailable`) returns `404` for all `/v0/management`, `/v8/management`, `/management.html`, and RESP connections when `cfg.Home.Enabled == true`. | Console must detect and clearly report Home/cluster-managed nodes where local management routes are intentionally suppressed. |
| **Token Accounting Semantics** | Docs leave cached/reasoning token additivity unspecified. | `sdk/cliproxy/usage/accounting.go` defines `TokenAccountingSchemaVersion = 2` with three explicit provider semantics: `Independent` (Claude/Anthropic), `SeparateReasoning` (Gemini/Vertex/Antigravity), and `Subset` (OpenAI/Codex/xAI/Kimi/Qwen/DeepSeek/OpenRouter). | Analytics engine must replicate exact upstream v2 canonical breakdown rules to prevent double-counting tokens or costs. |

---

## 3. Verified No-Fork Feasibility Report

**Verdict: FEASIBLE WITH ZERO UPSTREAM MODIFICATIONS.**

Every core requirement can be delivered cleanly through official, supported extension surfaces in CLIProxyAPI `v8.1.38`:

### A. Verified Upstream Capabilities (Zero Fork Required)
1. **Custom Management Panel Replacement (`internal/managementasset/updater.go`)**:
   - `management.panel-github-repository` accepts `https://github.com/<org>/<repo>` or a direct releases API URL.
   - Updater fetches `management.html` from the latest GitHub release every 3 hours (`updateCheckInterval = 3 * time.Hour`), verifies `sha256:<hex>` asset digest when present, and stores it in `MANAGEMENT_STATIC_PATH` (or `static/` beside config).
   - Supports rollback by reverting `panel-github-repository` to `https://github.com/router-for-me/Cli-Proxy-API-Management-Center` (or deleting `management.html` and restarting), or setting `disable-control-panel: true` to host independently.
2. **Native Telemetry Collection via Usage Observer Plugin (`sdk/pluginapi/types.go`, `internal/pluginhost/usage.go`)**:
   - Dynamic C ABI shared library (`.so`/`.dylib`/`.dll`) declaring `capabilities.usage_plugin: true` receives every completed `UsageRecord` via `usage.handle`.
   - Host isolates plugin panics via `fusePlugin` recovery boundary (`internal/pluginhost/usage.go:88-96`), protecting inference traffic from plugin faults.
3. **Combined Single-Plugin Capabilities (`sdk/pluginapi/types.go`)**:
   - A single independently distributed plugin binary can simultaneously advertise:
     - `UsagePlugin` (`usage.handle`) — non-blocking telemetry capture + bounded ring buffer + local disk spool + async HTTP batch forwarding.
     - `ManagementAPI` + `ManagementHandler` (`/v0/management/<plugin-id>/*`) — expose plugin collection health, queue depth, dropped-event counters, and spool diagnostics to the management console using the existing Management API authentication!
     - `ConfigFields` (`Metadata.ConfigFields`) — declarative configuration (analytics service URL, spool directory, buffer cap, batch interval, API key pseudonymization salt reference) editable in the UI.
   - *Note on `RequestLifecyclePlugin` vs `UsagePlugin`:* `UsagePlugin` is sufficient and preferred for telemetry; combining `RequestLifecyclePlugin` is unnecessary unless per-attempt lifecycle correlation beyond `RequestID`/`TraceID` is required, avoiding extra C-ABI crossings per request.
4. **Alternative Queue Telemetry (`GET /v8/management/observability/usage/queue` & RESP)**:
   - Supported natively on `_no-plugin` (musl/static/CGO=0) builds when `observability.usage.usage-statistics-enabled: true`.
5. **Quota Observation (`POST /v8/management/requests/api-call`, `/v8/management/plugins/:id/quota`)**:
   - Upstream already supports proxied quota inspection for `claude`, `codex`, `antigravity`, `googleUltra`, `copilot`, `devin`, `kimi`, `meta`, `xai`, and plugin-backed quota providers without browser session scraping.
6. **Live In-Flight Activity (`GET /v8/management/observability/requests/in-flight`)**:
   - Native v8 endpoint exposes active in-flight request snapshots.

### B. Capabilities Requiring Independent Implementation (Outside CLIProxyAPI)
- Persistent historical telemetry storage (SQLite / PostgreSQL) and rollup aggregations.
- Subscription registry, billing period tracking, recurring/metered charge ledger, and historical account-to-subscription mappings.
- Versioned decimal-safe pricing catalog (input, output, cache read, cache write 5m/1h, reasoning, service tiers, context-length tiers, multi-currency).
- FinOps allocation engine (API-equivalent weighting, token weighting, request weighting, manual splits, break-even, forecasting, reconciliation).
- Harness & project/agent attribution registry (mapping pseudonymous HMAC hashes of client API keys — never raw keys — to harnesses, projects, teams, agents, environments, cost centers).
- Alerting engine (budget thresholds, quota exhaustion projection, collection health degradation, error-rate spikes).

### C. Provider-Dependent & Unsupported Capabilities (Explicitly Documented)
- **Provider billing APIs:** Consumer subscriptions (Claude Pro/Max, ChatGPT Plus/Pro, Google AI Ultra, Cursor) do not expose public billing/invoice APIs. Subscription prices, renewal dates, and overages must be manually configured and clearly labelled as *Configured Recurring* vs *Confirmed Metered*.
- **Automatic harness detection from headers:** CLIProxyAPI's `UsageRecord` exposes `APIKey`, `SessionID`, `Source`, `AccessProvider`, `Model`, `Alias`, and `ResponseHeaders`, **not** inbound client `User-Agent` or arbitrary client request headers. Therefore, dedicated client API keys per harness (pseudonymized server-side) are the primary reliable attribution mechanism; `SessionID` patterns provide secondary signals only when explicit. We never infer harness from provider or model alone.
- **Native plugin loading on `_no-plugin` / musl / Alpine / FreeBSD arm64 builds:** Dynamically loaded `.so` plugins require `CGO_ENABLED=1` builds. On `_no-plugin` binaries, the standalone Queue Collector (Component D) must be used, with explicit UI disclosure that telemetry is best-effort/at-most-once.

---

## 4. Plugin Compatibility Assessment

| Dimension | Finding (Verified from `v8.1.38`) | Engineering Mitigation |
|---|---|---|
| **ABI Stability** | C ABI v1 (`cliproxy_plugin_init`) and v2 (`cliproxy_plugin_init_v2`) with JSON RPC `SchemaVersion = 16`. C ABI avoids Go `plugin` package's fragile exact-compiler-version lock-in! | Build plugin with Go `-buildmode=c-shared` targeting C ABI v1/v2 with explicit `schema_version` negotiation and zero imports from `CLIProxyAPI/internal/*`. |
| **OS / Architecture Matrix** | Official plugin-capable releases: `linux/amd64`, `linux/arm64` (GLIBC ≥ 2.17), `darwin/amd64`, `darwin/arm64`, `windows/amd64`, `windows/arm64`, `freebsd/amd64`. | CI release matrix builds precompiled `.so`/`.dylib`/`.dll` artifacts against GLIBC 2.17 container for Linux, plus SHA-256 checksums and custom `plugins.store-sources` registry manifest. |
| **Execution Latency & Isolation** | `internal/pluginhost/usage.go` calls `HandleUsage` synchronously per external record with panic recovery (`fusePlugin`). Blocking inside `usage.handle` stalls completion draining. | `usage.handle` strictly copies & normalizes fields, computes `HMAC-SHA256(salt, APIKey)`, pushes into a non-blocking lock-free/bounded ring buffer (e.g., 16,384 slots), and returns in `< 50 µs`. Background goroutine batches to Analytics Service or spills to bounded local WAL spool (`100 MB` cap). |
| **Activation Requirements** | `plugins.enabled: true` and `plugins.configs.<id>.enabled: true` in `config.yaml`; plugin `.so`/`.dylib`/`.dll` placed in `plugins.dir` (or installed via `POST /v8/management/plugins/store/:id/install`). | Provide both manual drop-in installation and self-hosted `store-sources` registry JSON for one-click install/upgrade. |
| **Upgrade Compatibility** | Because the plugin communicates over C ABI + JSON RPC envelopes (`envelope{OK, Result, Error}`), minor/patch CLIProxyAPI upgrades do NOT break the plugin unless `ABIVersion` increments or a required `UsageRecord` field changes semantically. | Automated compatibility test suite executes official CLIProxyAPI release binaries against the compiled plugin on every upstream release tag (manual/scheduled GitHub Action). |

### Assumptions Requiring Runtime Validation
1. Target host OS, CPU architecture, and glibc version (to confirm native plugin vs `_no-plugin` collector path).
2. Whether the user's CLIProxyAPI instance runs standalone or under Home/cluster mode (`home.enabled`).
3. Network reachability between CLIProxyAPI plugin process and the Analytics Service (`127.0.0.1` loopback vs Docker bridge network).
4. Exact latency overhead of `usage.handle` under peak streaming throughput (to be benchmarked in isolated Phase 4 load test).
