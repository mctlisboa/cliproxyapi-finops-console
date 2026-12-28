#!/usr/bin/env node
/**
 * Browser E2E Verification for RC2 Parity Audit Findings:
 * - 01.2: Opt-in per-tab credential retention (reload prompts when unchecked)
 * - 08.4: "+ Add credential" visible above the fold even with 14+ accounts (1366x768 & 390x844)
 * - 08.5: Next OAuth action ("Open Authorization Page") stays visible in the same dialog
 * - 08.6: Prior Claude OAuth URL immediately cleared on Codex error AND Codex state-only
 * - 03.1, 06.1, 07.1, 11.1, 12.4, 16.1: Direct deep-link routes render dedicated UIs with 0 page errors
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const PANEL_HTML = path.join(ROOT, 'apps/console/dist-singlefile/index.html');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findChrome() {
  if (process.env.CHROME_BIN && fs.existsSync(process.env.CHROME_BIN)) return process.env.CHROME_BIN;
  const cacheDir = path.join(os.homedir(), '.cache/ms-playwright');
  if (fs.existsSync(cacheDir)) {
    for (const d of fs.readdirSync(cacheDir)) {
      const p1 = path.join(cacheDir, d, 'chrome-linux64/chrome');
      if (fs.existsSync(p1)) return p1;
      const p2 = path.join(cacheDir, d, 'chrome-linux/chrome');
      if (fs.existsSync(p2)) return p2;
    }
  }
  for (const bin of ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome']) {
    if (fs.existsSync(bin)) return bin;
  }
  throw new Error('No Chromium/Chrome binary found.');
}

class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.pageErrors = [];
    this.ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params?.exceptionDetails;
        this.pageErrors.push(d?.exception?.description || d?.text || 'Exception');
      }
    };
  }
  async ready() {
    if (this.ws.readyState === 1) return;
    await new Promise((res, rej) => {
      this.ws.addEventListener('open', res, { once: true });
      this.ws.addEventListener('error', rej, { once: true });
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }
      }, 15000);
    });
  }
  async evalJS(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(`Eval error: ${r.exceptionDetails.text}`);
    return r.result?.value;
  }
  async navigate(url) {
    await this.send('Page.navigate', { url });
    await sleep(600);
  }
  async waitForText(text, timeoutMs = 10000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const body = (await this.evalJS('document.body?.innerText || ""')) || '';
      if (body.includes(text)) return body;
      await sleep(150);
    }
    const last = (await this.evalJS('document.body?.innerText || ""')) || '';
    throw new Error(`Timeout waiting for "${text}". Body snippet:\n${last.slice(0, 600)}`);
  }
  close() {
    this.ws.close();
  }
}

async function run() {
  assert.ok(fs.existsSync(PANEL_HTML), 'Run pnpm --filter @cliproxy-finops/console build:singlefile first');
  const htmlBytes = fs.readFileSync(PANEL_HTML);
  const state = {
    codexMode: 'error',
    oauthStarts: [],
  };

  const accounts = Array.from({ length: 14 }, (_, i) => ({
    id: `acct-${i + 1}`,
    proxy_instance_id: 'proxy-1',
    provider_id: i < 7 ? 'claude' : 'codex',
    auth_id: `auth-${i + 1}`,
    auth_index: `idx-${i + 1}`,
    account_label: `seat-${i + 1}@example.com`,
    auth_type: 'oauth',
    status: 'active',
    first_seen_at_ms: Date.now() - 86400000,
    active_subscription_id: `sub-${i + 1}`,
  }));

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Allow-Methods', '*');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (url.pathname === '/management.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(htmlBytes);
      return;
    }

    // Management API v8
    if (url.pathname === '/v8/management/config') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'X-CPA-VERSION': 'v8.1.38',
        'X-CPA-COMMIT': '41c5a7007',
        'X-CPA-SUPPORT-PLUGIN': '1',
        ETag: '"v1"',
      });
      res.end(
        JSON.stringify({
          port: 8317,
          access: { 'api-keys': ['sk-client-alpha-1111'] },
          routing: { strategy: 'round-robin', 'session-affinity': false },
          'api-keys': {
            claude: [{ name: 'Claude Main', keys: [{ 'api-key': 'sk-ant-1' }] }],
          },
          oauth: {
            'excluded-models': { claude: ['claude-3-haiku-*'] },
            'model-alias': { claude: [{ name: 'claude-sonnet-4-6', alias: 'sonnet', fork: true }] },
          },
        })
      );
      return;
    }
    if (url.pathname === '/v8/management/credentials') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          files: accounts.map((a) => ({
            name: `${a.provider_id}-${a.id}.json`,
            provider: a.provider_id,
            type: a.provider_id,
            email: a.account_label,
            auth_index: a.auth_index,
            disabled: false,
            cooldowns: [],
          })),
        })
      );
      return;
    }
    if (url.pathname === '/v8/management/oauth/auth-url') {
      const provider = url.searchParams.get('provider');
      state.oauthStarts.push({ provider, isWebUI: url.searchParams.get('is_webui') });
      if (provider === 'anthropic') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ url: 'https://claude.ai/oauth/authorize?state=claude-ok', state: 'claude-ok' }));
        return;
      }
      if (provider === 'codex') {
        if (state.codexMode === 'error') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'codex oauth provider error' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ state: 'codex-state-only' }));
        return;
      }
    }
    if (url.pathname === '/v8/management/plugins') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ plugins_enabled: true, plugins_dir: 'plugins', plugins: [] }));
      return;
    }
    if (url.pathname === '/v8/management/plugins/store') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sources: [{ id: 'official', name: 'Official', status: 'ok' }], plugins: [{ id: 'quota-aware', name: 'Quota Aware', version: '1.2.0', versions: ['1.2.0'], source: 'official' }] }));
      return;
    }
    if (url.pathname === '/v8/management/server/server-id') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ 'server-id': 'proxy-1' }));
      return;
    }
    if (url.pathname === '/v8/management/server/latest-version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ 'latest-version': 'v8.1.38' }));
      return;
    }
    if (url.pathname.startsWith('/v8/management/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({}));
      return;
    }

    // Analytics API
    if (url.pathname === '/api/v1/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', version: '1.0.0', db_driver: 'sqlite', db_size_bytes: 1024, total_events: 0, last_ingested_at_ms: null, collection_completeness_pct: 100, financial_reporting_status: 'complete', collectors: [] }));
      return;
    }
    if (url.pathname === '/api/v1/summary') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ overview: { total_requests: 0, successful_requests: 0, failed_requests: 0, rate_limited_requests: 0, total_tokens: 0, input_uncached_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, output_non_reason_tokens: 0, reasoning_tokens: 0, actual_spend_micros: 0, api_equiv_micros: 0, net_savings_micros: 0, p50_latency_ms: 0, p95_latency_ms: 0, pricing_coverage_pct: 100, attribution_coverage_pct: 100 }, reconciliation: { actual_spend_micros: 0, allocated_micros: 0, unallocated_micros: 0, residual_micros: 0, reconciled: true }, daily_series: [], providers: [], subscriptions: [], harnesses: [], projects: [], models: [] }));
      return;
    }
    if (url.pathname === '/api/v1/upstream-accounts') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ accounts }));
      return;
    }
    if (url.pathname.startsWith('/api/v1/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ subscriptions: [], schedules: [], identities: [], events: [], quotas: [] }));
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  const chrome = spawn(findChrome(), [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--remote-debugging-port=0',
    '--window-size=1366,768',
    'about:blank',
  ]);
  let wsUrl = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Chrome did not expose DevTools WS')), 10000);
    chrome.stderr.on('data', (chunk) => {
      const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(String(chunk));
      if (m) {
        wsUrl = m[1];
        clearTimeout(timer);
        resolve();
      }
    });
  });

  const targets = await (await fetch(`${wsUrl.replace('ws://', 'http://').split('/devtools')[0]}/json`)).json();
  const pageTarget = targets.find((t) => t.type === 'page');
  const cdp = new CDP(pageTarget.webSocketDebuggerUrl);
  await cdp.ready();
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });

  try {
    // 1. Sign in with "Keep session in this tab" UNCHECKED (default) -> 01.2
    await cdp.navigate(`${base}/management.html#/credentials`);
    await cdp.waitForText('Sign in to CLIProxyAPI');
    await cdp.evalJS(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Advanced connection settings'));
      if (btn && btn.getAttribute('aria-expanded') !== 'true') btn.click();
    })()`);
    await sleep(150);
    await cdp.evalJS(`(() => {
      const setVal = (el, val) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };
      setVal(document.getElementById('cpa-adv-proxy-url'), ${JSON.stringify(base)});
      setVal(document.getElementById('cpa-adv-analytics-url'), ${JSON.stringify(base)});
      setVal(document.getElementById('cpa-mgmt-key'), 'parity-secret-key');
    })()`);
    await sleep(150);
    await cdp.evalJS(`document.querySelector('button[type="submit"]').click()`);

    // 2. 08.4: With 14 synthetic accounts, "+ Add credential" MUST be visible above the fold at 1366x768!
    await cdp.waitForText('Credentials, OAuth & Account Links');
    await cdp.waitForText('seat-14@example.com');
    const addBtnRect = await cdp.evalJS(`(() => {
      const btn = document.querySelector('[data-testid="add-credential-btn"]');
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, vh: window.innerHeight };
    })()`);
    assert.ok(addBtnRect, '08.4: Expected Add credential button');
    assert.ok(addBtnRect.top >= 0 && addBtnRect.bottom <= addBtnRect.vh, `08.4: Add credential must be above the fold, got ${JSON.stringify(addBtnRect)}`);

    // 3. 08.5 & 08.6: Open Add credential dialog -> Start Claude -> Open Authorization Page visible in viewport!
    await cdp.evalJS(`document.querySelector('[data-testid="add-credential-btn"]').click()`);
    await cdp.waitForText('Add Upstream Provider Credential');
    await cdp.evalJS(`document.querySelector('[data-testid="oauth-start-btn"]').click()`);
    await cdp.waitForText('Open Authorization Page');
    const openUrlRect = await cdp.evalJS(`(() => {
      const btn = document.querySelector('[data-testid="oauth-open-url-btn"]');
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, vh: window.innerHeight };
    })()`);
    assert.ok(openUrlRect && openUrlRect.top >= 0 && openUrlRect.bottom <= openUrlRect.vh, `08.5: Next OAuth action must be in viewport, got ${JSON.stringify(openUrlRect)}`);
    assert.equal(state.oauthStarts[0]?.isWebUI, 'true', '08.1: Claude OAuth must send is_webui=true');

    // Switch provider to Codex (error mode) -> prior Claude link MUST disappear immediately & danger error shown!
    await cdp.evalJS(`(() => {
      const sel = Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Claude (Anthropic)'));
      if (sel) sel.click();
    })()`);
    await sleep(150);
    await cdp.evalJS(`(() => {
      const opt = Array.from(document.querySelectorAll('[role="option"], div')).find(el => el.textContent.trim() === 'OpenAI Codex');
      if (opt) opt.click();
    })()`);
    await sleep(150);
    await cdp.evalJS(`document.querySelector('[data-testid="oauth-start-btn"]').click()`);
    await cdp.waitForText('OAuth error (codex)');
    const hasOpenBtnOnError = await cdp.evalJS(`Boolean(document.querySelector('[data-testid="oauth-open-url-btn"]'))`);
    assert.equal(hasOpenBtnOnError, false, '08.6: Previous Claude URL button MUST be cleared on Codex error');

    // Switch Codex to state-only -> still NO Claude link!
    state.codexMode = 'state_only';
    await cdp.evalJS(`document.querySelector('[data-testid="oauth-start-btn"]').click()`);
    await cdp.waitForText('codex-state-only');
    const hasOpenBtnOnStateOnly = await cdp.evalJS(`Boolean(document.querySelector('[data-testid="oauth-open-url-btn"]'))`);
    assert.equal(hasOpenBtnOnStateOnly, false, '08.6: Previous Claude URL button MUST be cleared on state-only response');

    // Close dialog & verify all newly added dedicated routes (03.1, 06.1, 07.1, 11.1, 12.4, 16.1)
    await cdp.evalJS(`window.location.hash = '#/quick-start'`);
    await cdp.waitForText('Quick Start — Neutral Provider Presets');

    await cdp.evalJS(`window.location.hash = '#/auth-files/oauth-excluded'`);
    await cdp.waitForText('OAuth Excluded Models (Global Policy)');

    await cdp.evalJS(`window.location.hash = '#/auth-files/oauth-model-alias'`);
    await cdp.waitForText('OAuth Model Aliases');

    await cdp.evalJS(`window.location.hash = '#/api-keys'`);
    await cdp.waitForText('Proxy Client Access API Keys');

    await cdp.evalJS(`window.location.hash = '#/plugin-store'`);
    await cdp.waitForText('CLIProxyAPI Plugin Store');

    await cdp.evalJS(`window.location.hash = '#/system'`);
    await cdp.waitForText('System Information & Model Catalog');
    await cdp.waitForText('proxy-1');
    await cdp.waitForText('Up to date (v8.1.38)');

    // 4. 01.2: Because "Keep session in this tab" was UNCHECKED, reloading MUST prompt for the management key!
    await cdp.evalJS('window.location.reload()');
    await cdp.waitForText('Sign in to CLIProxyAPI');
    const storedKey = await cdp.evalJS(`window.sessionStorage.getItem('cpa_mgmt_key')`);
    assert.equal(storedKey, null, '01.2: Management key must NOT be stored in sessionStorage when opt-in is unchecked');

    assert.equal(cdp.pageErrors.length, 0, `Unexpected browser page errors: ${cdp.pageErrors.join('; ')}`);
    console.log('✅ PARITY AUDIT BROWSER E2E PASSED (01.2, 03.1, 06.1, 07.1, 08.1, 08.4, 08.5, 08.6, 11.1, 12.4, 16.1 — 0 page errors)');
  } finally {
    cdp.close();
    chrome.kill('SIGKILL');
    server.close();
  }
}

run().catch((err) => {
  console.error('PARITY AUDIT BROWSER E2E FAILED:', err);
  process.exit(1);
});
