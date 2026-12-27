/**
 * Milestone UX-02.1 — Automated API Pricing, Financial Reconciliation & Dashboard Polish Browser Suite.
 *
 * Runs against the REAL Go Analytics Service binary (with local mock models.dev + OpenRouter feeds)
 * in real headless Chromium across 1440x900, 1280x720, 390x844, and 375x667 (Dark & Light).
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
const SCREENSHOT_DIR = process.env.UX021_SCREENSHOT_DIR || '';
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
  throw new Error('No Chromium/Chrome binary found. Set CHROME_BIN to run UX-02.1 browser tests.');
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
    await sleep(260);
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
  async waitForText(substr, timeoutMs = 12000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const body = await this.eval('document.body.innerText');
      if (typeof body === 'string' && body.includes(substr)) return body;
      await sleep(100);
    }
    const snap = await this.eval('document.body.innerText');
    throw new Error(`Timed out waiting for "${substr}". Page:\n${String(snap).slice(0, 800)}`);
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
    await sleep(220);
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
    await sleep(200);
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

function startMockFeedsAndProxy(port) {
  const modelsDevPayload = JSON.stringify({
    anthropic: {
      id: 'anthropic',
      name: 'Anthropic',
      models: {
        'claude-sonnet-4-6': {
          id: 'claude-sonnet-4-6',
          name: 'Claude Sonnet 4.6',
          cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
        },
        'claude-opus-4-6': {
          id: 'claude-opus-4-6',
          name: 'Claude Opus 4.6',
          cost: { input: 15, output: 75, cache_read: 1.5, cache_write: 18.75 },
        },
      },
    },
    openai: {
      id: 'openai',
      name: 'OpenAI',
      models: {
        'gpt-5.4': {
          id: 'gpt-5.4',
          name: 'GPT-5.4',
          cost: { input: 2.5, output: 15, cache_read: 0.25 },
        },
      },
    },
  });

  const openRouterPayload = JSON.stringify({
    data: [
      {
        id: 'anthropic/claude-sonnet-4.6',
        pricing: {
          prompt: '0.000003',
          completion: '0.000015',
          input_cache_read: '0.0000003',
          input_cache_write: '0.00000375',
          input_cache_write_1h: '0.000006',
        },
      },
      {
        id: 'deepseek/deepseek-r1',
        pricing: {
          prompt: '0.00000055',
          completion: '0.00000219',
          internal_reasoning: '0.00000219',
        },
      },
      {
        id: 'openrouter/auto',
        pricing: { prompt: '-1', completion: '-1' },
      },
    ],
  });

  const srv = http.createServer((req, res) => {
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Content-Type': 'application/json',
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    const u = (req.url || '/').split('?')[0];
    if (u === '/feeds/models-dev') {
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"ux021-md-v1"' });
      res.end(modelsDevPayload);
      return;
    }
    if (u === '/feeds/openrouter') {
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"ux021-or-v1"' });
      res.end(openRouterPayload);
      return;
    }
    if (u === '/v8/management/config') {
      if (req.headers.authorization !== 'Bearer ux021-mgmt-key') {
        res.writeHead(401, cors);
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      res.writeHead(200, { ...cors, 'X-CPA-VERSION': '6.9.22-ux021', 'Access-Control-Expose-Headers': 'X-CPA-VERSION' });
      res.end(JSON.stringify({ port: port, 'remote-management': { 'allow-remote': true } }));
      return;
    }
    if (u === '/v8/management/plugins') {
      res.writeHead(200, cors);
      res.end(JSON.stringify({ plugins: [{ id: 'usage-observer', version: '1.0.0', enabled: true }] }));
      return;
    }
    res.writeHead(200, cors);
    res.end(JSON.stringify({ ok: true }));
  });
  return new Promise((resolve) => srv.listen(port, '127.0.0.1', () => resolve(srv)));
}

async function apiReq(baseUrl, token, method, pathStr, body) {
  const res = await fetch(`${baseUrl}${pathStr}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    throw new Error(`API ${method} ${pathStr} -> ${res.status}: ${await res.text()}`);
  }
  return res.json();
}

async function main() {
  const distDir = path.join(ROOT, 'apps/console/dist');
  const binPath = path.join(ROOT, 'services/analytics/bin/analytics');
  assert.ok(fs.existsSync(path.join(distDir, 'index.html')), 'Build apps/console first');
  assert.ok(fs.existsSync(binPath), 'Build services/analytics/bin/analytics first');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpa-ux021-'));
  const dbPath = path.join(tmpDir, 'ux021.db');
  const STATIC_PORT = 18581;
  const MOCK_PORT = 18582;
  const ANALYTICS_PORT = 18583;
  const CDP_PORT = 18584;
  const ANALYTICS_TOKEN = 'ux021-analytics-token';
  const MGMT_KEY = 'ux021-mgmt-key';

  const staticSrv = await startStaticServer(distDir, STATIC_PORT);
  const mockSrv = await startMockFeedsAndProxy(MOCK_PORT);

  const analyticsProc = spawn(binPath, [], {
    env: {
      ...process.env,
      ANALYTICS_LISTEN_ADDR: `127.0.0.1:${ANALYTICS_PORT}`,
      ANALYTICS_DB_DRIVER: 'sqlite',
      ANALYTICS_DB_DSN: dbPath,
      ANALYTICS_API_TOKEN: ANALYTICS_TOKEN,
      ANALYTICS_HMAC_SALT: 'ux021-browser-e2e-salt-0123456789abcdef',
      ANALYTICS_CORS_ORIGIN: '*',
      ANALYTICS_PRICING_PRIMARY_URL: `http://127.0.0.1:${MOCK_PORT}/feeds/models-dev`,
      ANALYTICS_PRICING_FALLBACK_URL: `http://127.0.0.1:${MOCK_PORT}/feeds/openrouter`,
      ANALYTICS_PRICING_OFFLINE: 'false',
    },
    stdio: 'pipe',
  });

  const analyticsBase = `http://127.0.0.1:${ANALYTICS_PORT}`;
  let chromeProc;
  let cdp;

  try {
    // Wait for analytics server health
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`${analyticsBase}/api/v1/health`);
        if (r.ok) break;
      } catch {}
      await sleep(150);
    }

    // Seed real financial data: completed USD matrix invariant (A: 120/80=200, B: 80, Idle: 20) + 1 unpriced model
    const now = Date.now();
    const dayAgo = now - 2 * 24 * 3600 * 1000;
    const monthStart = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1);

    await apiReq(analyticsBase, ANALYTICS_TOKEN, 'PUT', '/api/v1/subscriptions/sub-a', {
      id: 'sub-a', name: 'Claude Max 1', provider_id: 'claude', plan_name: 'Claude Max 20x',
      billing_mode: 'fixed_recurring', currency: 'USD', monthly_fee_micros: 200_000_000,
      billing_frequency: 'monthly', billing_anchor_day: 1, activated_at_ms: monthStart - 35 * 86400_000,
      allocation_method: 'tokens', cost_provenance: 'configured_recurring',
    });
    await apiReq(analyticsBase, ANALYTICS_TOKEN, 'PUT', '/api/v1/subscriptions/sub-b', {
      id: 'sub-b', name: 'Claude Max 2', provider_id: 'claude', plan_name: 'Claude Pro',
      billing_mode: 'fixed_recurring', currency: 'USD', monthly_fee_micros: 80_000_000,
      billing_frequency: 'monthly', billing_anchor_day: 1, activated_at_ms: monthStart - 35 * 86400_000,
      allocation_method: 'tokens', cost_provenance: 'configured_recurring',
    });
    await apiReq(analyticsBase, ANALYTICS_TOKEN, 'PUT', '/api/v1/subscriptions/sub-idle', {
      id: 'sub-idle', name: 'Idle Seat', provider_id: 'claude', plan_name: 'Basic',
      billing_mode: 'fixed_recurring', currency: 'USD', monthly_fee_micros: 20_000_000,
      billing_frequency: 'monthly', billing_anchor_day: 1, activated_at_ms: monthStart - 35 * 86400_000,
      allocation_method: 'tokens', cost_provenance: 'configured_recurring',
    });

    const hashCC = (await apiReq(analyticsBase, ANALYTICS_TOKEN, 'POST', '/api/v1/client-identities/hash', { raw_key: 'sk-cc-key' })).client_key_hash;
    const hashOC1 = (await apiReq(analyticsBase, ANALYTICS_TOKEN, 'POST', '/api/v1/client-identities/hash', { raw_key: 'sk-oc-p1' })).client_key_hash;
    const hashOC2 = (await apiReq(analyticsBase, ANALYTICS_TOKEN, 'POST', '/api/v1/client-identities/hash', { raw_key: 'sk-oc-p2' })).client_key_hash;

    await apiReq(analyticsBase, ANALYTICS_TOKEN, 'PUT', '/api/v1/client-identities/ci-cc', {
      id: 'ci-cc', client_key_hash: hashCC, key_label: 'Claude Code', harness_id: 'claude-code', project_id: 'proj-core', status: 'active',
    });
    await apiReq(analyticsBase, ANALYTICS_TOKEN, 'PUT', '/api/v1/client-identities/ci-oc1', {
      id: 'ci-oc1', client_key_hash: hashOC1, key_label: 'OpenCode P1', harness_id: 'opencode', project_id: 'proj-1', status: 'active',
    });
    await apiReq(analyticsBase, ANALYTICS_TOKEN, 'PUT', '/api/v1/client-identities/ci-oc2', {
      id: 'ci-oc2', client_key_hash: hashOC2, key_label: 'OpenCode P2', harness_id: 'opencode', project_id: 'proj-2', status: 'active',
    });

    await apiReq(analyticsBase, ANALYTICS_TOKEN, 'POST', '/api/v1/ingest/heartbeat', {
      proxy_instance_id: 'proxy-ux021', collector_kind: 'native_plugin', collector_version: '1.0.0',
      status: 'healthy', events_received: 5, events_accepted: 5, events_persisted: 5, events_dropped: 0,
    });

    await apiReq(analyticsBase, ANALYTICS_TOKEN, 'POST', '/api/v1/ingest/usage-batch', {
      collector_version: '1.0.0', proxy_instance_id: 'proxy-ux021', collection_source: 'native_plugin',
      events: [
        { request_id: 'ux-a-cc', requested_at_ms: dayAgo, provider_id: 'claude', subscription_id: 'sub-a', executed_model: 'claude-sonnet-4-6', client_key_hash: hashCC, input_tokens: 120_000, output_tokens: 0, total_tokens: 120_000, latency_ms: 420 },
        { request_id: 'ux-a-oc1', requested_at_ms: dayAgo + 1000, provider_id: 'claude', subscription_id: 'sub-a', executed_model: 'claude-sonnet-4-6', client_key_hash: hashOC1, input_tokens: 30_000, output_tokens: 0, total_tokens: 30_000, latency_ms: 390 },
        { request_id: 'ux-a-oc2', requested_at_ms: dayAgo + 2000, provider_id: 'claude', subscription_id: 'sub-a', executed_model: 'claude-sonnet-4-6', client_key_hash: hashOC2, input_tokens: 50_000, output_tokens: 0, total_tokens: 50_000, latency_ms: 410 },
        { request_id: 'ux-b-oc2', requested_at_ms: dayAgo + 3000, provider_id: 'claude', subscription_id: 'sub-b', executed_model: 'claude-sonnet-4-6', client_key_hash: hashOC2, input_tokens: 80_000, output_tokens: 0, total_tokens: 80_000, latency_ms: 380 },
        { request_id: 'ux-unpriced', requested_at_ms: dayAgo + 4000, provider_id: 'deepseek', executed_model: 'deepseek-r1', client_key_hash: hashCC, input_tokens: 20_000, output_tokens: 5_000, total_tokens: 25_000, latency_ms: 510 },
      ],
    });

    // Launch real headless Chromium
    const chromeBin = findChromeBinary();
    const userDataDir = path.join(tmpDir, 'chrome-profile');
    chromeProc = spawn(
      chromeBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--remote-allow-origins=*',
        `--remote-debugging-port=${CDP_PORT}`,
        `--user-data-dir=${userDataDir}`,
        'about:blank',
      ],
      { stdio: 'ignore' }
    );

    let wsUrl;
    for (let i = 0; i < 120; i++) {
      try {
        const pages = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json`)).json();
        const page = pages.find((p) => p.type === 'page' && p.webSocketDebuggerUrl);
        if (page) {
          wsUrl = page.webSocketDebuggerUrl;
          break;
        }
      } catch {}
      await sleep(150);
    }
    assert.ok(wsUrl, 'Chromium CDP did not start');

    cdp = new CDP(wsUrl);
    await cdp.connect();
    await cdp.setViewport(1280, 720);

    // 1. Real UI Sign-In (full access!)
    const consoleUrl = `http://127.0.0.1:${STATIC_PORT}/`;
    await cdp.send('Page.navigate', { url: consoleUrl });
    await cdp.waitForText('Sign in to CLIProxyAPI');
    await cdp.clickText('Advanced connection settings');
    await cdp.setInputById('cpa-adv-proxy-url', `http://127.0.0.1:${MOCK_PORT}`);
    await cdp.setInputById('cpa-adv-analytics-url', analyticsBase);
    await cdp.setInputById('cpa-adv-analytics-token', ANALYTICS_TOKEN);
    await cdp.setInputById('cpa-mgmt-key', MGMT_KEY);
    await cdp.clickText('Sign in');
    await cdp.waitForText('REQUESTS & TOKENS');

    // 2. Switch to Costs at 1280x720 -> verify Matrix first rows visible ABOVE THE FOLD without dismissing alerts!
    await cdp.waitForText('Costs');
    await cdp.clickText('Costs');
    await cdp.waitForText('Cost by subscription and harness');
    await cdp.waitForText('Claude Max 1');
    await sleep(300);

    const matrixVisibility1280 = await cdp.eval(`(() => {
      const mat = document.querySelector('[data-testid="subscription-harness-matrix"]');
      const firstRow = mat?.querySelector('tbody tr');
      if (!mat || !firstRow) return null;
      const r = firstRow.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, vh: window.innerHeight, scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth };
    })()`);
    assert.ok(matrixVisibility1280, 'Matrix first row must exist');
    assert.ok(
      matrixVisibility1280.top < matrixVisibility1280.vh,
      `First matrix row MUST be visible above fold at 1280x720 without dismissing alerts! got top=${matrixVisibility1280.top} vh=${matrixVisibility1280.vh}`
    );
    assert.ok(
      matrixVisibility1280.scrollW <= matrixVisibility1280.innerW + 2,
      `Zero horizontal overflow at 1280x720: scrollW=${matrixVisibility1280.scrollW} innerW=${matrixVisibility1280.innerW}`
    );
    await cdp.screenshot('01-costs-1280x720-dark.png');

    // Verify zero hardcoded "0 (All FX)" or "0-micro residual" text, and F09 simplified wording!
    const costsBody = await cdp.eval('document.body.innerText');
    assert.ok(!costsBody.includes('0 (All FX)'), 'Must NOT contain hardcoded "0 (All FX)"');
    assert.ok(!costsBody.includes('0-micro residual'), 'Must NOT contain hardcoded "0-micro residual"');
    assert.ok(costsBody.includes('EXACT'), 'Expected real EXACT reconciliation badge');
    assert.ok(costsBody.includes('All amounts reconciled'), 'Expected F09 "All amounts reconciled" copy');
    assert.ok(costsBody.includes('PERIOD COST'), 'Expected F09 "PERIOD COST" label');
    assert.ok(costsBody.includes('ESTIMATED API COST'), 'Expected F09 "ESTIMATED API COST" label');
    assert.ok(costsBody.includes('ESTIMATED DIFFERENCE'), 'Expected F09 "ESTIMATED DIFFERENCE" label');

    // 3. Switch to 1440x900 Light theme screenshot
    await cdp.setViewport(1440, 900);
    await cdp.clickText('Light');
    await sleep(250);
    await cdp.screenshot('02-costs-1440x900-light.png');
    await cdp.clickText('Dark');
    await sleep(200);

    // 4. Filter by Project proj-1 -> verify scoped matrix updates & removable chip appears!
    await cdp.clickText('All Projects');
    await cdp.clickText('proj-1');
    await cdp.waitForText('Project: proj-1');
    await cdp.waitForText('Scoped to filters');
    await sleep(300);
    await cdp.screenshot('03-costs-scoped-project-1440x900-dark.png');
    // Clear chip
    await cdp.eval(`(() => {
      const closeBtn = document.querySelector('.cpa-filter-chips-bar button[aria-label], .cpa-filter-chips-bar .g-label__addon_interactive');
      if (closeBtn) closeBtn.click();
    })()`);
    await sleep(300);

    // 5. Open Pricing Catalogue -> verify feed cards, trigger Sync prices now, open Review changes, open Preview repricing!
    await cdp.clickText('Pricing Catalogue');
    await cdp.waitForText('Primary Feed — models.dev');
    await cdp.waitForText('Fallback Feed — OpenRouter');
    await cdp.clickText('Sync prices now');
    await cdp.waitForText('Pricing sync success');
    await sleep(300);
    await cdp.screenshot('04-pricing-catalogue-1440x900-dark.png');

    // Preview repricing -> Dry-run should detect the deepseek-r1 event newly priced by OpenRouter fallback!
    await cdp.clickText('Preview repricing');
    await cdp.waitForText('Preview & Confirm Historical Repricing');
    await cdp.clickText('Calculate Dry-Run Preview');
    await cdp.waitForText('Dry-run impact:');
    await sleep(250);
    await cdp.screenshot('05-pricing-reprice-preview-1440x900-dark.png');
    await cdp.clickText('Cancel');
    await sleep(200);

    // 6. Mobile 390x844 & 375x667: NO permanent icon rail, 2x2 KPI grid ABOVE THE FOLD, hamburger nav drawer!
    await cdp.clickText('Overview');
    await cdp.waitForText('Cost by subscription and harness');
    await cdp.setViewport(390, 844);
    await sleep(350);

    const mobile390 = await cdp.eval(`(() => {
      const aside = document.querySelector('.gn-aside-header');
      const kpi = document.querySelector('[data-testid="costs-kpi-ledger"]');
      const menuBtn = document.querySelector('button[aria-label="Open navigation menu"]');
      const r = kpi ? kpi.getBoundingClientRect() : null;
      return {
        hasDesktopAside: Boolean(aside),
        hasMenuBtn: Boolean(menuBtn),
        kpiBottom: r ? r.bottom : 9999,
        vh: window.innerHeight,
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
      };
    })()`);
    assert.equal(mobile390.hasDesktopAside, false, 'Phone 390x844 MUST replace permanent AsideHeader icon rail with nav drawer');
    assert.equal(mobile390.hasMenuBtn, true, 'Phone 390x844 MUST show navigation menu trigger');
    assert.ok(
      mobile390.kpiBottom <= mobile390.vh,
      `Primary financial figures MUST fit above the fold on 390x844! kpiBottom=${mobile390.kpiBottom} vh=${mobile390.vh}`
    );
    assert.ok(
      mobile390.scrollW <= mobile390.innerW + 2,
      `Zero horizontal overflow at 390x844: scrollW=${mobile390.scrollW} innerW=${mobile390.innerW}`
    );
    await cdp.screenshot('06-costs-mobile-390x844-dark.png');

    // Open mobile navigation drawer -> screenshot -> close with Escape!
    await cdp.eval(`document.querySelector('button[aria-label="Open navigation menu"]').click()`);
    await cdp.waitForText('Pricing Catalogue');
    await sleep(200);
    await cdp.screenshot('08-mobile-nav-drawer-390x844-dark.png');
    await cdp.pressKey('Escape', 'Escape', 27);
    await sleep(200);

    // 7. Mobile 375x667 Light -> verify primary financial figures ABOVE THE FOLD!
    await cdp.setViewport(375, 667);
    await cdp.eval(`document.querySelector('button[aria-label="Toggle theme"]').click()`);
    await sleep(300);
    const mobile375 = await cdp.eval(`(() => {
      const kpi = document.querySelector('[data-testid="costs-kpi-ledger"]');
      const r = kpi ? kpi.getBoundingClientRect() : null;
      return { kpiBottom: r ? r.bottom : 9999, vh: window.innerHeight, scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth };
    })()`);
    assert.ok(
      mobile375.kpiBottom <= mobile375.vh,
      `Primary financial figures MUST fit above the fold on 375x667! kpiBottom=${mobile375.kpiBottom} vh=${mobile375.vh}`
    );
    assert.ok(
      mobile375.scrollW <= mobile375.innerW + 2,
      `Zero horizontal overflow at 375x667: scrollW=${mobile375.scrollW} innerW=${mobile375.innerW}`
    );
    await cdp.screenshot('07-costs-mobile-375x667-light.png');

    assert.equal(cdp.pageErrors.length, 0, `Page runtime exceptions: ${cdp.pageErrors.join('; ')}`);
    console.log('✅ UX-02.1 Browser E2E Suite PASSED across 1440x900, 1280x720, 390x844, and 375x667 (Dark & Light)!');
  } finally {
    cdp?.close();
    chromeProc?.kill('SIGKILL');
    analyticsProc.kill('SIGTERM');
    staticSrv.close();
    mockSrv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('❌ UX-02.1 Browser E2E FAILED:', err);
  process.exit(1);
});
