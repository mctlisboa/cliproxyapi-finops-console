# Installation & Deployment Guide

This platform extends an **unmodified official `CLIProxyAPI` binary** with:
1. **Gravity UI Management Console** (`apps/console`) — deployable either as CLIProxyAPI's self-contained `management.html` drop-in OR as an independently hosted SPA.
2. **Native C-ABI Usage Observer Plugin** (`plugins/usage-observer`) — non-blocking telemetry capture via `CLIProxyAPI`'s official `usage.handle` and `management.handle` C-ABI v1 / RPC Schema v6+ contracts.
3. **Independent Go Analytics Service** (`services/analytics`) — SQLite WAL (single-instance default) or PostgreSQL 15+ (multi-instance) persistence, decimal-safe micro-USD pricing engine, subscription registry, Hamilton allocation, and SSE live feed.

---

## 1. Quick Start with Docker Compose (Recommended Self-Hosted)

```bash
cd deployments/docker
cp .env.example .env
cp config.yaml.example config.yaml
# Edit .env (set ANALYTICS_API_TOKEN and ANALYTICS_HMAC_SALT) and config.yaml (set secret-key)

# Build the Linux amd64 native Usage Observer plugin .so
docker build -f Dockerfile.plugin-builder --output type=local,dest=./plugin-out ../..

# Start official CLIProxyAPI + Analytics Service + Console
docker compose up -d
```

Endpoints after startup:
- **CLIProxyAPI Proxy & `/v8/management`:** `http://127.0.0.1:8317`
- **Independent Analytics API (`/api/v1/*`):** `http://127.0.0.1:8319`
- **Gravity UI Console SPA:** `http://127.0.0.1:8080`

---

## 2. Installing the Self-Contained `management.html` Panel Drop-In

CLIProxyAPI natively supports replacing its embedded management panel without modifying upstream source code.

### Option A — Local Static Override (`MANAGEMENT_STATIC_PATH`)
1. Build the single-file bundle:
   ```bash
   pnpm --filter @cliproxy-finops/console build:singlefile
   cp apps/console/dist-singlefile/index.html /opt/cliproxyapi/management.html
   ```
2. Start official `CLIProxyAPI` with:
   ```bash
   MANAGEMENT_STATIC_PATH=/opt/cliproxyapi/management.html ./cli-proxy-api --config config.yaml
   ```
3. Open `http://127.0.0.1:8317/management.html`.

### Option B — Automatic GitHub Release Updater (`panel-github-repository`)
Point CLIProxyAPI's `config.yaml` at your release repository containing `management.html` (< 50 MiB limit):
```yaml
remote-management:
  allow-remote: false
  secret-key: "$2a$10$..."
  panel-github-repository: "https://github.com/mctlisboa/cliproxyapi-finops-console"
```

---

## 3. Enabling the Native C-ABI Usage Observer Plugin

1. Build the shared library (`finops-usage-observer.so` on Linux, `.dylib` on macOS, `.dll` on Windows):
   ```bash
   cd plugins/usage-observer
   make build
   ```
2. Place `finops-usage-observer.so` in your CLIProxyAPI `plugins/` directory and configure `config.yaml`:
   ```yaml
   plugins:
     enabled: true
     dir: "./plugins"
     configs:
       finops-usage-observer:
         enabled: true
         analytics_endpoint: "http://127.0.0.1:8319"
         analytics_token_env: "FINOPS_ANALYTICS_TOKEN"
         hmac_salt_env: "FINOPS_HMAC_SALT"
         proxy_instance_id: "proxy-primary"
         spool_dir: "/var/spool/finops-usage-observer"
         max_spool_mb: 64
         buffer_size: 16384
         flush_interval_ms: 1500
   ```
3. Export `FINOPS_ANALYTICS_TOKEN` and `FINOPS_HMAC_SALT` (matching `ANALYTICS_API_TOKEN` and `ANALYTICS_HMAC_SALT` in the Analytics Service) and start `CLIProxyAPI`.
4. Verify plugin registration via `/v8/management` and plugin health route:
   ```bash
   curl -H "Authorization: Bearer $MGMT_KEY" http://127.0.0.1:8317/v8/management/plugins
   curl -H "Authorization: Bearer $MGMT_KEY" http://127.0.0.1:8317/v0/management/finops-usage-observer/health
   ```

---

## 4. Optional Component D: Queue Collector Mode (When Native Plugins Cannot Be Installed)

> [!WARNING]
> CLIProxyAPI's HTTP and Redis-RESP usage queues are destructive in-memory queues and are **not guaranteed lossless**. Always prefer the native Usage Observer plugin when supported.

To enable the single-consumer queue collector in `services/analytics`:
```bash
export QUEUE_COLLECTOR_ENABLED=true
export QUEUE_COLLECTOR_MODE=http   # or "resp"
export PROXY_BASE_URL=http://127.0.0.1:8317
export PROXY_MGMT_KEY="your-management-key"
```
The Analytics Service enforces an advisory lease in `collector_leases` so two collector instances never destructively pop from the same upstream queue simultaneously.

---

## 5. PostgreSQL Multi-Instance Configuration

For multi-instance proxy fleets sharing one analytics store:
```bash
export ANALYTICS_DB_DRIVER=postgres
export ANALYTICS_DB_DSN="postgres://finops:password@db.internal:5432/cliproxy_finops?sslmode=require"
```
Forward-only migrations run automatically on startup.
