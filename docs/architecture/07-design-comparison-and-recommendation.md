# Phase 3 Design Comparison, Validation Report & Recommended Direction

**Approval Gate Status:** **STOPPED FOR EXPLICIT DESIGN APPROVAL** (No production backend, no live proxy plugins, no production config edits, no real credentials connected.)

---

## 1. Local Launch Instructions & Live Prototype Preview

Both interactive Gravity UI prototypes share the exact same deterministic 92-day synthetic dataset (`packages/synthetic-data/`, 12,896 events spanning `2026-09-25` through `2026-12-25`, verified 0-micro reconciliation).

```bash
# Install dependencies (pnpm v12+)
pnpm install

# Verify deterministic synthetic FinOps calculations & 0-micro reconciliation
pnpm test:synthetic

# Launch Direction A — Infrastructure Operations Console (http://127.0.0.1:4173)
pnpm dev:operations

# Launch Direction B — AI FinOps & Subscription Intelligence (http://127.0.0.1:4174)
pnpm dev:finops

# Typecheck & production build all workspace packages
pnpm typecheck && pnpm build:prototypes
```

> **Note:** Both local dev servers (`http://127.0.0.1:4173` and `http://127.0.0.1:4174`) are already running in this session for immediate browser review.

---

## 2. Gravity UI Design System & Skill Compliance Record

- **Installed Skill:** `gravity-ui` (`https://github.com/gravity-ui/skills`, commit `8df02e7a55e6e0441cbd758ca2b0c48541cb8f9c`, `.agents/skills/gravity-ui/SKILL.md`).
- **Verified Installed Packages:**
  - `@gravity-ui/uikit@8.4.0` (`Provider`, `Flex`, `Text`, `Button`, `Label`, `Progress`, `Drawer`, `Dialog`, `Select`, `Switch`, `SegmentedRadioGroup`, `TabProvider`/`TabList`/`Tab`, `Pagination`, `Alert`, `TextInput`)
  - `@gravity-ui/navigation@8.1.2` (`AsideHeader`)
  - `@gravity-ui/table@2.0.2` (`Table`, `useTable` over `@tanstack/react-table`)
  - `@gravity-ui/charts@2.2.0` (`Chart` — bar-x, bar-y, line, area, pie)
  - `@gravity-ui/icons@2.25.0` (100% verified against installed `index.d.ts` — zero invented icons)
  - `@gravity-ui/date-components@5.1.1` & `@gravity-ui/date-utils@2.7.3`
- **Styling Compliance:** Semantic `--g-color-*`, `--g-spacing-*`, `--g-border-radius-*` tokens exclusively; zero raw hex colors, zero `--g-color-private-*`, zero `header-3..6`, full `light` and `dark` theme parity via root `<Provider theme={theme}>`.

---

## 3. Architectural Comparison: Direction A vs Direction B

| Dimension | Direction A — Infrastructure Operations Console (`prototypes/operations/`) | Direction B — AI FinOps & Subscription Intelligence (`prototypes/finops/`) |
|---|---|---|
| **Primary Mental Model** | SRE / AI Gateway Operations Command Center | Executive FinOps & Subscription Portfolio Workbench |
| **Navigation Shell** | Collapsible `@gravity-ui/navigation` `AsideHeader` (`menuDensity="compact"`), grouped into *Runtime*, *Capacity & Analytics*, and *Control Plane* | Two-tier horizontal Domain Ribbon (`FinOps`, `Subscriptions`, `Harnesses`, `Models & Tokens`, `Proxy Control`) + contextual `TabList` sub-navigation (no left sidebar) |
| **Default Theme & Density** | Dark default (`light` toggle); maximum information density with 1px hairline metric strips and split-pane telemetry | Light editorial default (`dark` toggle); structured financial ledger hero tiles and optimization action rails |
| **Overview Priority** | Throughput & HTTP 429 burst chart, P95 latency/TTFT curves, Live Quota Pressure rail with reset countdowns, Fleet Account cooldown status & active alerts | 4-pillar Financial Ledger (Actual vs API-Equiv vs Savings/ROI vs Monthly Forecast), Cumulative Break-Even Curve, Live Computed Optimization Opportunities, Subscription ROI Scorecard, Project/Credvia Share |
| **Subscriptions Workflow** | Sortable fleet table emphasizing peak quota pressure (`Provider` vs `Local`), 429 counts, and account cooldown resets | Grouped ROI Portfolio cards (*Underutilized / Negative Savings* pinned at top → *High-ROI Fixed* with break-even day → *PAYG Metered*) + Break-Even Trajectory deep-dive |
| **Harnesses & Projects** | Tabbed operational fleet inventory (Harnesses / Projects / Background Agents) with latency & cache efficiency | Full Chargeback Ledger with inline `$0.00` Reconciliation Audit footer + Project Budget Burn bars (Credvia `CC-104` at 90.6%) + Allocation Sensitivity Matrix (`API-Equiv` vs `Token` vs `Request`) |
| **Live Activity & Explorer** | Real-time streaming latency/TTFT charts + dense forensic Request Explorer with slide-over Trace/Header/Token Drawer | Real-time Burn Rate valuation ticker (US cents/req) + cost-first Request Ledger Drawer |
| **Best Suited For** | Continuous proxy monitoring, diagnosing 429 rate-limit storms, managing OAuth accounts & plugins day-to-day | Auditing $800+/mo across Claude Max/ChatGPT Pro/Google Ultra subscriptions, eliminating idle seats, Credvia/team chargeback, and pricing sensitivity analysis |

---

## 4. Browser & Responsive Viewport Validation Matrix

Both prototypes were rendered in a live headless Chromium browser and audited across all 4 mandatory widths, both themes, interactive filtering, date-range changes, live re-pricing, and slide-over drawers:

| Check | Direction A (`4173`) | Direction B (`4174`) |
|---|---|---|
| **1440px Desktop** | PASS (`overflowX: false`, 0 console errors) | PASS (`overflowX: false`, single-row header, 0 console errors) |
| **1280px Laptop** | PASS (`overflowX: false`, tested live `90d` switch: 12,746 reqs / 1.74B tok) | PASS (`overflowX: false`, tested live `kimi-k2.5-preview` re-pricing: `98.1% → 99.2%`) |
| **1024px Tablet / Compact** | PASS (`overflowX: false`, `AsideHeader` auto-collapses to 44px icon rail) | PASS (`overflowX: false`, responsive 2-col hero + full-width charts) |
| **390px Mobile** | PASS (`overflowX: false`, mobile top bar + left navigation `Drawer`) | PASS (`overflowX: false`, hamburger `Drawer` + single-col stacked ledger) |
| **Dark & Light Themes** | PASS (both verified visually) | PASS (both verified visually) |
| **Financial Reconciliation** | PASS (`$813.13` actual, `$2,022.85` equiv, `+$1,209.72` savings, `$0.00` residual) | PASS (identical to the penny across every shared screen) |

### Visual Refinement Pass Applied During Review
1. Replaced double-border cell rules on Direction A's KPI strip with a clean `1px` CSS hairline grid (`gap: 1px; background: var(--g-color-line-generic)`).
2. Tightened Direction B's top header navigation and hid the hamburger button above `1024px` so all 5 pillars + status badges sit cleanly on a single 41px bar at `1440px` and `1280px`.
3. Added the **Subscription Break-Even Scorecard** beneath Direction B's cumulative savings chart to eliminate vertical whitespace imbalance against the Optimization Opportunities rail.
4. Added `attributes={{ style: { width: '100%' } }}` on Gravity UI `<Table>` wrappers so tables stretch edge-to-edge cleanly, and `justify-items: start` on drawer key-value grids so `Label` chips hug their content cleanly.
5. Calibrated Codex/Gemini token profiles so all 4 production subscriptions break even (`1.01×–6.67×`) while the 2 spare seats (`Claude Pro QA Sandbox`, `ChatGPT Plus Auxiliary`) remain cleanly underutilized with negative net savings (`-$19.72`, `-$19.74`).

---

## 5. Principal Screenshots Gallery (`docs/screenshots/`)

- **Direction A — Overview (1440px Dark):** `docs/screenshots/direction-a-overview-1440-dark.png`
- **Direction A — Subscriptions Fleet (1440px Dark):** `docs/screenshots/direction-a-subscriptions-1440-dark.png`
- **Direction A — Request Explorer (1440px Dark):** `docs/screenshots/direction-a-request-explorer-1440-dark.png`
- **Direction A — Forensic Request Drawer (1440px Dark):** `docs/screenshots/direction-a-forensic-drawer-1440-dark.png`
- **Direction A — 90-Day Range (1280px) & Compact (1024px) & Mobile (390px):** `direction-a-overview-90d-1280.png`, `direction-a-overview-1024.png`, `direction-a-mobile-390.png`
- **Direction B — FinOps Overview (1440px Light):** `docs/screenshots/direction-b-overview-1440-light.png`
- **Direction B — Subscription Portfolio ROI (1440px Light):** `docs/screenshots/direction-b-subscriptions-1440-light.png`
- **Direction B — Harnesses & Credvia Chargeback (1440px Light & Dark):** `direction-b-harnesses-chargeback-1440-light.png`, `direction-b-harnesses-chargeback-1440-dark.png`
- **Direction B — Live Re-Priced (1280px) & Tablet (1024px) & Mobile (390px):** `direction-b-overview-repriced-1280.png`, `direction-b-overview-1024.png`, `direction-b-mobile-390.png`

---

## 6. Recommended Design Direction

**Recommendation: Adopt Direction A's Infrastructure Shell (`AsideHeader` + Persistent Filter Bar + Dense Operational Tables + Forensic Drawer) enriched with Direction B's FinOps Analytical Modules (Executive Savings/Break-Even Scorecard, Live Optimization Opportunities, ROI-Grouped Subscription Portfolio, and Allocation Sensitivity Matrix).**

### Rationale
1. **Complete Control-Plane Scalability:** A real CLIProxyAPI replacement console must house 15+ distinct screens spanning real-time proxy operations, OAuth/credential management, plugin store, YAML config editing, and FinOps analytics. Direction A's collapsible `@gravity-ui/navigation` `AsideHeader` scales cleanly to all 15+ screens (including future plugin resource pages) without wrapping top-bar links on `1024px`–`1280px` screens.
2. **Superior FinOps Clarity from Direction B:** Direction B's **Subscription Break-Even Trajectory**, **Optimization Opportunities Rail** (surfacing idle seats, unpriced models, and overflow risk immediately), **Reconciliation Audit Footer**, and **Allocation Sensitivity Matrix** deliver dramatically clearer financial decision-making than raw operational tables alone.
3. **Unified User-Selectable Landing Lens (Optional Enhancement):** In Phase 4 production, we can ship a single Gravity UI console using Direction A's `AsideHeader` shell where Overview offers a one-click **`Operations` | `FinOps`** workspace mode switch (remembered per user alongside Light/Dark theme), giving SRE operators instant traffic/quota telemetry and FinOps owners instant ROI/chargeback intelligence!

---

## 7. Complete Phase 3 Deliverables Index (All 17 Items)

1. Upstream repository assessment → [`01-upstream-assessment.md`](01-upstream-assessment.md)
2. Verified no-fork feasibility report → [`01-upstream-assessment.md`](01-upstream-assessment.md#3-verified-no-fork-feasibility-report)
3. Feature parity matrix → [`../compatibility/02-feature-parity-matrix.md`](../compatibility/02-feature-parity-matrix.md)
4. Telemetry capability matrix → [`../compatibility/03-telemetry-and-api-compatibility.md`](../compatibility/03-telemetry-and-api-compatibility.md)
5. Management API compatibility matrix → [`../compatibility/03-telemetry-and-api-compatibility.md`](../compatibility/03-telemetry-and-api-compatibility.md#3-management-api-compatibility-matrix-v8management-vs-v0management)
6. Architecture decision record (ADR-001) → [`04-architecture-and-adr.md`](04-architecture-and-adr.md)
7. Component architecture diagram (Mermaid) → [`04-architecture-and-adr.md`](04-architecture-and-adr.md#3-component-architecture-diagram)
8. Proposed database schema (SQLite WAL + Postgres notes) → [`05-data-model-and-schema.md`](05-data-model-and-schema.md)
9. Financial calculation methodology → [`06-financial-methodology.md`](06-financial-methodology.md)
10. Plugin compatibility assessment → [`01-upstream-assessment.md`](01-upstream-assessment.md#4-plugin-compatibility-assessment)
11. Risks and limitations → [`04-architecture-and-adr.md`](04-architecture-and-adr.md#5-risks-limitations--mitigations)
12. Implementation roadmap → [`04-architecture-and-adr.md`](04-architecture-and-adr.md#6-phased-implementation-roadmap-post-approval)
13. Two executable interactive Gravity UI prototypes → `prototypes/operations/` & `prototypes/finops/` (backed by `packages/synthetic-data/`)
14. Preview links & local launch instructions → Section 1 above
15. Screenshots of principal screens → `docs/screenshots/` (14 verified captures across `1440px`, `1280px`, `1024px`, `390px`)
16. Design comparison → Section 3 above
17. Recommended design direction → Section 6 above
