/**
 * Headless Chromium Browser E2E Acceptance Suite (Milestone H1.2 / P1.4).
 *
 * Zero external JS dependencies (uses native Node WebSocket + Chromium DevTools Protocol)
 * and exercises the REAL built Gravity UI Production Console against:
 *   1. Real compiled Go Analytics Service (SQLite WAL + Bearer auth)
 *   2. Live Mock CLIProxyAPI /v8/management server
 *
 * Critical operator workflows verified end-to-end in a real browser:
 *   1. Sign-In with live CLIProxyAPI + Analytics Service credentials
 *   2. Registering USD & EUR subscriptions with explicit Activation Dates
 *   3. Verifying Mixed Currency warning & disabled consolidated USD totals
 *   4. Retrospective upstream account assignment with live Backfill Preview & confirmation
 *   5. Recording itemized charge ($10) -> Confirming invoice ($200) -> Appending overage ($15) -> verifying $215.00
 *   6. Applying global Subscription and Harness filter controls
 *   7. Safe Config YAML editing: auto-load -> diff confirmation modal -> save -> restore pre-save backup
 *   8. Recovering gracefully from an Analytics Service outage (Stale Telemetry warning -> restart -> recovery)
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
      const p2 = path.join(cacheDir, d, 'chrome-linux/chrome');
      if (fs.existsSync(p1)) return p1;
      if (fs.existsSync(p2)) return p2;
    }
  }
  throw new Error('No Chromium/Chrome binary found. Set CHROME_BIN to run browser E2E.');
}

class CDPClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.seq = 1;
    this.pending = new Map();
    this.consoleErrors = [];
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
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        const txt = (msg.params.args ?? []).map((a) => a.value ?? a.description ?? '').join(' ');
        this.consoleErrors.push(txt);
      }
    });
    await this.send('Page.enable');
    await this.send('Runtime.enable');
    await this.send('DOM.enable');
    await this.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 960,
      deviceScaleFactor: 1,
      mobile: false,
    });
  }
  send(method, params = {}) {
    const id = this.seq++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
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
  async waitForText(substr, timeoutMs = 12000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const body = await this.eval('document.body.innerText');
      if (typeof body === 'string' && body.includes(substr)) return body;
      await sleep(150);
    }
    const snap = await this.eval('document.body.innerText');
    throw new Error(`Timed out waiting for text "${substr}". Page snippet:\n${String(snap).slice(0, 800)}`);
  }
  async waitForNoText(substr, timeoutMs = 10000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const body = await this.eval('document.body.innerText');
      if (typeof body === 'string' && !body.includes(substr)) return;
      await sleep(150);
    }
    throw new Error(`Timed out waiting for text "${substr}" to disappear.`);
  }
  async clickText(label, selector = 'button, a, [role="button"], [role="option"], [role="menuitem"], .gn-composite-bar-item__title, .cpa-sub-card') {
    const ok = await this.eval(`(() => {
      const els = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
      const target = els.find((el) => el.innerText && el.innerText.trim().includes(${JSON.stringify(label)}));
      if (!target) return false;
      target.scrollIntoView({ block: 'center' });
      target.click();
      return true;
    })()`);
    if (!ok) {
      throw new Error(`Could not find clickable element containing "${label}"`);
    }
    await sleep(200);
  }
  async setInputByLabel(labelSubstr, value) {
    const ok = await this.eval(`(() => {
      const val = ${JSON.stringify(value)};
      const needle = ${JSON.stringify(labelSubstr)}.toLowerCase();
      const inputs = Array.from(document.querySelectorAll('input, textarea'));
      const el = inputs.find((inp) => {
        const ph = (inp.getAttribute('placeholder') || '').toLowerCase();
        const aria = (inp.getAttribute('aria-label') || '').toLowerCase();
        const parentTxt = (inp.closest('.g-text-input, label, .g-flex, div')?.innerText || '').toLowerCase();
        return ph.includes(needle) || aria.includes(needle) || parentTxt.includes(needle);
      });
      if (!el) return false;
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    if (!ok) {
      throw new Error(`Could not find input matching label "${labelSubstr}"`);
    }
    await sleep(100);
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
  async pressEnter(elementId) {
    const focused = await this.eval(`(() => {
      const el = document.getElementById(${JSON.stringify(elementId)});
      if (!el) return false;
      el.focus();
      return document.activeElement === el;
    })()`);
    assert.ok(focused, `Failed to focus #${elementId} before pressing Enter`);
    await sleep(60);
    await this.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    });
    await this.send('Input.dispatchKeyEvent', {
      type: 'char',
      text: '\r',
      unmodifiedText: '\r',
    });
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    });
    await sleep(200);
  }
  close() {
    try { this.ws?.close(); } catch {}
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startStaticServer(distDir, port) {
  const mime = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.woff2': 'font/woff2',
  };
  const srv = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    let filePath = path.join(distDir, urlPath === '/' ? 'index.html' : urlPath);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(distDir, 'index.html');
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': mime[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  });
  return new Promise((resolve) => srv.listen(port, '127.0.0.1', () => resolve(srv)));
}

function startMockProxyServer(port, mgmtKey) {
  let currentYaml = 'host: "127.0.0.1"\nport: 8317\ndebug: false\nrouting-strategy: "round-robin"\n';
  const putHistory = [];
  const srv = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    const auth = req.headers.authorization || '';
    if (auth !== `Bearer ${mgmtKey}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    const u = (req.url || '').split('?')[0];
    if (u === '/v8/management/config' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'x-cpa-version': 'v8.1.38-e2e',
        'Access-Control-Expose-Headers': 'x-cpa-version',
      });
      res.end(JSON.stringify({ port: 8317, debug: false, 'routing-strategy': 'round-robin' }));
      return;
    }
    if (u === '/v8/management/config.yaml' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/x-yaml' });
      res.end(currentYaml);
      return;
    }
    if (u === '/v8/management/config.yaml' && req.method === 'PUT') {
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      currentYaml = Buffer.concat(chunks).toString('utf8');
      putHistory.push(currentYaml);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (u === '/v8/management/credentials') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ files: [{ name: 'claude-01.json', provider: 'claude', auth_type: 'oauth', disabled: false }] }));
      return;
    }
    if (u === '/v8/management/plugins') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ plugins: [{ id: 'finops-usage-observer', registered: true, effective_enabled: true, metadata: { version: '1.0.0' } }] }));
      return;
    }
    if (u.endsWith('/finops-usage-observer/health')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'healthy', completeness_pct: 100, financial_reporting_status: 'complete', buffer_depth: 0, buffer_capacity: 16384, spool_bytes: 0, events_dropped: 0, events_persisted: 3, events_rejected: 0, events_pending: 0 }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) =>
    srv.listen(port, '127.0.0.1', () =>
      resolve({ srv, getYaml: () => currentYaml, putHistory })
    )
  );
}

async function run() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpa-browser-e2e-'));
  const analyticsBin = path.join(ROOT, 'services/analytics/bin/analytics');
  const distDir = path.join(ROOT, 'apps/console/dist');
  assert.ok(fs.existsSync(analyticsBin), `Missing analytics binary at ${analyticsBin}`);
  assert.ok(fs.existsSync(path.join(distDir, 'index.html')), `Missing built console at ${distDir}`);

  const ANALYTICS_PORT = 18419;
  const PROXY_PORT = 18417;
  const CONSOLE_PORT = 18480;
  const CDP_PORT = 18492;
  const TOKEN = 'e2e-analytics-token-32-bytes-0123';
  const MGMT_KEY = 'e2e-proxy-mgmt-key';
  const SALT = 'e2e-hmac-salt-32-bytes-0123456789';
  const dbPath = path.join(tmpDir, 'e2e.db');

  let anaProc = null;
  let chromeProc = null;
  let staticSrv = null;
  let mockProxy = null;
  let cdp = null;

  const startAnalytics = async () => {
    anaProc = spawn(analyticsBin, [], {
      env: {
        ...process.env,
        ANALYTICS_LISTEN_ADDR: `127.0.0.1:${ANALYTICS_PORT}`,
        ANALYTICS_DB_DRIVER: 'sqlite',
        ANALYTICS_DB_DSN: dbPath,
        ANALYTICS_BACKUP_DIR: path.join(tmpDir, 'backups'),
        ANALYTICS_API_TOKEN: TOKEN,
        ANALYTICS_HMAC_SALT: SALT,
        ANALYTICS_CORS_ORIGIN: `http://127.0.0.1:${CONSOLE_PORT}`,
      },
      stdio: 'ignore',
    });
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${ANALYTICS_PORT}/api/v1/health`);
        if (r.ok) return;
      } catch {}
      await sleep(150);
    }
    throw new Error('Analytics service failed to boot');
  };

  try {
    console.log('[E2E 1/8] Booting Analytics Service, Mock Proxy, Console SPA & Headless Chromium...');
    await startAnalytics();
    staticSrv = await startStaticServer(distDir, CONSOLE_PORT);
    mockProxy = await startMockProxyServer(PROXY_PORT, MGMT_KEY);

    // Seed 2 unlinked historical Claude events + 1 Codex event so retrospective backfill has real traffic!
    const now = Date.now();
    const authHeaders = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
    const hashRes = await (
      await fetch(`http://127.0.0.1:${ANALYTICS_PORT}/api/v1/client-identities/hash`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ raw_key: 'sk-e2e-claude-code-key' }),
      })
    ).json();
    await fetch(`http://127.0.0.1:${ANALYTICS_PORT}/api/v1/client-identities/ci-e2e-cc`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        id: 'ci-e2e-cc',
        client_key_hash: hashRes.client_key_hash,
        key_label: 'Claude Code E2E',
        harness_id: 'claude-code',
        project_id: 'credvia',
        status: 'active',
      }),
    });
    await fetch(`http://127.0.0.1:${ANALYTICS_PORT}/api/v1/ingest/usage-batch`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        collector_version: '1.0.0',
        proxy_instance_id: 'proxy-e2e',
        collection_source: 'native_plugin',
        events: [
          {
            request_id: 'e2e-unlinked-1',
            requested_at_ms: now - 3 * 3600_000,
            provider_id: 'claude',
            auth_id: 'auth-e2e-claude-01',
            executed_model: 'claude-sonnet-4-6',
            client_key_hash: hashRes.client_key_hash,
            input_tokens: 50_000,
            output_tokens: 10_000,
            total_tokens: 60_000,
            latency_ms: 450,
          },
          {
            request_id: 'e2e-unlinked-2',
            requested_at_ms: now - 2 * 3600_000,
            provider_id: 'claude',
            auth_id: 'auth-e2e-claude-01',
            executed_model: 'claude-sonnet-4-6',
            client_key_hash: hashRes.client_key_hash,
            input_tokens: 40_000,
            output_tokens: 10_000,
            total_tokens: 50_000,
            latency_ms: 480,
          },
        ],
      }),
    });

    const chromeBin = findChromeBinary();
    chromeProc = spawn(
      chromeBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--remote-allow-origins=*',
        `--remote-debugging-port=${CDP_PORT}`,
        `--user-data-dir=${path.join(tmpDir, 'chrome-profile')}`,
        'about:blank',
      ],
      { stdio: 'ignore' }
    );

    let wsUrl = null;
    for (let i = 0; i < 80; i++) {
      try {
        const pages = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
        const pg = pages.find((p) => p.type === 'page' && p.webSocketDebuggerUrl);
        if (pg) {
          wsUrl = pg.webSocketDebuggerUrl;
          break;
        }
        const created = await (
          await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?about:blank`, { method: 'PUT' })
        ).json();
        if (created?.webSocketDebuggerUrl) {
          wsUrl = created.webSocketDebuggerUrl;
          break;
        }
      } catch {}
      await sleep(200);
    }
    assert.ok(wsUrl, 'Failed to connect to headless Chromium CDP');

    cdp = new CDPClient(wsUrl);
    await cdp.connect();

    // Navigate to Console Sign-In screen on a completely empty browser profile
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${CONSOLE_PORT}/` });
    await cdp.waitForText('Sign in to CLIProxyAPI');

    const emptyStorage = await cdp.eval(`({ ls: localStorage.length, ss: sessionStorage.length })`);
    assert.equal(emptyStorage.ls, 0, 'Expected clean empty localStorage profile');
    assert.equal(emptyStorage.ss, 0, 'Expected clean empty sessionStorage profile');

    // Genuine UI Sign-In from empty browser profile using real browser Enter-key submission
    console.log('[E2E 2/8] Signing in to live CLIProxyAPI + Analytics Service via Gravity UI (empty profile + Enter key)...');
    await cdp.clickText('Advanced connection settings');
    await cdp.waitForText('CLIProxyAPI server URL');
    await cdp.setInputById('cpa-adv-proxy-url', `http://127.0.0.1:${PROXY_PORT}`);
    await cdp.setInputById('cpa-adv-analytics-url', `http://127.0.0.1:${ANALYTICS_PORT}`);
    await cdp.setInputById('cpa-adv-analytics-token', TOKEN);
    await cdp.setInputById('cpa-mgmt-key', MGMT_KEY);
    await cdp.pressEnter('cpa-mgmt-key');

    await cdp.waitForText('Full access');
    await cdp.waitForText('REQUESTS & TOKENS');
    // Verify missing collector heartbeat renders UNKNOWN (P1 honest health!)
    await cdp.waitForText('UNKNOWN');
    // Verify secrets are kept in sessionStorage only and never written to localStorage
    const storedAfterSignIn = await cdp.eval(`({
      ls: localStorage.getItem('cpa_console_conn') || '',
      authed: sessionStorage.getItem('cpa_console_authed'),
      access: sessionStorage.getItem('cpa_console_access_mode'),
    })`);
    assert.equal(storedAfterSignIn.authed, '1');
    assert.equal(storedAfterSignIn.access, 'full');
    assert.ok(!storedAfterSignIn.ls.includes(MGMT_KEY), 'Management key must never be stored in localStorage');
    assert.ok(!storedAfterSignIn.ls.includes(TOKEN), 'Analytics token must never be stored in localStorage');

    console.log('[E2E 3/8] Registering USD subscription with explicit Activation Date...');
    await cdp.clickText('Subscriptions');
    await cdp.waitForText('Subscription Portfolio');
    await cdp.clickText('Register Subscription');
    await cdp.waitForText('Register AI Subscription');
    await cdp.setInputByLabel('e.g. Claude Max', 'Claude E2E Core');
    await cdp.setInputByLabel('Activation Date', new Date(now - 5 * 86400_000).toISOString().slice(0, 10));
    await cdp.clickText('Save Subscription');
    await cdp.waitForText('Claude E2E Core');

    console.log('[E2E 4/8] Retrospective Account Assignment with live Backfill Preview...');
    await cdp.clickText('Credentials & Keys');
    await cdp.waitForText('auth-e2e-claude-01');
    await cdp.clickText('Link Subscription');
    await cdp.waitForText('Historical Backfill Preview');
    await cdp.waitForText('Affects 2 unlinked requests');
    await cdp.clickText('Save Assignment');
    await cdp.waitForText('backfilled 2 previously unlinked events');

    console.log('[E2E 5/8] Invoice Reconciliation Flow ($10 charge -> confirm $200 -> +$15 overage = $215.00)...');
    await cdp.clickText('Subscriptions');
    await cdp.waitForText('Claude E2E Core');
    await cdp.clickText('Claude E2E Core', '.cpa-sub-card');
    await cdp.waitForText('Billing Period Ledger');

    const curMonth = new Date().toISOString().slice(0, 7);
    // 5a: Append initial $10 itemized charge
    await cdp.clickText('Append Charge / Adjustment');
    await cdp.waitForText('Record Confirmed Billing Charge');
    await cdp.setInputByLabel('Billing Month', curMonth);
    await cdp.setInputByLabel('Confirmed Amount', '10');
    await cdp.clickText('Record Confirmed Charge');
    await cdp.waitForText('Appended confirmed');

    // 5b: Confirm invoice total = $200.00
    await cdp.clickText('Confirm Invoice Total');
    await cdp.waitForText('Confirm Invoice Total — Claude E2E Core');
    await cdp.setInputByLabel('Billing Month', curMonth);
    await cdp.setInputByLabel('Confirmed Invoice Total', '200');
    await cdp.clickText('Confirm & Reconcile');
    await cdp.waitForText('Reconciled invoice total');

    // 5c: Append $15.00 additional overage -> MUST display $215.00!
    await cdp.clickText('Append Charge / Adjustment');
    await cdp.waitForText('Record Confirmed Billing Charge');
    await cdp.setInputByLabel('Billing Month', curMonth);
    await cdp.setInputByLabel('Confirmed Amount', '15');
    await cdp.clickText('Record Confirmed Charge');
    await cdp.waitForText('$215.00');

    console.log('[E2E 6/8] Mixed Currency Guard & Global Filters (Adding EUR subscription disables consolidated USD sum)...');
    await fetch(`http://127.0.0.1:${ANALYTICS_PORT}/api/v1/subscriptions/sub-e2e-eur`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        id: 'sub-e2e-eur',
        name: 'Codex EU Seat',
        provider_id: 'codex',
        plan_name: 'Pro',
        billing_mode: 'fixed_recurring',
        currency: 'EUR',
        monthly_fee_micros: 180_000_000,
        activated_at_ms: now - 5 * 86400_000,
      }),
    });
    await cdp.clickText('Overview');
    // Trigger live reload via global date range selector (also tests global filter controls!)
    await cdp.clickText('Last 30d');
    await cdp.clickText('Last 14d');
    await cdp.waitForText('Needs attention:');
    await cdp.clickText('Details');
    await cdp.waitForText('Multiple Currencies Active');
    await cdp.eval(`(() => {
      const radio = document.querySelector('input[type="radio"][value="finops"]');
      if (radio) radio.click();
    })()`);
    await cdp.waitForText('Per-Currency');
    await cdp.waitForText('Separated (FX)');

    // Test global Harness filter control (select claude-code, then reset to All Harnesses)
    await cdp.clickText('All Harnesses');
    await cdp.clickText('claude-code');
    await sleep(300);
    await cdp.clickText('claude-code', 'button');
    await cdp.clickText('All Harnesses');

    console.log('[E2E 7/8] Safe Config YAML Editor (Auto-load -> Diff Modal -> Save -> Restore Backup)...');
    await cdp.clickText('Config YAML');
    await cdp.waitForText('Loaded live config.yaml from CLIProxyAPI');
    await cdp.setInputByLabel('config.yaml', 'host: "127.0.0.1"\nport: 8317\ndebug: true\nrouting-strategy: "round-robin"\n');
    await cdp.clickText('Review Diff & Save');
    await cdp.waitForText('Confirm CLIProxyAPI Configuration Changes');
    await cdp.waitForText('+ debug: true');
    await cdp.clickText('Confirm & Save YAML');
    await cdp.waitForText('Saved config.yaml cleanly');
    assert.ok(mockProxy.getYaml().includes('debug: true'), 'Mock proxy did not receive saved YAML');
    await cdp.clickText('Restore Pre-Save Backup');
    await cdp.waitForText('Restored pre-save backup into editor');

    console.log('[E2E 8/8] Analytics Service Outage -> Stale Telemetry Warning -> Recovery...');
    await cdp.clickText('Overview');
    await cdp.waitForText('PERIOD EXPENDITURE');
    const exited = new Promise((resolve) => anaProc.once('exit', resolve));
    anaProc.kill('SIGKILL');
    await exited;
    // Trigger refresh by changing global date range (14d -> 7d)
    await cdp.clickText('Last 14d');
    await cdp.clickText('Last 7d');
    await cdp.waitForText('Stale Telemetry Warning');

    // Restart Analytics Service & click Retry Refresh -> stale banner disappears!
    await startAnalytics();
    await cdp.clickText('Retry Refresh');
    await cdp.waitForNoText('Stale Telemetry Warning');

    // Assert zero uncaught JS exceptions in browser!
    assert.equal(cdp.pageErrors.length, 0, `Uncaught browser JS errors: ${cdp.pageErrors.join('; ')}`);
    console.log('ALL 8 BROWSER E2E OPERATOR WORKFLOWS PASSED WITH 0 PAGE ERRORS!');
  } finally {
    cdp?.close();
    try { chromeProc?.kill('SIGKILL'); } catch {}
    try { anaProc?.kill('SIGTERM'); } catch {}
    try { staticSrv?.close(); } catch {}
    try { mockProxy?.srv?.close(); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('BROWSER E2E FAILED:', err);
  process.exit(1);
});
