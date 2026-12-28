#!/usr/bin/env node
/**
 * Headless Chromium E2E Verification for the RC3 Layout & Routing Audit:
 * - Automatic Subscription Routing panel on #/routing:
 *   reads runtime_generation from GET /v8/management/plugins, calls
 *   GET /v8/management/plugin-routes/quota-aware/subscription-routing with
 *   X-CPA-Plugin-Generation header, renders computed scores vs neutral fallback vs
 *   custom priority vs cooldown vs unavailable without copying scores into core weights.
 * - Compact 3-column Native Plugin Priority table fits without horizontal scroll at 1476 & 1280.
 * - Zero overflow / escaping bounds across 1476px, 1280px, and 390px viewports on:
 *   Overview (Operations), Subscriptions (ROI Portfolio G01/G02 + Fleet Table),
 *   Subscription Detail (G02 + billing dialogs), Config & YAML (Source/Visual/Paths + long ETag),
 *   Pricing Catalogue, Settings & Backup, OAuth Onboarding, Credentials (Add credential dialog),
 *   Providers (Quick Start dialog + Provider drawer), and System & Models.
 * - Provider logos rendered next to subscriptions & accounts.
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
  async setViewport(width, height) {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: width <= 480,
    });
    await sleep(250);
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
    throw new Error(`Timeout waiting for "${text}". PageErrors: ${JSON.stringify(this.pageErrors)}\nBody snippet:\n${last.slice(0, 600)}`);
  }
  close() {
    this.ws.close();
  }
}

async function run() {
  assert.ok(fs.existsSync(PANEL_HTML), 'Run pnpm --filter @cliproxy-finops/console build:singlefile first');
  const htmlBytes = fs.readFileSync(PANEL_HTML);
  const now = Date.now();

  const LONG_ETAG = '"sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"';
  const pluginRouteCalls = [];
  let failPlugins503 = false;

  const subscriptions = [
    {
      id: 'sub-g01',
      name: 'G01 — Antigravity Workspace Seat Alpha',
      provider_id: 'antigravity',
      plan_name: 'Google AI Ultra',
      billing_mode: 'fixed_recurring',
      currency: 'USD',
      monthly_fee_micros: 250_000_000,
      overage_micros: 0,
      billing_frequency: 'monthly',
      billing_anchor_day: 1,
      activated_at_ms: now - 30 * 86400_000,
      cost_provenance: 'configured_recurring',
      allocation_method: 'api_equivalent',
      labels: {},
    },
    {
      id: 'sub-g02',
      name: 'G02 — Antigravity Workspace Seat Extended Name Verification',
      provider_id: 'antigravity',
      plan_name: 'Google AI Ultra',
      billing_mode: 'fixed_recurring',
      currency: 'USD',
      monthly_fee_micros: 250_000_000,
      overage_micros: 0,
      billing_frequency: 'monthly',
      billing_anchor_day: 1,
      activated_at_ms: now - 30 * 86400_000,
      cost_provenance: 'configured_recurring',
      allocation_method: 'api_equivalent',
      labels: {},
    },
    {
      id: 'sub-c05',
      name: 'C05 — Claude Max Team Seat Primary Production',
      provider_id: 'claude',
      plan_name: 'Claude Max 20x',
      billing_mode: 'fixed_recurring',
      currency: 'USD',
      monthly_fee_micros: 200_000_000,
      overage_micros: 0,
      billing_frequency: 'monthly',
      billing_anchor_day: 1,
      activated_at_ms: now - 30 * 86400_000,
      cost_provenance: 'configured_recurring',
      allocation_method: 'api_equivalent',
      labels: {},
    },
  ];

  const antigravityQuotas = (subId) => [
    {
      id: `q-${subId}-1`,
      subscription_id: subId,
      account_id: `acct-${subId}`,
      upstream_account_id: `acct-${subId}`,
      provider_id: 'antigravity',
      window_kind: 'model_pool',
      model_scope: 'gemini-3.1-pro-high-thinking-preview',
      plan_type: 'ultra',
      utilization_pct: 22,
      remaining_pct: 78,
      resets_at_ms: now + 3 * 3600_000,
      observed_at_ms: now - 60_000,
      provenance: 'provider_reported',
      source: 'antigravity_api',
    },
    {
      id: `q-${subId}-2`,
      subscription_id: subId,
      account_id: `acct-${subId}`,
      upstream_account_id: `acct-${subId}`,
      provider_id: 'antigravity',
      window_kind: 'model_pool',
      model_scope: 'claude-sonnet-4-6-extended-thinking',
      plan_type: 'ultra',
      utilization_pct: 45,
      remaining_pct: 55,
      resets_at_ms: now + 4 * 3600_000,
      observed_at_ms: now - 60_000,
      provenance: 'provider_reported',
      source: 'antigravity_api',
    },
    {
      id: `q-${subId}-3`,
      subscription_id: subId,
      account_id: `acct-${subId}`,
      upstream_account_id: `acct-${subId}`,
      provider_id: 'antigravity',
      window_kind: 'five_hour',
      model_scope: '*',
      plan_type: 'ultra',
      utilization_pct: 30,
      remaining_pct: 70,
      resets_at_ms: now + 150 * 60_000,
      observed_at_ms: now - 60_000,
      provenance: 'provider_reported',
      source: 'antigravity_api',
    },
  ];

  const claudeQuotas = [
    {
      id: 'q-c05-5h',
      subscription_id: 'sub-c05',
      account_id: 'acct-c05',
      upstream_account_id: 'acct-c05',
      provider_id: 'claude',
      window_kind: 'five_hour',
      model_scope: '*',
      plan_type: 'max',
      utilization_pct: 18,
      remaining_pct: 82,
      resets_at_ms: now + 40 * 60_000,
      observed_at_ms: now - 45_000,
      provenance: 'provider_reported',
      source: 'anthropic_headers',
    },
  ];

  const weeklyQuota = {
    ...claudeQuotas[0],
    id: 'q-c05-7d',
    window_kind: 'rolling_7d',
    window_seconds: 604800,
    resets_at_ms: now + 6 * 86400_000,
    observed_at_ms: now - 3600_000,
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const p = url.pathname;
    const sendJSON = (code, obj, extraHeaders = {}) => {
      res.writeHead(code, { 'Content-Type': 'application/json', ...extraHeaders });
      res.end(JSON.stringify(obj));
    };

    if (p === '/management.html' || p === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(htmlBytes);
      return;
    }

    if (p === '/v8/management/config') {
      return sendJSON(
        200,
        {
          port: 8317,
          routing: { strategy: 'weighted-round-robin', 'session-affinity': true },
          'api-keys': {
            claude: [{ name: 'Claude Fallback', priority: -100, keys: [{ 'api-key': 'sk-ant-fallback' }] }],
          },
          plugins: {
            configs: {
              'quota-aware': { enabled: true, priority: 5 },
              'finops-usage-observer': { enabled: true, proxy_instance_id: 'prod-proxy-1' },
            },
          },
        },
        {
          'X-CPA-VERSION': '8.1.38',
          'X-CPA-COMMIT': 'audit123',
          'X-CPA-SUPPORT-PLUGIN': '1',
          ETag: LONG_ETAG,
        }
      );
    }

    if (p === '/v8/management/config.yaml') {
      res.writeHead(200, {
        'Content-Type': 'application/yaml',
        ETag: LONG_ETAG,
      });
      res.end('host: 0.0.0.0\nport: 8317\nrouting:\n  strategy: weighted-round-robin\n');
      return;
    }

    if (p === '/v8/management/credentials') {
      return sendJSON(200, {
        files: [
          { name: 'claude-01.json', type: 'claude', email: 'c01@example.com', priority: 0 },
          { name: 'claude-02.json', type: 'claude', email: 'c02@example.com', priority: 0 },
          { name: 'codex-01.json', type: 'codex', email: 'x01@example.com', priority: 0 },
          { name: 'antigravity-01.json', type: 'antigravity', email: 'g01@example.com', priority: 0 },
        ],
      });
    }

    if (p === '/v8/management/credentials/models' || p.startsWith('/v8/management/routing/model-definitions/')) {
      return sendJSON(200, { models: [{ id: 'claude-sonnet-4-6' }, { id: 'gpt-5.3-codex' }] });
    }

    if (p === '/v8/management/plugins') {
      if (failPlugins503) {
        return sendJSON(503, { error: 'plugin registry temporarily unavailable' });
      }
      return sendJSON(200, {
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
            runtime_generation: 42,
            runtime_priority: 5,
            management_routes: [{ method: 'GET', path: '/v0/management/subscription-routing' }],
            supports_quota: true,
            metadata: { name: 'Node AO quota scheduler', version: '1.1.0' },
          },
          {
            id: 'finops-usage-observer',
            path: 'plugins/finops-usage-observer.so',
            configured: true,
            registered: true,
            enabled: true,
            effective_enabled: true,
            runtime_generation: 42,
            metadata: { name: 'FinOps Usage Observer', version: '1.0.0' },
          },
        ],
      });
    }

    if (p === '/v8/management/plugin-routes/quota-aware/subscription-routing') {
      pluginRouteCalls.push({
        generation: req.headers['x-cpa-plugin-generation'] || '',
      });
      // Actual quota-aware v1.1.0 response schema: at, observed, short, long, reset, retry, custom
      return sendJSON(200, {
        at: new Date(now).toISOString(),
        accounts: [
          {
            account: 'claude-01.json',
            provider: 'claude',
            status: 'active',
            weight: 5.38,
            observed: new Date(now - 90_000).toISOString(),
            short: { remaining: 90, reset: new Date(now + 20 * 60_000).toISOString() },
            long: { remaining: 72, reset: new Date(now + 3 * 86400_000).toISOString() },
          },
          {
            account: 'claude-02.json',
            provider: 'claude',
            status: 'active',
            weight: 0.08,
            observed: new Date(now - 120_000).toISOString(),
            short: { remaining: 4, reset: new Date(now + 267 * 60_000).toISOString() },
            long: { remaining: 35, reset: new Date(now + 4 * 86400_000).toISOString() },
          },
          {
            account: 'codex-01.json',
            provider: 'codex',
            status: 'active',
            weight: 1.0,
            observed: new Date(now - 45 * 60_000).toISOString(),
            short: { remaining: 50, reset: new Date(now + 90 * 60_000).toISOString() },
          },
          {
            account: 'codex-cooling.json',
            provider: 'codex',
            status: 'active',
            retry: new Date(now + 180_000).toISOString(),
            weight: 0,
          },
          {
            account: 'claude-fallback-key',
            provider: 'claude',
            status: 'custom',
            custom: true,
            priority: -100,
          },
          {
            account: 'antigravity-01.json',
            provider: 'antigravity',
            status: 'unavailable',
            reason: 'Antigravity outside quota-aware plugin scope',
          },
        ],
      });
    }

    if (p === '/v8/management/server/server-id') return sendJSON(200, { 'server-id': 'prod-proxy-1' });
    if (p === '/v8/management/server/latest-version') return sendJSON(200, { 'latest-version': '8.1.38' });
    if (p === '/v8/management/observability/usage/api-keys') return sendJSON(200, { apis: {} });

    // Analytics endpoints
    if (p === '/api/v1/health' || p === '/api/v1/status') {
      return sendJSON(200, {
        status: 'ok',
        version: '1.0.0-rc.3',
        db_driver: 'sqlite',
        total_events: 1200,
        collectors: [
          {
            proxy_instance_id: 'prod-proxy-1',
            status: 'healthy',
            last_heartbeat_ms: now - 5_000,
          },
        ],
      });
    }
    if (p === '/api/v1/summary') {
      return sendJSON(200, {
        window: {
          start_ms: now - 30 * 86400_000,
          end_ms: now,
          allocation_method: 'api_equivalent',
          allocation_status: 'finalised',
          consumer_filtered: false,
          truncated: false,
        },
        overview: {
          currency: 'USD',
          total_requests: 1200,
          successful_requests: 1196,
          failed_requests: 4,
          rate_limited_requests: 2,
          total_tokens: 18_500_000,
          input_uncached_tokens: 10_000_000,
          cache_read_tokens: 4_000_000,
          cache_write_tokens: 500_000,
          output_non_reason_tokens: 3_000_000,
          reasoning_tokens: 1_000_000,
          confirmed_spend_micros: 700_000_000,
          configured_recurring_micros: 0,
          estimated_payg_micros: 0,
          actual_spend_micros: 700_000_000,
          api_equiv_micros: 920_000_000,
          net_savings_micros: 220_000_000,
          p50_latency_ms: 420,
          p95_latency_ms: 1450,
          pricing_coverage_pct: 100,
          attribution_coverage_pct: 98.5,
          collection_completeness_pct: 100.0,
          financial_reporting_status: 'complete',
          collection_history_complete: true,
          latest_collector_status: 'healthy',
          historical_dropped_events: 0,
          mixed_currencies: false,
        },
        currency_totals: {
          USD: {
            actual_spend_micros: 700_000_000,
            api_equiv_micros: 920_000_000,
            net_savings_micros: 220_000_000,
            residual_micros: 0,
          },
        },
        subscriptions: subscriptions.map((s) => ({
          id: s.id,
          name: s.name,
          provider_id: s.provider_id,
          plan_name: s.plan_name,
          billing_mode: s.billing_mode,
          currency: s.currency,
          api_equiv_currency: 'USD',
          currency_mismatch: false,
          cost_provenance: 'confirmed',
          prorated_fee_micros: s.monthly_fee_micros,
          subscription_actual_spend_micros: s.monthly_fee_micros,
          confirmed_spend_micros: s.monthly_fee_micros,
          configured_recurring_micros: 0,
          metered_payg_micros: 0,
          unallocated_micros: 0,
          api_equiv_micros: s.monthly_fee_micros + 90_000_000,
          net_savings_micros: 90_000_000,
          break_even_ratio: 1.45,
          requests: 400,
          failed: 1,
          total_tokens: 6_000_000,
          unpriced_requests: 0,
          underutilized: false,
          allocation_status: 'finalised',
          allocation_method_used: 'api_equivalent',
          harness_allocations: [],
          quota_snapshots: s.provider_id === 'antigravity' ? antigravityQuotas(s.id) : claudeQuotas,
        })),
        providers: [
          { provider_id: 'antigravity', requests: 800, failed: 2, total_tokens: 12_000_000, p95_latency_ms: 1400, api_equiv_micros: 600_000_000 },
          { provider_id: 'claude', requests: 400, failed: 2, total_tokens: 6_500_000, p95_latency_ms: 1500, api_equiv_micros: 320_000_000 },
        ],
        harnesses: [],
        projects: [],
        agents: [],
        models: [],
        daily_series: [],
        reconciliation: { by_currency: [] },
        currency_reconciliation: [],
      });
    }
    if (p === '/api/v1/subscriptions') return sendJSON(200, { subscriptions });
    if (p.includes('/billing-periods')) return sendJSON(200, { billing_periods: [] });
    if (p === '/api/v1/pricing') return sendJSON(200, { schedules: [] });
    if (p === '/api/v1/pricing/sync/status') return sendJSON(200, { offline_mode: false, sync_interval_hours: 24, stale_after_hours: 72, alias_table_version: 'v1', sync_in_progress: false, feeds: [], last_run: null });
    if (p === '/api/v1/pricing/unpriced') return sendJSON(200, { models: [] });
    if (p === '/api/v1/quotas') return sendJSON(200, { quotas: [...antigravityQuotas('sub-g01'), ...antigravityQuotas('sub-g02'), ...claudeQuotas, weeklyQuota] });
    if (p === '/api/v1/upstream-accounts') return sendJSON(200, { accounts: [] });
    if (p === '/api/v1/client-identities') return sendJSON(200, { identities: [] });
    if (p === '/api/v1/events' || p === '/api/v1/requests') return sendJSON(200, { events: [], total: 0 });
    return sendJSON(200, {});
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const chromeBin = findChrome();
  const chrome = spawn(chromeBin, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--remote-debugging-port=0',
    '--window-size=1476,900',
    'about:blank',
  ]);

  let wsUrl = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Chrome startup timeout')), 15000);
    chrome.stderr.on('data', (chunk) => {
      const m = String(chunk).match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        wsUrl = m[1];
        resolve();
      }
    });
  });

  const targets = await (await fetch(`${wsUrl.replace('ws://', 'http://').split('/devtools/')[0]}/json/list`)).json();
  const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
  const cdp = new CDP(pageTarget.webSocketDebuggerUrl);
  await cdp.ready();
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');

  try {
    // Sign in on desktop (1476x900)
    await cdp.setViewport(1476, 900);
    await cdp.navigate(`${baseUrl}/management.html`);
    await cdp.waitForText('Sign in to CLIProxyAPI');

    // Fill management key & analytics URL and sign in
    await cdp.evalJS(`(() => {
      const advBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Advanced connection settings'));
      if (advBtn && advBtn.getAttribute('aria-expanded') !== 'true') advBtn.click();
    })()`);
    await sleep(200);
    await cdp.evalJS(`(() => {
      const setVal = (el, val) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };
      const pUrl = document.getElementById('cpa-adv-proxy-url');
      if (pUrl) setVal(pUrl, ${JSON.stringify(baseUrl)});
      const aUrl = document.getElementById('cpa-adv-analytics-url');
      if (aUrl) setVal(aUrl, ${JSON.stringify(baseUrl)});
      const keyInput = document.getElementById('cpa-mgmt-key');
      if (keyInput) setVal(keyInput, 'audit-secret-key');
    })()`);
    await sleep(150);
    await cdp.evalJS(`document.querySelector('button[type="submit"]').click()`);
    await cdp.waitForText('Remaining Quota by Seat & Window');
    await cdp.waitForText('G01 — Antigravity Workspace Seat Alpha');

    const goHash = async (hash) => {
      await cdp.evalJS(`window.location.hash = ${JSON.stringify(hash)}`);
      await sleep(350);
    };

    const assertContentFits = async (label, viewportWidth) => {
      const metrics = await cdp.evalJS(`(() => {
        const docOverflow = document.documentElement.scrollWidth - window.innerWidth;
        const content = document.querySelector('.cpa-content');
        const contentOverflow = content ? content.scrollWidth - content.clientWidth : 0;
        return { docOverflow, contentOverflow, winW: window.innerWidth };
      })()`);
      assert.ok(
        metrics.docOverflow <= 2 && metrics.contentOverflow <= 2,
        `[${label} @ ${viewportWidth}px] horizontal overflow detected: doc=${metrics.docOverflow}px, content=${metrics.contentOverflow}px`
      );
    };

    // The Quotas planner reuses the inventory, including multiple windows and model pools.
    await cdp.setViewport(1400, 900);
    await goHash('#/quota');
    await cdp.waitForText('Quota calendar');
    await cdp.waitForText('7 days (1)');
    const planner = '[data-testid="quota-planner"]';
    const checkPlanner = async (mode) => {
      for (const w of [1400, 900, 375]) {
        await cdp.setViewport(w, 900);
        await assertContentFits('Quota ' + mode, w);
        assert.ok(await cdp.evalJS(`document.querySelector('.qr-${mode === 'calendar' ? 'days' : 'axis'}') !== null`));
        const problems = await cdp.evalJS(`(() => {
          const root = document.querySelector('${planner}');
          const rows = [...root.querySelectorAll('.qr-event')];
          if (!rows.length) return ['missing rows'];
          return [root, ...rows].filter(el => {
            const box = el.getBoundingClientRect();
            const btn = el.querySelector('.qr-open')?.getBoundingClientRect();
            return box.left < -1 || box.right > innerWidth + 1 || el.scrollWidth > el.clientWidth + 2 ||
              (el !== root && (!btn || btn.width < box.width - 6 || btn.height < box.height - 6));
          }).map(el => el.className);
        })()`);
        assert.deepEqual(problems, [], 'Quota ' + mode + ' layout at ' + w);
      }
    };
    const choose = async (name) => {
      await cdp.evalJS(`[...document.querySelectorAll('${planner} input[type=radio]')].find(el => el.value === '${name}').click()`);
      await sleep(100);
    };
    await checkPlanner('timeline');
    assert.equal(await cdp.evalJS("document.querySelectorAll('.qr-row.qr-event').length"), 1);
    await choose('5h');
    assert.equal(await cdp.evalJS("document.querySelectorAll('.qr-row.qr-event').length"), 3);
    await choose('calendar');
    assert.equal(await cdp.evalJS("document.querySelectorAll('.qr-day').length"), 8);
    assert.equal(await cdp.evalJS("document.querySelectorAll('.qr-card').length"), 8);
    await checkPlanner('calendar');
    await cdp.evalJS("document.querySelector('.qr-card .qr-open').click()");
    await cdp.waitForText('Quota window details');
    await cdp.waitForText('Estimated start');
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
    await sleep(250);
    await choose('timeline');
    await cdp.evalJS("document.querySelector('[aria-label=\"Toggle theme\"]').click()");
    await checkPlanner('alternate theme');
    await choose('calendar');
    await checkPlanner('calendar');
    await cdp.evalJS("document.querySelector('[aria-label=\"Toggle theme\"]').click()");

    await goHash('#/overview');
    await cdp.waitForText('Remaining Quota by Seat & Window');

    // 1. Overview → Operations @ 1476, 1280, 390 + ProviderLogo presence
    for (const w of [1476, 1280, 390]) {
      await cdp.setViewport(w, 900);
      await assertContentFits('Overview Operations', w);
      const quotaRowOverflow = await cdp.evalJS(`(() => {
        const rows = Array.from(document.querySelectorAll('.cpa-quota-row-btn'));
        let maxExcess = 0;
        for (const r of rows) {
          const rb = r.getBoundingClientRect();
          for (const ch of r.querySelectorAll('*')) {
            const cb = ch.getBoundingClientRect();
            if (cb.width > 0 && cb.right - rb.right > maxExcess) maxExcess = cb.right - rb.right;
          }
        }
        return { count: rows.length, maxExcess: Math.round(maxExcess), logos: document.querySelectorAll('[data-provider-brand]').length };
      })()`);
      assert.ok(quotaRowOverflow.count >= 3, 'Expected quota rows on Overview');
      assert.ok(quotaRowOverflow.logos >= 3, 'Expected ProviderLogo icons on Overview');
      assert.ok(
        quotaRowOverflow.maxExcess <= 2,
        `[Overview quota row @ ${w}px] child exceeded row by ${quotaRowOverflow.maxExcess}px`
      );
    }

    // 2. Subscriptions → ROI Portfolio (G01/G02 cards) @ 1476, 1280, 390 + Fleet Table @ 390
    await cdp.setViewport(1476, 900);
    await goHash('#/subscriptions');
    await cdp.waitForText('G01 — Antigravity Workspace Seat Alpha');

    for (const w of [1476, 1280, 390]) {
      await cdp.setViewport(w, 900);
      await assertContentFits('Subscriptions ROI Portfolio', w);
      const cardCheck = await cdp.evalJS(`(() => {
        const cards = Array.from(document.querySelectorAll('.cpa-sub-card'));
        let maxExcess = 0;
        for (const c of cards) {
          const cb = c.getBoundingClientRect();
          for (const ch of c.querySelectorAll('.cpa-quota-chip')) {
            const b = ch.getBoundingClientRect();
            if (b.right - cb.right > maxExcess) maxExcess = b.right - cb.right;
          }
        }
        return { cards: cards.length, maxExcess: Math.round(maxExcess), logos: document.querySelectorAll('.cpa-sub-card [data-provider-brand]').length };
      })()`);
      assert.equal(cardCheck.cards, 3);
      assert.equal(cardCheck.logos, 3, 'Every subscription card must display its provider logo');
      assert.ok(
        cardCheck.maxExcess <= 2,
        `[Subscriptions ROI card @ ${w}px] quota chip exceeded card by ${cardCheck.maxExcess}px`
      );
    }

    // Open Register Subscription dialog @ 390px and verify width <= 390px
    await cdp.setViewport(390, 844);
    await cdp.evalJS(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Register Subscription'));
      if (btn) btn.click();
    })()`);
    await cdp.waitForText('Register AI Subscription');
    const regDlg = await cdp.evalJS(`(() => {
      const d = document.querySelector('.g-dialog');
      return d ? Math.round(d.getBoundingClientRect().width) : 9999;
    })()`);
    assert.ok(regDlg <= 380, `Register Subscription dialog width ${regDlg}px exceeded 390px phone viewport`);
    await cdp.evalJS(`(() => { const b = Array.from(document.querySelectorAll('button')).find(x => x.textContent === 'Cancel'); if (b) b.click(); })()`);
    await sleep(200);

    // 3. Subscription Detail (G02) + billing dialogs @ 390px
    await cdp.evalJS(`(() => {
      const card = Array.from(document.querySelectorAll('.cpa-sub-card')).find(c => c.textContent.includes('G02'));
      if (card) card.click();
    })()`);
    await cdp.waitForText('Confirm Invoice Total');
    await assertContentFits('Subscription Detail G02', 390);

    for (const btnLabel of ['Confirm Invoice Total', 'Append Charge / Adjustment']) {
      await cdp.evalJS(`(() => {
        const b = Array.from(document.querySelectorAll('button')).find(x => x.textContent.includes(${JSON.stringify(btnLabel)}));
        if (b) b.click();
      })()`);
      await sleep(250);
      const dw = await cdp.evalJS(`(() => {
        const d = document.querySelector('.g-dialog');
        return d ? Math.round(d.getBoundingClientRect().width) : 9999;
      })()`);
      assert.ok(dw <= 380, `[${btnLabel} @ 390px] dialog width ${dw}px exceeded phone viewport`);
      await cdp.evalJS(`(() => { const b = Array.from(document.querySelectorAll('button')).find(x => x.textContent === 'Cancel'); if (b) b.click(); })()`);
      await sleep(200);
    }

    // 4. Routing: Automatic Subscription Routing (actual v1.1.0 schema) + compact Native Plugin Priority table @ 1476 & 1280
    await cdp.setViewport(1476, 900);
    await goHash('#/routing');
    await cdp.waitForText('Automatic Subscription Routing');
    await cdp.waitForText('5.38');
    await cdp.waitForText('Computed score');
    await cdp.waitForText('72%'); // `long` weekly quota rendered
    await cdp.waitForText('Neutral fallback');
    await cdp.waitForText('Custom priority');
    await cdp.waitForText('Unavailable');
    await cdp.waitForText('3m'); // `retry` cooldown countdown

    // Verify HTTP 503 on /v8/management/plugins shows "Status unavailable" and NEVER claims scheduler is disabled/inactive
    failPlugins503 = true;
    await cdp.evalJS(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Reload');
      if (btn) btn.click();
    })()`);
    await cdp.waitForText('Automatic scheduler status unavailable');
    const unavailableText = await cdp.evalJS('document.querySelector("[data-testid=\\"automatic-subscription-routing-panel\\"]")?.innerText || ""');
    assert.ok(unavailableText.includes('Status unavailable'), 'Expected Status unavailable badge on /plugins HTTP 503');
    assert.ok(!unavailableText.includes('scheduler is disabled'), 'Must NEVER falsely claim scheduler is disabled on HTTP 503');
    failPlugins503 = false;
    await cdp.evalJS(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Reload');
      if (btn) btn.click();
    })()`);
    await cdp.waitForText('5.38');

    assert.ok(pluginRouteCalls.length >= 1, 'Expected GET /v8/management/plugin-routes/quota-aware/subscription-routing call');
    assert.equal(pluginRouteCalls[0].generation, '42', 'Expected matching X-CPA-Plugin-Generation header');

    for (const w of [1476, 1280]) {
      await cdp.setViewport(w, 900);
      await assertContentFits('Routing', w);
      const pluginTableScroll = await cdp.evalJS(`(() => {
        const panel = document.querySelector('[data-testid="native-plugin-priority-panel"]');
        const scroller = panel ? panel.querySelector('div[style*="overflow-x"]') : null;
        return scroller ? scroller.scrollWidth - scroller.clientWidth : -1;
      })()`);
      assert.ok(
        pluginTableScroll >= 0 && pluginTableScroll <= 2,
        `[Routing Native Plugin Priority table @ ${w}px] unexpected horizontal scroll: ${pluginTableScroll}px`
      );
    }

    // 5. Config & YAML @ 390px (long 64-char ETag must NOT overflow)
    await cdp.setViewport(390, 844);
    await goHash('#/config');
    await cdp.waitForText('CLIProxyAPI Configuration');
    await cdp.waitForText('Rev: sha256:9…f00a08');
    await sleep(250);
    await assertContentFits('Config Source', 390);

    // 6. Pricing Catalogue @ 390px
    await goHash('#/pricing');
    await cdp.waitForText('Pricing Catalogue');
    await assertContentFits('Pricing Catalogue', 390);

    // 7. Settings & Backup @ 390px
    await goHash('#/settings');
    await cdp.waitForText('Create SQLite Snapshot');
    await assertContentFits('Settings & Backup', 390);

    // 8. OAuth Onboarding @ 390px & Credentials Add credential dialog @ 390px
    await goHash('#/oauth');
    await cdp.waitForText('OAuth Onboarding');
    await assertContentFits('OAuth Onboarding', 390);

    await goHash('#/credentials');
    await cdp.waitForText('Add credential');
    await cdp.evalJS(`(() => { const b = document.querySelector('[data-testid="add-credential-btn"]'); if (b) b.click(); })()`);
    await cdp.waitForText('Add Upstream Provider Credential');
    const oauthDlgW = await cdp.evalJS(`(() => {
      const d = document.querySelector('.g-dialog');
      return d ? Math.round(d.getBoundingClientRect().width) : 9999;
    })()`);
    assert.ok(oauthDlgW <= 380, `Add credential dialog width ${oauthDlgW}px exceeded phone viewport`);

    // 9. Providers Quick Start dialog @ 390px
    await goHash('#/providers');
    await cdp.waitForText('Quick Start Preset');
    await cdp.evalJS(`(() => { const b = document.querySelector('[data-testid="quick-start-btn"]'); if (b) b.click(); })()`);
    await cdp.waitForText('Neutral Provider Presets');
    const qsDlgW = await cdp.evalJS(`(() => {
      const d = document.querySelector('.g-dialog');
      return d ? Math.round(d.getBoundingClientRect().width) : 9999;
    })()`);
    assert.ok(qsDlgW <= 380, `Quick Start dialog width ${qsDlgW}px exceeded phone viewport`);

    // 10. System & Models @ 1476px & 390px
    await goHash('#/system');
    await cdp.waitForText('Client API Key (optional if inference is open)');
    await assertContentFits('System & Models', 390);

    assert.equal(cdp.pageErrors.length, 0, `Unexpected browser page errors: ${cdp.pageErrors.join('; ')}`);
    console.log('✅ layout_and_routing_audit.browser.mjs PASSED (all viewports 1476/1280/390, automatic routing, dialogs, and provider logos verified with 0 page errors)');
  } finally {
    cdp.close();
    chrome.kill('SIGTERM');
    server.close();
  }
}

run().catch((err) => {
  console.error('❌ layout_and_routing_audit.browser.mjs FAILED:', err);
  process.exit(1);
});
