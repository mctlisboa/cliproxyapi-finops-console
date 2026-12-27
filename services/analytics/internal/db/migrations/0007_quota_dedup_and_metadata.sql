-- Quota snapshot deduplication, backfill state, and provider window metadata.
-- Ensures idempotent backfill from usage_events.safe_headers_json and preserves
-- per-window status, plan type, and duration metadata without duplicating rows.

ALTER TABLE quota_snapshots ADD COLUMN source_event_id BIGINT;
ALTER TABLE quota_snapshots ADD COLUMN window_status TEXT;
ALTER TABLE quota_snapshots ADD COLUMN plan_type TEXT;
ALTER TABLE quota_snapshots ADD COLUMN window_seconds BIGINT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_quota_source_event_dedup
  ON quota_snapshots(source_event_id, upstream_account_id, window_kind, unit_label, model_scope)
  WHERE source_event_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_quota_acct_latest
  ON quota_snapshots(upstream_account_id, window_kind, unit_label, model_scope, observed_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS quota_backfill_state (
  id                 INTEGER PRIMARY KEY CHECK (id = 1),
  status             TEXT NOT NULL DEFAULT 'pending',
  last_event_id      BIGINT NOT NULL DEFAULT 0,
  scanned_events     BIGINT NOT NULL DEFAULT 0,
  inserted_snapshots BIGINT NOT NULL DEFAULT 0,
  started_at         BIGINT,
  completed_at       BIGINT,
  last_error         TEXT NOT NULL DEFAULT ''
);
