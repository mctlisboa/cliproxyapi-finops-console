# Operations, Backup, Upgrade & Rollback Guide

## 1. Zero-Fork Isolation & Outage Resilience

- **Inference Traffic Protection:** `finops-usage-observer` performs zero network or disk I/O inside `usage.handle`. Events are sanitized (HMAC-SHA256 key hashing, header allowlisting, failure body stripping) and pushed to a bounded non-blocking channel (`16,384` slots).
- **Analytics Service Outages:** If the Analytics Service is restarted or unreachable, the background flusher spills batches to a bounded local NDJSON spool (`max_spool_mb: 64`). When the service recovers, the spool replays automatically and deduplicates on `(proxy_instance_id, request_id)`.
- **Health Endpoints:**
  - Plugin health: `GET /v0/management/finops-usage-observer/health`
  - Analytics liveness: `GET http://127.0.0.1:8319/api/v1/health`
  - Analytics authenticated status: `GET http://127.0.0.1:8319/api/v1/status`

---

## 2. Backup & Recovery Procedures

### SQLite Online Hot Backup (Zero Downtime)
Trigger an atomic `VACUUM INTO` snapshot via API or the Console's **Settings & Backup** screen:
```bash
curl -X POST \
  -H "Authorization: Bearer $ANALYTICS_API_TOKEN" \
  http://127.0.0.1:8319/api/v1/backup
```
To restore from a backup file:
1. Stop `cliproxy-finops-analytics`.
2. Replace `analytics.db` (and remove stale `-wal`/`-shm` sidecars) with the verified backup snapshot.
3. Restart `cliproxy-finops-analytics` and verify `GET /api/v1/health`.

### PostgreSQL Backup & Recovery
```bash
pg_dump --format=custom --file=cliproxy_finops_$(date +%Y%m%d).dump "$ANALYTICS_DB_DSN"
# Restore:
pg_restore --clean --if-exists --dbname="$ANALYTICS_DB_DSN" cliproxy_finops_YYYYMMDD.dump
```

---

## 3. Upgrading Upstream `CLIProxyAPI`

Because this platform requires **zero modifications or forks** of `CLIProxyAPI`:
1. Run the compatibility test suite against the target upstream release before upgrading production:
   ```bash
   CLIPROXYAPI_VERSION=8.1.38 bash tests/compatibility/verify_upstream_compat.sh
   ```
2. Verify C-ABI v1 compatibility (`cliproxy_plugin_init`), `/v8/management` endpoint responses, and plugin health route.
3. Upgrade the official `CLIProxyAPI` binary/image directly. Your Analytics Service database and subscriptions remain untouched.

---

## 4. Documented Rollback to Official Upstream Management Center

You can revert to the official `Cli-Proxy-API-Management-Center` panel or remove telemetry completely at any time with zero impact on inference traffic:

### Rollback Panel Only
1. In `config.yaml`, set:
   ```yaml
   remote-management:
     panel-github-repository: "https://github.com/router-for-me/Cli-Proxy-API-Management-Center"
   ```
   (Or unset `MANAGEMENT_STATIC_PATH` if using local static override.)
2. Delete the cached `static/management.html` file and restart `CLIProxyAPI`. CLIProxyAPI automatically downloads the official upstream panel on startup.

### Complete Removal of Telemetry Plugin
1. Remove `finops-usage-observer.so` from `CLIProxyAPI`'s `plugins/` directory (or remove its entry from `plugins.configs`).
2. Reload or restart `CLIProxyAPI`. Inference traffic continues normally with zero configuration drift.
3. Stop `cliproxy-finops-analytics` and archive `analytics.db` if historical financial records are needed for audit retention.
