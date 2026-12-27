-- Migration 0006: Bounded repricing event population, immutable repricing job pricing snapshots,
-- and conservative legacy cache-read pricing migration (UX-02.3 RC01/RC02/RC04).
-- Compatible with SQLite 3.35+ and PostgreSQL 14+.

ALTER TABLE pricing_reprice_jobs ADD COLUMN max_event_id BIGINT NOT NULL DEFAULT 0;
ALTER TABLE pricing_reprice_jobs ADD COLUMN pricing_snapshot_json TEXT NOT NULL DEFAULT '';

-- RC04: Migration 0005 defaulted cache_read_supported=1 on pre-existing schedules, including
-- schedules whose missing cache-read rates were previously represented as 0.
-- Conservatively mark zero-rate automated/legacy catalogue schedules as unsupported and invalidate
-- their content_digest + feed conditional validators so the next sync explicitly revalidates
-- whether the upstream feed omits cache_read (unsupported) or explicitly quotes 0 (free).
UPDATE pricing_schedules
SET cache_read_supported = 0,
    content_digest = ''
WHERE cache_read_micros_per_1m = 0
  AND cache_read_supported = 1
  AND pricing_source IN ('models_dev', 'openrouter_estimate', 'openrouter_catalog', 'legacy_seed', 'official_vendor_list');

UPDATE pricing_feed_state
SET etag = '',
    last_modified = ''
WHERE EXISTS (
  SELECT 1 FROM pricing_schedules
  WHERE cache_read_micros_per_1m = 0
    AND content_digest = ''
    AND pricing_source IN ('models_dev', 'openrouter_estimate', 'openrouter_catalog')
);
