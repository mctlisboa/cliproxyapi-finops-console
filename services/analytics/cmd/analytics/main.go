package main

import (
	"context"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/cliproxyapi-finops/analytics/internal/api"
	"github.com/cliproxyapi-finops/analytics/internal/collector"
	"github.com/cliproxyapi-finops/analytics/internal/config"
	"github.com/cliproxyapi-finops/analytics/internal/db"
)

func main() {
	cfg := config.Load()
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()

	store, err := db.Open(ctx, cfg.DBDriver, cfg.DBDSN)
	if err != nil {
		log.Fatalf("analytics: failed to open db (%s): %v", cfg.DBDriver, err)
	}
	defer store.Close()

	srv := api.NewServer(cfg, store)
	// Nonblocking automated API pricing catalogue synchroniser (models.dev primary + OpenRouter fallback)
	srv.StartPricingSync(ctx)

	// Optional Component D: Queue Collector (only when explicitly enabled)
	if cfg.QueueCollectorEnabled {
		hostname, _ := os.Hostname()
		holderID := fmt.Sprintf("%s-%d", hostname, os.Getpid())
		qc := collector.NewQueueCollector(cfg, store, holderID, srv.IngestFromQueue)
		go qc.Run(ctx)
	}

	// Background retention pruner (runs every 6 hours)
	go func() {
		ticker := time.NewTicker(6 * time.Hour)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if pruned, err := store.PruneRetention(ctx, cfg.RetentionDaysRaw); err == nil && pruned > 0 {
					log.Printf("analytics: pruned %d expired usage_events older than %d days", pruned, cfg.RetentionDaysRaw)
				}
			}
		}
	}()

	httpSrv := &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	go func() {
		log.Printf("analytics: listening on %s (driver=%s, version=%s)", cfg.ListenAddr, store.Driver, api.ServiceVersion)
		if err := httpSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("analytics: http server error: %v", err)
		}
	}()

	<-ctx.Done()
	log.Printf("analytics: shutting down gracefully...")
	srv.CloseSSE()
	shutCtx, shutCancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer shutCancel()
	_ = httpSrv.Shutdown(shutCtx)
}
