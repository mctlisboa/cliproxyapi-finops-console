-- Forward-only migration 0004: Automated API pricing catalogue synchronisation,
-- versioning, provenance, freshness, quarantine, DB-backed sync leases, and resumable repricing audit trail.
-- Compatible with both SQLite and PostgreSQL.

ALTER TABLE pricing_schedules ADD COLUMN source_provider_id TEXT NOT NULL DEFAULT '';
ALTER TABLE pricing_schedules ADD COLUMN source_model_id TEXT NOT NULL DEFAULT '';
ALTER TABLE pricing_schedules ADD COLUMN match_reason TEXT NOT NULL DEFAULT 'legacy_seed';
ALTER TABLE pricing_schedules ADD COLUMN unit TEXT NOT NULL DEFAULT 'micros_per_1m_tokens';
ALTER TABLE pricing_schedules ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE pricing_schedules ADD COLUMN content_digest TEXT NOT NULL DEFAULT '';
ALTER TABLE pricing_schedules ADD COLUMN observed_at BIGINT;
ALTER TABLE pricing_schedules ADD COLUMN validated_at BIGINT;
ALTER TABLE pricing_schedules ADD COLUMN is_legacy_baseline INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pricing_schedules ADD COLUMN cache_write_5m_supported INTEGER NOT NULL DEFAULT 1;
ALTER TABLE pricing_schedules ADD COLUMN cache_write_1h_supported INTEGER NOT NULL DEFAULT 1;
ALTER TABLE pricing_schedules ADD COLUMN reasoning_rate_mode TEXT NOT NULL DEFAULT 'inherit_output';
ALTER TABLE pricing_schedules ADD COLUMN unsupported_dimensions_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE pricing_schedules ADD COLUMN status TEXT NOT NULL DEFAULT 'active';

-- Distinguish pre-existing bundled seed rows from freshly synchronised feeds without relabelling manual overrides
UPDATE pricing_schedules
SET is_legacy_baseline = 1,
    pricing_source = 'legacy_seed',
    match_reason = 'legacy_seed'
WHERE pricing_source = 'official_vendor_list';

UPDATE pricing_schedules
SET match_reason = 'manual_override'
WHERE pricing_source = 'custom_override';

-- Store applied schedule version, provenance, and restatement audit metadata on usage_events
ALTER TABLE usage_events ADD COLUMN pricing_schedule_version INTEGER;
ALTER TABLE usage_events ADD COLUMN pricing_source TEXT NOT NULL DEFAULT '';
ALTER TABLE usage_events ADD COLUMN pricing_match_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE usage_events ADD COLUMN pricing_validated_at BIGINT;
ALTER TABLE usage_events ADD COLUMN pricing_restated_at BIGINT;
ALTER TABLE usage_events ADD COLUMN pricing_restatement_reason TEXT NOT NULL DEFAULT '';

-- DB-backed lease for single-runner coordination across background workers & manual sync requests
CREATE TABLE IF NOT EXISTS pricing_sync_leases (
  lease_key   TEXT PRIMARY KEY,
  holder_id   TEXT NOT NULL,
  acquired_at BIGINT NOT NULL,
  expires_at  BIGINT NOT NULL
);

-- Persistent state per external pricing feed (models.dev primary, openrouter fallback)
CREATE TABLE IF NOT EXISTS pricing_feed_state (
  feed_id            TEXT PRIMARY KEY,
  feed_url           TEXT NOT NULL,
  etag               TEXT NOT NULL DEFAULT '',
  last_modified      TEXT NOT NULL DEFAULT '',
  last_attempt_at    BIGINT,
  last_success_at    BIGINT,
  last_error         TEXT NOT NULL DEFAULT '',
  next_run_at        BIGINT,
  models_parsed      INTEGER NOT NULL DEFAULT 0,
  models_published   INTEGER NOT NULL DEFAULT 0,
  models_quarantined INTEGER NOT NULL DEFAULT 0,
  last_digest        TEXT NOT NULL DEFAULT '',
  status             TEXT NOT NULL DEFAULT 'never_run'
);

-- Historical log of pricing sync runs and compact change summaries
CREATE TABLE IF NOT EXISTS pricing_sync_runs (
  id                TEXT PRIMARY KEY,
  trigger_kind      TEXT NOT NULL,
  started_at        BIGINT NOT NULL,
  completed_at      BIGINT,
  status            TEXT NOT NULL,
  primary_status    TEXT NOT NULL DEFAULT '',
  fallback_status   TEXT NOT NULL DEFAULT '',
  added_count       INTEGER NOT NULL DEFAULT 0,
  updated_count     INTEGER NOT NULL DEFAULT 0,
  unchanged_count   INTEGER NOT NULL DEFAULT 0,
  quarantined_count INTEGER NOT NULL DEFAULT 0,
  error_summary     TEXT NOT NULL DEFAULT '',
  changes_json      TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_pricing_sync_runs_time ON pricing_sync_runs(started_at DESC);

-- Resumable, auditable historical repricing jobs (never automatically mutating closed periods/invoices)
CREATE TABLE IF NOT EXISTS pricing_reprice_jobs (
  id                     TEXT PRIMARY KEY,
  status                 TEXT NOT NULL,
  provider_filter        TEXT NOT NULL DEFAULT '',
  model_filter           TEXT NOT NULL DEFAULT '',
  start_ms               BIGINT,
  end_ms                 BIGINT,
  allow_current_estimate INTEGER NOT NULL DEFAULT 0,
  reason                 TEXT NOT NULL DEFAULT '',
  last_event_id          BIGINT NOT NULL DEFAULT 0,
  affected_events        BIGINT NOT NULL DEFAULT 0,
  updated_events         BIGINT NOT NULL DEFAULT 0,
  excluded_closed_events BIGINT NOT NULL DEFAULT 0,
  old_totals_json        TEXT NOT NULL DEFAULT '{}',
  new_totals_json        TEXT NOT NULL DEFAULT '{}',
  created_at             BIGINT NOT NULL,
  completed_at           BIGINT,
  last_error             TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_pricing_reprice_jobs_time ON pricing_reprice_jobs(created_at DESC);

-- Deterministic pagination index on usage_events (timestamp DESC, id DESC)
CREATE INDEX IF NOT EXISTS idx_usage_time_id ON usage_events(requested_at DESC, id DESC);
-- Deterministic quota observation lookup index
CREATE INDEX IF NOT EXISTS idx_quota_acct_scope_time ON quota_snapshots(upstream_account_id, window_kind, model_scope, observed_at DESC, id DESC);
