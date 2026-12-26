#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
VER="${CLIPROXYAPI_VERSION:-8.1.38}"
PLUGIN_SO="$ROOT_DIR/plugins/usage-observer/dist/finops-usage-observer.so"
PANEL_HTML="$ROOT_DIR/apps/console/dist-singlefile/management.html"
TMP_DIR="$(mktemp -d)"

cleanup() {
  [[ -n "${CPA_PID:-}" ]] && kill "$CPA_PID" 2>/dev/null || true
  [[ -n "${ANA_PID:-}" ]] && kill "$ANA_PID" 2>/dev/null || true
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

echo "=== Upstream Official CLIProxyAPI v${VER} Compatibility & Removal Test ==="
test -f "$PLUGIN_SO" || { echo "Missing plugin .so at $PLUGIN_SO"; exit 1; }
test -f "$PANEL_HTML" || { echo "Missing single-file management.html at $PANEL_HTML"; exit 1; }

# 1. Fetch unmodified official CLIProxyAPI release binary
TAR_URL="https://github.com/router-for-me/CLIProxyAPI/releases/download/v${VER}/CLIProxyAPI_${VER}_linux_amd64.tar.gz"
echo "[1/6] Downloading official unmodified binary: $TAR_URL"
curl -fsSL "$TAR_URL" -o "$TMP_DIR/cpa.tar.gz"
mkdir -p "$TMP_DIR/cpa"
tar -xzf "$TMP_DIR/cpa.tar.gz" -C "$TMP_DIR/cpa"
CPA_BIN="$(find "$TMP_DIR/cpa" -maxdepth 2 -type f -name 'cli-proxy-api*' | head -n 1)"
test -n "$CPA_BIN" && chmod +x "$CPA_BIN"
echo "Official binary located: $CPA_BIN"

# 2. Start isolated Analytics Service
ANA_PORT=18329
CPA_PORT=18327
MGMT_KEY="compat-test-mgmt-key"
mkdir -p "$TMP_DIR/plugins" "$TMP_DIR/spool" "$TMP_DIR/auths"
cp "$PLUGIN_SO" "$TMP_DIR/plugins/finops-usage-observer.so"

ANALYTICS_LISTEN_ADDR="127.0.0.1:$ANA_PORT" \
ANALYTICS_DB_DSN="$TMP_DIR/compat-analytics.db" \
ANALYTICS_HMAC_SALT="compat-test-salt-32-bytes-0123456" \
"$ROOT_DIR/services/analytics/bin/analytics" >"$TMP_DIR/analytics.log" 2>&1 &
ANA_PID=$!

cat >"$TMP_DIR/config.yaml" <<EOF
host: "127.0.0.1"
port: ${CPA_PORT}
auth-dir: "${TMP_DIR}/auths"
remote-management:
  allow-remote: false
  secret-key: "${MGMT_KEY}"
  disable-control-panel: false
plugins:
  enabled: true
  dir: "${TMP_DIR}/plugins"
  configs:
    finops-usage-observer:
      enabled: true
      analytics_endpoint: "http://127.0.0.1:${ANA_PORT}"
      hmac_salt_env: "FINOPS_HMAC_SALT"
      proxy_instance_id: "compat-cpa-${VER}"
      spool_dir: "${TMP_DIR}/spool"
EOF

start_cpa() {
  MANAGEMENT_STATIC_PATH="$PANEL_HTML" \
  FINOPS_HMAC_SALT="compat-test-salt-32-bytes-0123456" \
  "$CPA_BIN" -config "$TMP_DIR/config.yaml" >"$TMP_DIR/cpa.log" 2>&1 &
  CPA_PID=$!
  for _ in $(seq 1 40); do
    if curl -sf -H "Authorization: Bearer $MGMT_KEY" "http://127.0.0.1:${CPA_PORT}/v8/management/config" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.25
  done
  echo "Official CLIProxyAPI failed to start! Logs:"
  cat "$TMP_DIR/cpa.log"
  exit 1
}

echo "[2/6] Booting unmodified official CLIProxyAPI v${VER} with our C-ABI plugin + management.html..."
start_cpa

echo "[3/6] Verifying /v8/management/plugins lists finops-usage-observer..."
PLUGINS_JSON="$(curl -sf -H "Authorization: Bearer $MGMT_KEY" "http://127.0.0.1:${CPA_PORT}/v8/management/plugins")"
echo "Loaded plugins response: $PLUGINS_JSON"
echo "$PLUGINS_JSON" | grep -q "finops-usage-observer"

echo "[4/6] Verifying plugin management health route (/v8/management/finops-usage-observer/health or plugin-routes)..."
HEALTH_JSON=""
for route in \
  "http://127.0.0.1:${CPA_PORT}/v8/management/finops-usage-observer/health" \
  "http://127.0.0.1:${CPA_PORT}/v0/management/finops-usage-observer/health"; do
  if HEALTH_JSON="$(curl -sf -H "Authorization: Bearer $MGMT_KEY" "$route" 2>/dev/null)"; then
    echo "Health route ($route): $HEALTH_JSON"
    break
  fi
done
echo "$HEALTH_JSON" | grep -q '"completeness_pct":100'
echo "$HEALTH_JSON" | grep -q '"financial_reporting_status":"complete"'

echo "[5/6] Verifying custom self-contained management.html serves our Gravity UI console..."
curl -sf "http://127.0.0.1:${CPA_PORT}/management.html" -o "$TMP_DIR/served-panel.html"
grep -q "CLIProxyAPI Console" "$TMP_DIR/served-panel.html"
echo "Served panel size: $(wc -c < "$TMP_DIR/served-panel.html") bytes (PASS)"

echo "[6/6] Verifying clean plugin removal leaves official CLIProxyAPI unaffected..."
kill "$CPA_PID"
wait "$CPA_PID" 2>/dev/null || true
unset CPA_PID
rm -f "$TMP_DIR/plugins/finops-usage-observer.so"

start_cpa
curl -sf -H "Authorization: Bearer $MGMT_KEY" "http://127.0.0.1:${CPA_PORT}/v8/management/config" >/dev/null
echo "Clean removal check: PASS"
echo "=== ALL UPSTREAM COMPATIBILITY CHECKS PASSED AGAINST OFFICIAL CLIProxyAPI v${VER}! ==="
