-- Forward-only migration 0002: Incremental hourly rollups, latency histograms,
-- currency-aware tracking, and collection completeness metadata.

CREATE TABLE IF NOT EXISTS usage_rollups_hourly (
  bucket_start             BIGINT NOT NULL,
  proxy_instance_id        TEXT NOT NULL,
  provider_id              TEXT NOT NULL,
  subscription_id          TEXT NOT NULL DEFAULT '',
  harness_id               TEXT NOT NULL DEFAULT '',
  project_id               TEXT NOT NULL DEFAULT '',
  agent_id                 TEXT NOT NULL DEFAULT '',
  executed_model           TEXT NOT NULL,
  attribution_status       TEXT NOT NULL,
  currency                 TEXT NOT NULL DEFAULT 'USD',
  request_count            BIGINT NOT NULL DEFAULT 0,
  success_count            BIGINT NOT NULL DEFAULT 0,
  failed_count             BIGINT NOT NULL DEFAULT 0,
  rate_limit_count         BIGINT NOT NULL DEFAULT 0,
  priced_request_count     BIGINT NOT NULL DEFAULT 0,
  unpriced_request_count   BIGINT NOT NULL DEFAULT 0,
  input_uncached_tokens    BIGINT NOT NULL DEFAULT 0,
  cache_read_tokens        BIGINT NOT NULL DEFAULT 0,
  cache_write_tokens       BIGINT NOT NULL DEFAULT 0,
  output_non_reason_tokens BIGINT NOT NULL DEFAULT 0,
  reasoning_tokens         BIGINT NOT NULL DEFAULT 0,
  total_tokens             BIGINT NOT NULL DEFAULT 0,
  api_equiv_micros         BIGINT NOT NULL DEFAULT 0,
  metered_actual_micros    BIGINT NOT NULL DEFAULT 0,
  latency_sum_ms           BIGINT NOT NULL DEFAULT 0,
  latency_hist_json        TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (
    bucket_start, proxy_instance_id, provider_id, subscription_id,
    harness_id, project_id, agent_id, executed_model, attribution_status, currency
  )
);

CREATE INDEX IF NOT EXISTS idx_rollups_bucket ON usage_rollups_hourly(bucket_start);
CREATE INDEX IF NOT EXISTS idx_rollups_sub_bucket ON usage_rollups_hourly(subscription_id, bucket_start);
CREATE INDEX IF NOT EXISTS idx_rollups_harness_bucket ON usage_rollups_hourly(harness_id, bucket_start);
