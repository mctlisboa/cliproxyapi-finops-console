# Architecture Decision Record, Component Diagram, Risks & Roadmap

---

## 1. Architecture Evaluation (Comparing Three No-Fork Options)

| Evaluation Criterion | Option 1: Replacement Panel + Native Plugin with Embedded SQLite | Option 2: Replacement Panel + Lightweight Native Plugin + Independent Go Analytics Service *(Recommended)* | Option 3: Replacement Panel + Standalone Queue-Based Collector + Analytics Service |
|---|---|---|---|
| **Deployment Simplicity** | Highest (1 binary plugin + `management.html`), no extra daemon. | High (single Go Analytics binary or 1 Docker Compose stack + plugin `.so` + `management.html`). | High (no plugin install needed; works with `_no-plugin` binaries). |
| **Inference Isolation & Reliability** | **Poor.** Running SQLite compaction, analytical queries, pricing rollups, and HTTP serving inside the CLIProxyAPI host process risks memory pressure, lock contention, or C-ABI crash propagation. | **Excellent.** Plugin only copies, hashes, buffers, and async-batches JSON over localhost/HTTP (with bounded disk spool). Heavy DB, queries, migrations, alerts, and backups run in an isolated process. | **Good** isolation, **Poor** telemetry reliability (destructive pops, 60–3600s RAM retention, pub/sub loss on disconnects, missing `TTFT`/`ServiceTier`/`CacheCreation5m/1h`). |
| **Performance** | High ingestion speed, but analytical dashboard queries compete for CLIProxyAPI CPU/heap. | **Best.** `< 50 µs` plugin callback; zero GC/query impact on proxy inference path. | Moderate polling overhead; loses high-frequency bursts if retention expires. |
| **Portability (`_no-plugin` / musl)** | Fails completely on `_no-plugin` binaries. | **Best when paired with Option 3 as optional fallback collector** inside the same Analytics Service binary! | Works everywhere Management API is enabled. |
| **Upgrade Compatibility** | Coupling DB migrations + schema engine inside a C-ABI shared library makes upgrades risky during hot reloads. | **Best.** Plugin stays tiny and rarely changes; Analytics Service and Console upgrade independently of CLIProxyAPI. | High compatibility, but breaks if queue schema changes or another consumer pops the queue. |
| **Security & Credential Isolation** | Plugin shares host address space with upstream OAuth tokens; larger attack surface in-process. | **Best.** Minimal trusted plugin surface; Analytics Service never sees raw client API keys or upstream OAuth tokens. | Requires Management Secret Key in collector to read queue; collector strips raw keys before storage. |
| **Multi-Instance / Cluster Support** | Impossible (SQLite locked per proxy instance). | **Native.** Multiple CLIProxyAPI nodes (including Home/cluster nodes) push to one Analytics Service (SQLite for single-host, optional PostgreSQL for multi-host). | Requires one coordinated collector per standalone node; disabled in Home mode. |

---

## 2. Architecture Decision Record (ADR-001)

- **Status:** Proposed (Awaiting Design Approval at Phase 3 Gate)
- **Decision:** Adopt **Option 2 (Replacement Gravity UI Panel + Lightweight Native Usage Observer Plugin + Independent Go Analytics Service)**, with **Option 3 (Queue Collector)** built into the Analytics Service as an explicitly opt-in, single-consumer fallback mode for `_no-plugin` / musl deployments.
- **Key Architectural Pillars:**
  1. **Component A — Replacement Management Console (`apps/console/`)**: React + TypeScript + Gravity UI SPA. Distributed in **two modes**:
     - Single-file `management.html` release asset (`vite-plugin-singlefile`, well under CLIProxyAPI's 50 MiB limit) compatible with `management.panel-github-repository` and `MANAGEMENT_STATIC_PATH`.
     - Independently hosted static container/Nginx bundle for decoupled release cycles.
     - Communicates with CLIProxyAPI via centralized `ManagementApiAdapter` (`/v8/management` primary, `/v0/management` fallback) and with Analytics Service via versioned `/api/v1/*` + SSE `/api/v1/stream/live`.
  2. **Component B — Native Usage Observer Plugin (`plugins/usage-observer/`)**: Tiny Go `c-shared` C ABI v1/v2 library.
     - Implements `UsagePlugin` (`usage.handle`) + `ManagementAPI`/`ManagementHandler` (`/v0/management/finops-usage-observer/health`) + `ConfigFields`.
     - Computes `HMAC-SHA256(salt, APIKey)` in-plugin before queuing so raw client keys never cross the wire.
     - Uses a bounded in-memory ring buffer (default 16,384 events) + bounded disk WAL spool (default 100 MiB) + exponential-backoff async batch sender (`POST /api/v1/ingest/usage-batch`).
     - Drops oldest spooled records only when both memory and disk caps are exhausted, incrementing `dropped_events` and reporting health via both plugin route and periodic collector heartbeats.
  3. **Component C — Independent Analytics Service (`services/analytics/`)**: Single Go binary.
     - Embedded **SQLite** (WAL mode, `modernc.org/sqlite` pure Go, zero CGO) as default for single-instance self-hosted deployments; clean repository interface supporting **PostgreSQL** (`pgx/v5`) for multi-instance deployments.
     - Hosts ingestion API (idempotent deduplication), versioned Pricing & Allocation Engine, Subscription Registry, Harness Attribution Registry, Quota Snapshot Scheduler (read-only opt-in via Management API), Alert Evaluator, Retention/Rollup Worker, and SSE Live Stream.
  4. **Component D — Optional Queue Collector Mode (`services/analytics/internal/collector/queue`)**:
     - Disabled by default. Activated explicitly only when native plugin cannot be installed (`_no-plugin` builds).
     - Acquires a single-consumer SQLite/Postgres advisory lease to guarantee two collectors never destructively pop the same upstream queue concurrently.
     - Marks ingested rows with `collection_source = 'queue_http'` or `'queue_resp'` and surfaces best-effort / non-lossless disclosure in the UI.

---

## 3. Component Architecture Diagram

```mermaid
flowchart LR
  subgraph Clients["AI Clients & Coding Harnesses"]
    CC["Claude Code"]
    CX["Codex CLI"]
    OC["OpenCode / Cursor / Agents"]
  end

  subgraph ProxyHost["Official CLIProxyAPI v8.1.38 (Unmodified Binary)"]
    API["Proxy Inference Engine (/v1/*)"]
    MGMT["Management API (/v8/management, /v0/management)"]
    PANEL["Panel Updater (management.html)"]
    PLUGIN["Native Usage Observer Plugin (c-shared ABI v1/v2)"]
    QUEUE["In-Memory Usage Queue (HTTP / RESP Fallback)"]
  end

  subgraph Analytics["Independent FinOps Analytics Service (Go)"]
    INGEST["Ingest API & Dedup (/api/v1/ingest)"]
    QCOL["Optional Queue Collector (Single-Consumer Lease)"]
    ENGINE["Decimal Pricing, Allocation & Alert Engine"]
    REST["Versioned Analytics API (/api/v1/*) & SSE Stream"]
    DB[("SQLite WAL (Default) / PostgreSQL (Optional)")]
  end

  subgraph UI["Gravity UI Management Console (React + TS)"]
    SPA["Console SPA (management.html or Standalone Host)"]
  end

  CC & CX & OC -->|"Client API Key"| API
  API -->|"usage.handle (<50µs)"| PLUGIN
  API -.->|"If usage-statistics-enabled"| QUEUE
  PLUGIN -->|"Async Batch + Disk WAL Spool (HMAC-hashed keys)"| INGEST
  QCOL -.->|"Fallback Only (_no-plugin)"| QUEUE
  QCOL -.-> INGEST
  INGEST --> ENGINE --> DB
  DB --> REST
  SPA -->|"ManagementApiAdapter (/v8 or /v0)"| MGMT
  SPA -->|"Analytics & Live SSE (/api/v1/*)"| REST
  SPA -.->|"Plugin Health (/v0/management/...)"| MGMT
  PANEL -.->|"Auto-fetch release asset"| SPA
```

---

## 4. Rollback & Safe Removal Procedure

1. **Revert Management Panel:** Set `management.panel-github-repository` back to `"https://github.com/router-for-me/Cli-Proxy-API-Management-Center"` (or remove `static/management.html` and restart/reload CLIProxyAPI). Original Management Center is restored automatically within seconds.
2. **Disable/Remove Native Plugin:** Set `plugins.configs.finops-usage-observer.enabled: false` (or delete the `.so`/`.dylib`/`.dll` from `plugins/` and reload). Zero impact on CLIProxyAPI inference or config.
3. **Stop Analytics Service:** Stop container/systemd unit; SQLite database file remains intact for archival or future re-attachment.

---

## 5. Risks, Limitations & Mitigations

| Risk / Limitation | Severity | Mitigation |
|---|---|---|
| **C ABI breaking change in future CLIProxyAPI v9+** | Medium | Pin plugin to C ABI v1/v2 with explicit `schema_version` handshake; run manual/release-triggered compatibility test suite against new upstream tags; Queue Collector provides immediate degraded continuity. |
| **Plugin panic or Analytics Service outage affecting inference** | High | Host `fusePlugin` isolates panics; plugin callback never performs network/DB I/O synchronously; bounded ring buffer + 100 MiB disk spool absorbs multi-hour analytics outages cleanly. |
| **Accidental secret leakage (raw API keys, OAuth tokens, prompts)** | Critical | Plugin never reads prompts/completions; raw `APIKey` is HMAC-SHA256 hashed in-plugin before leaving memory; `ResponseHeaders` strictly allowlisted; `Failure.Body` scrubbed & truncated; automated credential-isolation tests assert zero raw secrets in SQLite/logs. |
| **Token double-counting across providers** | High | Analytics service implements exact upstream v2 canonical breakdown (`Independent` vs `SeparateReasoning` vs `Subset`) verified by unit test vectors against `sdk/cliproxy/usage/accounting.go`. |
| **Unattributed or unpriced consumption distorting savings** | Medium | Unknown prices are NEVER treated as `$0`; pricing coverage % and attribution coverage % are prominently surfaced alongside every financial KPI, and savings metrics explicitly flag incomplete comparisons. |
| **Single-file `management.html` bundle size** | Low | Gravity UI + `@gravity-ui/charts` + `@gravity-ui/table` tree-shaken & bundled stays ~2–6 MiB, well below CLIProxyAPI's verified 50 MiB updater limit. |
| **Home / Cluster mode disables local Management API** | Medium | Console detects `404` / Home mode cleanly; native plugin continues pushing node telemetry to central Analytics Service independently of Management API availability. |

---

## 6. Phased Implementation Roadmap (Post-Approval)

| Phase | Scope | Key Deliverables |
|---|---|---|
| **Phase 1–3 *(Current — Pre-Approval)*** | Research, Architecture, Gravity UI Skill Setup, 2 Interactive Prototypes, Browser Validation | 17 deliverables in `docs/`, shared 90-day synthetic engine, Direction A & B Gravity UI prototypes, viewport screenshots, recommendation. **STOP AT APPROVAL GATE.** |
| **Phase 4A — Core Contracts & Pricing Engine** | Monorepo foundation (`packages/analytics-contracts`, `packages/pricing`, `packages/api-client`) | Versioned API OpenAPI/TS contracts, decimal-safe pricing & allocation library (Go + TS parity tests), `/v8` + `/v0` Management API adapter. |
| **Phase 4B — Analytics Service & Migrations** | `services/analytics/` (Go + SQLite WAL + optional PostgreSQL) | Database migrations, ingestion & dedup pipeline, subscription/harness registries, pricing/allocation queries, quota refresh scheduler, alert evaluator, SSE live stream, optional queue collector. |
| **Phase 4C — Native Usage Observer Plugin** | `plugins/usage-observer/` (Go `c-shared` C ABI v1/v2) | Non-blocking ring buffer, disk WAL spool, HMAC key pseudonymizer, `/plugin-routes/.../health`, cross-OS build workflow, isolated overhead benchmark. |
| **Phase 4D — Production Gravity UI Console** | `apps/console/` (built from approved prototype direction) | Wired to live `ManagementApiAdapter` + Analytics Service API, full feature parity with Management Center, single-file `management.html` build + standalone Docker image. |
| **Phase 4E — Verification, Compatibility & Docs** | `deployments/docker/`, `tests/{integration,compatibility,e2e}/`, `docs/{installation,operations}/` | Docker Compose stack, Playwright E2E suite, upstream binary compatibility suite (manual CI trigger), backup/restore/upgrade/rollback runbooks. |
