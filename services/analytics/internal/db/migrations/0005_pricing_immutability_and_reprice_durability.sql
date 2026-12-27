-- Migration 0005: Immutable pricing versions, cache-read support flag, durable repricing buckets & ingestion freshness (UX-02.2)
-- Compatible with SQLite 3.35+ and PostgreSQL 14+.

ALTER TABLE pricing_schedules ADD COLUMN cache_read_supported INTEGER NOT NULL DEFAULT 1;

ALTER TABLE pricing_reprice_jobs ADD COLUMN min_affected_bucket BIGINT;
ALTER TABLE pricing_reprice_jobs ADD COLUMN preview_digest TEXT NOT NULL DEFAULT '';
ALTER TABLE pricing_reprice_jobs ADD COLUMN rollups_rebuilt_at BIGINT;

ALTER TABLE usage_events ADD COLUMN pricing_fresh_at_ingest INTEGER;

CREATE INDEX IF NOT EXISTS idx_pricing_schedules_active_lookup
  ON pricing_schedules(provider_id, model_id, service_tier, context_tier_min_tokens, pricing_source, status, effective_from);
