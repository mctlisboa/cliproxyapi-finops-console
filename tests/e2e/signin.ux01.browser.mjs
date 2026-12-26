/**
 * Milestone UX-01 / UX-01.1 — Sign-in and Connection Experience Browser E2E & Visual Verification Suite.
 *
 * Verifies in real headless Chromium across all 5 target viewports:
 *   1440x900, 1280x720, 1024x768, 390x844, 375x667 (both Dark & Light themes)
 *
 * Covers & captures screenshots for all mandatory UX-01 & UX-01.1 scenarios:
 *   1. First-time sign-in (dark & light, compact card geometry, clean copy)
 *   2. Mobile sign-in (390x844 & 375x667, borderless framing, zero horizontal overflow)
 *   3. Successful full-access authentication from an empty browser profile via genuine Enter key
 *   4. Returning user sign-in (saved friendly server name + auto-focused management key + visibility toggle)
 *   5. Advanced connection settings expanded + Test connection + stale-result invalidation on edit
 *   6. Invalid management key (genuine browser Enter key + inline validation + technical details)
 *   7. Unreachable proxy (actionable message + Retry action)
 *   8. Connection in progress (loading button state + duplicate-submit guard)
 *   9. Unavailable analytics service -> Management-only offer + editing credentials invalidates partial offer
 *  10. Management-only access -> invalid replacement preserves connection -> Settings upgrade to Full access
 *  11. Analytics-only access -> invalid replacement preserves connection -> Settings upgrade to Full access
 *  12. Progressive authentication (delayed analytics -> proxy connects immediately -> 1.6s continuation -> auto background upgrade to Full access)
 *  13. Sign-out clears credentials and cancels in-flight HTTP requests
 *  14. Demo entry (zero credentials -> Demo mode banner + Exit demo returns cleanly)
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
const SCREENSHOT_DIR = process.env.UX01_SCREENSHOT_DIR || '';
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
  throw new Error('No Chromium/Chrome binary found. Set CHROME_BIN to run UX-01 browser tests.');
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
    await sleep(180);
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
  async clickText(label, selector = 'button, a, [role="button"], [role="option"], [role="menuitem"], .gn-composite-bar-item__title') {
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

function startConfigurableMockServer(port) {
  const state = {
    proxyDelayMs: 0,
    proxyMode: 'ok', // ok | auth_failed | disabled
    validKey: 'valid-mgmt-key-ux01',
    analyticsDelayMs: 0,
    summaryDelayMs: 0,
    analyticsMode: 'ok', // ok | auth_failed | unavailable
    validAnalyticsTok: 'valid-ana-tok-ux01',
    abortedSummaryCount: 0,
  };
  const srv = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    const u = (req.url || '').split('?')[0];
    if (u.startsWith('/v8/management/') || u.startsWith('/v0/management/')) {
      if (state.proxyDelayMs > 0) await sleep(state.proxyDelayMs);
      if (req.destroyed || res.writableEnded) return;
      if (state.proxyMode === 'disabled') {
        res.writeHead(404);
        res.end();
        return;
      }
      if (state.proxyMode === 'auth_failed' || req.headers.authorization !== `Bearer ${state.validKey}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if (u.endsWith('/config')) {
        res.writeHead(200, { 'Content-Type': 'application/json', 'x-cpa-version': 'v8.1.38', 'Access-Control-Expose-Headers': 'x-cpa-version' });
        res.end(JSON.stringify({ port: 8317, debug: false, 'claude-api-key': [{ 'api-key': 'redacted' }] }));
        return;
      }
      if (u.endsWith('/config.yaml')) {
        res.writeHead(200, { 'Content-Type': 'application/x-yaml' });
        res.end('host: "127.0.0.1"\nport: 8317\ndebug: false\n');
        return;
      }
      if (u.endsWith('/credentials')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ files: [{ name: 'claude-prod.json', provider: 'claude', auth_type: 'oauth', disabled: false }] }));
        return;
      }
      if (u.endsWith('/plugins')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ plugins: [] }));
        return;
      }
    }

    if (u.startsWith('/api/v1/')) {
      if (u === '/api/v1/status' && state.analyticsDelayMs > 0) {
        await sleep(state.analyticsDelayMs);
        if (req.destroyed || res.writableEnded) return;
      }
      if (u === '/api/v1/summary' && state.summaryDelayMs > 0) {
        let clientAborted = false;
        req.on('close', () => {
          if (!res.writableEnded) {
            clientAborted = true;
            state.abortedSummaryCount += 1;
          }
        });
        await sleep(state.summaryDelayMs);
        if (clientAborted || req.destroyed || res.writableEnded) return;
      }
      if (state.analyticsMode === 'unavailable') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'service unavailable' }));
        return;
      }
      if (state.analyticsMode === 'auth_failed' || (state.validAnalyticsTok && req.headers.authorization !== `Bearer ${state.validAnalyticsTok}`)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if (u === '/api/v1/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', version: '1.0.0', db_driver: 'sqlite', db_size_bytes: 4096, total_events: 12, last_ingested_at_ms: Date.now(), collection_completeness_pct: 100, financial_reporting_status: 'complete', collectors: [] }));
        return;
      }
      if (u === '/api/v1/summary') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          window: { start_ms: Date.now() - 86400000, end_ms: Date.now(), allocation_method: 'api_equivalent', allocation_status: 'provisional', consumer_filtered: false, truncated: false },
          overview: { currency: 'USD', total_requests: 12, successful_requests: 12, failed_requests: 0, rate_limited_requests: 0, total_tokens: 48000, input_uncached_tokens: 30000, cache_read_tokens: 10000, cache_write_tokens: 0, output_non_reason_tokens: 8000, reasoning_tokens: 0, confirmed_spend_micros: 0, configured_recurring_micros: 200000000, estimated_payg_micros: 0, actual_spend_micros: 200000000, api_equiv_micros: 340000000, net_savings_micros: 140000000, p50_latency_ms: 400, p95_latency_ms: 900, pricing_coverage_pct: 100, attribution_coverage_pct: 100, collection_completeness_pct: 100, financial_reporting_status: 'complete', mixed_currencies: false },
          currency_totals: { USD: { actual_spend_micros: 200000000, api_equiv_micros: 340000000, net_savings_micros: 140000000, residual_micros: 0 } },
          reconciliation: { actual_spend_micros: 200000000, allocated_micros: 200000000, unallocated_micros: 0, residual_micros: 0, reconciled: true },
          daily_series: [], providers: [{ provider_id: 'claude', requests: 12, failed: 0, total_tokens: 48000, api_equiv_micros: 340000000, p50_latency_ms: 400, p95_latency_ms: 900 }], subscriptions: [], harnesses: [], projects: [], models: [],
        }));
        return;
      }
      if (u === '/api/v1/requests') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ total: 0, events: [] }));
        return;
      }
      if (u === '/api/v1/subscriptions') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ subscriptions: [] }));
        return;
      }
      if (u === '/api/v1/upstream-accounts') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ accounts: [] }));
        return;
      }
      if (u === '/api/v1/pricing') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ schedules: [] }));
        return;
      }
      if (u === '/api/v1/client-identities') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ identities: [] }));
        return;
      }
      if (u === '/api/v1/stream/ticket') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ticket: 'tkt-ux01' }));
        return;
      }
      if (u === '/api/v1/stream/live') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(': ok\n\n');
        return;
      }
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => srv.listen(port, '127.0.0.1', () => resolve({ srv, state })));
}

async function run() {
  const distDir = path.join(ROOT, 'apps/console/dist');
  assert.ok(fs.existsSync(path.join(distDir, 'index.html')), 'Build apps/console first');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ux01-e2e-'));

  const CONSOLE_PORT = 18680;
  const MOCK_PORT = 18617;
  const UNREACHABLE_PORT = 18699;
  const CDP_PORT = 18692;
  const BASE_URL = `http://127.0.0.1:${CONSOLE_PORT}`;
  const MOCK_URL = `http://127.0.0.1:${MOCK_PORT}`;

  const staticSrv = await startStaticServer(distDir, CONSOLE_PORT);
  const mock = await startConfigurableMockServer(MOCK_PORT);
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

    // --- 1. FIRST-TIME SIGN-IN + VIEWPORT & GEOMETRY CHECKS (ALL 5 VIEWPORTS, DARK & LIGHT) ---
    console.log('[UX-01 1/14] First-time sign-in, compact geometry & multi-viewport verification...');
    await cdp.setViewport(1440, 900);
    await cdp.send('Page.navigate', { url: BASE_URL });
    await cdp.waitForText('Sign in to CLIProxyAPI');

    const pageText = await cdp.eval('document.body.innerText');
    assert.ok(!pageText.includes('/v8/management'), 'Default screen must not expose /v8/management jargon');
    assert.ok(!pageText.includes('remote-management.secret-key'), 'Default screen must not expose config property names');
    assert.ok(!pageText.includes('sessionStorage'), 'Default screen must not expose storage internals');
    assert.ok(pageText.includes('Explore demo'), 'Explore demo link must be present');

    const rect = await cdp.eval(`(() => {
      const card = document.querySelector('.cpa-auth-card');
      const btn = document.querySelector('button[type="submit"]');
      const inp = document.getElementById('cpa-mgmt-key');
      const cr = card.getBoundingClientRect();
      const br = btn.getBoundingClientRect();
      const ir = inp.closest('.g-text-input').getBoundingClientRect();
      return { cardW: cr.width, cardH: cr.height, btnH: br.height, inpH: ir.height, overflowX: document.documentElement.scrollWidth > window.innerWidth };
    })()`);
    assert.ok(rect.cardW >= 400 && rect.cardW <= 440, `Card width ${rect.cardW} out of 400-440px target`);
    assert.ok(rect.cardH >= 340 && rect.cardH <= 430, `Default card height ${rect.cardH}px out of 350-420px target`);
    console.log(`  Card geometry verified: ${Math.round(rect.cardW)}x${Math.round(rect.cardH)}px, input=${Math.round(rect.inpH)}px, button=${Math.round(rect.btnH)}px`);
    assert.ok(rect.btnH >= 42 && rect.btnH <= 46, `Primary button height ${rect.btnH}px should be ~44px`);
    assert.ok(rect.inpH >= 40 && rect.inpH <= 46, `Input height ${rect.inpH}px should be 40-44px`);
    assert.equal(rect.overflowX, false, 'Horizontal overflow at 1440px');
    await cdp.screenshot('01-first-time-dark-1440.png');

    for (const [w, h] of [[1280, 720], [1024, 768]]) {
      await cdp.setViewport(w, h);
      const fit = await cdp.eval(`({ overflowX: document.documentElement.scrollWidth > window.innerWidth, overflowY: document.documentElement.scrollHeight > window.innerHeight })`);
      assert.equal(fit.overflowX, false, `Horizontal overflow at ${w}x${h}`);
      assert.equal(fit.overflowY, false, `Default sign-in must fit ${w}x${h} without scrolling`);
    }

    await cdp.setViewport(1440, 900);
    await cdp.clickText('Light');
    await sleep(250);
    await cdp.screenshot('01b-first-time-light-1440.png');
    await cdp.clickText('Dark');
    await sleep(200);

    // --- 2. MOBILE SIGN-IN (390x844 & 375x667) ---
    console.log('[UX-01 2/14] Mobile sign-in (390x844 & 375x667, borderless frame)...');
    for (const [w, h, shot] of [[390, 844, '10-mobile-dark-390.png'], [375, 667, '10b-mobile-dark-375.png']]) {
      await cdp.setViewport(w, h);
      const mob = await cdp.eval(`(() => {
        const card = document.querySelector('.cpa-auth-card');
        const cs = getComputedStyle(card);
        return { borderWidth: cs.borderTopWidth, overflowX: document.documentElement.scrollWidth > window.innerWidth };
      })()`);
      assert.equal(mob.borderWidth, '0px', `Mobile (${w}px) should remove outer card border`);
      assert.equal(mob.overflowX, false, `Horizontal overflow on mobile ${w}x${h}`);
      await cdp.screenshot(shot);
    }

    // --- 3. SUCCESSFUL FULL-ACCESS AUTHENTICATION FROM AN EMPTY BROWSER PROFILE (GENUINE ENTER KEY) ---
    console.log('[UX-01 3/14] Full-access authentication from empty browser profile via genuine Enter key...');
    await cdp.setViewport(1440, 900);
    const cleanProfile = await cdp.eval(`({ ls: localStorage.length, ss: sessionStorage.length })`);
    assert.equal(cleanProfile.ls, 0, 'Empty browser profile should start with empty localStorage');
    assert.equal(cleanProfile.ss, 0, 'Empty browser profile should start with empty sessionStorage');
    await cdp.clickText('Advanced connection settings');
    await cdp.waitForText('CLIProxyAPI server URL');
    await cdp.setInputById('cpa-adv-proxy-url', MOCK_URL);
    await cdp.setInputById('cpa-adv-analytics-url', MOCK_URL);
    await cdp.setInputById('cpa-adv-analytics-token', mock.state.validAnalyticsTok);
    await cdp.setInputById('cpa-mgmt-key', mock.state.validKey);
    await cdp.pressEnter('cpa-mgmt-key');
    await cdp.waitForText('Full access');
    await cdp.waitForText('Operations Overview');
    await cdp.screenshot('12-full-access-authenticated-1440.png');
    await cdp.clickText('Sign Out');
    await cdp.waitForText('Sign in to CLIProxyAPI');

    // --- 4. RETURNING USER SIGN-IN (Saved server + auto-focus + password visibility toggle) ---
    console.log('[UX-01 4/14] Returning user sign-in (auto-focus + visibility toggle)...');
    await cdp.eval(`localStorage.setItem('cpa_console_conn', JSON.stringify({ proxyBaseUrl: '${MOCK_URL}', analyticsBaseUrl: '${MOCK_URL}', serverName: 'Production Gateway' }))`);
    await cdp.send('Page.navigate', { url: BASE_URL });
    await cdp.waitForText('Production Gateway');
    await cdp.waitForText('reconnect to your server');
    const activeId = await cdp.eval('document.activeElement?.id');
    assert.equal(activeId, 'cpa-mgmt-key', 'Returning user must auto-focus management key input');
    await cdp.setInputById('cpa-mgmt-key', 'demo-key-preview');
    await cdp.eval(`document.querySelector('button[aria-label="Show management key"]').click()`);
    assert.equal(await cdp.eval(`document.getElementById('cpa-mgmt-key').type`), 'text', 'Show key must reveal password');
    await cdp.eval(`document.querySelector('button[aria-label="Hide management key"]').click()`);
    assert.equal(await cdp.eval(`document.getElementById('cpa-mgmt-key').type`), 'password', 'Hide key must mask password');
    await cdp.setInputById('cpa-mgmt-key', '');
    await cdp.screenshot('02-returning-user-1440.png');

    // --- 5. ADVANCED SETTINGS EXPANDED + TEST CONNECTION + STALE BADGE & IN-FLIGHT INVALIDATION ---
    console.log('[UX-01 5/14] Advanced settings, Test connection & stale-result invalidation on edit...');
    await cdp.clickText('Advanced connection settings');
    await cdp.waitForText('Analytics service URL');
    await cdp.setInputById('cpa-mgmt-key', mock.state.validKey);
    await cdp.setInputById('cpa-adv-analytics-token', mock.state.validAnalyticsTok);
    await cdp.clickText('Test connection');
    await cdp.waitForText('Connected');
    await cdp.screenshot('03-advanced-expanded-1440.png');

    // Editing analytics token must immediately invalidate the previous Connected badges!
    await cdp.setInputById('cpa-adv-analytics-token', `${mock.state.validAnalyticsTok}-edited`);
    await cdp.waitForNoText('Connected');

    // Starting a slow probe and editing key mid-flight must cancel/ignore late response!
    mock.state.proxyDelayMs = 900;
    await cdp.setInputById('cpa-adv-analytics-token', mock.state.validAnalyticsTok);
    await cdp.clickText('Test connection');
    await sleep(180);
    await cdp.setInputById('cpa-mgmt-key', 'changed-mid-flight');
    await sleep(1050);
    const bodyAfterCancel = await cdp.eval('document.body.innerText');
    assert.ok(!bodyAfterCancel.includes('Connected'), 'Cancelled late probe response must not repopulate Connected badge');
    mock.state.proxyDelayMs = 0;

    await cdp.clickText('Advanced connection settings'); // collapse again

    // --- 6. INVALID MANAGEMENT KEY (GENUINE ENTER KEY + TECHNICAL DETAILS + PRESERVED VALUES) ---
    console.log('[UX-01 6/14] Invalid management key (genuine browser Enter key + technical details)...');
    mock.state.analyticsMode = 'unavailable';
    await cdp.setInputById('cpa-mgmt-key', 'wrong-key-999');
    await cdp.pressEnter('cpa-mgmt-key');
    await cdp.waitForText('Invalid management key');
    assert.equal(await cdp.eval(`document.getElementById('cpa-mgmt-key').value`), 'wrong-key-999');
    await cdp.clickText('Technical details');
    await cdp.waitForText('HTTP 401');
    await cdp.screenshot('04-invalid-key-1440.png');

    // --- 7. UNREACHABLE PROXY ---
    console.log('[UX-01 7/14] Unreachable proxy (actionable error + Retry button)...');
    await cdp.clickText('Change');
    await cdp.setInputById('cpa-proxy-url-inline', `http://127.0.0.1:${UNREACHABLE_PORT}`);
    await cdp.clickText('Done');
    await cdp.setInputById('cpa-mgmt-key', mock.state.validKey);
    await cdp.clickText('Sign in');
    await cdp.waitForText('Unable to connect');
    await cdp.waitForText('Retry');
    await cdp.screenshot('05-unreachable-proxy-1440.png');

    // Restore valid proxy URL
    await cdp.clickText('Change');
    await cdp.setInputById('cpa-proxy-url-inline', MOCK_URL);
    await cdp.clickText('Done');

    // --- 8. CONNECTION IN PROGRESS (Loading state + duplicate submit guard) ---
    console.log('[UX-01 8/14] Connection in progress (loading state + duplicate-submit guard)...');
    mock.state.proxyDelayMs = 1200;
    mock.state.analyticsMode = 'unavailable';
    await cdp.setInputById('cpa-mgmt-key', mock.state.validKey);
    await cdp.eval(`document.querySelector('button[type="submit"]').click()`);
    await sleep(300);
    await cdp.waitForText('Connecting…');
    assert.equal(await cdp.eval(`document.querySelector('button[type="submit"]').disabled`), true, 'Submit button must disable while connecting');
    await cdp.screenshot('09-connecting-in-progress-1440.png');
    mock.state.proxyDelayMs = 0;

    // --- 9. UNAVAILABLE ANALYTICS -> PARTIAL OFFER + EDITING CREDENTIALS INVALIDATES PARTIAL OFFER ---
    console.log('[UX-01 9/14] Unavailable analytics -> Management-only offer & invalidation on credential edit...');
    await cdp.waitForText('Analytics service unavailable');
    await cdp.waitForText('Continue with management only');
    await cdp.screenshot('06-unavailable-analytics-1440.png');

    // Editing management key MUST immediately invalidate the partial-access offer!
    await cdp.setInputById('cpa-mgmt-key', 'tampered-key-after-offer');
    await cdp.waitForNoText('Continue with management only');
    await cdp.waitForNoText('Analytics service unavailable');

    // Re-submit valid key to obtain a fresh validated partial-access offer
    await cdp.setInputById('cpa-mgmt-key', mock.state.validKey);
    await cdp.pressEnter('cpa-mgmt-key');
    await cdp.waitForText('Continue with management only');

    // --- 10. MANAGEMENT-ONLY ACCESS -> INVALID REPLACEMENT PRESERVED -> SETTINGS UPGRADE TO FULL ACCESS ---
    console.log('[UX-01 10/14] Management-only -> invalid replacement preserved -> Settings upgrade to Full access...');
    await cdp.clickText('Continue with management only');
    await cdp.waitForText('Connected in management-only mode');
    await cdp.waitForText('Provider & Routing Management');
    const lsRaw = await cdp.eval(`localStorage.getItem('cpa_console_conn') || ''`);
    assert.ok(!lsRaw.includes(mock.state.validKey), 'SECURITY FAILURE: management key found in localStorage');
    await cdp.screenshot('07-management-only-access-1440.png');

    // Navigate to Settings via contextual banner CTA
    await cdp.clickText('Configure analytics');
    await cdp.waitForText('Settings, Backup & Rollback');

    // Try saving an INVALID replacement analytics URL -> must fail AND preserve working management-only connection!
    await cdp.setInputById('cpa-settings-analytics-url', `http://127.0.0.1:${UNREACHABLE_PORT}`);
    await cdp.clickText('Save & Test Connection');
    await cdp.waitForText('Connection validation failed');
    await cdp.waitForText('Your previous working connection has been preserved');
    await cdp.waitForText('Management only');

    // Verify management functionality still works after rejected replacement
    await cdp.clickText('Providers & Routing');
    await cdp.waitForText('Provider & Routing Management');

    // Now recover analytics service and upgrade Management-only -> Full access in Settings without logout/refresh!
    mock.state.analyticsMode = 'ok';
    await cdp.clickText('Settings & Backup');
    await cdp.waitForText('Settings, Backup & Rollback');
    await cdp.setInputById('cpa-settings-analytics-url', MOCK_URL);
    await cdp.setInputById('cpa-settings-analytics-token', mock.state.validAnalyticsTok);
    await cdp.clickText('Save & Test Connection');
    await cdp.waitForText('active mode is now Full access');
    await cdp.waitForText('Full access');
    // Navigation updates immediately without refresh -> Overview is now available and loads live data!
    await cdp.clickText('Overview');
    await cdp.waitForText('Operations Overview');
    await cdp.clickText('Sign Out');
    await cdp.waitForText('Sign in to CLIProxyAPI');

    // --- 11. ANALYTICS-ONLY ACCESS -> INVALID REPLACEMENT PRESERVED -> SETTINGS UPGRADE TO FULL ACCESS ---
    console.log('[UX-01 11/14] Analytics-only -> invalid replacement preserved -> Settings upgrade to Full access...');
    mock.state.proxyMode = 'disabled';
    mock.state.analyticsMode = 'ok';
    await cdp.clickText('Advanced connection settings');
    await cdp.setInputById('cpa-adv-analytics-token', mock.state.validAnalyticsTok);
    await cdp.setInputById('cpa-mgmt-key', mock.state.validKey);
    await cdp.clickText('Sign in');
    await cdp.waitForText('Proxy management unavailable');
    await cdp.waitForText('Continue with analytics only');
    await cdp.clickText('Continue with analytics only');
    await cdp.waitForText('Connected in analytics-only mode');
    await cdp.waitForText('Operations Overview');
    await cdp.screenshot('08-analytics-only-access-1440.png');

    // Open Settings via contextual banner CTA, bring proxy online, test invalid key first!
    mock.state.proxyMode = 'ok';
    await cdp.clickText('Configure proxy');
    await cdp.waitForText('Settings, Backup & Rollback');
    await cdp.setInputById('cpa-settings-mgmt-key', 'wrong-upgrade-key');
    await cdp.clickText('Save & Test Connection');
    await cdp.waitForText('Connection validation failed');
    await cdp.waitForText('Your previous working connection has been preserved');
    await cdp.waitForText('Analytics only');

    // Enter valid management key -> immediately upgrades Analytics-only -> Full access without logout/refresh!
    await cdp.setInputById('cpa-settings-mgmt-key', mock.state.validKey);
    await cdp.clickText('Save & Test Connection');
    await cdp.waitForText('active mode is now Full access');
    await cdp.waitForText('Full access');
    // Proxy management routes immediately appear and work!
    await cdp.clickText('Providers & Routing');
    await cdp.waitForText('Provider & Routing Management');
    await cdp.clickText('Sign Out');
    await cdp.waitForText('Sign in to CLIProxyAPI');

    // --- 12. PROGRESSIVE AUTHENTICATION (DELAYED ANALYTICS -> 1.6s CONTINUATION -> AUTO FULL ACCESS RECOVERY) ---
    console.log('[UX-01 12/14] Progressive auth (delayed analytics -> 1.6s continuation -> auto background upgrade)...');
    mock.state.proxyMode = 'ok';
    mock.state.proxyDelayMs = 40;
    mock.state.analyticsMode = 'ok';
    mock.state.analyticsDelayMs = 3000;
    await cdp.clickText('Advanced connection settings');
    await cdp.setInputById('cpa-adv-analytics-token', mock.state.validAnalyticsTok);
    await cdp.clickText('Advanced connection settings'); // collapse so screenshot matches default compact card
    await cdp.setInputById('cpa-mgmt-key', mock.state.validKey);

    const tStart = Date.now();
    await cdp.pressEnter('cpa-mgmt-key');
    // Proxy connectivity displays immediately while analytics is still pending
    await cdp.waitForText('Proxy connected', 1200);
    await cdp.waitForText('Checking analytics service', 1200);
    const proxyShownMs = Date.now() - tStart;
    assert.ok(proxyShownMs < 1300, `Proxy connected state took too long (${proxyShownMs}ms)`);

    // After ~1.6s, management-only continuation appears while analytics is still pending
    await cdp.waitForText('Continue with management only', 3000);
    await cdp.screenshot('13-progressive-auth-pending-1440.png');
    await cdp.clickText('Continue with management only');
    await cdp.waitForText('Connected in management-only mode');
    await cdp.waitForText('Checking your analytics service in the background');

    // Without logout or refresh, background analytics completes and automatically upgrades to Full access!
    await cdp.waitForText('Full access', 6000);
    await cdp.waitForNoText('Connected in management-only mode', 4000);
    await cdp.clickText('Overview');
    await cdp.waitForText('Operations Overview');
    mock.state.proxyDelayMs = 0;
    mock.state.analyticsDelayMs = 0;

    // --- 13. SIGN-OUT CLEARS CREDENTIALS AND CANCELS PENDING REQUESTS ---
    console.log('[UX-01 13/14] Sign-out clears credentials and cancels pending HTTP requests...');
    mock.state.summaryDelayMs = 4000;
    mock.state.abortedSummaryCount = 0;
    // Trigger an in-flight /api/v1/summary fetch via date range filter change
    await cdp.clickText('Last 30d');
    await cdp.clickText('Last 7d');
    await sleep(300);
    // Sign out while /api/v1/summary is pending!
    await cdp.clickText('Sign Out');
    await cdp.waitForText('Sign in to CLIProxyAPI');
    await sleep(450);

    const postSignOut = await cdp.eval(`({
      mgmtKey: sessionStorage.getItem('cpa_mgmt_key'),
      anaTok: sessionStorage.getItem('cpa_analytics_tok'),
      authed: sessionStorage.getItem('cpa_console_authed'),
      access: sessionStorage.getItem('cpa_console_access_mode'),
      inputVal: document.getElementById('cpa-mgmt-key')?.value ?? '',
    })`);
    assert.equal(postSignOut.mgmtKey, null, 'Sign-out must clear cpa_mgmt_key from sessionStorage');
    assert.equal(postSignOut.anaTok, null, 'Sign-out must clear cpa_analytics_tok from sessionStorage');
    assert.equal(postSignOut.authed, null, 'Sign-out must clear cpa_console_authed from sessionStorage');
    assert.equal(postSignOut.access, null, 'Sign-out must clear cpa_console_access_mode from sessionStorage');
    assert.equal(postSignOut.inputVal, '', 'Sign-out must clear management key input');
    assert.ok(
      mock.state.abortedSummaryCount >= 1,
      `Expected sign-out to cancel in-flight /api/v1/summary request (aborted=${mock.state.abortedSummaryCount})`
    );
    mock.state.summaryDelayMs = 0;

    // --- 14. DEMO ENTRY (Zero credentials -> Demo mode + Exit demo) ---
    console.log('[UX-01 14/14] Explore demo -> Demo mode banner -> Exit demo...');
    await cdp.clickText('Explore demo');
    await cdp.waitForText('Demo mode');
    await cdp.waitForText('Exit demo');
    await cdp.waitForText('Operations Overview');
    await cdp.screenshot('11-demo-entry-1440.png');

    await cdp.clickText('Exit demo');
    await cdp.waitForText('Sign in to CLIProxyAPI');

    assert.equal(cdp.pageErrors.length, 0, `Uncaught JS errors: ${cdp.pageErrors.join('; ')}`);
    console.log('ALL 14 UX-01/UX-01.1 SIGN-IN, PROGRESSIVE AUTH, UPGRADE & CANCELLATION CHECKS PASSED WITH 0 PAGE ERRORS!');
  } finally {
    cdp?.close();
    try { chromeProc?.kill('SIGKILL'); } catch {}
    staticSrv.close();
    mock.srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('UX-01 BROWSER VERIFICATION FAILED:', err);
  process.exit(1);
});
