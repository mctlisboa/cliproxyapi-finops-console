#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BIN="$ROOT_DIR/services/analytics/bin/analytics"
TMP_DIR="$(mktemp -d)"
trap '[[ -n "${PID:-}" ]] && kill "$PID" 2>/dev/null || true; rm -rf "$TMP_DIR"' EXIT

if [[ ! -x "$BIN" ]]; then
  echo "Building analytics binary..."
  (cd "$ROOT_DIR/services/analytics" && CGO_ENABLED=0 go build -o "$BIN" ./cmd/analytics)
fi

PORT=18319
TOKEN="int-test-bearer-token-32b"
SALT="int-test-hmac-salt-32-bytes-012345"
SECRET_CLIENT_KEY="sk-cpa-super-secret-client-key-42"
DB_PATH="$TMP_DIR/analytics.db"

start_server() {
  ANALYTICS_LISTEN_ADDR="127.0.0.1:$PORT" \
  ANALYTICS_DB_DRIVER="sqlite" \
  ANALYTICS_DB_DSN="$DB_PATH" \
  ANALYTICS_BACKUP_DIR="$TMP_DIR/backups" \
  ANALYTICS_API_TOKEN="$TOKEN" \
  ANALYTICS_HMAC_SALT="$SALT" \
  "$BIN" >"$TMP_DIR/analytics.log" 2>&1 &
  PID=$!
  for _ in $(seq 1 30); do
    if curl -sf "http://127.0.0.1:$PORT/api/v1/health" >/dev/null; then
      return 0
    fi
    sleep 0.2
  done
  echo "Analytics service failed to start:"
  cat "$TMP_DIR/analytics.log"
  exit 1
}

echo "[1/6] Starting compiled Analytics Service..."
start_server

echo "[2/6] Registering subscription, linking upstream account & hashing client key server-side..."
curl -sf -X PUT "http://127.0.0.1:$PORT/api/v1/subscriptions/sub-claude-int" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"id":"sub-claude-int","name":"Claude Max #1","provider_id":"claude","plan_name":"Claude Max 20x","billing_mode":"fixed_recurring","currency":"USD","monthly_fee_micros":200000000,"overage_micros":0,"billing_frequency":"monthly","billing_anchor_day":1,"cost_provenance":"configured_recurring","allocation_method":"api_equivalent","labels":{}}' >/dev/null

curl -sf -X PUT "http://127.0.0.1:$PORT/api/v1/upstream-accounts/acct-claude-int" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"id":"acct-claude-int","proxy_instance_id":"proxy-int","provider_id":"claude","auth_id":"auth-claude-int","account_label":"Claude Int Account","auth_type":"oauth","status":"active"}' >/dev/null

curl -sf -X POST "http://127.0.0.1:$PORT/api/v1/upstream-accounts/acct-claude-int/subscription-link" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"subscription_id":"sub-claude-int","effective_from_ms":1700000000000}' >/dev/null

KEY_HASH="$(curl -sf -X POST "http://127.0.0.1:$PORT/api/v1/client-identities/hash" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d "{\"raw_key\":\"$SECRET_CLIENT_KEY\"}" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.client_key_hash);")"

curl -sf -X PUT "http://127.0.0.1:$PORT/api/v1/client-identities/ci-int-1" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d "{\"id\":\"ci-int-1\",\"identity_group_id\":\"grp-1\",\"client_key_hash\":\"$KEY_HASH\",\"key_label\":\"Claude Code Credvia\",\"harness_id\":\"claude-code\",\"project_id\":\"credvia\",\"agent_id\":\"\",\"team\":\"platform\",\"environment\":\"dev\",\"cost_centre\":\"ENG\",\"status\":\"active\"}" >/dev/null

echo "[3/6] Ingesting batch (priced + duplicate + unpriced + attempted secret header)..."
NOW_MS="$(node -e "console.log(Date.now())")"
ING_RES="$(curl -sf -X POST "http://127.0.0.1:$PORT/api/v1/ingest/usage-batch" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d "{
    \"collector_version\":\"1.0.0\",
    \"proxy_instance_id\":\"proxy-int\",
    \"collection_source\":\"native_plugin\",
    \"events\":[
      {\"request_id\":\"req-int-1\",\"requested_at_ms\":$NOW_MS,\"provider_id\":\"claude\",\"auth_id\":\"auth-claude-int\",\"executed_model\":\"claude-opus-4-6\",\"client_key_hash\":\"$KEY_HASH\",\"latency_ms\":1100,\"input_tokens\":50000,\"output_tokens\":10000,\"cache_read_tokens\":100000,\"total_tokens\":160000,\"safe_headers\":{\"Authorization\":\"Bearer LEAK_TEST_SECRET\",\"Retry-After\":\"4\"}},
      {\"request_id\":\"req-int-1\",\"requested_at_ms\":$NOW_MS,\"provider_id\":\"claude\",\"auth_id\":\"auth-claude-int\",\"executed_model\":\"claude-opus-4-6\",\"input_tokens\":50000,\"output_tokens\":10000,\"total_tokens\":60000},
      {\"request_id\":\"req-int-2\",\"requested_at_ms\":$NOW_MS,\"provider_id\":\"kimi\",\"executed_model\":\"kimi-k2.5-preview\",\"latency_ms\":700,\"input_tokens\":20000,\"output_tokens\":4000,\"total_tokens\":24000}
    ]
  }")"
echo "Ingest result: $ING_RES"
echo "$ING_RES" | grep -q '"accepted":2'
echo "$ING_RES" | grep -q '"deduplicated":1'

echo "[4/6] Triggering online SQLite backup..."
BACKUP_RES="$(curl -sf -X POST "http://127.0.0.1:$PORT/api/v1/backup" -H "Authorization: Bearer $TOKEN")"
echo "Backup result: $BACKUP_RES"
echo "$BACKUP_RES" | grep -q '"ok":true'

echo "[5/6] Restarting Analytics Service to verify persistence across restarts..."
kill "$PID"
wait "$PID" 2>/dev/null || true
unset PID

# Verify zero raw credentials in SQLite bytes
if grep -a -q "$SECRET_CLIENT_KEY" "$DB_PATH" || grep -a -q "LEAK_TEST_SECRET" "$DB_PATH"; then
  echo "FAIL: Raw secret found in SQLite database!"
  exit 1
fi
echo "Zero-secret binary scan of SQLite DB: PASS"

start_server

echo "[6/6] Verifying reconciled summary after restart..."
SUMMARY="$(curl -sf "http://127.0.0.1:$PORT/api/v1/summary" -H "Authorization: Bearer $TOKEN")"
node -e "
const s = JSON.parse(process.argv[1]);
if (s.overview.total_requests !== 2) throw new Error('Expected 2 requests after restart, got ' + s.overview.total_requests);
if (s.overview.pricing_coverage_pct !== 50) throw new Error('Expected 50% pricing coverage, got ' + s.overview.pricing_coverage_pct);
if (!s.reconciliation.reconciled || s.reconciliation.residual_micros !== 0) throw new Error('Reconciliation failed: ' + JSON.stringify(s.reconciliation));
console.log('Summary verification PASS:', JSON.stringify({total_requests: s.overview.total_requests, pricing_coverage_pct: s.overview.pricing_coverage_pct, residual_micros: s.reconciliation.residual_micros}));
" "$SUMMARY"

echo "ALL ANALYTICS INTEGRATION CHECKS PASSED!"
