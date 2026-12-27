<div align="center">

# CLIProxyAPI FinOps Console

**A modern Gravity UI management console, observability hub, and AI FinOps platform for [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI).**

Understand what you pay across AI subscriptions, what the same usage would cost on pay-as-you-go APIs, and exactly which coding harness consumed each seat — with **zero fork** of upstream CLIProxyAPI.

[![Pre-release](https://img.shields.io/badge/release-v1.0.0--rc.1-f59e0b)](https://github.com/mctlisboa/cliproxyapi-finops-console/releases/tag/v1.0.0-rc.1)
[![CI](https://github.com/mctlisboa/cliproxyapi-finops-console/actions/workflows/ci.yml/badge.svg)](https://github.com/mctlisboa/cliproxyapi-finops-console/actions/workflows/ci.yml)
[![CLIProxyAPI](https://img.shields.io/badge/CLIProxyAPI-v8.1.38%20unmodified-10b981)](https://github.com/router-for-me/CLIProxyAPI)
[![Gravity UI](https://img.shields.io/badge/UI-Gravity%20UI-3b82f6)](https://gravity-ui.com/)
[![License: MIT](https://img.shields.io/badge/license-MIT-6b7280)](LICENSE)

[Quick Start](#-quick-start) · [Why Add the Plugin](#-why-add-the-usage-observer-plugin) · [Panel Tour](#-panel-tour) · [Download v1.0.0-rc.1](https://github.com/mctlisboa/cliproxyapi-finops-console/releases/tag/v1.0.0-rc.1) · [Install & Rollback](docs/installation/RELEASE_INSTALL_AND_ROLLBACK.md)

</div>

<br />

![Costs Overview and Subscription by Harness Cost Matrix (Dark Mode)](docs/screenshots/ux-02.2/01-costs-1280x720-dark.png)

---

## What It Solves

If you run multiple AI subscriptions (Claude Max, ChatGPT / Codex Pro, Gemini) across coding tools like **Claude Code**, **OpenCode**, **Codex CLI**, or **Cursor**, CLIProxyAPI routes the traffic — but answering simple operational and financial questions is hard without dedicated visibility:

- **What did I actually pay this period?** Track confirmed invoices, recurring fees, overages, and credits per calendar billing cycle (with strict currency isolation across `USD`, `EUR`, `AOA`, and more).
- **Are my subscriptions paying off?** Automatically compare subscription spend against pay-as-you-go API equivalents synced from [models.dev](https://models.dev/) and [OpenRouter](https://openrouter.ai/).
- **Which coding harness is burning each seat?** Inspect the interactive **Cost by Subscription and Harness** matrix with exact Hamilton allocation (`0` reconciliation residual).
- **Which seat is about to hit rate limits?** Spot HTTP `429` spikes, P50/P95 latency regressions, and provider-reported quota pressure across your entire fleet before agents stall.

All of this runs **alongside an unmodified official `CLIProxyAPI` binary** — install it independently, upgrade CLIProxyAPI normally, or roll back in under a minute.

---

## Why Add the Usage Observer Plugin?

You can use the **Gravity UI Console alone** as a drop-in `management.html` replacement (`Management-only` mode) to manage config, credentials, OAuth flows, and plugins. Adding the lightweight native **`finops-usage-observer.so`** plugin + **Analytics Service** unlocks the full FinOps and observability platform:

| Capability | Management Panel Only | + Usage Observer Plugin & Analytics |
|---|:---:|:---:|
| **Modern Gravity UI management** (safe YAML diff editor, credentials, OAuth, plugins, logs) | Yes | Yes |
| **Multi-seat attribution** (separate Claude Max #1, #2, #3 by upstream account) | — | **Yes — exact time-windowed seat links** |
| **Harness & project cost breakdown** (Claude Code vs OpenCode vs Codex CLI) | — | **Yes — pseudonymous HMAC key attribution** |
| **Subscription vs API-equivalent ROI & break-even** | — | **Yes — automated `models.dev` + `OpenRouter` sync** |
| **Exact token accounting** (cache read, cache write 5m/1h, reasoning, uncached input) | — | **Yes — provider-specific normalization** |
| **Fleet-wide quota & HTTP 429 pressure ranking** | — | **Yes — live header-based quota snapshots** |
| **Persistent history beyond restarts** (SQLite WAL or PostgreSQL 14–16+) | — | **Yes — hourly rollups, zero 250k truncation** |
| **Zero-prompt forensic Request Explorer & live SSE stream** | — | **Yes — paginated metadata + live stream** |

### Built for Production Safety

- **Zero impact on AI inference latency:** The C-ABI `usage.handle` callback does zero network or disk I/O — it sanitizes metadata in microseconds and enqueues into a non-blocking `16,384`-slot ring buffer.
- **Survives analytics outages without losing telemetry:** If the Analytics Service restarts or goes offline, the plugin automatically spools batches to bounded local disk storage (`64 MiB` default) and replays them with `(proxy_instance_id, request_id)` deduplication once connectivity returns.
- **Privacy & security by default:** Prompts, completions, failure bodies, and raw API keys are **never stored or forwarded**. Client keys are hashed with HMAC-SHA256, and only safe allowlisted rate-limit/usage headers are retained.
- **Measurable data trust:** Every dashboard view reports collection completeness (`complete`, `degraded`, or `unknown`), pricing coverage, and financial reconciliation status — unpriced models are never silently coerced to `$0`.
- **Clean removal at any time:** Delete `finops-usage-observer.so` from `plugins/` and restart CLIProxyAPI; inference traffic continues untouched.

---

## Panel Tour

### 1. Costs Overview & Subscription × Harness Matrix (Light & Dark Themes)
See period cost, estimated API cost, savings/break-even, and financial reconciliation at a glance — and switch the matrix between **Allocated Cost**, **Tokens**, and **Estimated API** value.

![Costs Overview in Light Theme with Cumulative Spend Chart](docs/screenshots/ux-02.2/02-costs-1440x900-light.png)

<details>
<summary><strong>Click any matrix cell for an instant model & request drill-down</strong></summary>
<br />

![Interactive Subscription by Harness Cell Drill-Down Drawer](docs/screenshots/ux-02/05-matrix-cell-drawer-1440.png)

</details>

---

### 2. Operations Overview — Fleet Health, Latency & Quota Pressure
Switch between **Operations** and **Costs** without losing filters. Track request volume, failure rates, HTTP `429` events, P50/P95 latency, collector completeness, and full-fleet quota pressure in one place.

![Operations Overview — Proxy Fleet and Reliability](docs/screenshots/ux-02/01-overview-operations-dark-1440.png)

---

### 3. Automated Pricing Catalogue & Auditable Repricing
Keep API comparison rates fresh automatically using **models.dev** (primary) with **OpenRouter** fallback, add immutable versioned custom overrides for negotiated rates, and preview financial impact before restating open billing periods (closed/confirmed invoices are always protected).

![Automated Pricing Catalogue Screen](docs/screenshots/ux-02.2/04-pricing-catalogue-1440x900-dark.png)

---

### 4. Request Explorer — Zero-Prompt Metadata Forensics
Filter and paginate across every request by model, harness, subscription, or outcome with deterministic cursor pagination — inspecting token breakdown, latency, and applied tariff without ever persisting prompts or secrets.

![Request Explorer with Pagination](docs/screenshots/ux-02/08-request-explorer-pagination-1440.png)

---

### 5. Frictionless Sign-In & Responsive Mobile Experience
Auto-discovers your proxy origin, remembers server hostnames (never persisting keys in `localStorage`), supports **Full Access**, **Management-only**, **Analytics-only**, and **Explore demo** modes, and adapts cleanly down to mobile viewports.

<table>
  <tr>
    <td width="68%" align="center">
      <img src="docs/screenshots/ux-01/01-first-time-dark-1440.png" alt="Gravity UI Sign-In Screen" />
      <br /><sub><b>Sign-In Screen</b> — Compact Gravity UI card with collapsible advanced settings and one-click demo</sub>
    </td>
    <td width="32%" align="center">
      <img src="docs/screenshots/ux-02.2/07-costs-mobile-375x667-light.png" alt="Mobile Costs Dashboard (375x667 Light)" />
      <br /><sub><b>Mobile View (375×667)</b> — 2×2 KPI summary, drawer navigation, and full clarity on phones</sub>
    </td>
  </tr>
</table>

---

## Quick Start

Choose the option that fits your setup best:

### Option 1 — Explore the Interactive Demo (No Server Required)
Try the complete UI right away with a deterministic 92-day dataset:

```bash
pnpm install --frozen-lockfile
pnpm dev:console
```

Open `http://127.0.0.1:4180/` and click **Explore demo** — no credentials or proxy needed.

---

### Option 2 — Install Prebuilt `v1.0.0-rc.1` Release Binaries (Linux `amd64`)

1. Download and verify all checksums from [Release `v1.0.0-rc.1`](https://github.com/mctlisboa/cliproxyapi-finops-console/releases/tag/v1.0.0-rc.1):
   ```bash
   mkdir -p cliproxy-finops && cd cliproxy-finops
   BASE="https://github.com/mctlisboa/cliproxyapi-finops-console/releases/download/v1.0.0-rc.1"
   for f in management.html finops-usage-observer.so cliproxy-finops-analytics-linux-amd64 \
            checksums.txt INSTALL_AND_ROLLBACK.md config.yaml.example analytics.env.example; do
     curl -fsSLO "$BASE/$f"
   done
   sha256sum -c checksums.txt
   ```
2. Follow the step-by-step Native Linux commands in [`INSTALL_AND_ROLLBACK.md`](docs/installation/RELEASE_INSTALL_AND_ROLLBACK.md) to run `cliproxy-finops-analytics-linux-amd64` (static single binary, SQLite WAL out of the box), drop `finops-usage-observer.so` into `CLIProxyAPI`'s `plugins/` folder, and point `MANAGEMENT_STATIC_PATH` to `management.html`.

---

### Option 3 — Self-Hosted Docker Compose Stack

Runs official unmodified `eceasy/cli-proxy-api:v8.1.38` alongside the Analytics Service and Console SPA:

```bash
git clone --branch v1.0.0-rc.1 --depth 1 https://github.com/mctlisboa/cliproxyapi-finops-console.git
cd cliproxyapi-finops-console/deployments/docker

cp .env.example .env
cp config.yaml.example config.yaml
chmod 600 .env config.yaml
# Set ANALYTICS_API_TOKEN & ANALYTICS_HMAC_SALT in .env, and secret-key in config.yaml

# Place the verified finops-usage-observer.so in ./plugin-out (or build it for your host):
docker build -f Dockerfile.plugin-builder --output type=local,dest=./plugin-out ../..

docker compose up -d
```

Default loopback endpoints:
- **CLIProxyAPI & `/v8/management`:** `http://127.0.0.1:8317`
- **Analytics Service (`/api/v1/*`):** `http://127.0.0.1:8319`
- **Gravity UI Console SPA:** `http://127.0.0.1:8080`

---

## How It Fits Together

```text
Coding Harnesses (Claude Code, OpenCode, Codex CLI, Cursor)
                         │
                         ▼
       ┌────────────────────────────────────┐
       │   Unmodified CLIProxyAPI v8.1.38   │◄──── /v8/management (or /v0 fallback)
       │  • management.html (Gravity UI)    │                  │
       │  • finops-usage-observer.so        │                  │
       └─────────────────┬──────────────────┘                  │
                         │ async, non-blocking                 │
                         │ + local disk spool                  │
                         ▼                                     ▼
       ┌────────────────────────────────────┐    ┌──────────────────────────┐
       │    Go Analytics & FinOps Service   │◄───│  Gravity UI Console      │
       │  • SQLite WAL or PostgreSQL 14-16+ │    │  (management.html / SPA) │
       │  • models.dev + OpenRouter sync    │    └──────────────────────────┘
       │  • Micro-USD pricing & Hamilton    │
       └────────────────────────────────────┘
```

### Repository Structure

```text
apps/console/            Gravity UI Management & FinOps Console (SPA + single-file management.html)
plugins/usage-observer/  Standalone C-ABI v1 Usage Observer Plugin (zero CLIProxyAPI imports)
services/analytics/      Independent Go Analytics Service (SQLite WAL / PostgreSQL, pricing sync)
packages/
  analytics-contracts/   Shared TypeScript API & telemetry contracts
  pricing/               Decimal-safe BigInt micro-USD pricing & Hamilton allocation
  api-client/            Version-aware /v8 → /v0 ManagementApiAdapter + AnalyticsClient
  ui/                    Shared Gravity UI table, chart, provenance & state primitives
  synthetic-data/        Deterministic 92-day reconciled dataset for demo & tests
deployments/             Docker Compose stack & credential-free release config templates
docs/                    Install/rollback guides, architecture ADRs, compatibility & qualification docs
tests/                   Browser E2E, persistence integration & upstream CLIProxyAPI compatibility tests
```

---

## Building & Testing from Source

```bash
# TypeScript typecheck, unit tests, production SPA & self-contained management.html
pnpm typecheck && pnpm test:unit && pnpm build:console && pnpm build:singlefile

# Go Analytics Service (-race tests + static Linux amd64 binary)
(cd services/analytics && go test -race ./... && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o bin/analytics ./cmd/analytics)

# Native C-ABI Usage Observer plugin (-race tests + shared library)
(cd plugins/usage-observer && make test && make build)

# Persistence integration & official unmodified CLIProxyAPI v8.1.38 compatibility suite
bash tests/integration/verify_analytics_integration.sh
bash tests/compatibility/verify_upstream_compat.sh
```

---

## Documentation

| Guide | Purpose |
|---|---|
| [Release Install, Upgrade & Rollback Guide](docs/installation/RELEASE_INSTALL_AND_ROLLBACK.md) | Step-by-step Native Linux, Docker Compose, checksum verification, upgrade & rollback |
| [Installation & Deployment Guide](docs/installation/INSTALLATION.md) | Detailed setup for PostgreSQL, custom origins, and optional queue collector |
| [Operations & Rollback Guide](docs/operations/OPERATIONS_AND_ROLLBACK.md) | Online SQLite/Postgres backups, outage recovery, and upstream upgrades |
| [Financial Calculation Methodology](docs/architecture/06-financial-methodology.md) | Integer micro-USD math, token normalization, calendar billing & Hamilton allocation |
| [Feature Parity Matrix](docs/compatibility/02-feature-parity-matrix.md) | Management console capabilities vs upstream Management Center |
| [Telemetry & API Compatibility Matrix](docs/compatibility/03-telemetry-and-api-compatibility.md) | Verified CLIProxyAPI versions, `/v8`→`/v0` adapter & C-ABI contracts |
| [Release Candidate Qualification (UX-02.3)](docs/ux/UX-02.3-rc-qualification.md) | SQLite, PostgreSQL 16, browser E2E, and financial integrity verification |
| [Security Policy](SECURITY.md) · [Contributing](CONTRIBUTING.md) | Vulnerability reporting and contribution guidelines |

---

## License

Released under the [MIT License](LICENSE).
