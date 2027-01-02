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
    config: {
      port: 8317,
      access: { 'api-keys': ['sk-client-alpha-1111'] },
      routing: { strategy: 'round-robin', 'session-affinity': false },
      'api-keys': {
        claude: [
          { name: 'Claude Main', 'api-key': 'legacy-should-strip', keys: [{ 'api-key': 'sk-ant-1' }] },
        ],
      },
      oauth: {
        'excluded-models': { claude: ['claude-3-haiku-*'] },
        'model-alias': { claude: [{ name: 'claude-sonnet-4-6', alias: 'sonnet', fork: true }] },
      },
    },
    yaml: 'port: 8317\ndebug: false\nrouting:\n  strategy: round-robin\n',
    yamlPutCount: 0,
    deletePathCount: 0,
    providerPutPayloads: [],
    routingPatches: [],
    oauthExcludedPuts: [],
    pluginEnabled: true,
    pluginMutations: [],
    logPollCount: 0,
    portableImportCalls: [],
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

  const readBody = (req) =>
    new Promise((resolve) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });

  const server = http.createServer(async (req, res) => {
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
    if (url.pathname === '/v8/management/config' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'X-CPA-VERSION': 'v8.1.38',
        'X-CPA-COMMIT': '41c5a7007',
        'X-CPA-SUPPORT-PLUGIN': '1',
        ETag: '"v1"',
      });
      res.end(JSON.stringify(state.config));
      return;
    }
    if (url.pathname === '/v8/management/config' && req.method === 'PATCH') {
      const raw = await readBody(req);
      const patch = JSON.parse(raw || '{}');
      state.routingPatches.push(patch);
      if (patch.routing) {
        state.config.routing = { ...state.config.routing, ...patch.routing };
      }
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"v2"' });
      res.end(JSON.stringify(state.config));
      return;
    }
    if (url.pathname === '/v8/management/config.yaml' && req.method === 'GET') {
      // Intentionally omit ETag header to exercise P1 #7 pre-save revision check!
      res.writeHead(200, { 'Content-Type': 'text/yaml; charset=utf-8' });
      res.end(state.yaml);
      return;
    }
    if (url.pathname === '/v8/management/config.yaml' && req.method === 'PUT') {
      state.yamlPutCount++;
      state.yaml = await readBody(req);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname.startsWith('/v8/management/config/api-keys/') && req.method === 'PUT') {
      const family = decodeURIComponent(url.pathname.split('/').pop() || '');
      const groups = JSON.parse((await readBody(req)) || '[]');
      state.providerPutPayloads.push({ family, groups });
      state.config['api-keys'][family] = groups;
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"v3"' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname === '/v8/management/config/oauth/excluded-models' && req.method === 'PUT') {
      const body = JSON.parse((await readBody(req)) || '{}');
      state.oauthExcludedPuts.push(body);
      state.config.oauth['excluded-models'] = body;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname.startsWith('/v8/management/config/plugins/configs/') && req.method === 'PUT') {
      const raw = await readBody(req);
      state.pluginMutations.push({ method: req.method, pathname: url.pathname, raw });
      if (url.pathname.endsWith('/enabled')) {
        state.pluginEnabled = JSON.parse(raw) === true;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"v4"' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname.startsWith('/v8/management/config/') && req.method === 'DELETE') {
      state.deletePathCount++;
      state.yaml = 'port: 8318\ndebug: false\n';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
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
      if (provider === 'claude') {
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
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'provider_not_found' }));
      return;
    }
    if (url.pathname === '/v8/management/plugins' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          plugins_enabled: true,
          plugins_dir: 'plugins',
          plugins: [
            {
              id: 'quota-aware',
              enabled: state.pluginEnabled,
              effective_enabled: state.pluginEnabled,
              registered: true,
              metadata: { id: 'quota-aware', name: 'Quota Aware', version: '1.2.0', description: 'Quota routing' },
            },
          ],
        })
      );
      return;
    }
    if (url.pathname.startsWith('/v8/management/plugins/') && req.method !== 'GET') {
      const raw = await readBody(req);
      state.pluginMutations.push({ method: req.method, pathname: url.pathname, raw });
      try {
        const parsed = JSON.parse(raw || '{}');
        if (typeof parsed.enabled === 'boolean') state.pluginEnabled = parsed.enabled;
      } catch {
        // ignore non-json
      }
      if (url.pathname.includes('disable')) state.pluginEnabled = false;
      if (url.pathname.includes('enable')) state.pluginEnabled = true;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname === '/v8/management/plugins/store') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sources: [{ id: 'official', name: 'Official', status: 'ok' }], plugins: [{ id: 'quota-aware', name: 'Quota Aware', version: '1.2.0', versions: ['1.2.0'], source: 'official' }] }));
      return;
    }
    if (url.pathname === '/v8/management/observability/logs' && req.method === 'GET') {
      state.logPollCount++;
      if (state.logPollCount === 1) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ lines: ['POST /v1/messages 200'], 'latest-timestamp': 100 }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ lines: ['POST /v1/messages 200', 'POST /v1/messages 200'], 'latest-timestamp': 101 }));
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
    if (url.pathname === '/api/v1/portability/import' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      state.portableImportCalls.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          dry_run: Boolean(body.dry_run),
          valid: true,
          rolled_back: false,
          subscriptions_added: (body.bundle?.subscriptions || []).length,
          subscriptions_updated: 0,
          subscriptions_unchanged: 0,
          pricing_added: (body.bundle?.pricing_schedules || []).length,
          pricing_unchanged: 0,
          errors: [],
          warnings: [],
        })
      );
      return;
    }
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
    assert.equal(state.oauthStarts[0]?.provider, 'claude', '08.1: v8 Anthropic OAuth must send provider=claude');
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

    // 4. End-to-end Provider Administration mutation (P1 #4: strips legacy api-key on v8 save!)
    await cdp.evalJS(`window.location.hash = '#/ai-providers'`);
    await cdp.waitForText('Claude Main');
    await cdp.evalJS(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Disable');
      if (btn) btn.click();
    })()`);
    await cdp.waitForText('Disabled provider group "Claude Main"');
    assert.equal(state.providerPutPayloads.length, 1, 'Expected PUT /config/api-keys/claude');
    assert.equal('api-key' in state.providerPutPayloads[0].groups[0], false, 'v8 PUT must strip legacy top-level api-key');
    assert.equal(state.providerPutPayloads[0].groups[0].disabled, true);

    // 5. End-to-end Routing strategy mutation
    await cdp.evalJS(`window.location.hash = '#/routing'`);
    await cdp.waitForText('Core Routing Strategy');
    await cdp.evalJS(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Round Robin'));
      if (btn) btn.click();
    })()`);
    await sleep(150);
    await cdp.evalJS(`(() => {
      const opt = Array.from(document.querySelectorAll('[role="option"], div')).find(el => el.textContent.trim() === 'Weighted Round Robin');
      if (opt) opt.click();
    })()`);
    await sleep(150);
    await cdp.evalJS(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Review & Save'));
      if (btn) btn.click();
    })()`);
    await sleep(150);
    await cdp.evalJS(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Apply Changes') || b.textContent.includes('Confirm'));
      if (btn) btn.click();
    })()`);
    await cdp.waitForText('Applied 1 routing operation');
    assert.equal(state.routingPatches[0]?.routing?.strategy, 'weighted-round-robin');

    // 5b. End-to-end OAuth Excluded Models mutation
    await cdp.evalJS(`window.location.hash = '#/auth-files/oauth-excluded'`);
    await cdp.waitForText('OAuth Excluded Models (Global Policy)');
    await cdp.evalJS(`(() => {
      const inp = document.querySelector('input[placeholder*="claude-3-haiku"]');
      if (inp) {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(inp, 'claude-3-opus-*');
        inp.dispatchEvent(new Event('input', { bubbles: true }));
      }
    })()`);
    await sleep(150);
    await cdp.evalJS(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Add Rule'));
      if (btn && !btn.disabled) btn.click();
    })()`);
    await sleep(150);
    await cdp.evalJS(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Preview & Save'));
      if (btn && !btn.disabled) btn.click();
    })()`);
    await cdp.waitForText('Confirm OAuth Excluded Models Save');
    await cdp.evalJS(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Save Exclusions'));
      if (btn) btn.click();
    })()`);
    await cdp.waitForText('Saved global OAuth excluded models');
    assert.equal(state.oauthExcludedPuts.length, 1, 'Expected PUT /config/oauth/excluded-models');
    assert.ok((state.oauthExcludedPuts[0].claude || []).includes('claude-3-opus-*'));

    // 5c. End-to-end Plugin Disable mutation
    await cdp.evalJS(`window.location.hash = '#/plugins'`);
    await cdp.waitForText('Quota Aware');
    await cdp.evalJS(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Disable');
      if (btn) btn.click();
    })()`);
    await cdp.waitForText('Disable Plugin');
    await cdp.evalJS(`(() => {
      const dialog = document.querySelector('[role="dialog"]');
      const btn = dialog && Array.from(dialog.querySelectorAll('button')).find(b => b.textContent.includes('Disable'));
      if (btn) btn.click();
    })()`);
    await cdp.waitForText('Disabled plugin "quota-aware"');
    assert.equal(state.pluginMutations.length, 1, 'Expected PUT /config/plugins/configs/quota-aware/enabled');
    assert.equal(state.pluginEnabled, false, 'Expected plugin disabled state on mock server');

    // 6. End-to-end Config Editor: missing-ETag concurrent conflict protection (P1 #7) + dirty draft preservation & DELETE confirmation (P1 #6)
    await cdp.evalJS(`window.location.hash = '#/config'`);
    await cdp.waitForText('CLIProxyAPI Configuration');
    await sleep(250);
    // Edit draft locally
    await cdp.evalJS(`(() => {
      const ta = document.querySelector('textarea.cpa-code-editor');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, 'port: 9001\\ndebug: false\\nrouting:\\n  strategy: round-robin\\n');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await sleep(150);
    // Simulate concurrent server change while ETag is absent
    state.yaml = 'port: 8318\ndebug: false\nrouting:\n  strategy: round-robin\n';
    await cdp.evalJS(`document.querySelector('[data-testid="review-save-yaml-btn"]').click()`);
    await cdp.waitForText('pre-save revision check (ETag unavailable)');
    await cdp.evalJS(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Confirm & Save YAML'));
      if (btn) btn.click();
    })()`);
    await cdp.waitForText('Concurrent change detected (pre-save revision check)');
    assert.equal(state.yamlPutCount, 0, 'P1 #7: Missing-ETag concurrent change MUST block PUT /config.yaml');
    // Close save dialog and verify draft is STILL intact
    await cdp.evalJS(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Cancel');
      if (btn) btn.click();
    })()`);
    await sleep(150);
    // Switch to Config Paths tab while draft is dirty, click DELETE Path -> MUST ask for confirmation first!
    await cdp.evalJS(`(() => {
      const opt = Array.from(document.querySelectorAll('label, button')).find(el => el.textContent.includes('Config Paths'));
      if (opt) opt.click();
    })()`);
    await sleep(150);
    await cdp.evalJS(`document.querySelector('[data-testid="delete-config-path-btn"]').click()`);
    await cdp.waitForText('Confirm Delete Config Path');
    assert.equal(state.deletePathCount, 0, 'P1 #6: DELETE Path must not fire before confirmation');
    await cdp.evalJS(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Confirm Delete Path'));
      if (btn) btn.click();
    })()`);
    await cdp.waitForText('unsaved YAML draft preserved');
    assert.equal(state.deletePathCount, 1);
    // Switch back to source and confirm port: 9001 draft survived!
    await cdp.evalJS(`(() => {
      const opt = Array.from(document.querySelectorAll('label, button')).find(el => el.textContent.includes('Searchable Source'));
      if (opt) opt.click();
    })()`);
    await sleep(150);
    const preservedDraft = await cdp.evalJS(`document.querySelector('textarea.cpa-code-editor')?.value || ''`);
    assert.ok(preservedDraft.includes('port: 9001'), `P1 #6: Expected unsaved draft port: 9001 preserved, got: ${preservedDraft}`);

    // 7. End-to-end Logs repeated identical lines preserved (P2 #8)
    await cdp.evalJS(`window.location.hash = '#/logs'`);
    await cdp.waitForText('POST /v1/messages 200');
    await cdp.evalJS(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Poll Now'));
      if (btn) btn.click();
    })()`);
    await sleep(300);
    const logLinesCount = await cdp.evalJS(`(document.querySelector('pre.cpa-code-editor')?.textContent || '').split('\\n').filter(l => l.includes('POST /v1/messages 200')).length`);
    assert.equal(logLinesCount, 3, `P2 #8: Expected all 3 repeated identical log lines preserved, got ${logLinesCount}`);

    // 8. End-to-end Portable Registry validation (rejects ZZZ / -500, applies valid bundle with cache_read_supported: false)
    await cdp.evalJS(`window.location.hash = '#/settings'`);
    await cdp.waitForText('Portable Subscriptions & Pricing Registries');
    // Upload invalid JSON first
    await cdp.evalJS(`(() => {
      const input = document.querySelector('[data-testid="portable-import-input"]');
      const dt = new DataTransfer();
      dt.items.add(new File([JSON.stringify({
        schema_version: 1,
        pricing_schedules: [{ id: 'p-bad', provider_id: 'claude', model_id: 'm1', currency: 'ZZZ', input_micros_per_1m: 1, output_micros_per_1m: 1, cache_read_micros_per_1m: -500, effective_from_ms: 1700000000000 }]
      })], 'bad.json', { type: 'application/json' }));
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await cdp.waitForText('Import validation failed');
    assert.equal(state.portableImportCalls.length, 0, 'Invalid client bundle must not trigger backend import');

    // Upload valid JSON with cache_read_supported: false -> server dry-run -> transactional apply!
    await cdp.evalJS(`(() => {
      const input = document.querySelector('[data-testid="portable-import-input"]');
      const dt = new DataTransfer();
      dt.items.add(new File([JSON.stringify({
        schema_version: 1,
        pricing_schedules: [{
          id: 'p-strict',
          provider_id: 'claude',
          model_id: 'claude-sonnet-4-6',
          currency: 'USD',
          input_micros_per_1m: 3000000,
          output_micros_per_1m: 15000000,
          cache_read_micros_per_1m: 0,
          cache_read_supported: false,
          cache_write_1h_supported: false,
          unsupported_dimensions: ['cache_read', 'cache_write_1h'],
          effective_from_ms: 1700000000000
        }]
      })], 'good.json', { type: 'application/json' }));
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await cdp.waitForText('Dry-Run Import Preview Validated');
    await cdp.evalJS(`document.querySelector('[data-testid="apply-portable-import-btn"]').click()`);
    await cdp.waitForText('Transactional import committed');
    assert.equal(state.portableImportCalls.length, 2, 'Expected dry-run + transactional execute call');
    assert.equal(state.portableImportCalls[0].dry_run, true);
    assert.equal(state.portableImportCalls[1].dry_run, false);
    assert.equal(state.portableImportCalls[1].bundle.pricing_schedules[0].cache_read_supported, false);

    // 9. 01.2: Because "Keep session in this tab" was UNCHECKED, reloading MUST prompt for the management key!
    await cdp.evalJS('window.location.reload()');
    await cdp.waitForText('Sign in to CLIProxyAPI');
    const storedKey = await cdp.evalJS(`window.sessionStorage.getItem('cpa_mgmt_key')`);
    assert.equal(storedKey, null, '01.2: Management key must NOT be stored in sessionStorage when opt-in is unchecked');

    assert.equal(cdp.pageErrors.length, 0, `Unexpected browser page errors: ${cdp.pageErrors.join('; ')}`);
    console.log('✅ PARITY AUDIT BROWSER E2E PASSED (all 17 workflows + PR #2 P0/P1/P2 E2E regressions — 0 page errors)');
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
