-- Forward-only migration 0001: Core CLIProxyAPI FinOps & Observability schema
-- Exact integer micro-units (1 USD = 1,000,000 micros). Zero raw credentials stored.
-- All Unix millisecond timestamps explicitly use BIGINT for both SQLite and PostgreSQL compatibility.

CREATE TABLE IF NOT EXISTS proxy_instances (
  id                  TEXT PRIMARY KEY,
  display_name        TEXT NOT NULL,
  management_base_url TEXT,
  proxy_version       TEXT,
  management_api_ver  TEXT NOT NULL DEFAULT 'v8',
  collection_mode     TEXT NOT NULL DEFAULT 'native_plugin',
  first_seen_at       BIGINT NOT NULL,
  last_seen_at        BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS collector_heartbeats (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  proxy_instance_id   TEXT NOT NULL REFERENCES proxy_instances(id),
  collector_kind      TEXT NOT NULL,
  collector_version   TEXT NOT NULL,
  reported_at         BIGINT NOT NULL,
  status              TEXT NOT NULL,
  buffer_depth        INTEGER NOT NULL DEFAULT 0,
  spool_bytes         BIGINT NOT NULL DEFAULT 0,
  events_accepted     BIGINT NOT NULL DEFAULT 0,
  events_dropped      BIGINT NOT NULL DEFAULT 0,
  avg_callback_us     REAL NOT NULL DEFAULT 0,
  last_error          TEXT,
  lossless_guarantee  INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_heartbeats_instance_time ON collector_heartbeats(proxy_instance_id, reported_at DESC);

CREATE TABLE IF NOT EXISTS collector_leases (
  proxy_instance_id   TEXT PRIMARY KEY REFERENCES proxy_instances(id),
  holder_id           TEXT NOT NULL,
  acquired_at         BIGINT NOT NULL,
  expires_at          BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS providers (
  id                  TEXT PRIMARY KEY,
  display_name        TEXT NOT NULL,
  token_semantics     TEXT NOT NULL,
  billing_model       TEXT NOT NULL,
  created_at          BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS upstream_accounts (
  id                  TEXT PRIMARY KEY,
  proxy_instance_id   TEXT NOT NULL REFERENCES proxy_instances(id),
  provider_id         TEXT NOT NULL REFERENCES providers(id),
  auth_id             TEXT,
  auth_index          TEXT,
  account_key_hash    TEXT NOT NULL,
  account_label       TEXT NOT NULL,
  auth_type           TEXT NOT NULL DEFAULT 'oauth',
  status              TEXT NOT NULL DEFAULT 'active',
  first_seen_at       BIGINT NOT NULL,
  retired_at          BIGINT
);
CREATE INDEX IF NOT EXISTS idx_upstream_accounts_lookup ON upstream_accounts(proxy_instance_id, provider_id, auth_id, auth_index);

CREATE TABLE IF NOT EXISTS subscriptions (
  id                    TEXT PRIMARY KEY,
  name                  TEXT NOT NULL,
  provider_id           TEXT NOT NULL REFERENCES providers(id),
  plan_name             TEXT NOT NULL,
  billing_mode          TEXT NOT NULL,
  currency              TEXT NOT NULL DEFAULT 'USD',
  recurring_micros      BIGINT NOT NULL DEFAULT 0,
  overage_micros        BIGINT NOT NULL DEFAULT 0,
  billing_frequency     TEXT NOT NULL DEFAULT 'monthly',
  billing_anchor_day    INTEGER DEFAULT 1,
  activated_at          BIGINT NOT NULL,
  renews_at             BIGINT,
  cancelled_at          BIGINT,
  allocation_method     TEXT NOT NULL DEFAULT 'api_equivalent',
  quota_definition_json TEXT,
  labels_json           TEXT NOT NULL DEFAULT '{}',
  cost_provenance       TEXT NOT NULL DEFAULT 'configured_recurring',
  updated_at            BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS account_subscription_links (
  id                  TEXT PRIMARY KEY,
  upstream_account_id TEXT NOT NULL REFERENCES upstream_accounts(id),
  subscription_id     TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  effective_from      BIGINT NOT NULL,
  effective_to        BIGINT,
  created_at          BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_acct_sub_window ON account_subscription_links(upstream_account_id, effective_from, effective_to);

CREATE TABLE IF NOT EXISTS billing_periods (
  id                     TEXT PRIMARY KEY,
  subscription_id        TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  period_start           BIGINT NOT NULL,
  period_end             BIGINT NOT NULL,
  status                 TEXT NOT NULL,
  currency               TEXT NOT NULL DEFAULT 'USD',
  base_fee_micros        BIGINT NOT NULL DEFAULT 0,
  overage_micros         BIGINT NOT NULL DEFAULT 0,
  confirmed_total_micros BIGINT,
  UNIQUE(subscription_id, period_start, period_end)
);

CREATE TABLE IF NOT EXISTS subscription_charges (
  id                  TEXT PRIMARY KEY,
  billing_period_id   TEXT NOT NULL REFERENCES billing_periods(id) ON DELETE CASCADE,
  charge_type         TEXT NOT NULL,
  provenance          TEXT NOT NULL,
  currency            TEXT NOT NULL DEFAULT 'USD',
  amount_micros       BIGINT NOT NULL,
  charged_at          BIGINT NOT NULL,
  notes               TEXT
);

CREATE TABLE IF NOT EXISTS harnesses (
  id                  TEXT PRIMARY KEY,
  display_name        TEXT NOT NULL,
  category            TEXT NOT NULL,
  icon_key            TEXT
);

CREATE TABLE IF NOT EXISTS projects (
  id                    TEXT PRIMARY KEY,
  display_name          TEXT NOT NULL,
  team                  TEXT NOT NULL DEFAULT '',
  cost_centre           TEXT NOT NULL DEFAULT '',
  environment           TEXT NOT NULL DEFAULT 'development',
  monthly_budget_micros BIGINT NOT NULL DEFAULT 0,
  currency              TEXT NOT NULL DEFAULT 'USD'
);

CREATE TABLE IF NOT EXISTS agents (
  id                  TEXT PRIMARY KEY,
  display_name        TEXT NOT NULL,
  project_id          TEXT REFERENCES projects(id) ON DELETE SET NULL,
  harness_id          TEXT REFERENCES harnesses(id) ON DELETE SET NULL,
  agent_kind          TEXT NOT NULL DEFAULT 'interactive'
);

CREATE TABLE IF NOT EXISTS client_identities (
  id                  TEXT PRIMARY KEY,
  identity_group_id   TEXT NOT NULL,
  client_key_hash     TEXT NOT NULL UNIQUE,
  key_label           TEXT NOT NULL DEFAULT '',
  harness_id          TEXT REFERENCES harnesses(id) ON DELETE SET NULL,
  project_id          TEXT REFERENCES projects(id) ON DELETE SET NULL,
  agent_id            TEXT REFERENCES agents(id) ON DELETE SET NULL,
  team                TEXT NOT NULL DEFAULT '',
  environment         TEXT NOT NULL DEFAULT 'development',
  cost_centre         TEXT NOT NULL DEFAULT '',
  status              TEXT NOT NULL DEFAULT 'active',
  labels_json         TEXT NOT NULL DEFAULT '{}',
  effective_from      BIGINT NOT NULL,
  rotated_at          BIGINT
);

CREATE TABLE IF NOT EXISTS models (
  id                  TEXT PRIMARY KEY,
  provider_id         TEXT NOT NULL REFERENCES providers(id),
  display_name        TEXT NOT NULL,
  family              TEXT NOT NULL,
  context_window      INTEGER DEFAULT 200000,
  supports_reasoning  INTEGER NOT NULL DEFAULT 0,
  supports_caching    INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS model_aliases (
  alias_name          TEXT NOT NULL,
  provider_id         TEXT NOT NULL,
  target_model_id     TEXT NOT NULL REFERENCES models(id),
  observed_first_at   BIGINT NOT NULL,
  observed_last_at    BIGINT NOT NULL,
  PRIMARY KEY (alias_name, provider_id, target_model_id)
);

CREATE TABLE IF NOT EXISTS pricing_schedules (
  id                           TEXT PRIMARY KEY,
  provider_id                  TEXT NOT NULL REFERENCES providers(id),
  model_id                     TEXT NOT NULL,
  service_tier                 TEXT NOT NULL DEFAULT 'standard',
  context_tier_min_tokens      BIGINT NOT NULL DEFAULT 0,
  currency                     TEXT NOT NULL DEFAULT 'USD',
  input_micros_per_1m          BIGINT NOT NULL,
  output_micros_per_1m         BIGINT NOT NULL,
  cache_read_micros_per_1m     BIGINT NOT NULL DEFAULT 0,
  cache_write_5m_micros_per_1m BIGINT NOT NULL DEFAULT 0,
  cache_write_1h_micros_per_1m BIGINT NOT NULL DEFAULT 0,
  reasoning_micros_per_1m      BIGINT,
  effective_from               BIGINT NOT NULL,
  effective_to                 BIGINT,
  pricing_source               TEXT NOT NULL DEFAULT 'official_vendor_list',
  notes                        TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_pricing_lookup ON pricing_schedules(provider_id, model_id, service_tier, effective_from, effective_to);

CREATE TABLE IF NOT EXISTS usage_events (
  id                       INTEGER PRIMARY KEY AUTOINCREMENT,
  proxy_instance_id        TEXT NOT NULL REFERENCES proxy_instances(id),
  request_id               TEXT NOT NULL,
  trace_id                 TEXT,
  selection_id             TEXT,
  session_id_hash          TEXT,
  requested_at             BIGINT NOT NULL,
  ingested_at              BIGINT NOT NULL,
  collection_source        TEXT NOT NULL,
  provider_id              TEXT NOT NULL,
  executor_type            TEXT,
  upstream_account_id      TEXT REFERENCES upstream_accounts(id) ON DELETE SET NULL,
  subscription_id          TEXT REFERENCES subscriptions(id) ON DELETE SET NULL,
  requested_alias          TEXT,
  executed_model           TEXT NOT NULL,
  response_model           TEXT,
  is_substituted           INTEGER NOT NULL DEFAULT 0,
  reasoning_effort         TEXT NOT NULL DEFAULT 'none',
  service_tier             TEXT NOT NULL DEFAULT 'standard',
  stream                   INTEGER NOT NULL DEFAULT 0,
  client_key_hash          TEXT,
  client_identity_id       TEXT REFERENCES client_identities(id) ON DELETE SET NULL,
  harness_id               TEXT,
  project_id               TEXT,
  agent_id                 TEXT,
  attribution_status       TEXT NOT NULL DEFAULT 'unattributed',
  latency_ms               BIGINT NOT NULL DEFAULT 0,
  ttft_ms                  BIGINT,
  failed                   INTEGER NOT NULL DEFAULT 0,
  http_status              INTEGER NOT NULL DEFAULT 200,
  failure_category         TEXT,
  token_quality            TEXT NOT NULL DEFAULT 'complete',
  input_uncached_tokens    BIGINT NOT NULL DEFAULT 0,
  cache_read_tokens        BIGINT NOT NULL DEFAULT 0,
  cache_write_5m_tokens    BIGINT NOT NULL DEFAULT 0,
  cache_write_1h_tokens    BIGINT NOT NULL DEFAULT 0,
  output_non_reason_tokens BIGINT NOT NULL DEFAULT 0,
  reasoning_tokens         BIGINT NOT NULL DEFAULT 0,
  unclassified_tokens      BIGINT NOT NULL DEFAULT 0,
  total_tokens             BIGINT NOT NULL DEFAULT 0,
  pricing_schedule_id      TEXT,
  pricing_status           TEXT NOT NULL DEFAULT 'unpriced_model',
  api_equiv_currency       TEXT NOT NULL DEFAULT 'USD',
  api_equiv_micros         BIGINT,
  metered_actual_micros    BIGINT,
  safe_headers_json        TEXT NOT NULL DEFAULT '{}',
  UNIQUE(proxy_instance_id, request_id)
);

CREATE INDEX IF NOT EXISTS idx_usage_time ON usage_events(requested_at DESC);
CREATE INDEX IF NOT EXISTS idx_usage_sub_time ON usage_events(subscription_id, requested_at DESC);
CREATE INDEX IF NOT EXISTS idx_usage_harness_time ON usage_events(harness_id, requested_at DESC);
CREATE INDEX IF NOT EXISTS idx_usage_model_time ON usage_events(executed_model, requested_at DESC);
CREATE INDEX IF NOT EXISTS idx_usage_trace ON usage_events(trace_id);
CREATE INDEX IF NOT EXISTS idx_usage_failed_time ON usage_events(failed, requested_at DESC);

CREATE TABLE IF NOT EXISTS quota_snapshots (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  upstream_account_id TEXT NOT NULL REFERENCES upstream_accounts(id) ON DELETE CASCADE,
  subscription_id     TEXT REFERENCES subscriptions(id) ON DELETE SET NULL,
  observed_at         BIGINT NOT NULL,
  window_kind         TEXT NOT NULL,
  model_scope         TEXT NOT NULL DEFAULT '*',
  provenance          TEXT NOT NULL,
  utilization_pct     REAL,
  remaining_units     BIGINT,
  limit_units         BIGINT,
  unit_label          TEXT,
  resets_at           BIGINT,
  rate_limited        INTEGER NOT NULL DEFAULT 0,
  raw_summary_json    TEXT
);
CREATE INDEX IF NOT EXISTS idx_quota_acct_time ON quota_snapshots(upstream_account_id, window_kind, observed_at DESC);

CREATE TABLE IF NOT EXISTS alert_rules (
  id                  TEXT PRIMARY KEY,
  name                TEXT NOT NULL,
  rule_kind           TEXT NOT NULL,
  scope_json          TEXT NOT NULL DEFAULT '{}',
  threshold_json      TEXT NOT NULL DEFAULT '{}',
  severity            TEXT NOT NULL DEFAULT 'warning',
  enabled             INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS alert_events (
  id                  TEXT PRIMARY KEY,
  rule_id             TEXT NOT NULL REFERENCES alert_rules(id) ON DELETE CASCADE,
  triggered_at        BIGINT NOT NULL,
  resolved_at         BIGINT,
  severity            TEXT NOT NULL,
  title               TEXT NOT NULL,
  detail_json         TEXT NOT NULL DEFAULT '{}',
  acknowledged_at     BIGINT
);
