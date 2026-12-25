# Financial Calculation, Token Accounting & Quota Methodology

This document defines the exact mathematical rules used by both the interactive prototypes (`packages/synthetic-data/`) and the future production Go Analytics Service (`services/analytics/`).

---

## 1. Decimal-Safe Arithmetic Standard

- **Internal Unit:** Every monetary figure is computed in **signed integer micro-units** (`1 USD = 1,000,000 micros`, using `BigInt` in TypeScript and `int64` / `math/big` in Go).
- **Rate Representation:** Token prices are stored as integer micro-units per 1,000,000 tokens (`rate_micros_per_1m`).
- **Per-Event Formula (Half-Up Integer Rounding):**
  $$\text{component\_micros} = \left\lfloor \frac{\text{tokens} \times \text{rate\_micros\_per\_1m} + 500{,}000}{1{,}000{,}000} \right\rfloor$$
- **Multi-Currency Handling:** Every monetary amount carries an explicit ISO-4217 currency code. When aggregating mixed currencies into a user's display currency, an explicit, dated FX rate table is applied and displayed in the UI; native-currency totals remain inspectable per subscription.
- **Unknown Prices Rule:** If no active `pricing_schedules` row covers `(provider_id, response_model ?? executed_model, service_tier, context_tier, requested_at)`, `api_equiv_micros = NULL` and `pricing_status = 'unpriced_model'`. **Unknown prices are NEVER treated as `$0.00`.**

---

## 2. Canonical Token Normalization (Non-Overlapping Buckets)

Directly aligned with `CLIProxyAPI v8.1.38` (`sdk/cliproxy/usage/accounting.go` `TokenAccountingSchemaVersion = 2`):

For every request, raw provider counters are normalized into six **mutually exclusive** buckets before pricing:

$$T_{\text{total}} = \underbrace{I_{\text{uncached}} + C_{\text{read}} + C_{\text{write\_5m}} + C_{\text{write\_1h}}}_{I_{\text{total}}} + \underbrace{O_{\text{non\_reason}} + O_{\text{reason}}}_{O_{\text{total}}} + U_{\text{unclassified}}$$

| Provider Accounting Class | Providers | Normalization Formula |
|---|---|---|
| **`Independent`** | Claude / Anthropic | $I_{\text{uncached}} = \text{InputTokens}$; $C_{\text{read}} = \text{CacheReadTokens}$; $C_{\text{write}} = \text{CacheCreationTokens}$; $O_{\text{non\_reason}} = \text{OutputTokens}$; $O_{\text{reason}} = \text{ReasoningTokens}$. |
| **`SeparateReasoning`** | Gemini / Vertex / AI Studio / Antigravity | $I_{\text{uncached}} = \text{InputTokens} - C_{\text{read}} - C_{\text{write}}$; $O_{\text{non\_reason}} = \text{OutputTokens}$; $O_{\text{reason}} = \text{ReasoningTokens}$ (added to $O_{\text{total}}$). |
| **`Subset`** | OpenAI / Codex / xAI / Kimi / Qwen / DeepSeek / OpenRouter | $I_{\text{uncached}} = \text{InputTokens} - C_{\text{read}} - C_{\text{write}}$; $O_{\text{non\_reason}} = \text{OutputTokens} - O_{\text{reason}}$. |

If any subtraction would become negative or deviate from `TotalTokens`, `token_quality` is flagged `'inconsistent'` and the event is excluded from priced sums until inspected.

---

## 3. Core Financial Metrics (Strict Definitions)

### 3.1. API-Equivalent Cost ($C_{\text{equiv}}$)
Estimated direct pay-as-you-go API expenditure for all **priced** requests in the selected window $W$:

$$C_{\text{equiv}}(e) = \text{price}(I_{\text{uncached}}, r_{\text{in}}) + \text{price}(C_{\text{read}}, r_{\text{cr}}) + \text{price}(C_{\text{write\_5m}}, r_{\text{cw5}}) + \text{price}(C_{\text{write\_1h}}, r_{\text{cw1h}}) + \text{price}(O_{\text{non\_reason}}, r_{\text{out}}) + \text{price}(O_{\text{reason}}, r_{\text{reason}})$$

- Context-length tier selection: when `I_total > context_tier_min_tokens` (e.g., `> 200,000` tokens on Claude/Gemini long-context schedules), the higher tier rate applies.
- Service tier selection: uses `ResponseServiceTier ?? EffectiveServiceTier ?? ServiceTier ?? 'standard'`.

### 3.2. Actual Expenditure ($E_{\text{actual}}$)
Confirmed + configured recurring subscription expenditure plus confirmed/metered PAYG expenditure, **without double-counting bundled subscription consumption**:

- For a **Fixed Recurring Subscription** $s$ over selected date window $W$:
  - Within a full billing period $P$: $E_{\text{actual}}(s, P) = \text{base\_fee}(P) + \text{overage}(P) - \text{credits}(P)$.
  - For an arbitrary reporting window $W$ overlapping one or more billing periods $P_i$: **exact day-prorated share** of each overlapping period:
    $$E_{\text{actual}}(s, W) = \sum_{P_i \cap W \neq \emptyset} E_{\text{actual}}(s, P_i) \times \frac{|P_i \cap W|}{|P_i|}$$
  - UI always distinguishes **Confirmed Invoice Charges** vs **Configured Recurring Estimates**.
- For a **PAYG Metered Provider** $p$:
  - $E_{\text{actual}}(p, W) = \sum_{e \in (p, W)} \text{metered\_actual}(e)$ (zero double-counting with fixed subscriptions).

### 3.3. Allocated Subscription Cost ($A_{s,g}$)
Cost allocation is performed **independently per subscription $s$ and billing period $P$** (never pooled across subscriptions first), then aggregated across subscriptions for any slice $g$ (harness, project, or agent).

Supported allocation methods per subscription:
1. **`api_equivalent` (Default when subscription pricing coverage $\ge 80\%$):** Weight by each group's share of $C_{\text{equiv}}(s, P)$.
2. **`tokens`:** Weight by each group's share of canonical $T_{\text{total}}(s, P)$.
3. **`requests`:** Weight by each group's share of successful request count.
4. **`manual`:** Operator-configured fixed basis-point weights summing to `10,000 bps` (100.00%).

**Unallocated Expenditure Rule:**
- If a subscription has **zero** usage in period $P$, 100% of $E_{\text{actual}}(s, P)$ is assigned to **`Unallocated (Idle Subscription)`** — never dropped and never falsely smeared onto other subscriptions!
- If pricing coverage for $s$ is $< 80\%$ under `api_equivalent` mode, the engine either falls back to `tokens` weighting (with explicit UI badge) or preserves unpriced share as `Unallocated (Insufficient Pricing Coverage)` per policy.
- Consumption with `attribution_status = 'unattributed'` receives its honest allocated share under the explicit **`Unattributed`** bucket so total allocated expenditure always reconciles.

**Exact Reconciliation (Largest Remainder / Hamilton Method):**
To guarantee that $\sum_g A_{s,g} = E_{\text{actual}}(s, W)$ to the exact **single micro-unit** (`tolerance = 0 micros`, display `$0.00`):
1. Compute exact floor allocation $a_g = \lfloor E \times w_g / W_{\text{total}} \rfloor$ and remainder $r_g = (E \times w_g) \bmod W_{\text{total}}$.
2. Distribute the residual $R = E - \sum_g a_g$ one micro-unit each to the $R$ groups with largest $r_g$ (deterministic tie-break by group ID).

### 3.4. Estimated Savings ($S$)
$$S(W) = C_{\text{equiv}}^{\text{comparable}}(W) - E_{\text{actual}}^{\text{comparable}}(W)$$

- Computed **only across comparable scopes** (subscription-backed traffic where both $E_{\text{actual}}$ and $C_{\text{equiv}}$ exist). PAYG metered traffic naturally yields $S = 0$ (or actual vs list discount if negotiated).
- **Negative Savings (Underutilization):** Clearly displayed as negative currency (e.g., `-$118.40`, red/warning semantic label) — never clamped to `$0`.
- **Incomplete Comparisons:** Whenever `pricing_coverage_pct < 95%`, savings displays an explicit *Partial Pricing Coverage* indicator showing both priced coverage % and unpriced request count.

### 3.5. Derived FinOps Metrics
| Metric | Exact Formula |
|---|---|
| **Pricing Coverage %** | $\frac{\text{priced\_requests}}{\text{successful\_requests}} \times 100$ |
| **Attribution Coverage %** | $\frac{\text{explicit\_requests} + \text{detected\_requests}}{\text{total\_requests}} \times 100$ |
| **Effective Cost / 1M Tokens** | $\frac{E_{\text{actual}}}{T_{\text{total}} / 10^6}$ |
| **Cost / Request** & **Cost / Successful Request** | $\frac{E_{\text{actual}}}{N_{\text{total}}}$ and $\frac{E_{\text{actual}}}{N_{\text{success}}}$ |
| **Subscription Break-Even Ratio** | $\frac{C_{\text{equiv}}(s, P)}{E_{\text{actual}}(s, P)}$ (`≥ 1.0×` = profitable; `< 1.0×` = underutilized; break-even day = first calendar day in $P$ where cumulative $C_{\text{equiv}} \ge E_{\text{actual}}$) |
| **Cache Efficiency %** | $\frac{C_{\text{read}}}{I_{\text{uncached}} + C_{\text{read}} + C_{\text{write}}} \times 100$ |
| **Monthly Expenditure Forecast** | Fixed committed recurring fees for open periods + linear/EWMA run-rate projection of PAYG metered & overage spend over remaining days in month |
| **Projected Quota Exhaustion** | Only computed for `Provider-Reported` quota windows: $t_{\text{exhaust}} = t_{\text{now}} + \frac{\text{remaining\_pct}}{\text{observed\_burn\_pct\_per\_hour}}$; suppressed if burn rate $\le 0$ or quota is `Unknown`. |

---

## 4. Quota Provenance Classification

Every quota indicator in the UI MUST carry one of four explicit provenance tags:
1. **`Provider-Reported`:** Directly returned by a verified provider quota API (e.g., Anthropic OAuth usage, Codex quota, Antigravity/Google Ultra quota, xAI/Kimi quota, or plugin quota endpoint) or official rate-limit headers.
2. **`Local Count`:** Locally measured token/request count from CLIProxyAPI telemetry compared against a manually declared budget/cap (never labelled as an official provider quota %).
3. **`Estimated`:** Extrapolated from recent burn rate + last provider-reported snapshot (always shows timestamp of last provider refresh).
4. **`Unknown`:** Provider exposes no quota endpoint and no local cap is configured. Displayed explicitly as `Unknown` — **never** fabricated from token counts.
