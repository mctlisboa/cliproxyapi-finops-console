/**
 * Milestone UX-02 — Dashboard Redesign, Subscription x Harness Matrix & Regression Browser Suite.
 *
 * Verifies in real headless Chromium across desktop (1440x900) and mobile (390x844), Dark & Light:
 *   1. Overview Operations view: Needs attention, quota ranking across ALL seats (>5), no false "No Traffic Yet"
 *   2. Overview Costs view: Subscription x Harness Matrix (Allocated Cost / Tokens / API-Equiv),
 *      currency-isolated footer totals (USD / EUR / AOA), interactive cell detail drawer + Escape close
 *   3. P0 Subscription Detail filter safety (never silently switches to another subscription when filtered out)
 *      + AOA currency-aware billing dialog ("Confirmed Amount (AOA)" & Kz formatting)
 *   4. P0 Harness & Project currency isolation across Harnesses and Financial Analytics
 *   5. P1 Request Explorer server-side pagination (125 requests across 3 pages)
 *   6. P0 Server switching isolation (Server A -> Server B clears stale data) + Remember-server preference respected in Settings
 *   7. Pausable Live Activity stream (Pause -> Paused badge -> Resume)
 *   8. Mobile dashboard responsive checks (390x844, zero horizontal overflow)
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const SCREENSHOT_DIR = process.env.UX02_SCREENSHOT_DIR || '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findChromeBinary() {
  if (process.env.CHROME_BIN && fs.existsSync(process.env.CHROME_BIN)) return process.env.CHROME_BIN;
  const candidates = [
    path.join(os.homedir(), '.cache/ms-playwright/chromium-1255/chrome-linux64/chrome'),
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  const cacheDir = path.join(os.homedir(), '.cache/ms-playwright');
  if (fs.existsSync(cacheDir)) {
    for (const d of fs.readdirSync(cacheDir)) {
      const p1 = path.join(cacheDir, d, 'chrome-linux64/chrome');
      if (fs.existsSync(p1)) return p1;
      const p2 = path.join(cacheDir, d, 'chrome-linux/chrome');
      if (fs.existsSync(p2)) return p2;
    }
  }
  throw new Error('No Chromium/Chrome binary found. Set CHROME_BIN to run UX-02 browser tests.');
}

class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.seq = 1;
    this.pending = new Map();
    this.pageErrors = [];
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((res, rej) => {
      this.ws.addEventListener('open', res, { once: true });
      this.ws.addEventListener('error', rej, { once: true });
    });
    this.ws.addEventListener('message', (evt) => {
      const msg = JSON.parse(String(evt.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`CDP ${msg.error.message}`));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        this.pageErrors.push(msg.params?.exceptionDetails?.text ?? 'JS Exception');
      }
    });
    await this.send('Page.enable');
    await this.send('Runtime.enable');
    await this.send('DOM.enable');
  }
  send(method, params = {}) {
    const id = this.seq++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async setViewport(width, height) {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 2,
      mobile: width <= 480,
    });
    await sleep(200);
  }
  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Eval error: ${res.exceptionDetails.text}`);
    }
    return res.result?.value;
  }
  async screenshot(filename) {
    if (!SCREENSHOT_DIR) return;
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(SCREENSHOT_DIR, filename), Buffer.from(data, 'base64'));
  }
  async waitForText(substr, timeoutMs = 10000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const body = await this.eval('document.body.innerText');
      if (typeof body === 'string' && body.includes(substr)) return body;
      await sleep(100);
    }
    const snap = await this.eval('document.body.innerText');
    throw new Error(`Timed out waiting for "${substr}". Page:\n${String(snap).slice(0, 700)}`);
  }
  async waitForNoText(substr, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const body = await this.eval('document.body.innerText');
      if (typeof body === 'string' && !body.includes(substr)) return;
      await sleep(100);
    }
    const snap = await this.eval('document.body.innerText');
    throw new Error(`Timed out waiting for "${substr}" to disappear. Page:\n${String(snap).slice(0, 700)}`);
  }
  async clickText(label, selector = 'button, a, [role="button"], [role="option"], [role="menuitem"], .gn-composite-bar-item__title, label') {
    const ok = await this.eval(`(() => {
      const els = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
      const target = els.find((el) => el.innerText && el.innerText.trim().includes(${JSON.stringify(label)}));
      if (!target) return false;
      target.scrollIntoView({ block: 'center' });
      target.click();
      return true;
    })()`);
    assert.ok(ok, `Could not click element containing "${label}"`);
    await sleep(180);
  }
  async setInputById(id, value) {
    const ok = await this.eval(`(() => {
      const el = document.getElementById(${JSON.stringify(id)});
      if (!el) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    assert.ok(ok, `Input #${id} not found`);
    await sleep(80);
  }
  async pressKey(key, code, vkCode) {
    await this.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key,
      code,
      windowsVirtualKeyCode: vkCode,
      nativeVirtualKeyCode: vkCode,
    });
    if (key === 'Enter') {
      await this.send('Input.dispatchKeyEvent', { type: 'char', text: '\r', unmodifiedText: '\r' });
    }
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code,
      windowsVirtualKeyCode: vkCode,
      nativeVirtualKeyCode: vkCode,
    });
    await sleep(180);
  }
  close() {
    try { this.ws?.close(); } catch {}
  }
}

function startStaticServer(distDir, port) {
  const mime = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
  const srv = http.createServer((req, res) => {
    const u = (req.url || '/').split('?')[0];
    let f = path.join(distDir, u === '/' ? 'index.html' : u);
    if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(distDir, 'index.html');
    res.writeHead(200, { 'Content-Type': mime[path.extname(f)] || 'application/octet-stream' });
    fs.createReadStream(f).pipe(res);
  });
  return new Promise((resolve) => srv.listen(port, '127.0.0.1', () => resolve(srv)));
}

function createServerAMock(port) {
  const state = { emptyDailySeries: false };
  const allSubs = [
    {
      id: 'sub-claude-1', name: 'Claude Max 1', provider_id: 'claude', plan_name: 'Claude Max 20x',
      billing_mode: 'fixed_recurring', currency: 'USD', cost_provenance: 'confirmed',
      allocation_method_used: 'api_equivalent', allocation_status: 'finalised',
      confirmed_spend_micros: 200_000_000, configured_recurring_micros: 0, metered_payg_micros: 0,
      prorated_fee_micros: 200_000_000, unallocated_micros: 0, api_equiv_micros: 420_000_000,
      net_savings_micros: 220_000_000, break_even_ratio: 2.1, requests: 90, failed: 1, total_tokens: 18_000_000, unpriced_requests: 0,
      underutilized: false,
      harness_allocations: [
        { harness_id: 'claude-code', allocated_micros: 120_000_000, api_equiv_micros: 252_000_000, tokens: 11_000_000, requests: 55, share_pct: 60.0, models: [{ model_id: 'claude-sonnet-4-6', requests: 55, tokens: 11_000_000, api_equiv_micros: 252_000_000 }] },
        { harness_id: 'opencode', allocated_micros: 80_000_000, api_equiv_micros: 168_000_000, tokens: 7_000_000, requests: 35, share_pct: 40.0, models: [{ model_id: 'claude-opus-4-6', requests: 35, tokens: 7_000_000, api_equiv_micros: 168_000_000 }] },
      ],
      quota_snapshots: [{ window_kind: '5h_rolling', model_scope: 'all', unit_label: 'msgs', utilization_pct: 45, provenance: 'provider_reported' }],
    },
    {
      id: 'sub-claude-2', name: 'Claude Max 2', provider_id: 'claude', plan_name: 'Claude Max 20x',
      billing_mode: 'fixed_recurring', currency: 'USD', cost_provenance: 'configured_recurring',
      allocation_method_used: 'api_equivalent', allocation_status: 'provisional',
      confirmed_spend_micros: 0, configured_recurring_micros: 80_000_000, metered_payg_micros: 0,
      prorated_fee_micros: 80_000_000, unallocated_micros: 0, api_equiv_micros: 140_000_000,
      net_savings_micros: 60_000_000, break_even_ratio: 1.75, requests: 20, failed: 0, total_tokens: 4_000_000, unpriced_requests: 0,
      underutilized: false,
      harness_allocations: [
        { harness_id: 'opencode', allocated_micros: 80_000_000, api_equiv_micros: 140_000_000, tokens: 4_000_000, requests: 20, share_pct: 100.0, models: [{ model_id: 'claude-sonnet-4-6', requests: 20, tokens: 4_000_000, api_equiv_micros: 140_000_000 }] },
      ],
      quota_snapshots: [{ window_kind: '5h_rolling', model_scope: 'all', unit_label: 'msgs', utilization_pct: 32, provenance: 'provider_reported' }],
    },
    {
      id: 'sub-idle', name: 'Idle Seat', provider_id: 'claude', plan_name: 'Claude Pro',
      billing_mode: 'fixed_recurring', currency: 'USD', cost_provenance: 'configured_recurring',
      allocation_method_used: 'api_equivalent', allocation_status: 'finalised',
      confirmed_spend_micros: 0, configured_recurring_micros: 20_000_000, metered_payg_micros: 0,
      prorated_fee_micros: 20_000_000, unallocated_micros: 20_000_000, api_equiv_micros: 0,
      net_savings_micros: -20_000_000, break_even_ratio: 0, requests: 0, failed: 0, total_tokens: 0, unpriced_requests: 0,
      underutilized: true,
      harness_allocations: [],
      quota_snapshots: [{ window_kind: '5h_rolling', model_scope: 'all', unit_label: 'msgs', utilization_pct: 2, provenance: 'provider_reported' }],
    },
    {
      id: 'sub-codex-eu', name: 'Codex EU Pro', provider_id: 'codex', plan_name: 'ChatGPT Pro',
      billing_mode: 'fixed_recurring', currency: 'EUR', cost_provenance: 'configured_recurring',
      allocation_method_used: 'api_equivalent', allocation_status: 'provisional',
      confirmed_spend_micros: 0, configured_recurring_micros: 180_000_000, metered_payg_micros: 0,
      prorated_fee_micros: 180_000_000, unallocated_micros: 0, api_equiv_micros: 240_000_000,
      net_savings_micros: 60_000_000, break_even_ratio: 1.33, requests: 10, failed: 0, total_tokens: 2_500_000, unpriced_requests: 0,
      underutilized: false,
      harness_allocations: [
        { harness_id: 'claude-code', allocated_micros: 180_000_000, api_equiv_micros: 240_000_000, tokens: 2_500_000, requests: 10, share_pct: 100.0, models: [{ model_id: 'gpt-5.3-codex', requests: 10, tokens: 2_500_000, api_equiv_micros: 240_000_000 }] },
      ],
      quota_snapshots: [{ window_kind: 'weekly', model_scope: 'all', unit_label: 'reqs', utilization_pct: 55, provenance: 'provider_reported' }],
    },
    {
      id: 'sub-aoa', name: 'Luanda Team Seat', provider_id: 'claude', plan_name: 'Team AOA',
      billing_mode: 'fixed_recurring', currency: 'AOA', cost_provenance: 'configured_recurring',
      allocation_method_used: 'api_equivalent', allocation_status: 'provisional',
      confirmed_spend_micros: 0, configured_recurring_micros: 95_000_000_000, metered_payg_micros: 0,
      prorated_fee_micros: 95_000_000_000, unallocated_micros: 0, api_equiv_micros: 110_000_000_000,
      net_savings_micros: 15_000_000_000, break_even_ratio: 1.16, requests: 3, failed: 0, total_tokens: 500_000, unpriced_requests: 0,
      underutilized: false,
      harness_allocations: [
        { harness_id: 'codex-cli', allocated_micros: 95_000_000_000, api_equiv_micros: 110_000_000_000, tokens: 500_000, requests: 3, share_pct: 100.0, models: [{ model_id: 'claude-sonnet-4-6', requests: 3, tokens: 500_000, api_equiv_micros: 110_000_000_000 }] },
      ],
      quota_snapshots: [{ window_kind: '5h_rolling', model_scope: 'all', unit_label: 'msgs', utilization_pct: 18, provenance: 'provider_reported' }],
    },
    // 6th subscription (index 5!) with HIGHEST quota utilization (94%) — tests P1 quota ranking fix!
    {
      id: 'sub-constrained-6th', name: 'Constrained 6th Seat', provider_id: 'gemini', plan_name: 'Gemini Ultra',
      billing_mode: 'fixed_recurring', currency: 'USD', cost_provenance: 'configured_recurring',
      allocation_method_used: 'api_equivalent', allocation_status: 'provisional',
      confirmed_spend_micros: 0, configured_recurring_micros: 50_000_000, metered_payg_micros: 0,
      prorated_fee_micros: 50_000_000, unallocated_micros: 0, api_equiv_micros: 90_000_000,
      net_savings_micros: 40_000_000, break_even_ratio: 1.8, requests: 2, failed: 1, total_tokens: 400_000, unpriced_requests: 0,
      underutilized: false,
      harness_allocations: [
        { harness_id: 'claude-code', allocated_micros: 50_000_000, api_equiv_micros: 90_000_000, tokens: 400_000, requests: 2, share_pct: 100.0, models: [{ model_id: 'gemini-2.5-pro', requests: 2, tokens: 400_000, api_equiv_micros: 90_000_000 }] },
      ],
      quota_snapshots: [{ window_kind: 'daily', model_scope: 'all', unit_label: 'reqs', utilization_pct: 94, provenance: 'provider_reported' }],
    },
  ];

  const allReqs = Array.from({ length: 125 }, (_, i) => ({
    request_id: `req-ux02-${String(i + 1).padStart(3, '0')}`,
    requested_at_ms: Date.now() - i * 60_000,
    provider_id: i % 3 === 0 ? 'claude' : i % 3 === 1 ? 'codex' : 'gemini',
    executed_model: i % 3 === 0 ? 'claude-sonnet-4-6' : i % 3 === 1 ? 'gpt-5.3-codex' : 'gemini-2.5-pro',
    harness_id: i % 2 === 0 ? 'claude-code' : 'opencode',
    attribution_status: 'explicit',
    latency_ms: 350 + (i % 7) * 50,
    ttft_ms: 120,
    failed: i === 2,
    http_status: i === 2 ? 429 : 200,
    total_tokens: 15000 + i * 10,
    input_uncached_tokens: 10000,
    cache_read_tokens: 3000,
    output_non_reason_tokens: 2000,
    reasoning_tokens: 0,
    pricing_status: 'priced',
    api_equiv_micros: 45_000,
    safe_headers: { 'x-ratelimit-remaining-requests': '18' },
  }));

  const srv = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    const urlObj = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    const u = urlObj.pathname;

    if (u.startsWith('/v8/management/')) {
      if (req.headers.authorization !== 'Bearer key-a') { res.writeHead(401); res.end(); return; }
      if (u.endsWith('/config')) {
        res.writeHead(200, { 'Content-Type': 'application/json', 'x-cpa-version': 'v8.1.38', 'Access-Control-Expose-Headers': 'x-cpa-version' });
        res.end(JSON.stringify({ port: 8317, debug: false }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ files: [], plugins: [] }));
      return;
    }

    if (u === '/api/v1/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', version: '1.0.0', db_driver: 'sqlite', db_size_bytes: 8192, total_events: 125, last_ingested_at_ms: Date.now(), collection_completeness_pct: 100, financial_reporting_status: 'complete', collectors: [] }));
      return;
    }
    if (u === '/api/v1/subscriptions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ subscriptions: allSubs.map((s) => ({ id: s.id, name: s.name, provider_id: s.provider_id, plan_name: s.plan_name, billing_mode: s.billing_mode, currency: s.currency, monthly_fee_micros: s.prorated_fee_micros })) }));
      return;
    }
    if (u.endsWith('/billing-periods')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ billing_periods: [] }));
      return;
    }
    if (u === '/api/v1/summary') {
      const prov = urlObj.searchParams.get('provider_id');
      const filteredSubs = prov && prov !== 'all' ? allSubs.filter((s) => s.provider_id === prov) : allSubs;
      const curSet = new Set(filteredSubs.map((s) => s.currency));
      const mixed = curSet.size > 1;
      const singleCur = curSet.size === 1 ? [...curSet][0] : 'MIXED';
      const curTotals = {};
      for (const s of filteredSubs) {
        if (!curTotals[s.currency]) curTotals[s.currency] = { actual_spend_micros: 0, api_equiv_micros: 0, net_savings_micros: 0, residual_micros: 0 };
        curTotals[s.currency].actual_spend_micros += s.prorated_fee_micros;
        curTotals[s.currency].api_equiv_micros += s.api_equiv_micros;
        curTotals[s.currency].net_savings_micros += s.net_savings_micros;
      }
      const dailySeries = state.emptyDailySeries
        ? []
        : [
            { date: '2026-12-20', requests: 22, failed: 0, rate_limited: 0, total_tokens: 4_000_000, reasoning_tokens: 200_000, cached_tokens: 900_000, api_equiv_micros: 120_000_000, actual_spend_micros: mixed ? null : 11_666_667 },
            { date: '2026-12-21', requests: 34, failed: 1, rate_limited: 1, total_tokens: 6_200_000, reasoning_tokens: 300_000, cached_tokens: 1_400_000, api_equiv_micros: 185_000_000, actual_spend_micros: mixed ? null : 11_666_667 },
            { date: '2026-12-22', requests: 28, failed: 0, rate_limited: 0, total_tokens: 5_100_000, reasoning_tokens: 250_000, cached_tokens: 1_100_000, api_equiv_micros: 165_000_000, actual_spend_micros: mixed ? null : 11_666_667 },
            { date: '2026-12-23', requests: 41, failed: 1, rate_limited: 0, total_tokens: 10_100_000, reasoning_tokens: 500_000, cached_tokens: 2_300_000, api_equiv_micros: 270_000_000, actual_spend_micros: mixed ? null : 11_666_666 },
          ];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        window: { start_ms: Date.now() - 86400_000 * 30, end_ms: Date.now(), allocation_method: 'api_equivalent', allocation_status: 'provisional', consumer_filtered: false, truncated: false },
        overview: {
          currency: singleCur,
          total_requests: 125, successful_requests: 123, failed_requests: 2, rate_limited_requests: 1,
          total_tokens: 25_400_000, input_uncached_tokens: 14_000_000, cache_read_tokens: 5_700_000, cache_write_tokens: 400_000,
          output_non_reason_tokens: 4_050_000, reasoning_tokens: 1_250_000,
          confirmed_spend_micros: mixed ? null : 200_000_000, configured_recurring_micros: mixed ? null : 150_000_000, estimated_payg_micros: mixed ? null : 0,
          actual_spend_micros: mixed ? null : curTotals[singleCur]?.actual_spend_micros ?? 0,
          api_equiv_micros: mixed ? null : curTotals[singleCur]?.api_equiv_micros ?? 0,
          net_savings_micros: mixed ? null : curTotals[singleCur]?.net_savings_micros ?? 0,
          p50_latency_ms: 410, p95_latency_ms: 1120, pricing_coverage_pct: 100, attribution_coverage_pct: 100,
          collection_completeness_pct: 100, financial_reporting_status: 'complete', mixed_currencies: mixed,
        },
        currency_totals: curTotals,
        reconciliation: { actual_spend_micros: mixed ? null : 350_000_000, allocated_micros: mixed ? null : 330_000_000, unallocated_micros: mixed ? null : 20_000_000, residual_micros: mixed ? null : 0, reconciled: true },
        daily_series: dailySeries,
        providers: [
          { provider_id: 'claude', requests: 113, failed: 1, total_tokens: 22_500_000, api_equiv_micros: 560_000_000, p50_latency_ms: 420, p95_latency_ms: 1100 },
          { provider_id: 'codex', requests: 10, failed: 0, total_tokens: 2_500_000, api_equiv_micros: 240_000_000, p50_latency_ms: 360, p95_latency_ms: 820 },
          { provider_id: 'gemini', requests: 2, failed: 1, total_tokens: 400_000, api_equiv_micros: 90_000_000, p50_latency_ms: 510, p95_latency_ms: 1120 },
        ],
        subscriptions: filteredSubs,
        harnesses: [
          {
            harness_id: 'claude-code', currency: mixed ? 'MIXED' : singleCur, mixed_currencies: mixed,
            requests: 67, failed: 1, total_tokens: 13_900_000, cache_hit_pct: 32.5,
            api_equiv_micros: mixed ? null : 342_000_000, allocated_micros: mixed ? null : 170_000_000, net_savings_micros: mixed ? null : 172_000_000, share_basis_points: mixed ? null : 5150,
            currency_totals: { USD: { allocated_micros: 170_000_000, api_equiv_micros: 342_000_000, net_savings_micros: 172_000_000 }, EUR: { allocated_micros: 180_000_000, api_equiv_micros: 240_000_000, net_savings_micros: 60_000_000 } },
          },
          {
            harness_id: 'opencode', currency: 'USD', mixed_currencies: false,
            requests: 55, failed: 1, total_tokens: 11_000_000, cache_hit_pct: 28.0,
            api_equiv_micros: 308_000_000, allocated_micros: 160_000_000, net_savings_micros: 148_000_000, share_basis_points: mixed ? null : 4850,
            currency_totals: { USD: { allocated_micros: 160_000_000, api_equiv_micros: 308_000_000, net_savings_micros: 148_000_000 } },
          },
        ],
        projects: [
          {
            project_id: 'credvia', currency: mixed ? 'MIXED' : singleCur, mixed_currencies: mixed,
            requests: 125, total_tokens: 25_400_000,
            api_equiv_micros: mixed ? null : 650_000_000, allocated_micros: mixed ? null : 330_000_000,
            currency_totals: { USD: { allocated_micros: 330_000_000, api_equiv_micros: 650_000_000 }, EUR: { allocated_micros: 180_000_000, api_equiv_micros: 240_000_000 } },
          },
        ],
        models: [],
      }));
      return;
    }
    if (u === '/api/v1/requests') {
      const limit = Number(urlObj.searchParams.get('limit') || 50);
      const offset = Number(urlObj.searchParams.get('offset') || 0);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ total: allReqs.length, events: allReqs.slice(offset, offset + limit) }));
      return;
    }
    if (u === '/api/v1/stream/ticket') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ticket: 'tkt-a' }));
      return;
    }
    if (u === '/api/v1/stream/live') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': ok\n\n');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ accounts: [], schedules: [], identities: [] }));
  });
  return new Promise((resolve) => srv.listen(port, '127.0.0.1', () => resolve({ srv, state })));
}

function createServerBMock(port) {
  const srv = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    const u = (req.url || '/').split('?')[0];
    if (u.startsWith('/v8/management/')) {
      if (req.headers.authorization !== 'Bearer key-b') { res.writeHead(401); res.end(); return; }
      if (u.endsWith('/config')) {
        res.writeHead(200, { 'Content-Type': 'application/json', 'x-cpa-version': 'v8.1.38-b', 'Access-Control-Expose-Headers': 'x-cpa-version' });
        res.end(JSON.stringify({ port: 8317, debug: true }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ files: [], plugins: [] }));
      return;
    }
    if (u === '/api/v1/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', version: '1.0.0', db_driver: 'sqlite', db_size_bytes: 2048, total_events: 5, last_ingested_at_ms: Date.now(), collection_completeness_pct: 100, financial_reporting_status: 'complete', collectors: [] }));
      return;
    }
    if (u === '/api/v1/subscriptions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ subscriptions: [{ id: 'sub-b-only', name: 'Server B Exclusive Seat', provider_id: 'codex', plan_name: 'Pro', billing_mode: 'fixed_recurring', currency: 'USD', monthly_fee_micros: 100_000_000 }] }));
      return;
    }
    if (u === '/api/v1/summary') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        window: { start_ms: Date.now() - 86400_000 * 30, end_ms: Date.now(), allocation_method: 'api_equivalent', allocation_status: 'provisional', consumer_filtered: false, truncated: false },
        overview: { currency: 'USD', total_requests: 5, successful_requests: 5, failed_requests: 0, rate_limited_requests: 0, total_tokens: 100_000, input_uncached_tokens: 60_000, cache_read_tokens: 20_000, cache_write_tokens: 0, output_non_reason_tokens: 20_000, reasoning_tokens: 0, actual_spend_micros: 100_000_000, api_equiv_micros: 120_000_000, net_savings_micros: 20_000_000, p50_latency_ms: 210, p95_latency_ms: 320, pricing_coverage_pct: 100, attribution_coverage_pct: 100, collection_completeness_pct: 100, financial_reporting_status: 'complete', mixed_currencies: false },
        currency_totals: { USD: { actual_spend_micros: 100_000_000, api_equiv_micros: 120_000_000, net_savings_micros: 20_000_000, residual_micros: 0 } },
        reconciliation: { actual_spend_micros: 100_000_000, allocated_micros: 100_000_000, unallocated_micros: 0, residual_micros: 0, reconciled: true },
        daily_series: [], providers: [], harnesses: [], projects: [], models: [],
        subscriptions: [{ id: 'sub-b-only', name: 'Server B Exclusive Seat', provider_id: 'codex', plan_name: 'Pro', billing_mode: 'fixed_recurring', currency: 'USD', cost_provenance: 'configured_recurring', prorated_fee_micros: 100_000_000, unallocated_micros: 0, api_equiv_micros: 120_000_000, net_savings_micros: 20_000_000, break_even_ratio: 1.2, requests: 5, failed: 0, total_tokens: 100_000, unpriced_requests: 0, underutilized: false, harness_allocations: [], quota_snapshots: [] }],
      }));
      return;
    }
    if (u === '/api/v1/requests') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ total: 0, events: [] })); return; }
    if (u === '/api/v1/stream/ticket') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ticket: 'tkt-b' })); return; }
    if (u === '/api/v1/stream/live') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(': ok\n\n'); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ accounts: [], schedules: [], identities: [] }));
  });
  return new Promise((resolve) => srv.listen(port, '127.0.0.1', () => resolve({ srv })));
}

async function run() {
  const distDir = path.join(ROOT, 'apps/console/dist');
  assert.ok(fs.existsSync(path.join(distDir, 'index.html')), 'Build apps/console first');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ux02-e2e-'));

  const CONSOLE_PORT = 18780;
  const SERVER_A_PORT = 18717;
  const SERVER_B_PORT = 18718;
  const CDP_PORT = 18792;

  const staticSrv = await startStaticServer(distDir, CONSOLE_PORT);
  const srvA = await createServerAMock(SERVER_A_PORT);
  const srvB = await createServerBMock(SERVER_B_PORT);
  let chromeProc = null;
  let cdp = null;

  try {
    chromeProc = spawn(
      findChromeBinary(),
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--remote-allow-origins=*',
        `--remote-debugging-port=${CDP_PORT}`,
        `--user-data-dir=${path.join(tmpDir, 'chrome')}`,
        'about:blank',
      ],
      { stdio: 'ignore' }
    );

    let wsUrl = null;
    for (let i = 0; i < 120; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
        const pg = list.find((p) => p.type === 'page' && p.webSocketDebuggerUrl);
        if (pg) { wsUrl = pg.webSocketDebuggerUrl; break; }
        const created = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?about:blank`, { method: 'PUT' })).json();
        if (created?.webSocketDebuggerUrl) { wsUrl = created.webSocketDebuggerUrl; break; }
      } catch {}
      await sleep(250);
    }
    assert.ok(wsUrl, 'Failed to connect Chromium CDP');
    cdp = new CDP(wsUrl);
    await cdp.connect();

    // 1. Sign in to Server A with "Remember this server" UNCHECKED (tests Remember preference propagation!)
    console.log('[UX-02 1/8] Signing in to Server A (Remember server unchecked) via genuine Enter key...');
    await cdp.setViewport(1440, 900);
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${CONSOLE_PORT}/` });
    await cdp.waitForText('Sign in to CLIProxyAPI');
    await cdp.clickText('Advanced connection settings');
    await cdp.setInputById('cpa-adv-proxy-url', `http://127.0.0.1:${SERVER_A_PORT}`);
    await cdp.setInputById('cpa-adv-analytics-url', `http://127.0.0.1:${SERVER_A_PORT}`);
    await cdp.setInputById('cpa-mgmt-key', 'key-a');
    // Uncheck "Remember this server"
    await cdp.clickText('Remember this server');
    await cdp.eval(`document.getElementById('cpa-mgmt-key').focus()`);
    await cdp.pressKey('Enter', 'Enter', 13);

    await cdp.waitForText('REQUESTS & TOKENS');
    assert.equal(await cdp.eval(`localStorage.getItem('cpa_console_conn')`), null, 'Unchecked Remember server must not persist to localStorage');

    // 2. Verify P1 Quota Ranking (6th subscription at 94% MUST appear first!) + Needs attention + Recent activity
    console.log('[UX-02 2/8] Verifying Operations view, Needs attention & full-fleet quota ranking (94% 6th seat at top)...');
    await cdp.waitForText('Needs attention');
    await cdp.waitForText('Constrained 6th Seat');
    await cdp.waitForText('94%');
    await cdp.waitForText('Recent Activity');
    const firstQuotaLabel = await cdp.eval(`document.querySelector('.cpa-quota-row-btn')?.innerText || ''`);
    assert.ok(firstQuotaLabel.includes('Constrained 6th Seat'), `P1 REGRESSION: 94% 6th seat must rank #1 in Quota rail, got: ${firstQuotaLabel}`);
    await cdp.screenshot('01-overview-operations-dark-1440.png');

    // Verify P1: empty daily_series with total_requests > 0 must NOT show "No Traffic Yet"!
    srvA.state.emptyDailySeries = true;
    await cdp.clickText('Refresh');
    await cdp.waitForText('Daily breakdown unavailable for 125 recorded requests');
    const bodyNoDaily = await cdp.eval('document.body.innerText');
    assert.ok(!bodyNoDaily.includes('No Traffic Yet'), 'P1 REGRESSION: Must not show "No Traffic Yet" when 125 requests exist');
    srvA.state.emptyDailySeries = false;
    await cdp.clickText('Refresh');
    await cdp.waitForNoText('Daily breakdown unavailable');

    // Mobile Operations viewport check (390x844, zero horizontal overflow)
    await cdp.setViewport(390, 844);
    assert.equal(await cdp.eval(`document.documentElement.scrollWidth > window.innerWidth`), false, 'Mobile Operations horizontal overflow');
    await cdp.screenshot('02-overview-operations-mobile-390.png');
    await cdp.setViewport(1440, 900);

    // 3. Costs view + Subscription x Harness Matrix (Allocated / Tokens / API-Equiv + Currency Isolation + Cell Drawer)
    console.log('[UX-02 3/8] Verifying Costs view, Subscription x Harness Matrix, metric toggles & interactive cell drawer...');
    await cdp.eval(`document.querySelector('input[type="radio"][value="finops"]').click()`);
    await cdp.waitForText('PERIOD EXPENDITURE');
    await cdp.waitForText('Subscription × Harness Cost & Usage Matrix');
    await cdp.waitForText('Total (USD)');
    await cdp.waitForText('Total (EUR)');
    await cdp.waitForText('Total (AOA)');
    await cdp.waitForText('Kz 95,000.00');
    await cdp.screenshot('03-overview-costs-matrix-dark-1440.png');

    // Light theme screenshot of Costs + Matrix
    await cdp.clickText('Light');
    await sleep(220);
    await cdp.screenshot('04-overview-costs-matrix-light-1440.png');
    await cdp.clickText('Dark');
    await sleep(180);

    // Switch Matrix metric: Tokens -> API-Equiv -> Allocated Cost
    await cdp.clickText('Tokens', '.cpa-panel label');
    await cdp.waitForText('Total Tokens');
    await cdp.clickText('API-Equiv', '.cpa-panel label');
    await cdp.waitForText('$420.00');
    await cdp.clickText('Allocated Cost', '.cpa-panel label');
    await cdp.waitForText('$120.00');

    // Click cell (Claude Max 1 x claude-code) -> open Cell Detail Drawer & verify models + Escape close
    await cdp.eval(`document.querySelector('button[aria-label*="Claude Max 1 by claude-code"]').click()`);
    await cdp.waitForText('Claude Max 1 × claude-code');
    await cdp.waitForText('Models Executed in This Slice');
    await cdp.waitForText('claude-sonnet-4-6');
    await cdp.screenshot('05-matrix-cell-drawer-1440.png');
    await cdp.pressKey('Escape', 'Escape', 27);
    await cdp.waitForNoText('Models Executed in This Slice');

    // Mobile Costs viewport check (390x844, zero horizontal overflow)
    await cdp.setViewport(390, 844);
    assert.equal(await cdp.eval(`document.documentElement.scrollWidth > window.innerWidth`), false, 'Mobile Costs horizontal overflow');
    await cdp.screenshot('06-overview-costs-mobile-390.png');
    await cdp.setViewport(1440, 900);

    // 4. P0 Subscription Detail Filter Safety + AOA Currency-Aware Billing Dialog
    console.log('[UX-02 4/8] Verifying P0 Subscription Detail filter guard & AOA currency-aware billing dialog...');
    await cdp.clickText('Luanda Team Seat', 'button');
    await cdp.waitForText('Billing Period Ledger');
    await cdp.clickText('Append Charge / Adjustment');
    await cdp.waitForText('Confirmed Amount (AOA)');
    await cdp.clickText('Cancel');

    // Change global Provider filter to codex (excludes Luanda Team Seat!) -> MUST NOT silently switch to Codex EU Pro!
    await cdp.clickText('All Providers');
    await cdp.clickText('codex', '[role="option"]');
    await cdp.waitForText('is excluded by the active dashboard filters');
    const bodyFiltered = await cdp.eval('document.body.innerText');
    assert.ok(!bodyFiltered.includes('Append Charge / Adjustment'), 'P0 REGRESSION: Billing actions must lock when selected subscription is hidden by filters');
    await cdp.screenshot('07-subscription-filter-guard-1440.png');
    await cdp.clickText('Reset Filters to View Subscription');
    await cdp.waitForText('Billing Period Ledger');

    // 5. P0 Harness & Project currency isolation across Harnesses & Financial Analytics
    console.log('[UX-02 5/8] Verifying Harness & Financial Analytics currency isolation...');
    await cdp.clickText('Harnesses & Projects');
    await cdp.waitForText('€180.00');
    await cdp.waitForText('$170.00');
    await cdp.clickText('Financial Analytics');
    await cdp.waitForText('Consolidated Daily Spend Chart Disabled for Mixed Currencies');

    // 6. P1 Request Explorer server-side pagination (125 requests across 3 pages)
    console.log('[UX-02 6/8] Verifying P1 Request Explorer pagination (125 requests -> page 1 -> page 2)...');
    await cdp.clickText('Request Explorer');
    await cdp.waitForText('Showing 1–50 of 125 (Page 1 of 3)');
    await cdp.waitForText('req-ux02-001');
    await cdp.screenshot('08-request-explorer-pagination-1440.png');
    await cdp.clickText('Next');
    await cdp.waitForText('Showing 51–100 of 125 (Page 2 of 3)');
    await cdp.waitForText('req-ux02-051');

    // 7. Pausable Live Activity stream
    console.log('[UX-02 7/8] Verifying pausable Live Activity stream...');
    await cdp.clickText('Live Activity');
    await cdp.waitForText('Streaming');
    await cdp.clickText('Pause Stream');
    await cdp.waitForText('Paused');
    await cdp.clickText('Resume Stream');
    await cdp.waitForText('Streaming');

    // 8. P0 Server Switching Isolation + Remember-server preference respected in Settings
    console.log('[UX-02 8/8] Verifying P0 server-switch isolation (Server A -> Server B) & Remember-server preference...');
    await cdp.clickText('Settings & Backup');
    await cdp.waitForText('Settings, Backup & Rollback');
    await cdp.setInputById('cpa-settings-proxy-url', `http://127.0.0.1:${SERVER_B_PORT}`);
    await cdp.setInputById('cpa-settings-mgmt-key', 'key-b');
    await cdp.setInputById('cpa-settings-analytics-url', `http://127.0.0.1:${SERVER_B_PORT}`);
    await cdp.clickText('Save & Test Connection');
    await cdp.waitForText('active mode is now Full access');
    // Remember-server was unchecked at sign-in -> Settings MUST preserve that preference (no localStorage write)!
    assert.equal(await cdp.eval(`localStorage.getItem('cpa_console_conn')`), null, 'Settings must respect unchecked Remember-server preference');

    // Server A subscriptions must be completely cleared; Server B seat must load cleanly!
    await cdp.clickText('Subscriptions');
    await cdp.waitForText('Server B Exclusive Seat');
    const subBody = await cdp.eval('document.body.innerText');
    assert.ok(!subBody.includes('Claude Max 1'), 'P0 REGRESSION: Stale Server A subscription persisted after switching to Server B');

    assert.equal(cdp.pageErrors.length, 0, `Uncaught JS errors: ${cdp.pageErrors.join('; ')}`);
    console.log('ALL 8 UX-02 DASHBOARD, MATRIX, CURRENCY ISOLATION & SERVER ISOLATION CHECKS PASSED WITH 0 PAGE ERRORS!');
  } finally {
    cdp?.close();
    try { chromeProc?.kill('SIGKILL'); } catch {}
    staticSrv.close();
    srvA.srv.close();
    srvB.srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('UX-02 BROWSER VERIFICATION FAILED:', err);
  process.exit(1);
});
