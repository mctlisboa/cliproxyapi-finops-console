# Proposed Analytics Database Schema & Data Model

**Primary Target:** SQLite 3 (WAL mode, `foreign_keys = ON`, `busy_timeout = 5000`, pure-Go `modernc.org/sqlite`) for single-instance self-hosted deployments.  
**Multi-Instance Option:** PostgreSQL 15+ (`pgx/v5`) using equivalent standard SQL types (`BIGINT`, `TEXT`, `TIMESTAMPTZ`, `NUMERIC(18,8)` / integer micro-units).  
**Financial Precision Strategy:** All monetary amounts are stored as **exact signed integer micro-units (`amount_micros BIGINT`, where `1,000,000 micros = 1.000000` major currency unit — i.e., 6 decimal places)** plus explicit ISO-4217 `currency TEXT` (e.g., `'USD'`). Per-million-token pricing rates are stored as `rate_micros_per_1m BIGINT` (exact to `$0.000001 / 1M tokens`). This guarantees zero IEEE-754 floating-point drift across both SQLite and PostgreSQL!

---

## 1. Entity-Relationship Overview

```mermaid
erDiagram
  proxy_instances ||--o{ usage_events : emits
  proxy_instances ||--o{ collector_heartbeats : reports
  providers ||--o{ upstream_accounts : owns
  providers ||--o{ subscriptions : bills
  providers ||--o{ pricing_schedules : defines
  subscriptions ||--o{ account_subscription_links : covers
  upstream_accounts ||--o{ account_subscription_links : assigned_to
  subscriptions ||--o{ billing_periods : has
  billing_periods ||--o{ subscription_charges : records
  billing_periods ||--o{ cost_allocations : distributes
  upstream_accounts ||--o{ quota_snapshots : observes
  client_identities ||--o{ usage_events : attributed_to
  harnesses ||--o{ client_identities : groups
  projects ||--o{ client_identities : scopes
  agents ||--o{ client_identities : scopes
  models ||--o{ pricing_schedules : priced_by
  models ||--o{ usage_events : executes
  alert_rules ||--o{ alert_events : triggers
```

---

## 2. Core DDL Specification (SQLite Primary / PostgreSQL Compatible)

```sql
-- ============================================================================
-- 1. INFRASTRUCTURE & COLLECTION HEALTH
-- ============================================================================

CREATE TABLE proxy_instances (
  id                  TEXT PRIMARY KEY,          -- CLIProxyAPI server_id or configured instance ID
  display_name        TEXT NOT NULL,
  management_base_url TEXT,
  proxy_version       TEXT,
  management_api_ver  TEXT NOT NULL DEFAULT 'v8', -- 'v8' | 'v0' | 'home_managed'
  collection_mode     TEXT NOT NULL,              -- 'native_plugin' | 'queue_http' | 'queue_resp'
  first_seen_at       INTEGER NOT NULL,           -- UTC epoch ms
  last_seen_at        INTEGER NOT NULL
);

CREATE TABLE collector_heartbeats (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  proxy_instance_id   TEXT NOT NULL REFERENCES proxy_instances(id),
  collector_kind      TEXT NOT NULL,              -- 'native_plugin' | 'queue_http' | 'queue_resp'
  collector_version   TEXT NOT NULL,
  reported_at         INTEGER NOT NULL,           -- UTC epoch ms
  status              TEXT NOT NULL,              -- 'healthy' | 'degraded' | 'spooling' | 'error'
  buffer_depth        INTEGER NOT NULL DEFAULT 0,
  spool_bytes         INTEGER NOT NULL DEFAULT 0,
  events_accepted     INTEGER NOT NULL DEFAULT 0,
  events_dropped      INTEGER NOT NULL DEFAULT 0,
  last_error          TEXT,
  lossless_guarantee  INTEGER NOT NULL DEFAULT 1  -- 1 for native_plugin (within spool), 0 for queue
);
CREATE INDEX idx_heartbeats_instance_time ON collector_heartbeats(proxy_instance_id, reported_at DESC);

-- Single-consumer advisory lease for optional Queue Collector (Component D)
CREATE TABLE collector_leases (
  proxy_instance_id   TEXT PRIMARY KEY REFERENCES proxy_instances(id),
  holder_id           TEXT NOT NULL,
  acquired_at         INTEGER NOT NULL,
  expires_at          INTEGER NOT NULL
);

-- ============================================================================
-- 2. PROVIDERS, UPSTREAM ACCOUNTS & SUBSCRIPTIONS
-- ============================================================================

CREATE TABLE providers (
  id                  TEXT PRIMARY KEY,          -- 'claude', 'codex', 'openai', 'gemini', 'antigravity', 'openrouter', etc.
  display_name        TEXT NOT NULL,
  token_semantics     TEXT NOT NULL,             -- 'independent' | 'separate_reasoning' | 'subset' | 'unknown'
  billing_model       TEXT NOT NULL,             -- 'subscription' | 'payg' | 'hybrid'
  created_at          INTEGER NOT NULL
);

-- Historical upstream account registry (preserves records even after credential rotation/deletion)
CREATE TABLE upstream_accounts (
  id                  TEXT PRIMARY KEY,          -- Stable internal UUID
  proxy_instance_id   TEXT NOT NULL REFERENCES proxy_instances(id),
  provider_id         TEXT NOT NULL REFERENCES providers(id),
  auth_id             TEXT,                      -- CLIProxyAPI AuthID (nullable for legacy queue)
  auth_index          TEXT,                      -- CLIProxyAPI AuthIndex
  account_key_hash    TEXT NOT NULL,             -- HMAC-SHA256 of non-secret auth identifier/source
  account_label       TEXT NOT NULL,             -- Operator-friendly label (e.g. "Claude Max #1 - Core")
  auth_type           TEXT NOT NULL,             -- 'oauth' | 'apikey' | 'vertex' | 'plugin'
  status              TEXT NOT NULL DEFAULT 'active', -- 'active' | 'rotated' | 'disabled' | 'deleted'
  first_seen_at       INTEGER NOT NULL,
  retired_at          INTEGER
);
CREATE INDEX idx_upstream_accounts_lookup ON upstream_accounts(proxy_instance_id, provider_id, auth_id, auth_index);

CREATE TABLE subscriptions (
  id                  TEXT PRIMARY KEY,
  name                TEXT NOT NULL,
  provider_id         TEXT NOT NULL REFERENCES providers(id),
  plan_name           TEXT NOT NULL,             -- e.g. 'Claude Max 20x', 'ChatGPT Pro', 'Google AI Ultra'
  billing_mode        TEXT NOT NULL,             -- 'fixed_recurring' | 'payg_metered' | 'hybrid'
  currency            TEXT NOT NULL DEFAULT 'USD',
  recurring_micros    BIGINT NOT NULL DEFAULT 0, -- Exact fixed subscription fee in micro-units
  billing_frequency   TEXT NOT NULL,             -- 'monthly' | 'annual' | 'weekly' | 'metered'
  billing_anchor_day  INTEGER,                   -- 1..31
  activated_at        INTEGER NOT NULL,
  renews_at           INTEGER,
  cancelled_at        INTEGER,
  allocation_method   TEXT NOT NULL DEFAULT 'api_equivalent', -- 'api_equivalent' | 'tokens' | 'requests' | 'manual'
  quota_definition_json TEXT,                    -- Optional declared rolling/monthly limits metadata
  labels_json         TEXT NOT NULL DEFAULT '{}',
  cost_provenance     TEXT NOT NULL DEFAULT 'configured_recurring', -- 'confirmed_invoice' | 'configured_recurring' | 'metered_estimated'
  updated_at          INTEGER NOT NULL
);

-- Time-windowed link allowing multiple credentials per subscription and credential reassignment over time
CREATE TABLE account_subscription_links (
  id                  TEXT PRIMARY KEY,
  upstream_account_id TEXT NOT NULL REFERENCES upstream_accounts(id),
  subscription_id     TEXT NOT NULL REFERENCES subscriptions(id),
  effective_from      INTEGER NOT NULL,
  effective_to        INTEGER,                   -- NULL = currently active assignment
  created_at          INTEGER NOT NULL
);
CREATE INDEX idx_acct_sub_window ON account_subscription_links(upstream_account_id, effective_from, effective_to);

CREATE TABLE billing_periods (
  id                  TEXT PRIMARY KEY,
  subscription_id     TEXT NOT NULL REFERENCES subscriptions(id),
  period_start        INTEGER NOT NULL,
  period_end          INTEGER NOT NULL,
  status              TEXT NOT NULL,             -- 'open' | 'closed' | 'reconciled'
  currency            TEXT NOT NULL,
  base_fee_micros     BIGINT NOT NULL DEFAULT 0,
  overage_micros      BIGINT NOT NULL DEFAULT 0,
  confirmed_total_micros BIGINT,                 -- Non-null when invoice/statement confirmed
  UNIQUE(subscription_id, period_start, period_end)
);

CREATE TABLE subscription_charges (
  id                  TEXT PRIMARY KEY,
  billing_period_id   TEXT NOT NULL REFERENCES billing_periods(id),
  charge_type         TEXT NOT NULL,             -- 'base_fee' | 'overage' | 'credit' | 'tax' | 'payg_invoice'
  provenance          TEXT NOT NULL,             -- 'confirmed' | 'configured_estimate'
  currency            TEXT NOT NULL,
  amount_micros       BIGINT NOT NULL,
  charged_at          INTEGER NOT NULL,
  notes               TEXT
);

-- ============================================================================
-- 3. CLIENT IDENTITIES, HARNESSES, PROJECTS & AGENTS (ZERO RAW API KEYS)
-- ============================================================================

CREATE TABLE harnesses (
  id                  TEXT PRIMARY KEY,          -- 'claude-code', 'codex-cli', 'opencode', 'cursor', 'gemini-cli', 'custom-agent'
  display_name        TEXT NOT NULL,
  category            TEXT NOT NULL,             -- 'coding_cli' | 'ide' | 'background_agent' | 'application'
  icon_key            TEXT
);

CREATE TABLE projects (
  id                  TEXT PRIMARY KEY,          -- e.g. 'credvia', 'platform-infra', 'finops-console'
  display_name        TEXT NOT NULL,
  team                TEXT,
  cost_centre         TEXT,
  environment         TEXT NOT NULL DEFAULT 'development', -- 'development' | 'staging' | 'production' | 'ci'
  monthly_budget_micros BIGINT,
  currency            TEXT NOT NULL DEFAULT 'USD'
);

CREATE TABLE agents (
  id                  TEXT PRIMARY KEY,
  display_name        TEXT NOT NULL,
  project_id          TEXT REFERENCES projects(id),
  harness_id          TEXT REFERENCES harnesses(id),
  agent_kind          TEXT NOT NULL              -- 'interactive' | 'background_worker' | 'ci_reviewer' | 'automation'
);

-- Maps server-side HMAC-SHA256 pseudonymous key hashes to attribution dimensions.
-- Supports key rotation: multiple client_key_hashes can share the same logical identity_group_id.
CREATE TABLE client_identities (
  id                  TEXT PRIMARY KEY,
  identity_group_id   TEXT NOT NULL,             -- Stable across key rotation
  client_key_hash     TEXT NOT NULL UNIQUE,      -- HMAC-SHA256(analytics_salt, raw_client_key); NEVER raw key
  key_hint            TEXT,                      -- Safe 4-char opaque suffix or operator label (never prefix secret)
  harness_id          TEXT REFERENCES harnesses(id),
  project_id          TEXT REFERENCES projects(id),
  agent_id            TEXT REFERENCES agents(id),
  team                TEXT,
  environment         TEXT,
  cost_centre         TEXT,
  labels_json         TEXT NOT NULL DEFAULT '{}',
  effective_from      INTEGER NOT NULL,
  rotated_at          INTEGER
);

-- ============================================================================
-- 4. MODELS, ALIASES & VERSIONED PRICING SCHEDULES
-- ============================================================================

CREATE TABLE models (
  id                  TEXT PRIMARY KEY,          -- Canonical model ID, e.g. 'claude-opus-4-6', 'gpt-5.4'
  provider_id         TEXT NOT NULL REFERENCES providers(id),
  display_name        TEXT NOT NULL,
  family              TEXT NOT NULL,
  context_window      INTEGER,
  supports_reasoning  INTEGER NOT NULL DEFAULT 0,
  supports_caching    INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE model_aliases (
  alias_name          TEXT NOT NULL,
  provider_id         TEXT NOT NULL,
  target_model_id     TEXT NOT NULL REFERENCES models(id),
  observed_first_at   INTEGER NOT NULL,
  observed_last_at    INTEGER NOT NULL,
  PRIMARY KEY (alias_name, provider_id, target_model_id)
);

CREATE TABLE pricing_schedules (
  id                          TEXT PRIMARY KEY,
  provider_id                 TEXT NOT NULL REFERENCES providers(id),
  model_id                    TEXT NOT NULL REFERENCES models(id),
  service_tier                TEXT NOT NULL DEFAULT 'standard', -- 'standard' | 'priority' | 'flex' | 'batch'
  context_tier_min_tokens     INTEGER NOT NULL DEFAULT 0,       -- e.g. 0 or 200001 for long-context surcharge
  currency                    TEXT NOT NULL DEFAULT 'USD',
  input_micros_per_1m         BIGINT NOT NULL,
  output_micros_per_1m        BIGINT NOT NULL,
  cache_read_micros_per_1m    BIGINT,
  cache_write_5m_micros_per_1m BIGINT,
  cache_write_1h_micros_per_1m BIGINT,
  reasoning_micros_per_1m     BIGINT,                           -- NULL means priced at output_micros_per_1m
  effective_from              INTEGER NOT NULL,
  effective_to                INTEGER,
  pricing_source              TEXT NOT NULL,                    -- 'official_vendor_list' | 'custom_override'
  source_url                  TEXT,
  notes                       TEXT
);
CREATE INDEX idx_pricing_lookup ON pricing_schedules(provider_id, model_id, service_tier, effective_from, effective_to);

-- ============================================================================
-- 5. USAGE EVENTS (NORMALIZED FACT TABLE) & ROLLUPS
-- ============================================================================

CREATE TABLE usage_events (
  id                      INTEGER PRIMARY KEY AUTOINCREMENT,
  proxy_instance_id       TEXT NOT NULL REFERENCES proxy_instances(id),
  request_id              TEXT NOT NULL,         -- UUID v4 from CLIProxyAPI
  trace_id                TEXT,                  -- Correlates failover/retry attempts
  selection_id            TEXT,
  session_id_hash         TEXT,                  -- Pseudonymized session ID for session grouping
  requested_at            INTEGER NOT NULL,      -- UTC epoch ms
  ingested_at             INTEGER NOT NULL,
  collection_source       TEXT NOT NULL,         -- 'native_plugin' | 'queue_http' | 'queue_resp'

  -- Routing & Model
  provider_id             TEXT NOT NULL,
  executor_type           TEXT,
  upstream_account_id     TEXT REFERENCES upstream_accounts(id),
  subscription_id         TEXT REFERENCES subscriptions(id), -- Snapshot at ingestion via effective window
  requested_alias         TEXT,
  executed_model          TEXT NOT NULL,
  response_model          TEXT,
  is_substituted          INTEGER NOT NULL DEFAULT 0,
  reasoning_effort        TEXT,
  service_tier            TEXT NOT NULL DEFAULT 'standard',
  stream                  INTEGER NOT NULL DEFAULT 0,

  -- Attribution (Zero raw API key)
  client_key_hash         TEXT,
  client_identity_id      TEXT REFERENCES client_identities(id),
  harness_id              TEXT REFERENCES harnesses(id),
  project_id              TEXT REFERENCES projects(id),
  agent_id                TEXT REFERENCES agents(id),
  attribution_status      TEXT NOT NULL,         -- 'explicit' | 'reliably_detected' | 'unattributed'

  -- Performance & Outcome
  latency_ms              INTEGER NOT NULL,
  ttft_ms                 INTEGER,               -- NULL when unavailable (queue mode / non-stream)
  failed                  INTEGER NOT NULL DEFAULT 0,
  http_status             INTEGER,
  failure_category        TEXT,                  -- 'rate_limit' | 'quota_exhausted' | 'upstream_5xx' | 'client_cancel' | 'auth_error'

  -- Canonical Non-Overlapping Token Breakdown (v2 invariants)
  token_quality           TEXT NOT NULL,         -- 'complete' | 'unclassified' | 'inconsistent' | 'missing'
  input_uncached_tokens   BIGINT NOT NULL DEFAULT 0,
  cache_read_tokens       BIGINT NOT NULL DEFAULT 0,
  cache_write_5m_tokens   BIGINT NOT NULL DEFAULT 0,
  cache_write_1h_tokens   BIGINT NOT NULL DEFAULT 0,
  output_non_reason_tokens BIGINT NOT NULL DEFAULT 0,
  reasoning_tokens        BIGINT NOT NULL DEFAULT 0,
  unclassified_tokens     BIGINT NOT NULL DEFAULT 0,
  total_tokens            BIGINT NOT NULL DEFAULT 0,
  modality_tokens_json    TEXT,

  -- Priced Snapshot (Exact Micro-Units; NULL when pricing_status = 'unpriced')
  pricing_schedule_id     TEXT REFERENCES pricing_schedules(id),
  pricing_status          TEXT NOT NULL,         -- 'priced' | 'unpriced_model' | 'missing_tokens' | 'failed_zero'
  api_equiv_currency      TEXT DEFAULT 'USD',
  api_equiv_micros        BIGINT,                -- NULL (never 0!) when unpriced
  metered_actual_micros   BIGINT,                -- Populated only for PAYG providers

  -- Safe allowlisted header metadata (rate limits, upstream request ID)
  safe_headers_json       TEXT,

  UNIQUE(proxy_instance_id, request_id)
);

CREATE INDEX idx_usage_time ON usage_events(requested_at DESC);
CREATE INDEX idx_usage_sub_time ON usage_events(subscription_id, requested_at DESC);
CREATE INDEX idx_usage_harness_time ON usage_events(harness_id, requested_at DESC);
CREATE INDEX idx_usage_model_time ON usage_events(executed_model, requested_at DESC);
CREATE INDEX idx_usage_trace ON usage_events(trace_id);
CREATE INDEX idx_usage_failed_time ON usage_events(failed, requested_at DESC);

-- Hourly rollup table for sub-50ms 90-day/365-day chart queries
CREATE TABLE usage_rollups_hourly (
  bucket_start            INTEGER NOT NULL,      -- UTC epoch ms truncated to hour
  proxy_instance_id       TEXT NOT NULL,
  provider_id             TEXT NOT NULL,
  subscription_id         TEXT NOT NULL DEFAULT '',
  harness_id              TEXT NOT NULL DEFAULT '',
  project_id              TEXT NOT NULL DEFAULT '',
  agent_id                TEXT NOT NULL DEFAULT '',
  executed_model          TEXT NOT NULL,
  attribution_status      TEXT NOT NULL,
  request_count           INTEGER NOT NULL,
  success_count           INTEGER NOT NULL,
  failed_count            INTEGER NOT NULL,
  rate_limit_count        INTEGER NOT NULL,
  input_uncached_tokens   BIGINT NOT NULL,
  cache_read_tokens       BIGINT NOT NULL,
  cache_write_tokens      BIGINT NOT NULL,
  output_non_reason_tokens BIGINT NOT NULL,
  reasoning_tokens        BIGINT NOT NULL,
  total_tokens            BIGINT NOT NULL,
  priced_request_count    INTEGER NOT NULL,
  api_equiv_micros        BIGINT NOT NULL,
  metered_actual_micros   BIGINT NOT NULL,
  latency_sum_ms          BIGINT NOT NULL,
  ttft_sum_ms             BIGINT NOT NULL,
  ttft_count              INTEGER NOT NULL,
  PRIMARY KEY (bucket_start, proxy_instance_id, provider_id, subscription_id, harness_id, project_id, agent_id, executed_model, attribution_status)
);

-- ============================================================================
-- 6. QUOTA SNAPSHOTS, COST ALLOCATIONS & ALERTS
-- ============================================================================

CREATE TABLE quota_snapshots (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  upstream_account_id TEXT NOT NULL REFERENCES upstream_accounts(id),
  subscription_id     TEXT REFERENCES subscriptions(id),
  observed_at         INTEGER NOT NULL,
  window_kind         TEXT NOT NULL,             -- '5h_rolling' | 'daily' | 'weekly' | 'monthly' | 'model_bucket'
  model_scope         TEXT NOT NULL DEFAULT '*',
  provenance          TEXT NOT NULL,             -- 'provider_reported' | 'local_count' | 'estimated' | 'unknown'
  utilization_pct     REAL,                      -- NULL when unknown
  remaining_units     BIGINT,
  limit_units         BIGINT,
  unit_label          TEXT,                      -- 'percent' | 'credits' | 'tokens' | 'requests'
  resets_at           INTEGER,
  rate_limited        INTEGER NOT NULL DEFAULT 0,
  raw_summary_json    TEXT
);
CREATE INDEX idx_quota_acct_time ON quota_snapshots(upstream_account_id, window_kind, observed_at DESC);

CREATE TABLE cost_allocations (
  id                      TEXT PRIMARY KEY,
  billing_period_id       TEXT NOT NULL REFERENCES billing_periods(id),
  subscription_id         TEXT NOT NULL REFERENCES subscriptions(id),
  allocation_method       TEXT NOT NULL,         -- 'api_equivalent' | 'tokens' | 'requests' | 'manual' | 'unallocated'
  harness_id              TEXT,
  project_id              TEXT,
  agent_id                TEXT,
  share_basis_points      INTEGER NOT NULL,      -- 0..10000 (100.00% exact sum)
  allocated_micros        BIGINT NOT NULL,
  currency                TEXT NOT NULL,
  computed_at             INTEGER NOT NULL
);

CREATE TABLE alert_rules (
  id                  TEXT PRIMARY KEY,
  name                TEXT NOT NULL,
  rule_kind           TEXT NOT NULL,             -- 'budget_threshold' | 'quota_exhaustion' | 'error_rate' | 'collector_lag' | 'underutilization'
  scope_json          TEXT NOT NULL,
  threshold_json      TEXT NOT NULL,
  severity            TEXT NOT NULL,             -- 'info' | 'warning' | 'critical'
  enabled             INTEGER NOT NULL DEFAULT 1,
  channels_json       TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE alert_events (
  id                  TEXT PRIMARY KEY,
  rule_id             TEXT NOT NULL REFERENCES alert_rules(id),
  triggered_at        INTEGER NOT NULL,
  resolved_at         INTEGER,
  severity            TEXT NOT NULL,
  title               TEXT NOT NULL,
  detail_json         TEXT NOT NULL,
  acknowledged_at     INTEGER
);
```

---

## 3. Data Retention, Migrations & Security Guarantees

- **Migrations:** Forward-only numbered SQL migrations (`0001_init.sql`, `0002_...sql`) embedded via Go `embed.FS` and tracked in `schema_migrations`. Automatic SQLite backup snapshot before applying any schema upgrade.
- **Retention Policy (Configurable):** Default raw `usage_events` retention = 180 days; `usage_rollups_hourly` = 730 days (2 years); `quota_snapshots` = 90 days; `collector_heartbeats` = 30 days. Scheduled `VACUUM` / `PRAGMA incremental_vacuum` runs off-peak.
- **Zero-Secret Invariant:** No column stores raw client API keys, upstream bearer/OAuth tokens, prompts, or completion text. `client_key_hash` uses an operator-provisioned 32-byte random salt stored outside the database so a stolen SQLite file cannot be rainbow-table reversed back to proxy keys.
