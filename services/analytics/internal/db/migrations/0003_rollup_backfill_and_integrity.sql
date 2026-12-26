-- Forward-only migration 0003: Resumable rollup backfill state, subscription archiving,
-- and complete collector delivery accounting (received / accepted / persisted / rejected / pending / dropped).

CREATE TABLE IF NOT EXISTS rollup_backfill_state (
  id               INTEGER PRIMARY KEY CHECK (id = 1),
  status           TEXT NOT NULL DEFAULT 'pending', -- pending | in_progress | complete | failed
  last_event_id    BIGINT NOT NULL DEFAULT 0,
  total_raw_events BIGINT NOT NULL DEFAULT 0,
  processed_events BIGINT NOT NULL DEFAULT 0,
  min_raw_bucket   BIGINT,
  started_at       BIGINT,
  completed_at     BIGINT,
  last_error       TEXT NOT NULL DEFAULT ''
);

ALTER TABLE subscriptions ADD COLUMN archived_at BIGINT;

ALTER TABLE collector_heartbeats ADD COLUMN events_received BIGINT NOT NULL DEFAULT 0;
ALTER TABLE collector_heartbeats ADD COLUMN events_persisted BIGINT NOT NULL DEFAULT 0;
ALTER TABLE collector_heartbeats ADD COLUMN events_rejected BIGINT NOT NULL DEFAULT 0;
ALTER TABLE collector_heartbeats ADD COLUMN events_pending BIGINT NOT NULL DEFAULT 0;
