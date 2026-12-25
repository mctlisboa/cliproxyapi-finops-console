/**
 * HTTP & Live SQLite API Smoke Test for CLIProxyAPI Production Console + Analytics Service.
 * Verifies:
 *  - Console HTTP server serves the Gravity UI console HTML cleanly
 *  - Analytics Service liveness (/api/v1/health) & authenticated status (/api/v1/status)
 *  - Reconciled summary (/api/v1/summary) with exact 0-micro residual
 *
 * Usage:
 *   CONSOLE_URL=http://127.0.0.1:4180 ANALYTICS_URL=http://127.0.0.1:8319 ANALYTICS_API_TOKEN=... node tests/e2e/console.e2e.mjs
 */
import assert from 'node:assert/strict';

const consoleUrl = process.env.CONSOLE_URL ?? 'http://127.0.0.1:4180';
const analyticsUrl = process.env.ANALYTICS_URL ?? 'http://127.0.0.1:8319';
const apiToken = process.env.ANALYTICS_API_TOKEN ?? '';

const authHeaders = apiToken ? { Authorization: `Bearer ${apiToken}` } : {};

async function runHttpSmoke() {
  const html = await (await fetch(consoleUrl)).text();
  assert.ok(html.includes('CLIProxyAPI Console'), 'Console HTML title missing');

  const liveness = await (await fetch(`${analyticsUrl}/api/v1/health`)).json();
  assert.equal(liveness.status, 'ok', 'Analytics liveness must be ok');

  const status = await (await fetch(`${analyticsUrl}/api/v1/status`, { headers: authHeaders })).json();
  assert.equal(status.status, 'ok', 'Analytics authenticated status must be ok');

  const summary = await (await fetch(`${analyticsUrl}/api/v1/summary`, { headers: authHeaders })).json();
  assert.equal(summary.reconciliation.reconciled, true, 'Live summary must reconcile to 0 micros');
  assert.equal(summary.reconciliation.residual_micros, 0, 'Residual micros must be 0');
  console.log('HTTP + Live SQLite API Smoke PASS:', {
    db: status.db_driver,
    totalEvents: status.total_events,
    residualMicros: summary.reconciliation.residual_micros,
  });
}

runHttpSmoke().catch((err) => {
  console.error(err);
  process.exit(1);
});
