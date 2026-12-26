# CLIProxyAPI Management Console & AI FinOps Platform

An independent, production-grade **Operations Console, Observability Platform, and AI FinOps Extension** for [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI), redesigned from the ground up with [Gravity UI](https://gravity-ui.com/).

**Zero upstream modifications. Zero permanent fork.** All components integrate exclusively through official `CLIProxyAPI` contracts (`/v8/management` with `/v0/management` fallback, C-ABI v1 / RPC Schema v6+ Usage Observer plugin, custom `management.html` drop-in, and optional HTTP/RESP usage queue).

---

## Key Capabilities

- **Operations + AI FinOps Dual-Lens Console (`apps/console`):** Built with `@gravity-ui/uikit`, `@gravity-ui/navigation`, `@gravity-ui/table`, `@gravity-ui/charts`, and `@gravity-ui/icons` (Dark & Light themes, desktop & mobile responsive).
  - Gravity UI Sign-In screen with live `/v8`→`/v0` capability detection, Home Mode awareness, `sessionStorage`-only secret handling, and one-click 92-day Synthetic Preview.
  - Management workflows: Live `/v8`→`/v0` Config YAML editor (with auto-load, diff preview, concurrent-write guard, and backup download), Credential listing & Enable/Disable, OAuth URL launcher, Upstream Account → Subscription assignment, Client Key HMAC Attribution, Native Plugin health, Versioned Pricing Catalogue, and Logs & Diagnostics. Dedicated visual provider/routing/budget builders are tracked in the [Feature Parity Matrix](docs/compatibility/02-feature-parity-matrix.md).
  - Ships both as a standalone SPA (`dist/`) and as a **self-contained `management.html`** drop-in compatible with CLIProxyAPI's `panel-github-repository` updater (< 50 MiB limit).
- **Non-Blocking Native C-ABI Usage Observer Plugin (`plugins/usage-observer`):**
  - Zero imports of `CLIProxyAPI` packages; compiles to a standalone `c-shared` library (`finops-usage-observer.so`).
  - Panic-recovered CGo FFI boundaries, bounded `16,384`-slot non-blocking ring buffer, HMAC-SHA256 client key hashing, allowlisted safe headers only, failure body stripping, bounded NDJSON local disk spooling with automatic replay on recovery, and measurable collection health (`completeness_pct`, `financial_reporting_status`).
- **Independent Go Analytics Service (`services/analytics`):**
  - Pure-Go SQLite WAL (single-instance default, `CGO_ENABLED=0`) or PostgreSQL 15+ (`pgx/v5`) with forward-only embedded migrations, incremental hourly rollups + logarithmic latency histograms (tested at 1,000,000+ events with zero truncation), and online SQLite `VACUUM INTO` backups.
  - Exact integer micro-USD financial engine (`1 USD = 1,000,000 micros`, `math/big` overflow-safe math), calendar-accurate Billing Period Ledger (`billing_periods` & confirmed `subscription_charges`), time-windowed multi-seat upstream account attribution (`upstream_accounts` + `account_subscription_links`), allocation-before-filtering Hamilton chargebacks (0-micro residual), canonical v2 provider token normalization, and unpriced-never-zero semantics.
  - Authenticated REST API (`/api/v1/*`), short-lived single-use SSE tickets (`/api/v1/stream/live`), and optional Component D single-consumer Queue Collector (HTTP + Redis RESP).

---

## Architecture Overview

```text
apps/console/            Gravity UI Management & FinOps Console (SPA + management.html)
services/analytics/      Independent Go Analytics Service (SQLite WAL / PostgreSQL)
plugins/usage-observer/  Standalone C-ABI v1 Usage Observer Plugin (.so / .dylib / .dll)
packages/
  analytics-contracts/   Shared TypeScript API & telemetry contracts
  pricing/               Decimal-safe BigInt micro-USD pricing & Hamilton allocation
  api-client/            Version-aware /v8 -> /v0 ManagementApiAdapter + AnalyticsClient
  ui/                    Shared Gravity UI table, chart, provenance & state primitives
  synthetic-data/        Deterministic 92-day reconciled dataset for preview & tests
deployments/docker/      Docker Compose stack & multi-stage Dockerfiles
docs/                    Architecture ADRs, compatibility matrices, install & rollback guides
tests/                   Integration, official CLIProxyAPI compatibility & smoke tests
```

---

## Quick Start

### 1. Local Development & Interactive Preview
```bash
pnpm install --frozen-lockfile
pnpm dev:console
```
Open `http://127.0.0.1:4180/` to view the Gravity UI Sign-In screen and either connect to a live `CLIProxyAPI` / Analytics Service or launch the 92-day Synthetic Preview.

### 2. Self-Hosted Docker Compose Stack
```bash
cd deployments/docker
cp .env.example .env
cp config.yaml.example config.yaml
# Edit .env (set ANALYTICS_API_TOKEN and ANALYTICS_HMAC_SALT) and config.yaml (set secret-key)

# Build the Linux amd64 native Usage Observer plugin
docker build -f Dockerfile.plugin-builder --output type=local,dest=./plugin-out ../..

# Launch official CLIProxyAPI + Analytics Service + Console
docker compose up -d
```

### 3. Build & Verify Locally
```bash
# TypeScript typecheck, unit tests & production console builds
pnpm typecheck
pnpm test:unit
pnpm build:console
pnpm build:singlefile

# Go Analytics Service tests (-race) & static binary
(cd services/analytics && go test -race ./... && CGO_ENABLED=0 go build -o bin/analytics ./cmd/analytics)

# Native C-ABI Usage Observer plugin tests (-race), benchmark & shared library
(cd plugins/usage-observer && make test && make build)

# Full integration & unmodified official CLIProxyAPI v8.1.38 compatibility suite
bash tests/integration/verify_analytics_integration.sh
bash tests/compatibility/verify_upstream_compat.sh
```

---

## Documentation

- [Installation & Deployment Guide](docs/installation/INSTALLATION.md)
- [Sign-in & Connection Experience (UX-01 / UX-01.1)](docs/ux/UX-01-signin-experience.md)
- [Dashboard Redesign & Connection Refinements (UX-02)](docs/ux/UX-02-dashboard-and-connection-refinements.md)
- [Operations, Backup, Upgrade & Rollback Guide](docs/operations/OPERATIONS_AND_ROLLBACK.md)
- [Upstream Assessment & No-Fork Feasibility](docs/architecture/01-upstream-assessment.md)
- [Feature Parity Matrix](docs/compatibility/02-feature-parity-matrix.md)
- [Telemetry & Management API Compatibility Matrix](docs/compatibility/03-telemetry-and-api-compatibility.md)
- [Architecture Decision Record (ADR-001)](docs/architecture/04-architecture-and-adr.md)
- [Database Schema & Data Model](docs/architecture/05-data-model-and-schema.md)
- [Financial Calculation Methodology](docs/architecture/06-financial-methodology.md)
- [Security Policy](SECURITY.md) · [Contributing](CONTRIBUTING.md)

---

## License

Released under the [MIT License](LICENSE).
