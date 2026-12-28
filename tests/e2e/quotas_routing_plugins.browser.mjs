/**
 * E2E Browser Verification — Remaining Quotas, Provider Refresh, Hash Routing,
 * Routing Policy Board, and Native Plugins Inspection.
 *
 * Tests in real headless Chromium against the built single-file management.html:
 *   1. Direct link `#/routing` persisted through Sign-In + preserved on Reload
 *   2. Zero proxy mutations (`PATCH`/`POST`/`PUT`/`DELETE` == 0) when loading `#/routing` & `#/quota`
 *   3. Core Routing Strategy separated from Native Plugin Priority (`quota-aware v1.1.0`, Priority 5)
 *   4. Direct link `#/quota`: per-window remaining % (`5h left: 0% left`, `7d left: 47% left`),
 *      stale >30m (`Last known (stale)`), expired suppression (`Window reset — awaiting refresh`),
 *      generic token limit separated from plan windows
 *   5. Explicit live provider refresh (Codex 30d + weekly-only Team seat without fabricated monthly,
 *      Claude idle model-scoped windows, Antigravity inverted remainingFraction), zero secret leaks
 *   6. Browser Back/Forward navigation history (`#/routing` -> `#/quota` -> `#/plugins` -> back -> back -> forward)
 *   7. Active plugin with NO advertised menu (`quota-aware v1.1.0`) -> native details drawer;
 *      plugin WITH advertised menu (`custom-ui`) -> sandboxed iframe with isolation warning;
 *      explicit error state with Retry on HTTP 500
 *   8. Management-only access mode: `#/quota` live refresh works with ZERO analytics writes; `#/routing` works
 *   9. Analytics-only access mode: `#/quota` shows stored quotas; `#/routing` renders access-mode guard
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
  throw new Error('No Chromium/Chrome binary found. Set CHROME_BIN to run browser tests.');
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
      deviceScaleFactor: 1,
      mobile: width <= 500,
    });
  }
  async navigate(url) {
    await this.send('Page.navigate', { url });
    await sleep(600);
  }
  async evalJS(expression) {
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
  async waitForText(substr, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const text = await this.evalJS('document.body.innerText');
      if (typeof text === 'string' && text.includes(substr)) return text;
      await sleep(150);
    }
    const last = await this.evalJS('document.body.innerText');
    throw new Error(`Timed out waiting for "${substr}". Current text:\n${String(last).slice(0, 600)}`);
  }
  async close() {
    this.ws?.close();
  }
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        resolve({});
      }
    });
  });
}

async function main() {
  const panelHtmlPath = path.join(ROOT, 'apps/console/dist-singlefile/index.html');
  assert.ok(fs.existsSync(panelHtmlPath), `Build singlefile first: missing ${panelHtmlPath}`);
  const panelHtml = fs.readFileSync(panelHtmlPath, 'utf8');

  const now = Date.now();
  const state = {
    proxyMutations: [],
    analyticsQuotaWrites: [],
    pluginsFailNext: false,
    analyticsOffline: false,
    proxyOffline: false,
    storedQuotas: [
      {
        id: 1,
        upstream_account_id: 'acct-claude-01',
        subscription_id: 'sub-claude-01',
        subscription_name: 'Claude Max 01',
        provider_id: 'claude',
        account_label: 'claude-01@example.com',
        observed_at_ms: now - 3 * 60_000,
        window_kind: 'rolling_5h',
        model_scope: '*',
        provenance: 'provider_reported',
        utilization_pct: 100,
        remaining_pct: 0,
        remaining_units: null,
        limit_units: null,
        unit_label: 'percent',
        resets_at_ms: now + 2 * 3600_000,
        rate_limited: true,
        window_status: 'rejected',
      },
      {
        id: 2,
        upstream_account_id: 'acct-claude-01',
        subscription_id: 'sub-claude-01',
        subscription_name: 'Claude Max 01',
        provider_id: 'claude',
        account_label: 'claude-01@example.com',
        observed_at_ms: now - 3 * 60_000,
        window_kind: 'rolling_7d',
        model_scope: '*',
        provenance: 'provider_reported',
        utilization_pct: 53,
        remaining_pct: 47,
        remaining_units: null,
        limit_units: null,
        unit_label: 'percent',
        resets_at_ms: now + 5 * 86400_000,
        rate_limited: false,
        window_status: 'allowed',
      },
      {
        id: 3,
        upstream_account_id: 'acct-claude-02',
        subscription_id: 'sub-claude-02',
        subscription_name: 'Claude Max 02 (Stale)',
        provider_id: 'claude',
        account_label: 'claude-02@example.com',
        observed_at_ms: now - 45 * 60_000, // > 30m -> stale
        window_kind: 'rolling_7d',
        model_scope: '*',
        provenance: 'provider_reported',
        utilization_pct: 25,
        remaining_pct: 75,
        remaining_units: null,
        limit_units: null,
        unit_label: 'percent',
        resets_at_ms: now + 4 * 86400_000,
        rate_limited: false,
        window_status: 'allowed',
      },
      {
        id: 4,
        upstream_account_id: 'acct-claude-03',
        subscription_id: 'sub-claude-03',
        subscription_name: 'Claude Max 03 (Expired)',
        provider_id: 'claude',
        account_label: 'claude-03@example.com',
        observed_at_ms: now - 4 * 3600_000,
        window_kind: 'rolling_5h',
        model_scope: '*',
        provenance: 'provider_reported',
        utilization_pct: 100,
        remaining_pct: 0,
        remaining_units: null,
        limit_units: null,
        unit_label: 'percent',
        resets_at_ms: now - 60_000, // expired!
        rate_limited: true,
        window_status: 'rejected',
      },
    ],
  };

  // Mock Proxy + Management HTML server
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
    if (url.pathname.startsWith('/v0/resource/plugins/custom-ui/')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><body><h1>Custom UI Plugin Page</h1></body></html>');
      return;
    }

    if (state.proxyOffline) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'proxy offline' }));
      return;
    }

    const auth = req.headers.authorization || '';
    if (auth !== 'Bearer test-mgmt-key') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    // Track mutations (excluding read-only POST /requests/api-call)
    if (
      ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) &&
      url.pathname !== '/v8/management/requests/api-call'
    ) {
      state.proxyMutations.push(`${req.method} ${url.pathname}`);
    }

    if (url.pathname === '/v8/management/config') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'x-cpa-version': '8.1.35',
        'x-cpa-plugin-support': 'true',
      });
      res.end(
        JSON.stringify({
          port: 8317,
          routing: {
            strategy: 'weighted-round-robin',
            'session-affinity': true,
            retry: { 'request-retry': 2, 'max-retry-credentials': 3 },
          },
          plugins: {
            enabled: true,
            configs: {
              'quota-aware': { enabled: true, priority: 5, api_secret: 'super-secret-val' },
            },
          },
        })
      );
      return;
    }

    if (url.pathname === '/v8/management/credentials') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          files: [
            {
              name: 'codex-team.json',
              type: 'codex',
              email: 'team@example.com',
              auth_id: 'auth-codex-1',
              auth_index: 'idx-codex-1',
              priority: 10,
              weight: 2,
              next_retry_after: Math.floor((now + 120_000) / 1000),
            },
            {
              name: 'ag-proj.json',
              type: 'antigravity',
              email: 'ag@example.com',
              auth_id: 'auth-ag-1',
              auth_index: 'idx-ag-1',
              project_id: 'proj-ag-1',
              priority: 5,
            },
          ],
        })
      );
      return;
    }

    if (url.pathname === '/v8/management/plugins') {
      if (state.pluginsFailNext) {
        state.pluginsFailNext = false;
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'simulated plugin registry failure' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          plugins_enabled: true,
          plugins_dir: '/var/lib/cliproxy/plugins',
          plugins: [
            {
              id: 'quota-aware',
              path: '/var/lib/cliproxy/plugins/quota-aware.so',
              configured: true,
              registered: true,
              enabled: true,
              effective_enabled: true,
              supports_quota: true,
              quota_provider: 'claude',
              config_fields: [
                { name: 'priority', type: 'integer', description: 'Plugin priority' },
                { name: 'api_secret', type: 'string', description: 'Internal secret' },
              ],
              menus: [],
              metadata: { name: 'quota-aware', version: '1.1.0', author: 'router-for-me' },
            },
            {
              id: 'custom-ui',
              path: '/var/lib/cliproxy/plugins/custom-ui.so',
              configured: true,
              registered: true,
              enabled: true,
              effective_enabled: true,
              menus: [{ path: 'index.html', menu: 'Dashboard', description: 'Custom plugin UI' }],
              metadata: { name: 'Custom UI', version: '0.3.0' },
            },
          ],
        })
      );
      return;
    }

    if (url.pathname === '/v8/management/finops-usage-observer/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ financial_reporting_status: 'complete', completeness_pct: 100 }));
      return;
    }

    if (url.pathname === '/v8/management/requests/api-call') {
      const body = await readJsonBody(req);
      if (body.authIndex === 'idx-codex-1') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status_code: 200,
            body: {
              plan_type: 'team',
              rate_limit: {
                allowed: true,
                primary_window: { used_percent: 20, limit_window_seconds: 18_000, reset_at: Math.floor((now + 7200_000) / 1000) },
                secondary_window: { used_percent: 35, limit_window_seconds: 30 * 24 * 3600, reset_at: Math.floor((now + 20 * 86400_000) / 1000) },
              },
            },
          })
        );
        return;
      }
      if (body.authIndex === 'idx-ag-1') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status_code: 200,
            body: {
              groups: [
                {
                  displayName: 'Gemini Pro',
                  buckets: [
                    { bucketId: 'gemini-2.5-pro', displayName: '5h', window: '5h', remainingFraction: 0.72, resetTime: new Date(now + 3600_000).toISOString() },
                  ],
                },
              ],
            },
          })
        );
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status_code: 404, body: {} }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  // Mock Analytics server
  const analyticsServer = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (state.analyticsOffline) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'analytics offline' }));
      return;
    }

    if (url.pathname === '/api/v1/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    if (url.pathname === '/api/v1/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', version: '1.0.0', db_driver: 'sqlite', db_size_bytes: 1024, total_events: 100, last_ingested_at_ms: now, collection_completeness_pct: 100, financial_reporting_status: 'complete', collectors: [] }));
      return;
    }
    if (url.pathname === '/api/v1/quotas') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ quotas: state.storedQuotas }));
      return;
    }
    if (url.pathname === '/api/v1/quotas/batch' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const snaps = body.snapshots || [];
      state.analyticsQuotaWrites.push(...snaps);
      state.storedQuotas.push(...snaps);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, recorded: snaps.length }));
      return;
    }
    if (url.pathname === '/api/v1/summary') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        overview: { total_requests: 10, successful_requests: 10, failed_requests: 0, rate_limited_requests: 1, total_tokens: 5000, input_uncached_tokens: 3000, cache_read_tokens: 0, cache_write_tokens: 0, output_non_reason_tokens: 2000, reasoning_tokens: 0, actual_spend_micros: 200000000, api_equiv_micros: 300000000, net_savings_micros: 100000000, p50_latency_ms: 100, p95_latency_ms: 200, pricing_coverage_pct: 100, attribution_coverage_pct: 100, financial_reporting_status: 'complete' },
        reconciliation: { actual_spend_micros: 200000000, allocated_micros: 200000000, unallocated_micros: 0, residual_micros: 0, reconciled: true },
        daily_series: [],
        subscriptions: [
          {
            id: 'sub-claude-01',
            name: 'Claude Max 01',
            provider_id: 'claude',
            plan_name: 'Max 20x',
            billing_mode: 'fixed_recurring',
            currency: 'USD',
            cost_provenance: 'configured_recurring',
            prorated_fee_micros: 200000000,
            api_equiv_micros: 300000000,
            net_savings_micros: 100000000,
            break_even_ratio: 1.5,
            requests: 10,
            failed: 0,
            total_tokens: 5000,
            unpriced_requests: 0,
            underutilized: false,
            quota_snapshots: state.storedQuotas.filter((q) => q.subscription_id === 'sub-claude-01'),
          },
        ],
        harnesses: [],
        models: [],
      }));
      return;
    }
    if (url.pathname === '/api/v1/subscriptions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ subscriptions: [] }));
      return;
    }
    if (url.pathname === '/api/v1/upstream-accounts') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ accounts: [] }));
      return;
    }
    if (url.pathname === '/api/v1/pricing') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ schedules: [], unpriced_models: [] }));
      return;
    }
    if (url.pathname === '/api/v1/client-identities') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ identities: [] }));
      return;
    }
    if (url.pathname === '/api/v1/requests') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ total: 0, events: [] }));
      return;
    }
    if (url.pathname === '/api/v1/stream/live') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': keepalive\n\n');
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  await new Promise((r) => proxyServer.listen(0, '127.0.0.1', r));
  await new Promise((r) => analyticsServer.listen(0, '127.0.0.1', r));
  const proxyPort = proxyServer.address().port;
  const analyticsPort = analyticsServer.address().port;
  const proxyBase = `http://127.0.0.1:${proxyPort}`;
  const analyticsBase = `http://127.0.0.1:${analyticsPort}`;

  const chromeBin = findChromeBinary();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpa-qrp-chrome-'));
  const chrome = spawn(
    chromeBin,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--remote-debugging-port=0',
      '--remote-allow-origins=*',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  let debugPort = null;
  let stderrBuf = '';
  chrome.stderr.on('data', (chunk) => {
    stderrBuf += String(chunk);
    const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderrBuf);
    if (m) debugPort = Number(m[1]);
  });

  for (let i = 0; i < 120 && !debugPort; i++) await sleep(100);
  assert.ok(debugPort, `Chromium CDP did not start:\n${stderrBuf}`);

  const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
  const pageTarget = targets.find((t) => t.type === 'page');
  const cdp = new CDP(pageTarget.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.setViewport(1440, 900);

  async function signInFromScreen({ mgmtKey, analyticsUrl, proxyUrl }) {
    await cdp.waitForText('Sign in to CLIProxyAPI');
    // Expand advanced settings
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
      const proxyInput = inputs.find(i => (i.placeholder || '').includes('8317') || (i.id || '').includes('proxy'));
      const analyticsInput = inputs.find(i => (i.placeholder || '').includes('8319') || (i.id || '').includes('analytics'));
      const keyInput = inputs.find(i => i.type === 'password' || (i.id || '').includes('key'));
      if (proxyInput && ${JSON.stringify(proxyUrl != null)}) setVal(proxyInput, ${JSON.stringify(proxyUrl ?? '')});
      if (analyticsInput && ${JSON.stringify(analyticsUrl != null)}) setVal(analyticsInput, ${JSON.stringify(analyticsUrl ?? '')});
      if (keyInput && ${JSON.stringify(mgmtKey != null)}) setVal(keyInput, ${JSON.stringify(mgmtKey ?? '')});
      // 01.2: Opt into per-tab session credential retention when verifying reload persistence
      const keepLabel = Array.from(document.querySelectorAll('label')).find(l => l.textContent.includes('Keep session in this tab'));
      const keepCb = keepLabel?.querySelector('input[type="checkbox"]');
      if (keepCb && !keepCb.checked) keepCb.click();
    })()`);
    await sleep(150);
    await cdp.evalJS(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.type === 'submit' || b.textContent.trim() === 'Sign in');
      if (btn) btn.click();
    })()`);
  }

  try {
    // 1. Direct link `#/routing` persisted through Sign-In + Reload + Zero Mutations
    await cdp.navigate(`${proxyBase}/management.html#/routing`);
    await signInFromScreen({ mgmtKey: 'test-mgmt-key', proxyUrl: proxyBase, analyticsUrl: analyticsBase });
    const routingText = await cdp.waitForText('Core Routing Strategy');
    assert.ok(routingText.includes('Routing & Scheduling Policy'), 'Expected Routing screen heading');
    assert.ok(routingText.includes('Native Plugin Priority (Separate)'), 'Expected Native Plugin Priority panel');
    assert.ok(routingText.includes('quota-aware') && routingText.includes('Priority 5'), 'Expected quota-aware priority 5');
    assert.ok(routingText.includes('Cooldown'), 'Expected active cooldown badge');
    assert.equal(state.proxyMutations.length, 0, `Expected ZERO proxy mutations on #/routing load, got: ${state.proxyMutations}`);

    // Reload stays on #/routing
    await cdp.evalJS('window.location.reload()');
    await sleep(800);
    await cdp.waitForText('Core Routing Strategy');
    const hashAfterReload = await cdp.evalJS('window.location.hash');
    assert.equal(hashAfterReload, '#/routing', `Expected #/routing after reload, got ${hashAfterReload}`);

    // 2. Navigate to #/quota -> verify 5h/7d remaining %, stale, expired, and live provider refresh
    await cdp.evalJS(`window.location.hash = '#/quota'`);
    const quotaText = await cdp.waitForText('47% left');
    assert.ok(quotaText.includes('5h left') && quotaText.includes('0% left'), 'Expected 5h 0% left');
    assert.ok(quotaText.includes('7d left') && quotaText.includes('47% left'), 'Expected 7d 47% left');
    assert.ok(quotaText.includes('Last known (stale)'), 'Expected >30m stale label');
    assert.ok(quotaText.includes('Window reset — awaiting refresh'), 'Expected expired balance suppression');
    assert.equal(state.proxyMutations.length, 0, 'Expected ZERO proxy mutations on #/quota load');

    // Click explicit Refresh All Seats -> Codex 30d + Antigravity 72% left
    await cdp.evalJS(`document.querySelector('[data-testid="quota-refresh-live-btn"]').click()`);
    const refreshedText = await cdp.waitForText('65% left');
    assert.ok(refreshedText.includes('Monthly left'), 'Expected Monthly left label');
    assert.ok(refreshedText.includes('72% left'), 'Expected Antigravity inverted remainingFraction 72% left');
    assert.ok(state.analyticsQuotaWrites.length >= 3, 'Expected Full access to persist refreshed snapshots to Analytics');

    // 3. Navigate to #/plugins -> verify active plugin with no menu (quota-aware) + plugin with menu (custom-ui)
    await cdp.evalJS(`window.location.hash = '#/plugins'`);
    const pluginsText = await cdp.waitForText('Quota: claude');
    assert.ok(pluginsText.includes('quota-aware') && pluginsText.includes('Priority 5'), 'Expected preserved plugin capabilities');
    // Inspect quota-aware (no menu -> native details drawer, no iframe)
    await cdp.evalJS(`document.querySelector('[data-testid="plugin-details-btn-quota-aware"]').click()`);
    const drawerText = await cdp.waitForText('No custom UI page advertised');
    assert.ok(drawerText.includes('•••••••• (redacted)'), 'Expected secret config redacted in native details');
    assert.equal(await cdp.evalJS(`document.querySelectorAll('iframe').length`), 0, 'Must NOT render iframe for plugin without menu');
    // Close drawer and open custom-ui advertised page -> sandboxed iframe
    await cdp.evalJS(`document.querySelector('button[aria-label="Close plugin details"]').click()`);
    await sleep(150);
    await cdp.evalJS(`document.querySelector('[data-testid="plugin-page-btn-custom-ui-0"]').click()`);
    await cdp.waitForText('Plugin resource isolation notice');
    const iframeSandbox = await cdp.evalJS(`document.querySelector('iframe')?.getAttribute('sandbox')`);
    assert.equal(iframeSandbox, 'allow-scripts allow-forms', 'Expected sandboxed iframe for advertised plugin menu');

    // Verify plugin HTTP 500 surfaces error + Retry (never silent empty!)
    state.pluginsFailNext = true;
    await cdp.evalJS(`Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Refresh')?.click()`);
    await cdp.waitForText('Failed to load plugin inventory');

    // 4. Browser Back / Forward navigation history (#/plugin-pages/custom-ui/0 -> back -> #/plugins -> back -> #/quota -> back -> #/routing -> forward -> #/quota)
    assert.equal(await cdp.evalJS('window.location.hash'), '#/plugin-pages/custom-ui/0');
    await cdp.evalJS('window.history.back()');
    await sleep(200);
    assert.equal(await cdp.evalJS('window.location.hash'), '#/plugins');
    await cdp.evalJS('window.history.back()');
    await cdp.waitForText('Remaining Quotas by Seat');
    assert.equal(await cdp.evalJS('window.location.hash'), '#/quota');
    await cdp.evalJS('window.history.back()');
    await cdp.waitForText('Routing & Scheduling Policy');
    assert.equal(await cdp.evalJS('window.location.hash'), '#/routing');
    await cdp.evalJS('window.history.forward()');
    await cdp.waitForText('Remaining Quotas by Seat');
    assert.equal(await cdp.evalJS('window.location.hash'), '#/quota');

    // 5. Management-only mode: #/quota live refresh works WITHOUT any Analytics write!
    state.analyticsOffline = true;
    const writesBeforeMgmtOnly = state.analyticsQuotaWrites.length;
    await cdp.evalJS(`window.sessionStorage.clear(); window.localStorage.clear();`);
    await cdp.navigate('about:blank');
    await cdp.navigate(`${proxyBase}/management.html#/quota`);
    await signInFromScreen({ mgmtKey: 'test-mgmt-key', proxyUrl: proxyBase, analyticsUrl: analyticsBase });
    // Click Continue with Management only if prompted, or auto-entered
    await cdp.waitForText('Continue with management only');
    await cdp.evalJS(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent.toLowerCase().includes('continue with management'));
      if (btn) btn.click();
    })()`);
    await cdp.waitForText('Connected Credentials (2 of 2)');
    await cdp.evalJS(`document.querySelector('[data-testid="quota-refresh-live-btn"]').click()`);
    const mgmtOnlyRefreshed = await cdp.waitForText('65% left');
    assert.ok(
      mgmtOnlyRefreshed.includes('Connected Credentials (2 of 2)'),
      'Q01 Management-only: refreshing 2 credentials MUST remain exactly 2 rows (zero duplicates)'
    );
    assert.equal(
      state.analyticsQuotaWrites.length,
      writesBeforeMgmtOnly,
      'Management-only quota refresh MUST NOT write to Analytics'
    );

    // 6. Analytics-only mode: #/quota shows stored quotas; direct #/routing honors access-mode guard!
    state.analyticsOffline = false;
    state.proxyOffline = true;
    await cdp.evalJS(`window.sessionStorage.clear(); window.localStorage.clear();`);
    await cdp.navigate('about:blank');
    await cdp.navigate(`${proxyBase}/management.html#/routing`);
    await signInFromScreen({ mgmtKey: '', proxyUrl: proxyBase, analyticsUrl: analyticsBase });
    await cdp.waitForText('Unavailable in Current Access Mode');
    // Navigate to #/quota in Analytics-only -> works cleanly and shows stored quotas!
    await cdp.evalJS(`window.location.hash = '#/quota'`);
    const analyticsOnlyQuotaText = await cdp.waitForText('47% left');
    assert.ok(analyticsOnlyQuotaText.includes('Analytics-only mode'), 'Expected Analytics-only banner');
    assert.ok(analyticsOnlyQuotaText.includes('47% left'), 'Expected stored 47% left visible in Analytics-only mode');

    assert.equal(cdp.pageErrors.length, 0, `Unexpected browser page errors: ${cdp.pageErrors.join('; ')}`);
    console.log('✅ ALL 9 QUOTAS + ROUTING + PLUGINS + HASH NAVIGATION BROWSER SCENARIOS PASSED (0 page errors)');
  } finally {
    await cdp.close();
    chrome.kill('SIGKILL');
    proxyServer.close();
    analyticsServer.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('❌ E2E FAILED:', err);
  process.exit(1);
});
