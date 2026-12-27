# CLIProxyAPI FinOps Console — Installation, Upgrade & Rollback Guide

This release extends an **unmodified official `CLIProxyAPI` distribution** with zero source-code forks or private Go internal dependencies.

---

## 1. Compatibility, Supported Platforms & Runtime Dependencies

| Component | Artifact | Platform / Architecture | Runtime Dependencies |
|---|---|---|---|
| **Management Console (Single-File)** | `management.html` | Platform-independent (browser) | Modern Chromium, Firefox, or Safari; served by `CLIProxyAPI` (`MANAGEMENT_STATIC_PATH` or `panel-github-repository`) or any static web server |
| **Usage Observer Plugin (C-ABI v1)** | `finops-usage-observer.so` | Linux `x86_64` (`amd64`) | Linux `x86_64` with `glibc >= 2.35` (built on Ubuntu 22.04); loaded by official `CLIProxyAPI` C-ABI v1 plugin host. For `arm64`, musl/Alpine, older glibc, macOS, or Windows, compile from source (`cd plugins/usage-observer && make build`). |
| **Analytics & FinOps Service** | `cliproxy-finops-analytics-linux-amd64` | Linux `x86_64` (`amd64`) | **Statically linked pure-Go binary (`CGO_ENABLED=0`)** — zero external libc or SQLite runtime required. Uses built-in SQLite WAL by default, or optional PostgreSQL 14–16+. |

- **Verified upstream `CLIProxyAPI` version:** Official unmodified **`CLIProxyAPI v8.1.38`** (`/v8/management` primary API with `/v0/management` fallback; C-ABI v1 / RPC Schema v6+ plugin contract).
- **Automated Pricing Feeds (optional outbound HTTPS from Analytics Service):**
  - Primary: `https://models.dev/api.json?type=all`
  - Fallback: `https://openrouter.ai/api/v1/models`
  - Offline / air-gapped operation supported via `ANALYTICS_PRICING_OFFLINE=true`.

---

## 2. Verify Release Checksums (Required Before Installation)

Download the release assets and verify SHA-256 integrity before deploying:

```bash
sha256sum -c checksums.txt
```

Or verify individual artifacts:

```bash
sha256sum -c management.html.sha256
sha256sum -c finops-usage-observer.so.sha256
sha256sum -c cliproxy-finops-analytics-linux-amd64.sha256
```

Do not deploy if any checksum check fails.

---

## 3. Native Linux Deployment (Linux `amd64`)

### 3.1 Generate Secrets (Never Commit Real Credentials)

```bash
export ANALYTICS_API_TOKEN="$(openssl rand -hex 32)"
export ANALYTICS_HMAC_SALT="$(openssl rand -hex 32)"
```

Keep both values in an owner-readable (`0600`) environment file. `FINOPS_ANALYTICS_TOKEN` must equal `ANALYTICS_API_TOKEN`, and `FINOPS_HMAC_SALT` must equal `ANALYTICS_HMAC_SALT`.

### 3.2 Install Binaries & Panel

```bash
sudo install -d -m 0755 /opt/cliproxy-finops/bin /opt/cliproxy-finops/panel /var/lib/cliproxy-finops/backups /var/spool/finops-usage-observer
sudo install -m 0755 cliproxy-finops-analytics-linux-amd64 /opt/cliproxy-finops/bin/cliproxy-finops-analytics
sudo install -m 0644 management.html /opt/cliproxy-finops/panel/management.html
sudo install -m 0755 finops-usage-observer.so /opt/cliproxyapi/plugins/finops-usage-observer.so
```

### 3.3 Configure & Start Analytics Service

1. Copy `analytics.env.example` to `/etc/cliproxy-finops/analytics.env` (`chmod 600`) and replace all `REPLACE_WITH_*` placeholders.
2. Start with SQLite WAL (default) or PostgreSQL (`ANALYTICS_DB_DRIVER=postgres`):

```bash
set -a
source /etc/cliproxy-finops/analytics.env
set +a
/opt/cliproxy-finops/bin/cliproxy-finops-analytics
```

Verify health:

```bash
curl -sf http://127.0.0.1:8319/api/v1/health
curl -sf -H "Authorization: Bearer $ANALYTICS_API_TOKEN" http://127.0.0.1:8319/api/v1/status
```

### 3.4 Configure Unmodified `CLIProxyAPI`

Merge the plugin block from `config.yaml.example` into your `CLIProxyAPI` `config.yaml`, export `FINOPS_ANALYTICS_TOKEN` and `FINOPS_HMAC_SALT`, and start `CLIProxyAPI` with our self-contained panel:

```bash
export FINOPS_ANALYTICS_TOKEN="$ANALYTICS_API_TOKEN"
export FINOPS_HMAC_SALT="$ANALYTICS_HMAC_SALT"
export MANAGEMENT_STATIC_PATH="/opt/cliproxy-finops/panel/management.html"

./cli-proxy-api -config /etc/cliproxyapi/config.yaml
```

> **Note on `panel-github-repository`:** `v1.0.0-rc.1` is published as a GitHub **prerelease** (not `latest`). To test the RC panel, use `MANAGEMENT_STATIC_PATH` pointing to the verified `management.html` asset downloaded from this release.

Verify plugin loading and console serving:

```bash
curl -sf -H "Authorization: Bearer $CLIPROXY_MGMT_KEY" http://127.0.0.1:8317/v8/management/plugins
curl -sf -H "Authorization: Bearer $CLIPROXY_MGMT_KEY" http://127.0.0.1:8317/v8/management/finops-usage-observer/health
# Open http://127.0.0.1:8317/management.html in your browser
```

---

## 4. Docker Compose Deployment

Clone or extract the repository at tag `v1.0.0-rc.1`:

```bash
git clone --branch v1.0.0-rc.1 --depth 1 https://github.com/mctlisboa/cliproxyapi-finops-console.git
cd cliproxyapi-finops-console/deployments/docker

cp .env.example .env
cp config.yaml.example config.yaml
chmod 600 .env config.yaml
```

1. Edit `.env`: set `ANALYTICS_API_TOKEN` and `ANALYTICS_HMAC_SALT` to fresh 32-byte random hex strings.
2. Edit `config.yaml`: replace `secret-key` with a strong management key or bcrypt hash.
3. Place the verified `finops-usage-observer.so` into `./plugin-out/` (or build from source for your host architecture):
   ```bash
   mkdir -p ./plugin-out
   cp /path/to/verified/finops-usage-observer.so ./plugin-out/finops-usage-observer.so
   # Or build locally:
   # docker build -f Dockerfile.plugin-builder --output type=local,dest=./plugin-out ../..
   ```
4. Launch the stack (official unmodified `eceasy/cli-proxy-api:v8.1.38` + Analytics Service + Gravity UI Console):
   ```bash
   docker compose up -d
   ```

Default loopback endpoints:
- **CLIProxyAPI Proxy & `/v8/management`:** `http://127.0.0.1:8317`
- **Analytics Service (`/api/v1/*`):** `http://127.0.0.1:8319`
- **Gravity UI Console SPA:** `http://127.0.0.1:8080`

---

## 5. Upgrade Procedure

1. **Take an online backup before upgrading:**
   - **SQLite:**
     ```bash
     curl -sf -X POST -H "Authorization: Bearer $ANALYTICS_API_TOKEN" http://127.0.0.1:8319/api/v1/backup
     ```
   - **PostgreSQL:**
     ```bash
     pg_dump --format=custom --file="cliproxy_finops_$(date +%Y%m%d).dump" "$ANALYTICS_DB_DSN"
     ```
2. **Stop `cliproxy-finops-analytics`**, replace the binary with the verified new release binary, and restart. Forward-only migrations (`0001`–`0006`) apply automatically on startup; existing raw events and hourly rollups are preserved.
3. **Replace `management.html` and `finops-usage-observer.so`**, then restart `CLIProxyAPI`. While the Analytics Service restarts, the plugin spools telemetry locally (`spool_dir`) and replays automatically with deduplication on `(proxy_instance_id, request_id)`.

---

## 6. Rollback Procedure

### Rollback Management Panel Only (Zero Downtime to Inference)
1. Unset `MANAGEMENT_STATIC_PATH` (or restore `panel-github-repository: "https://github.com/router-for-me/Cli-Proxy-API-Management-Center"` in `config.yaml`).
2. Remove the cached `static/management.html` file and restart `CLIProxyAPI`. Official `CLIProxyAPI` automatically restores the upstream Management Center.

### Remove Telemetry Plugin Completely
1. Delete `finops-usage-observer.so` from `CLIProxyAPI`'s `plugins/` directory and remove the `finops-usage-observer` block from `config.yaml`.
2. Restart `CLIProxyAPI`. Inference traffic continues unaffected.
3. Stop `cliproxy-finops-analytics` and retain `analytics.db` (or PostgreSQL dump) for financial audit history.
