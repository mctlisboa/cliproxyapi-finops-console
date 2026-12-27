package db

import (
	"context"
	"database/sql"
	"embed"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	_ "github.com/jackc/pgx/v5/stdlib"
	_ "modernc.org/sqlite"
)

//go:embed migrations/*.sql
var migrationFS embed.FS

type Store struct {
	SQL      *sql.DB
	Driver   string
	DSN      string
	backupMu sync.Mutex
}

func Open(ctx context.Context, driver, dsn string) (*Store, error) {
	driver = strings.ToLower(strings.TrimSpace(driver))
	if driver == "" {
		driver = "sqlite"
	}

	var sqlDB *sql.DB
	var err error

	switch driver {
	case "sqlite", "sqlite3":
		driver = "sqlite"
		if dsn != ":memory:" && !strings.HasPrefix(dsn, "file:") {
			if dir := filepath.Dir(dsn); dir != "" && dir != "." {
				if mkErr := os.MkdirAll(dir, 0o755); mkErr != nil {
					return nil, fmt.Errorf("create sqlite data dir: %w", mkErr)
				}
			}
		}
		sqlDB, err = sql.Open("sqlite", dsn)
		if err != nil {
			return nil, fmt.Errorf("open sqlite: %w", err)
		}
		// Single open connection avoids SQLITE_BUSY write contention in WAL mode for embedded deployments
		sqlDB.SetMaxOpenConns(1)
		pragmas := []string{
			"PRAGMA journal_mode=WAL;",
			"PRAGMA foreign_keys=ON;",
			"PRAGMA busy_timeout=5000;",
			"PRAGMA synchronous=NORMAL;",
		}
		for _, p := range pragmas {
			if _, pErr := sqlDB.ExecContext(ctx, p); pErr != nil {
				_ = sqlDB.Close()
				return nil, fmt.Errorf("apply sqlite pragma %q: %w", p, pErr)
			}
		}
	case "postgres", "postgresql":
		driver = "postgres"
		sqlDB, err = sql.Open("pgx", dsn)
		if err != nil {
			return nil, fmt.Errorf("open postgres: %w", err)
		}
		sqlDB.SetMaxOpenConns(20)
		sqlDB.SetMaxIdleConns(5)
	default:
		return nil, fmt.Errorf("unsupported db driver: %s", driver)
	}

	if err := sqlDB.PingContext(ctx); err != nil {
		_ = sqlDB.Close()
		return nil, fmt.Errorf("ping db: %w", err)
	}

	store := &Store{SQL: sqlDB, Driver: driver, DSN: dsn}
	if err := store.migrate(ctx); err != nil {
		_ = sqlDB.Close()
		return nil, fmt.Errorf("migrate db: %w", err)
	}
	if err := store.seedBaseline(ctx); err != nil {
		_ = sqlDB.Close()
		return nil, fmt.Errorf("seed baseline: %w", err)
	}
	return store, nil
}

func (s *Store) Close() error {
	if s == nil || s.SQL == nil {
		return nil
	}
	return s.SQL.Close()
}

func (s *Store) Rebind(query string) string {
	if s.Driver != "postgres" {
		return query
	}
	var out strings.Builder
	idx := 1
	inSingleQuote := false
	for i := 0; i < len(query); i++ {
		ch := query[i]
		if ch == '\'' {
			inSingleQuote = !inSingleQuote
			out.WriteByte(ch)
			continue
		}
		if ch == '?' && !inSingleQuote {
			out.WriteString(fmt.Sprintf("$%d", idx))
			idx++
		} else {
			out.WriteByte(ch)
		}
	}
	return out.String()
}

func (s *Store) migrate(ctx context.Context) error {
	_, err := s.SQL.ExecContext(ctx, `
		CREATE TABLE IF NOT EXISTS schema_migrations (
			version TEXT PRIMARY KEY,
			applied_at BIGINT NOT NULL
		)
	`)
	if err != nil {
		return err
	}

	migrations := []struct {
		version string
		file    string
	}{
		{"0001_init", "migrations/0001_init.sql"},
		{"0002_rollups_and_ledger", "migrations/0002_rollups_and_ledger.sql"},
		{"0003_rollup_backfill_and_integrity", "migrations/0003_rollup_backfill_and_integrity.sql"},
		{"0004_pricing_sync_and_provenance", "migrations/0004_pricing_sync_and_provenance.sql"},
		{"0005_pricing_immutability_and_reprice_durability", "migrations/0005_pricing_immutability_and_reprice_durability.sql"},
		{"0006_reprice_snapshots_and_cache_read_audit", "migrations/0006_reprice_snapshots_and_cache_read_audit.sql"},
		{"0007_quota_dedup_and_metadata", "migrations/0007_quota_dedup_and_metadata.sql"},
	}

	for _, m := range migrations {
		var applied string
		if qErr := s.SQL.QueryRowContext(ctx, s.Rebind(`SELECT version FROM schema_migrations WHERE version = ?`), m.version).Scan(&applied); qErr == nil {
			continue
		}
		raw, rErr := migrationFS.ReadFile(m.file)
		if rErr != nil {
			return rErr
		}
		ddl := string(raw)
		if s.Driver == "postgres" {
			ddl = strings.ReplaceAll(ddl, "INTEGER PRIMARY KEY AUTOINCREMENT", "BIGSERIAL PRIMARY KEY")
		}
		tx, txErr := s.SQL.BeginTx(ctx, nil)
		if txErr != nil {
			return txErr
		}
		if _, eErr := tx.ExecContext(ctx, ddl); eErr != nil {
			_ = tx.Rollback()
			return fmt.Errorf("exec %s: %w", m.file, eErr)
		}
		if _, iErr := tx.ExecContext(ctx, s.Rebind(`INSERT INTO schema_migrations(version, applied_at) VALUES(?, ?)`), m.version, time.Now().UnixMilli()); iErr != nil {
			_ = tx.Rollback()
			return iErr
		}
		if cErr := tx.Commit(); cErr != nil {
			return cErr
		}
	}
	return nil
}

func (s *Store) seedBaseline(ctx context.Context) error {
	now := time.Now().UnixMilli()
	providers := []struct {
		id, name, semantics, billing string
	}{
		{"claude", "Anthropic Claude", "independent", "subscription"},
		{"codex", "OpenAI Codex / ChatGPT", "subset", "subscription"},
		{"openai", "OpenAI API", "subset", "payg"},
		{"gemini", "Google Gemini", "separate_reasoning", "hybrid"},
		{"antigravity", "Antigravity Gateway", "separate_reasoning", "subscription"},
		{"openrouter", "OpenRouter PAYG", "subset", "payg"},
		{"kimi", "Moonshot Kimi", "subset", "payg"},
	}
	for _, p := range providers {
		if err := s.execIgnore(ctx,
			`INSERT INTO providers(id, display_name, token_semantics, billing_model, created_at) VALUES(?, ?, ?, ?, ?)`,
			p.id, p.name, p.semantics, p.billing, now,
		); err != nil {
			return err
		}
	}

	harnesses := []struct {
		id, name, cat, icon string
	}{
		{"claude-code", "Claude Code", "coding_cli", "Terminal"},
		{"codex-cli", "Codex CLI", "coding_cli", "Code"},
		{"opencode", "OpenCode", "coding_cli", "Cpu"},
		{"cursor", "Cursor", "ide", "Sparkles"},
		{"gemini-cli", "Gemini CLI", "coding_cli", "Compass"},
		{"custom-agent", "Custom Agents & CI", "background_agent", "Boxes3"},
	}
	for _, h := range harnesses {
		if err := s.execIgnore(ctx,
			`INSERT INTO harnesses(id, display_name, category, icon_key) VALUES(?, ?, ?, ?)`,
			h.id, h.name, h.cat, h.icon,
		); err != nil {
			return err
		}
	}

	// Legacy bundled baseline pricing schedules (USD micro-units per 1M tokens).
	// Explicitly labelled as legacy_seed / is_legacy_baseline=1 for offline installations;
	// never presented as freshly verified vendor tariffs.
	effFrom := time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	schedules := []struct {
		id, prov, model string
		in, out, cr, cw5, cw1 int64
		notes string
	}{
		{"prc-claude-opus-4-6", "claude", "claude-opus-4-6", 15_000_000, 75_000_000, 1_500_000, 18_750_000, 30_000_000, "Bundled legacy baseline: Anthropic Opus 4.6"},
		{"prc-claude-sonnet-4-6", "claude", "claude-sonnet-4-6", 3_000_000, 15_000_000, 300_000, 3_750_000, 6_000_000, "Bundled legacy baseline: Anthropic Sonnet 4.6"},
		{"prc-claude-haiku-4-5", "claude", "claude-haiku-4-5", 1_000_000, 5_000_000, 100_000, 1_250_000, 2_000_000, "Bundled legacy baseline: Anthropic Haiku 4.5"},
		{"prc-codex-gpt-5-4", "codex", "gpt-5.4", 2_500_000, 10_000_000, 625_000, 0, 0, "Bundled legacy baseline: OpenAI GPT-5.4"},
		{"prc-codex-gpt-5-4-mini", "codex", "gpt-5.4-mini", 400_000, 1_600_000, 100_000, 0, 0, "Bundled legacy baseline: OpenAI GPT-5.4 Mini"},
		{"prc-openai-gpt-5-4", "openai", "gpt-5.4", 2_500_000, 10_000_000, 625_000, 0, 0, "Bundled legacy baseline: OpenAI GPT-5.4"},
		{"prc-gemini-2-5-pro", "gemini", "gemini-2.5-pro", 1_250_000, 10_000_000, 312_500, 0, 0, "Bundled legacy baseline: Google Gemini 2.5 Pro"},
		{"prc-gemini-2-5-flash", "gemini", "gemini-2.5-flash", 150_000, 600_000, 37_500, 0, 0, "Bundled legacy baseline: Google Gemini 2.5 Flash"},
		{"prc-openrouter-deepseek-r1", "openrouter", "deepseek-r1", 550_000, 2_190_000, 140_000, 0, 0, "Bundled legacy baseline: OpenRouter DeepSeek R1"},
	}
	for _, sc := range schedules {
		if err := s.execIgnore(ctx,
			`INSERT INTO pricing_schedules(id, provider_id, model_id, service_tier, context_tier_min_tokens, currency, input_micros_per_1m, output_micros_per_1m, cache_read_micros_per_1m, cache_write_5m_micros_per_1m, cache_write_1h_micros_per_1m, effective_from, pricing_source, match_reason, is_legacy_baseline, notes)
			 VALUES(?, ?, ?, 'standard', 0, 'USD', ?, ?, ?, ?, ?, ?, 'legacy_seed', 'legacy_seed', 1, ?)`,
			sc.id, sc.prov, sc.model, sc.in, sc.out, sc.cr, sc.cw5, sc.cw1, effFrom, sc.notes,
		); err != nil {
			return err
		}
	}

	rules := []struct {
		id, name, kind, severity string
	}{
		{"rule-quota-pressure", "Subscription quota exhaustion warning", "quota_exhaustion", "critical"},
		{"rule-underutilized-sub", "Underutilized subscription seat (< 50% break-even)", "underutilization", "warning"},
		{"rule-collector-lag", "Telemetry collector spooling or lag", "collector_lag", "warning"},
		{"rule-error-spike", "Upstream 429 / 5xx failure rate spike", "error_rate", "critical"},
	}
	for _, r := range rules {
		if err := s.execIgnore(ctx,
			`INSERT INTO alert_rules(id, name, rule_kind, severity, enabled) VALUES(?, ?, ?, ?, 1)`,
			r.id, r.name, r.kind, r.severity,
		); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) execIgnore(ctx context.Context, insertSQL string, args ...any) error {
	q := insertSQL
	if s.Driver == "sqlite" {
		q = strings.Replace(q, "INSERT INTO ", "INSERT OR IGNORE INTO ", 1)
	} else {
		q = q + " ON CONFLICT DO NOTHING"
	}
	_, err := s.SQL.ExecContext(ctx, s.Rebind(q), args...)
	return err
}

func (s *Store) DBFileSize() int64 {
	if s.Driver != "sqlite" || s.DSN == ":memory:" {
		return 0
	}
	fi, err := os.Stat(s.DSN)
	if err != nil {
		return 0
	}
	return fi.Size()
}

// BackupSQLite produces a consistent online SQLite backup via parameterized VACUUM INTO.
func (s *Store) BackupSQLite(ctx context.Context, backupDir, filename string) (string, error) {
	if s.Driver != "sqlite" {
		return "", fmt.Errorf("online file backup is only supported for sqlite driver; use pg_dump for postgres")
	}
	if !s.backupMu.TryLock() {
		return "", fmt.Errorf("backup already in progress")
	}
	defer s.backupMu.Unlock()

	cleanDir, err := filepath.Abs(backupDir)
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(cleanDir, 0o700); err != nil {
		return "", err
	}
	baseName := filepath.Base(filename)
	destPath := filepath.Join(cleanDir, baseName)
	if !strings.HasPrefix(destPath, cleanDir+string(filepath.Separator)) {
		return "", fmt.Errorf("invalid backup path")
	}
	if _, err := s.SQL.ExecContext(ctx, "VACUUM INTO ?", destPath); err != nil {
		return "", err
	}
	return baseName, nil
}

const retentionHourMs = int64(3600 * 1000)

// PruneRetention deletes raw usage_events older than rawRetentionDays aligned strictly
// to complete UTC hourly buckets so an hourly rollup bucket is NEVER partially pruned (P0.2).
func (s *Store) PruneRetention(ctx context.Context, rawRetentionDays int) (int64, error) {
	if rawRetentionDays <= 0 {
		return 0, nil
	}
	cutoffMs := time.Now().UTC().AddDate(0, 0, -rawRetentionDays).UnixMilli()
	return s.PruneRetentionBefore(ctx, cutoffMs)
}

// PruneRetentionBefore deletes raw usage_events strictly before the UTC hour boundary
// containing cutoffMs (truncated down to the hour) so every surviving hourly bucket
// retains 100% of its raw events and can be safely rebuilt without data loss.
func (s *Store) PruneRetentionBefore(ctx context.Context, cutoffMs int64) (int64, error) {
	alignedCutoff := (cutoffMs / retentionHourMs) * retentionHourMs
	var totalDeleted int64
	if alignedCutoff > 0 {
		if res, err := s.SQL.ExecContext(ctx, s.Rebind(`DELETE FROM usage_events WHERE requested_at < ?`), alignedCutoff); err != nil {
			return 0, err
		} else {
			n, _ := res.RowsAffected()
			totalDeleted += n
		}
	}
	hbCutoff := time.Now().UTC().AddDate(0, 0, -7).UnixMilli()
	_, _ = s.SQL.ExecContext(ctx, s.Rebind(`DELETE FROM collector_heartbeats WHERE reported_at < ?`), hbCutoff)
	return totalDeleted, nil
}
