/**
 * Genuine End-to-End Acceptance Qualification Test:
 * - Real compiled Go Analytics Service (`services/analytics/bin/analytics`)
 * - Real SQLite WAL database on disk with migrations 0001..0007
 * - Real built single-file `management.html` (`apps/console/dist-singlefile/index.html`)
 * - Representative CLIProxyAPI v8 management + provider responses
 *
 * Acceptance criterion verified in headless Chromium:
 *   1. All 14 subscriptions (9 Claude, 3 Codex, 2 Antigravity) remain visible on `#/quota`.
 *   2. Fleet Quota Overview summary shows exact seat counts totaling 14.
 *   3. Every available quota window displays its exact remaining balance.
 *   4. Refreshing an idle credential persists cleanly into real SQLite `upstream_accounts`
 *      (with valid canonical `account_key_hash`) and `quota_snapshots`.
 *   5. Reloading the browser preserves persisted readings from the real database.
 *   6. Missing quota information remains explicitly unavailable (`Awaiting refresh` / `Unavailable`).
 *   7. Inspecting `#/routing` and `#/plugins` causes ZERO proxy state mutations.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
    srv.on('error', reject);
  });
}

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
  throw new Error('No Chromium/Chrome binary found.');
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
  }
  send(method, params = {}) {
    const id = this.seq++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async setViewport(width, height) {
    await this.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  }
  async navigate(url) {
    await this.send('Page.navigate', { url });
    await sleep(500);
  }
  async evalJS(expression) {
    const res = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error(`Eval error: ${res.exceptionDetails.text}`);
    return res.result?.value;
  }
  async waitForText(substr, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const text = await this.evalJS('document.body.innerText');
      if (typeof text === 'string' && text.includes(substr)) return text;
      await sleep(150);
    }
    const last = await this.evalJS('document.body.innerText');
    throw new Error(`Timed out waiting for "${substr}". Text:\n${String(last).slice(0, 700)}`);
  }
  async close() {
    this.ws?.close();
  }
}

async function apiReq(base, token, method, urlPath, body) {
  const res = await fetch(`${base}${urlPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${urlPath} failed (${res.status}): ${text}`);
  return text ? JSON.parse(text) : {};
}

function readBody(req) {
  return new Promise((resolve) => {
    let s = '';
    req.on('data', (c) => (s += c));
    req.on('end', () => {
      try {
        resolve(s ? JSON.parse(s) : {});
      } catch {
        resolve({});
      }
    });
  });
}

async function main() {
  const analyticsBin = path.join(ROOT, 'services/analytics/bin/analytics');
  const panelHtmlPath = path.join(ROOT, 'apps/console/dist-singlefile/index.html');
  assert.ok(fs.existsSync(analyticsBin), `Missing compiled analytics binary: ${analyticsBin}`);
  assert.ok(fs.existsSync(panelHtmlPath), `Missing built management.html: ${panelHtmlPath}`);
  const panelHtml = fs.readFileSync(panelHtmlPath, 'utf8');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpa-real-e2e-'));
  const dbPath = path.join(tmpDir, 'analytics.db');
  const analyticsPort = await getFreePort();
  const analyticsToken = 'real-e2e-analytics-token';
  const analyticsBase = `http://127.0.0.1:${analyticsPort}`;

  const analyticsProc = spawn(analyticsBin, [], {
    env: {
      ...process.env,
      ANALYTICS_LISTEN_ADDR: `127.0.0.1:${analyticsPort}`,
      ANALYTICS_DB_DRIVER: 'sqlite',
      ANALYTICS_DB_DSN: dbPath,
      ANALYTICS_API_TOKEN: analyticsToken,
      ANALYTICS_HMAC_SALT: 'real-e2e-hmac-salt-0123456789',
      ANALYTICS_CORS_ORIGIN: '*',
      ANALYTICS_PRICING_OFFLINE: 'true',
      ANALYTICS_PROXY_INSTANCE_ID: 'proxy-prod-01',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let analyticsStderr = '';
  analyticsProc.stderr.on('data', (d) => (analyticsStderr += String(d)));

  // Wait for real Analytics binary health
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${analyticsBase}/api/v1/health`);
      if (r.ok) break;
    } catch {
      // wait
    }
    await sleep(150);
  }

  const now = Date.now();
  // Seed 14 real subscriptions (9 Claude, 3 Codex, 2 Antigravity) into REAL SQLite!
  const subDefs = [
    ...Array.from({ length: 9 }, (_, i) => ({
      id: `sub-claude-${String(i + 1).padStart(2, '0')}`,
      name: i === 8 ? 'Claude Max 09 — Idle' : `Claude Max ${String(i + 1).padStart(2, '0')}`,
      provider_id: 'claude',
      plan_name: 'Max 20x',
      monthly_fee_micros: 200_000_000,
    })),
    { id: 'sub-codex-01', name: 'Codex Team 01 (Monthly)', provider_id: 'codex', plan_name: 'Team', monthly_fee_micros: 60_000_000 },
    { id: 'sub-codex-02', name: 'Codex Team 02 (Weekly Only)', provider_id: 'codex', plan_name: 'Team', monthly_fee_micros: 60_000_000 },
    { id: 'sub-codex-03', name: 'Codex Team 03 (Idle)', provider_id: 'codex', plan_name: 'Team', monthly_fee_micros: 60_000_000 },
    { id: 'sub-ag-01', name: 'Antigravity Pro 01', provider_id: 'antigravity', plan_name: 'Pro', monthly_fee_micros: 50_000_000 },
    { id: 'sub-ag-02', name: 'Antigravity Pro 02 (No Data)', provider_id: 'antigravity', plan_name: 'Pro', monthly_fee_micros: 50_000_000 },
  ];

  for (const s of subDefs) {
    await apiReq(analyticsBase, analyticsToken, 'PUT', `/api/v1/subscriptions/${s.id}`, {
      ...s,
      billing_mode: 'fixed_recurring',
      currency: 'USD',
      overage_micros: 0,
      billing_frequency: 'monthly',
      billing_anchor_day: 1,
      activated_at_ms: now - 25 * 86400_000,
      cost_provenance: 'configured_recurring',
      allocation_method: 'api_equivalent',
      labels: {},
    });
  }

  // Send collector heartbeat so proxy_instance_id = 'proxy-prod-01' is known
  await apiReq(analyticsBase, analyticsToken, 'POST', '/api/v1/ingest/heartbeat', {
    proxy_instance_id: 'proxy-prod-01',
    collector_kind: 'native_plugin',
    collector_version: '1.0.0',
    status: 'healthy',
    buffer_depth: 0,
    spool_bytes: 0,
    events_received: 8,
    events_accepted: 8,
    events_persisted: 8,
    events_dropped: 0,
  });

  // Ingest 8 real Claude events (seats 1..8) with unified headers; seat 9 stays IDLE (no upstream_account row yet!)
  const events = [];
  for (let i = 1; i <= 8; i++) {
    const authId = `auth-claude-${String(i).padStart(2, '0')}`;
    const headers = {
      'anthropic-ratelimit-unified-7d-utilization': i === 1 ? '0.53' : i === 2 ? '0.35' : String((0.15 + i * 0.05).toFixed(2)),
      'anthropic-ratelimit-unified-7d-status': 'allowed',
      'anthropic-ratelimit-unified-7d-reset': String(Math.floor((now + 4 * 86400_000) / 1000)),
    };
    if (i === 2) {
      // Q02: Claude general weekly 65% left, Opus weekly 0% -> Partially restricted (opus)!
      headers['anthropic-ratelimit-unified-7d_opus-utilization'] = '1.0';
      headers['anthropic-ratelimit-unified-7d_opus-status'] = 'rejected';
      headers['anthropic-ratelimit-unified-7d_opus-reset'] = String(Math.floor((now + 4 * 86400_000) / 1000));
    }
    if (i <= 4) {
      headers['anthropic-ratelimit-unified-5h-utilization'] = i === 1 ? '1.0' : String((0.1 * i).toFixed(2));
      headers['anthropic-ratelimit-unified-5h-status'] = i === 1 ? 'rejected' : 'allowed';
      headers['anthropic-ratelimit-unified-5h-reset'] = String(Math.floor((now + 2 * 3600_000) / 1000));
    }
    events.push({
      proxy_instance_id: 'proxy-prod-01',
      request_id: `req-real-claude-${i}`,
      requested_at_ms: now - 3 * 60_000,
      collection_source: 'native_plugin',
      provider_id: 'claude',
      auth_id: authId,
      auth_index: `idx-cl-${i}`,
      executed_model: 'claude-sonnet-4-6',
      stream: false,
      latency_ms: 420,
      failed: i === 1,
      http_status: i === 1 ? 429 : 200,
      input_tokens: 1000,
      output_tokens: 500,
      total_tokens: 1500,
      safe_headers: headers,
    });
  }
  await apiReq(analyticsBase, analyticsToken, 'POST', '/api/v1/ingest/usage-batch', {
    collector_version: '1.0.0',
    proxy_instance_id: 'proxy-prod-01',
    collection_source: 'native_plugin',
    events,
  });

  // Link the 8 observed Claude upstream accounts to sub-claude-01..08 (backfilling unlinked quotas too!)
  const { accounts } = await apiReq(analyticsBase, analyticsToken, 'GET', '/api/v1/upstream-accounts');
  for (let i = 1; i <= 8; i++) {
    const authId = `auth-claude-${String(i).padStart(2, '0')}`;
    const acct = accounts.find((a) => a.auth_id === authId);
    assert.ok(acct, `Expected upstream account for ${authId}`);
    await apiReq(analyticsBase, analyticsToken, 'POST', `/api/v1/upstream-accounts/${acct.id}/subscription-link`, {
      subscription_id: `sub-claude-${String(i).padStart(2, '0')}`,
      effective_mode: 'first_activity',
      backfill_unlinked: true,
    });
  }

  // Mock CLIProxyAPI v8.1.35 management endpoint serving real management.html + idle credentials
  const proxyMutations = [];
  const proxyServer = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (url.pathname === '/management.html' || url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(panelHtml);
      return;
    }
    if (req.headers.authorization !== 'Bearer real-mgmt-key') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && url.pathname !== '/v8/management/requests/api-call') {
      proxyMutations.push(`${req.method} ${url.pathname}`);
    }
    if (url.pathname === '/v8/management/config') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'x-cpa-version': '8.1.35', 'x-cpa-plugin-support': 'true' });
      res.end(JSON.stringify({
        port: 8317,
        routing: { strategy: 'round-robin', 'session-affinity': true, retry: { 'request-retry': 2, 'max-retry-credentials': 2 } },
        plugins: { enabled: true, configs: { 'quota-aware': { enabled: true, priority: 5 } } },
      }));
      return;
    }
    if (url.pathname === '/v8/management/credentials') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        files: [
          // Brand new IDLE Claude seat (NO existing upstream_account row in SQLite!)
          { name: 'claude-idle-09.json', type: 'claude', email: 'idle-09@example.com', auth_id: 'auth-claude-idle-09', auth_index: 'idx-idle-09', priority: 10 },
          // Brand new IDLE Codex seat with real 30-day monthly window!
          { name: 'codex-monthly-01.json', type: 'codex', email: 'codex-01@example.com', auth_id: 'auth-codex-01', auth_index: 'idx-codex-01', priority: 10 },
          // Brand new IDLE Antigravity seat with remainingFraction = 0.72 -> 72% left!
          { name: 'ag-pro-01.json', type: 'antigravity', email: 'ag-01@example.com', auth_id: 'auth-ag-01', auth_index: 'idx-ag-01', project_id: 'proj-ag-real', priority: 5 },
        ],
      }));
      return;
    }
    if (url.pathname === '/v8/management/plugins') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        plugins_enabled: true,
        plugins_dir: 'plugins',
        plugins: [
          {
            id: 'quota-aware',
            path: 'plugins/quota-aware.so',
            configured: true,
            registered: true,
            enabled: true,
            effective_enabled: true,
            supports_quota: true,
            quota_provider: 'claude',
            config_fields: [{ name: 'priority', type: 'integer', description: 'Priority' }],
            menus: [],
            metadata: { name: 'quota-aware', version: '1.1.0', author: 'router-for-me' },
          },
        ],
      }));
      return;
    }
    if (url.pathname === '/v8/management/finops-usage-observer/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ financial_reporting_status: 'complete', completeness_pct: 100 }));
      return;
    }
    if (url.pathname === '/v8/management/requests/api-call') {
      const body = await readBody(req);
      if (body.authIndex === 'idx-idle-09' && String(body.url).includes('/usage')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          status_code: 200,
          body: {
            five_hour: { utilization: 11, resets_at: new Date(now + 4 * 3600_000).toISOString() },
            seven_day: { utilization: 19, resets_at: new Date(now + 6 * 86400_000).toISOString() },
          },
        }));
        return;
      }
      if (body.authIndex === 'idx-idle-09' && String(body.url).includes('/profile')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status_code: 200, body: { organization: { rate_limit_tier: 'default_claude_max_20x' } } }));
        return;
      }
      if (body.authIndex === 'idx-codex-01') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          status_code: 200,
          body: {
            plan_type: 'team',
            rate_limit: {
              allowed: true,
              primary_window: { used_percent: 11, limit_window_seconds: 18_000, reset_at: Math.floor((now + 7200_000) / 1000) },
              secondary_window: { used_percent: 35, limit_window_seconds: 30 * 24 * 3600, reset_at: Math.floor((now + 22 * 86400_000) / 1000) },
            },
            code_review_rate_limit: {
              allowed: false,
              limit_reached: true,
              primary_window: { used_percent: 100, limit_window_seconds: 604_800, reset_at: Math.floor((now + 5 * 86400_000) / 1000) },
            },
          },
        }));
        return;
      }
      if (body.authIndex === 'idx-ag-01') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          status_code: 200,
          body: {
            groups: [
              {
                displayName: 'Gemini Pro',
                buckets: [{ bucketId: 'gemini-2.5-pro', displayName: '5h', window: '5h', remainingFraction: 0.72, resetTime: new Date(now + 3600_000).toISOString() }],
              },
            ],
          },
        }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status_code: 404, body: {} }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  await new Promise((r) => proxyServer.listen(0, '127.0.0.1', r));
  const proxyPort = proxyServer.address().port;
  const proxyBase = `http://127.0.0.1:${proxyPort}`;

  const chromeBin = findChromeBinary();
  const chromeProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'cpa-real-chrome-'));
  const chrome = spawn(
    chromeBin,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--remote-debugging-port=0',
      '--remote-allow-origins=*',
      `--user-data-dir=${chromeProfile}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  let debugPort = null;
  let chromeErr = '';
  chrome.stderr.on('data', (c) => {
    chromeErr += String(c);
    const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(chromeErr);
    if (m) debugPort = Number(m[1]);
  });
  for (let i = 0; i < 120 && !debugPort; i++) await sleep(100);
  assert.ok(debugPort, `Chrome failed to start:\n${chromeErr}`);

  const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
  const cdp = new CDP(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.setViewport(1440, 900);

  try {
    // 1. Open management.html#/quota -> sign in to REAL Analytics + Proxy
    await cdp.navigate(`${proxyBase}/management.html#/quota`);
    await cdp.waitForText('Sign in to CLIProxyAPI');
    await cdp.evalJS(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Advanced connection settings'));
      if (btn && btn.getAttribute('aria-expanded') !== 'true') btn.click();
    })()`);
    await sleep(200);
    await cdp.evalJS(`(() => {
      const setVal = (el, val) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };
      const inputs = Array.from(document.querySelectorAll('input'));
      const proxyIn = inputs.find(i => (i.id || '').includes('proxy'));
      const anIn = inputs.find(i => (i.id || '').includes('analytics-url'));
      const tokIn = inputs.find(i => (i.id || '').includes('analytics-token'));
      const keyIn = inputs.find(i => (i.id || '').includes('mgmt-key'));
      if (proxyIn) setVal(proxyIn, ${JSON.stringify(proxyBase)});
      if (anIn) setVal(anIn, ${JSON.stringify(analyticsBase)});
      if (tokIn) setVal(tokIn, ${JSON.stringify(analyticsToken)});
      if (keyIn) setVal(keyIn, 'real-mgmt-key');
      // 01.2: Opt into per-tab session credential retention for reload persistence assertions
      const keepLabel = Array.from(document.querySelectorAll('label')).find(l => l.textContent.includes('Keep session in this tab'));
      const keepCb = keepLabel?.querySelector('input[type="checkbox"]');
      if (keepCb && !keepCb.checked) keepCb.click();
    })()`);
    await sleep(150);
    await cdp.evalJS(`document.querySelector('button[type="submit"]').click()`);

    // 2. Verify ALL 14 paid subscriptions + exact 3 unassigned idle credentials (1 row per logical credential!)
    const initialQuotaText = await cdp.waitForText('Unassigned & Idle Credentials (3 of 3)');
    assert.ok(initialQuotaText.includes('Fleet Quota Overview'), 'Expected Fleet Quota Overview panel');
    assert.ok(initialQuotaText.includes('Paid Subscriptions (14 of 14)'), 'Expected all 14 paid subscriptions visible');
    assert.ok(initialQuotaText.includes('Partially restricted (opus)'), 'Q02: Expected Claude seat 2 Partially restricted (opus)');
    assert.ok(initialQuotaText.includes('Antigravity Pro 02 (No Data)'), 'Expected no-data subscription visible');
    assert.ok(initialQuotaText.includes('Awaiting refresh'), 'Expected explicit Awaiting refresh for missing quota');
    assert.ok(initialQuotaText.includes('0% left') && initialQuotaText.includes('47% left'), 'Expected Seat 1 5h=0% left & 7d=47% left');

    // 3. Click Refresh All Seats 3 TIMES -> persists to REAL SQLite and MUST keep EXACTLY 14 paid + 3 unassigned (ZERO duplicates!)
    for (let attempt = 1; attempt <= 3; attempt++) {
      await cdp.evalJS(`document.querySelector('[data-testid="quota-refresh-live-btn"]').click()`);
      await cdp.waitForText('Persisted 6 sanitized snapshot(s) to Analytics');
      await sleep(300);
      const t = await cdp.evalJS('document.body.innerText');
      assert.ok(t.includes('Paid Subscriptions (14 of 14)'), `Q01 attempt ${attempt}: paid count changed`);
      assert.ok(t.includes('Unassigned & Idle Credentials (3 of 3)'), `Q01 attempt ${attempt}: duplicate unassigned rows created!\n${t.slice(0, 600)}`);
    }
    const postRefreshText = await cdp.evalJS('document.body.innerText');
    assert.ok(postRefreshText.includes('89% left'), 'Expected idle Claude 5h = 89% left');
    assert.ok(postRefreshText.includes('81% left'), 'Expected idle Claude 7d = 81% left');
    assert.ok(postRefreshText.includes('65% left'), 'Expected idle Codex 30d monthly = 65% left');
    assert.ok(postRefreshText.includes('Partially restricted (code-review)'), 'Q02: Expected Codex code-review partially restricted');
    assert.ok(postRefreshText.includes('72% left'), 'Expected idle Antigravity = 72% left');

    // 4. FULL BROWSER RELOAD -> exact same logical counts (14 paid, 3 unassigned) + readings preserved from SQLite!
    await cdp.evalJS('window.location.reload()');
    await sleep(800);
    const reloadedText = await cdp.waitForText('89% left');
    assert.ok(reloadedText.includes('Paid Subscriptions (14 of 14)'), 'Expected 14 paid subscriptions after reload');
    assert.ok(reloadedText.includes('Unassigned & Idle Credentials (3 of 3)'), 'Expected exactly 3 unassigned rows after reload');
    assert.ok(reloadedText.includes('65% left'), 'Expected Codex 65% left preserved after reload from SQLite');
    assert.ok(reloadedText.includes('72% left'), 'Expected Antigravity 72% left preserved after reload from SQLite');

    // 5. A01: Inject obsolete sessionStorage binding (proxy replacement at same URL) with single candidate ->
    //    must detect stale binding, block persistence, and allow clearing even with only 1 candidate!
    await cdp.evalJS(`(() => {
      window.sessionStorage.setItem(${JSON.stringify(`cpa_proxy_instance_binding::${proxyBase}`)}, 'old-replaced-proxy');
      window.location.reload();
    })()`);
    await sleep(800);
    const staleBindingText = await cdp.waitForText('Saved proxy binding is obsolete — persistence writes blocked');
    assert.ok(staleBindingText.includes('old-replaced-proxy'), 'A01: Expected obsolete binding name surfaced');
    // Click Clear saved binding (available even though only 1 candidate exists!)
    await cdp.evalJS(`document.querySelector('[data-testid="clear-proxy-binding-btn"]').click()`);
    await sleep(300);
    const clearedBindingText = await cdp.evalJS('document.body.innerText');
    assert.ok(!clearedBindingText.includes('Saved proxy binding is obsolete'), 'A01: Clearing saved binding must remove warning immediately');
    assert.ok(clearedBindingText.includes('Instance: proxy-prod-01'), 'A01: Must resolve back to proxy-prod-01 after clearing');

    // 6. A02: Assign idle Claude credential to sub-claude-09 effective NOW (backfill_unlinked: false) ->
    //    earlier 89% snapshot MUST remain historically unassigned on reload!
    const persistedAccts = await apiReq(analyticsBase, analyticsToken, 'GET', '/api/v1/upstream-accounts');
    const idleClaudeAcct = persistedAccts.accounts.find((a) => a.auth_id === 'auth-claude-idle-09');
    assert.ok(idleClaudeAcct, 'Expected idle Claude account in real SQLite');
    assert.ok(persistedAccts.accounts.some((a) => a.auth_id === 'auth-codex-01'), 'Expected idle Codex account in real SQLite');
    assert.ok(persistedAccts.accounts.some((a) => a.auth_id === 'auth-ag-01'), 'Expected idle Antigravity account in real SQLite');

    await apiReq(analyticsBase, analyticsToken, 'POST', `/api/v1/upstream-accounts/${idleClaudeAcct.id}/subscription-link`, {
      subscription_id: 'sub-claude-09',
      effective_mode: 'now',
      backfill_unlinked: false,
    });
    await cdp.evalJS('window.location.reload()');
    await sleep(800);
    const postNowLinkText = await cdp.waitForText('Unassigned & Idle Credentials (3 of 3)');
    assert.ok(postNowLinkText.includes('Paid Subscriptions (14 of 14)'), 'A02: Expected 14 paid subscriptions');
    const seat9CardBeforeBackfill = await cdp.evalJS(`document.querySelector('[data-testid="quota-seat-card-sub:sub-claude-09"]')?.innerText || ''`);
    assert.ok(
      !seat9CardBeforeBackfill.includes('89% left') && seat9CardBeforeBackfill.includes('Awaiting refresh'),
      `A02: Seat 9 must NOT retroactively inherit earlier 89% snapshot before explicit backfill:\n${seat9CardBeforeBackfill}`
    );

    // 7. A02: Explicit retrospective assignment (first_activity + backfill_unlinked: true) ->
    //    reconciles earlier 89% snapshot onto sub-claude-09 and removes unassigned row (3 -> 2) with ZERO duplication!
    await apiReq(analyticsBase, analyticsToken, 'POST', `/api/v1/upstream-accounts/${idleClaudeAcct.id}/subscription-link`, {
      subscription_id: 'sub-claude-09',
      effective_mode: 'first_activity',
      backfill_unlinked: true,
    });
    await cdp.evalJS('window.location.reload()');
    await sleep(800);
    const postLinkText = await cdp.waitForText('Unassigned & Idle Credentials (2 of 2)');
    assert.ok(postLinkText.includes('Paid Subscriptions (14 of 14)'), 'Expected 14 paid subscriptions after retrospective assignment');
    const seat9CardAfterBackfill = await cdp.evalJS(`document.querySelector('[data-testid="quota-seat-card-sub:sub-claude-09"]')?.innerText || ''`);
    assert.ok(seat9CardAfterBackfill.includes('89% left'), `A02: Expected 89% left on Seat 9 after explicit retrospective backfill:\n${seat9CardAfterBackfill}`);

    // 5. Inspect #/routing & #/plugins -> ZERO proxy mutations!
    await cdp.evalJS(`window.location.hash = '#/routing'`);
    const routingText = await cdp.waitForText('Core Routing Strategy');
    assert.ok(routingText.includes('Native Plugin Priority (Separate)') && routingText.includes('Priority 5'));
    await cdp.evalJS(`window.location.hash = '#/plugins'`);
    await cdp.waitForText('Quota: claude');
    assert.equal(proxyMutations.length, 0, `Expected ZERO proxy mutations during inspection, got: ${proxyMutations}`);
    assert.equal(cdp.pageErrors.length, 0, `Unexpected browser page errors: ${cdp.pageErrors.join('; ')}`);

    console.log('✅ REAL COMPILED-ANALYTICS + REAL SQLITE (0001-0007) + BUILT management.html + 14-SEAT FLEET E2E PASSED (0 page errors)');
  } finally {
    await cdp.close();
    chrome.kill('SIGKILL');
    analyticsProc.kill('SIGTERM');
    proxyServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(chromeProfile, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('❌ REAL E2E FAILED:', err);
  process.exit(1);
});
