package config

import (
	"crypto/rand"
	"encoding/hex"
	"log"
	"os"
	"strconv"
	"strings"
	"time"
)

type Config struct {
	ListenAddr           string
	DBDriver             string // "sqlite" or "postgres"
	DBDSN                string
	APIToken             string
	AllowUnauthenticated bool
	HMACSalt             string
	HMACSaltEphemeral    bool
	RetentionDaysRaw     int
	CORSOrigin           string
	BackupDir            string

	// Automated API Pricing Synchroniser (UX-02.1)
	PricingSyncOffline     bool
	PricingSyncInterval    time.Duration
	PricingSyncJitter      time.Duration
	PricingStaleAfter      time.Duration
	PricingPrimaryURL      string
	PricingFallbackURL     string
	PricingFallbackAPIKey  string
	PricingHTTPTimeout     time.Duration
	PricingMaxResponseBytes int64

	// Optional Component D Queue Collector (disabled by default; native plugin is primary)
	QueueCollectorEnabled bool
	QueueCollectorMode    string // "http" or "resp"
	QueuePollInterval     time.Duration
	ProxyInstanceID       string
	ProxyBaseURL          string
	ProxyMgmtKey          string
	ProxyRESPAddr         string
	ProxyRESPPassword     string
}

func Load() Config {
	cfg := Config{
		ListenAddr:            envOr("ANALYTICS_LISTEN_ADDR", "127.0.0.1:8319"),
		DBDriver:              strings.ToLower(envOr("ANALYTICS_DB_DRIVER", "sqlite")),
		DBDSN:                 envOr("ANALYTICS_DB_DSN", "./data/analytics.db"),
		APIToken:              strings.TrimSpace(os.Getenv("ANALYTICS_API_TOKEN")),
		AllowUnauthenticated:  envBool("ANALYTICS_ALLOW_UNAUTHENTICATED", false),
		HMACSalt:              strings.TrimSpace(os.Getenv("ANALYTICS_HMAC_SALT")),
		RetentionDaysRaw:      envInt("ANALYTICS_RETENTION_DAYS_RAW", 180),
		CORSOrigin:            strings.TrimSpace(os.Getenv("ANALYTICS_CORS_ORIGIN")),
		BackupDir:               envOr("ANALYTICS_BACKUP_DIR", "./data/backups"),
		PricingSyncOffline:      envBool("ANALYTICS_PRICING_OFFLINE", false),
		PricingSyncInterval:     time.Duration(envInt("ANALYTICS_PRICING_SYNC_INTERVAL_HOURS", 24)) * time.Hour,
		PricingSyncJitter:       time.Duration(envInt("ANALYTICS_PRICING_SYNC_JITTER_SECONDS", 120)) * time.Second,
		PricingStaleAfter:       time.Duration(envInt("ANALYTICS_PRICING_STALE_AFTER_HOURS", 48)) * time.Hour,
		PricingPrimaryURL:       envOr("ANALYTICS_PRICING_PRIMARY_URL", "https://models.dev/api.json?type=all"),
		PricingFallbackURL:      envOr("ANALYTICS_PRICING_FALLBACK_URL", "https://openrouter.ai/api/v1/models"),
		PricingFallbackAPIKey:   strings.TrimSpace(os.Getenv("ANALYTICS_OPENROUTER_API_KEY")),
		PricingHTTPTimeout:      time.Duration(envInt("ANALYTICS_PRICING_HTTP_TIMEOUT_SECONDS", 20)) * time.Second,
		PricingMaxResponseBytes: int64(envInt("ANALYTICS_PRICING_MAX_RESPONSE_MB", 25)) << 20,
		QueueCollectorEnabled:   envBool("QUEUE_COLLECTOR_ENABLED", false),
		QueueCollectorMode:    strings.ToLower(envOr("QUEUE_COLLECTOR_MODE", "http")),
		QueuePollInterval:     time.Duration(envInt("QUEUE_POLL_INTERVAL_MS", 2000)) * time.Millisecond,
		ProxyInstanceID:       envOr("PROXY_INSTANCE_ID", "proxy-primary"),
		ProxyBaseURL:          strings.TrimRight(os.Getenv("PROXY_BASE_URL"), "/"),
		ProxyMgmtKey:          os.Getenv("PROXY_MGMT_KEY"),
		ProxyRESPAddr:         os.Getenv("PROXY_RESP_ADDR"),
		ProxyRESPPassword:     os.Getenv("PROXY_RESP_PASSWORD"),
	}
	if cfg.HMACSalt == "" {
		b := make([]byte, 32)
		_, _ = rand.Read(b)
		cfg.HMACSalt = hex.EncodeToString(b)
		cfg.HMACSaltEphemeral = true
		log.Printf("WARNING: ANALYTICS_HMAC_SALT is unset; using ephemeral random salt. Set a persistent 32-byte ANALYTICS_HMAC_SALT matching FINOPS_HMAC_SALT in production.")
	} else if len(cfg.HMACSalt) < 16 {
		log.Printf("WARNING: ANALYTICS_HMAC_SALT is shorter than 16 characters; use a 32-byte random secret in production.")
	}
	if cfg.APIToken == "" && !cfg.AllowUnauthenticated {
		if !isLoopbackListenAddr(cfg.ListenAddr) {
			log.Fatalf("REFUSING TO START: ANALYTICS_API_TOKEN is required when listening on non-loopback address %q (or explicitly set ANALYTICS_ALLOW_UNAUTHENTICATED=true for development).", cfg.ListenAddr)
		}
		log.Printf("WARNING: ANALYTICS_API_TOKEN is unset on loopback %s; set ANALYTICS_API_TOKEN before exposing beyond localhost.", cfg.ListenAddr)
	}
	return cfg
}

func isLoopbackListenAddr(addr string) bool {
	return strings.HasPrefix(addr, "127.0.0.1:") ||
		strings.HasPrefix(addr, "localhost:") ||
		strings.HasPrefix(addr, "[::1]:")
}

func envOr(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func envInt(key string, fallback int) int {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return fallback
	}
	n, err := strconv.Atoi(v)
	if err != nil || n <= 0 {
		return fallback
	}
	return n
}

func envBool(key string, fallback bool) bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv(key)))
	if v == "" {
		return fallback
	}
	return v == "1" || v == "true" || v == "yes"
}
