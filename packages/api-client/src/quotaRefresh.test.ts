import assert from 'node:assert/strict';
import test from 'node:test';
import type { UpstreamAccountDTO } from '@cliproxy-finops/analytics-contracts';
import {
  FIXED_PROVIDER_QUOTA_URLS,
  QuotaRefreshCoordinator,
  parseAntigravityQuotaSnapshots,
  parseClaudeQuotaSnapshots,
  parseCodexQuotaSnapshots,
  resolveCredentialIdentity,
  type ManagementCredentialFile,
  type ProxyApiCaller,
} from './quotaRefresh.ts';
import { normalizePluginListResponse } from './managementAdapter.ts';

test('Codex parser classifies real 30-day monthly window and preserves code review + model pools', () => {
  const now = 1_798_400_000_000;
  const { snapshots, planType } = parseCodexQuotaSnapshots(
    {
      plan_type: 'team',
      rate_limit: {
        allowed: true,
        limit_reached: false,
        primary_window: {
          used_percent: 32,
          limit_window_seconds: 18_000,
          reset_at: 1_798_410_000,
        },
        secondary_window: {
          used_percent: 45,
          limit_window_seconds: 30 * 24 * 3600, // real 30-day window
          reset_at: 1_800_992_000,
        },
      },
      code_review_rate_limit: {
        allowed: true,
        primary_window: {
          used_percent: 10,
          limit_window_seconds: 604_800,
          reset_after_seconds: 3600,
        },
      },
      additional_rate_limits: [
        {
          limit_name: 'gpt-5.4-pro',
          rate_limit: {
            allowed: true,
            primary_window: { used_percent: 80, limit_window_seconds: 604_800, reset_at: 1_799_000_000 },
          },
        },
      ],
    },
    {
      upstreamAccountId: 'acct-codex-1',
      subscriptionId: 'sub-codex-team',
      providerId: 'codex',
      accountLabel: 'team-seat-1',
      authId: 'auth-c1',
      authIndex: 'idx-c1',
      observedAtMs: now,
    }
  );

  assert.equal(planType, 'team');
  assert.equal(snapshots.length, 4);

  const w5h = snapshots.find((s) => s.window_kind === 'rolling_5h' && s.model_scope === '*');
  const wMo = snapshots.find((s) => s.window_kind === 'rolling_monthly' && s.model_scope === '*');
  const wRev = snapshots.find((s) => s.model_scope === 'code-review');
  const wAdd = snapshots.find((s) => s.model_scope === 'gpt-5.4-pro');

  assert.ok(w5h && w5h.utilization_pct === 32 && w5h.remaining_pct === 68);
  assert.ok(wMo && wMo.utilization_pct === 45 && wMo.remaining_pct === 55 && wMo.window_seconds === 2_592_000);
  assert.ok(wRev && wRev.window_kind === 'rolling_7d' && wRev.remaining_pct === 90);
  assert.ok(wAdd && wAdd.window_kind === 'rolling_7d' && wAdd.remaining_pct === 20);
});

test('Codex parser NEVER fabricates a monthly window for a weekly-only Team/monthly-billed seat', () => {
  const now = 1_798_400_000_000;
  const { snapshots } = parseCodexQuotaSnapshots(
    {
      plan_type: 'team',
      subscription_active_until: '2027-01-27T00:00:00Z',
      rate_limit: {
        allowed: true,
        primary_window: { used_percent: 25, limit_window_seconds: 18_000, reset_at: 1_798_410_000 },
        secondary_window: { used_percent: 60, limit_window_seconds: 604_800, reset_at: 1_798_900_000 },
      },
    },
    {
      upstreamAccountId: 'acct-codex-weekly',
      subscriptionId: 'sub-codex-monthly-invoice',
      providerId: 'codex',
      accountLabel: 'weekly-only-team',
      authId: 'auth-cw',
      authIndex: 'idx-cw',
      observedAtMs: now,
    }
  );

  assert.equal(snapshots.length, 2);
  assert.equal(snapshots.some((s) => s.window_kind === 'rolling_monthly'), false);
  assert.equal(snapshots.some((s) => s.window_kind === 'rolling_7d' && s.remaining_pct === 40), true);
});

test('Claude parser preserves model-specific windows and Antigravity inverts remainingFraction', () => {
  const now = 1_798_400_000_000;
  const claudeSnaps = parseClaudeQuotaSnapshots(
    {
      five_hour: { utilization: 100, resets_at: '2026-12-27T20:00:00Z' },
      seven_day: { utilization: 53, resets_at: '2027-01-01T15:00:00Z' },
      seven_day_sonnet: { utilization: 18, resets_at: '2027-01-01T15:00:00Z' },
      seven_day_opus: { utilization: 92, resets_at: '2027-01-01T15:00:00Z' },
    },
    {
      upstreamAccountId: 'acct-claude-idle',
      subscriptionId: 'sub-claude-1',
      providerId: 'claude',
      accountLabel: 'idle-claude',
      authId: 'auth-cl-1',
      authIndex: 'idx-cl-1',
      observedAtMs: now,
      planType: 'max_20x',
    }
  );
  assert.equal(claudeSnaps.length, 4);
  assert.equal(claudeSnaps.find((s) => s.window_kind === 'rolling_5h')?.remaining_pct, 0);
  assert.equal(claudeSnaps.find((s) => s.window_kind === 'rolling_5h')?.rate_limited, true);
  assert.equal(claudeSnaps.find((s) => s.model_scope === 'sonnet')?.remaining_pct, 82);
  assert.equal(claudeSnaps.find((s) => s.model_scope === 'opus')?.remaining_pct, 8);

  // Antigravity remainingFraction=0.72 means 72% LEFT (28% used), opposite of Claude utilization!
  const agSnaps = parseAntigravityQuotaSnapshots(
    [
      {
        groups: [
          {
            displayName: 'Gemini Pro',
            buckets: [
              {
                bucketId: 'gemini-2.5-pro-5h',
                displayName: '5h pool',
                window: '5h',
                remainingFraction: 0.72,
                resetTime: '2026-12-27T21:00:00Z',
              },
              {
                bucketId: 'gemini-2.5-pro-weekly',
                displayName: 'Weekly pool',
                window: 'weekly',
                remainingFraction: 0.0,
                resetTime: '2027-01-03T00:00:00Z',
              },
            ],
          },
        ],
      },
    ],
    {
      upstreamAccountId: 'acct-ag-1',
      subscriptionId: 'sub-ag-1',
      providerId: 'antigravity',
      accountLabel: 'ag-proj',
      authId: 'auth-ag-1',
      authIndex: 'idx-ag-1',
      observedAtMs: now,
    }
  );
  assert.equal(agSnaps.length, 2);
  const ag5h = agSnaps.find((s) => s.window_kind === 'rolling_5h');
  const ag7d = agSnaps.find((s) => s.window_kind === 'rolling_7d');
  assert.ok(ag5h && ag5h.remaining_pct === 72 && ag5h.utilization_pct === 28 && ag5h.rate_limited === false);
  assert.ok(ag7d && ag7d.remaining_pct === 0 && ag7d.utilization_pct === 100 && ag7d.rate_limited === true);
});

test('Identity resolution disambiguates seats sharing an email by stable credential identity', () => {
  const accounts: UpstreamAccountDTO[] = [
    {
      id: 'acct-1',
      proxy_instance_id: 'proxy-primary',
      provider_id: 'codex',
      auth_id: 'codex-org-A',
      auth_index: 'idx-1',
      account_label: 'alice@example.com',
      auth_type: 'oauth',
      status: 'active',
      first_seen_at_ms: 1000,
      active_subscription_id: 'sub-A',
    },
    {
      id: 'acct-2',
      proxy_instance_id: 'proxy-primary',
      provider_id: 'codex',
      auth_id: 'codex-org-B',
      auth_index: 'idx-2',
      account_label: 'alice@example.com',
      auth_type: 'oauth',
      status: 'active',
      first_seen_at_ms: 1000,
      active_subscription_id: 'sub-B',
    },
  ];
  const credA: ManagementCredentialFile = {
    name: 'codex-a.json',
    type: 'codex',
    email: 'alice@example.com',
    auth_id: 'codex-org-A',
    auth_index: 'idx-1',
  };
  const credB: ManagementCredentialFile = {
    name: 'codex-b.json',
    type: 'codex',
    email: 'alice@example.com',
    auth_id: 'codex-org-B',
    auth_index: 'idx-2',
  };

  const idA = resolveCredentialIdentity(credA, 'codex', accounts);
  const idB = resolveCredentialIdentity(credB, 'codex', accounts);
  assert.equal(idA.upstreamAccountId, 'acct-1');
  assert.equal(idA.subscriptionId, 'sub-A');
  assert.equal(idB.upstreamAccountId, 'acct-2');
  assert.equal(idB.subscriptionId, 'sub-B');
});

test('QuotaRefreshCoordinator handles mixed providers, retries, 403 permissions, timeouts, and preserves last good timestamp on failure', async () => {
  let currentNow = 1_798_400_000_000;
  const calledUrls: string[] = [];
  let codexAttempts = 0;

  const caller: ProxyApiCaller = {
    async proxyApiCall(payload, signal) {
      const url = String(payload.url ?? '');
      const authIndex = String(payload.authIndex ?? '');
      calledUrls.push(url);

      if (authIndex === 'idx-codex-retry') {
        codexAttempts++;
        if (codexAttempts === 1) {
          return { status_code: 503, body: { error: { message: 'temporary overload' } } };
        }
        return {
          status_code: 200,
          body: {
            plan_type: 'plus',
            rate_limit: {
              allowed: true,
              primary_window: { used_percent: 20, limit_window_seconds: 18_000, reset_at: 1_798_410_000 },
            },
          },
        };
      }
      if (authIndex === 'idx-claude-403') {
        return { status_code: 403, body: { error: { message: 'missing scope' } } };
      }
      if (authIndex === 'idx-ag-timeout') {
        await new Promise<void>((_, reject) => {
          signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      if (authIndex === 'idx-ag-ok') {
        return {
          status_code: 200,
          body: {
            groups: [
              {
                displayName: 'Gemini',
                buckets: [
                  { bucketId: 'gemini-2.5-pro', window: '5h', remainingFraction: 0.9, resetTime: '2026-12-27T22:00:00Z' },
                ],
              },
            ],
          },
        };
      }
      return { status_code: 404, body: {} };
    },
  };

  const creds: ManagementCredentialFile[] = [
    { name: 'codex-1.json', type: 'codex', auth_id: 'a-codex', auth_index: 'idx-codex-retry', id_token: 'secret-jwt-must-not-leak' },
    { name: 'claude-403.json', type: 'claude', auth_id: 'a-claude', auth_index: 'idx-claude-403' },
    { name: 'ag-ok.json', type: 'antigravity', auth_id: 'a-ag-ok', auth_index: 'idx-ag-ok', project_id: 'proj-1' },
    { name: 'ag-to.json', type: 'antigravity', auth_id: 'a-ag-to', auth_index: 'idx-ag-timeout', project_id: 'proj-2' },
  ];

  const coord = new QuotaRefreshCoordinator();
  // Seed a prior good snapshot for claude-403 so we verify failed refresh preserves it!
  const priorTs = currentNow - 10 * 60_000;
  coord.seedKnownSnapshots([
    {
      upstream_account_id: 'acct-idle-claude-a-claude',
      provider_id: 'claude',
      observed_at_ms: priorTs,
      window_kind: 'rolling_5h',
      model_scope: '*',
      provenance: 'provider_reported',
      utilization_pct: 40,
      remaining_pct: 60,
      remaining_units: null,
      limit_units: null,
      unit_label: 'percent',
      resets_at_ms: currentNow + 3600_000,
      rate_limited: false,
    },
  ]);

  const results = await coord.refreshCredentials(caller, creds, [], {
    force: true,
    concurrency: 2,
    timeoutMs: 30,
    maxRetries: 1,
    baseBackoffMs: 1,
    now: () => currentNow,
    sleep: async () => {},
  });

  // Verify ONLY allowlisted fixed read-only URLs were called
  const allowed = new Set<string>([
    FIXED_PROVIDER_QUOTA_URLS.codexUsage,
    FIXED_PROVIDER_QUOTA_URLS.claudeUsage,
    FIXED_PROVIDER_QUOTA_URLS.claudeProfile,
    ...FIXED_PROVIDER_QUOTA_URLS.antigravityQuotaUrls,
  ]);
  for (const u of calledUrls) {
    assert.equal(allowed.has(u), true, `unexpected URL called: ${u}`);
  }

  const rCodex = results.find((r) => r.credentialName === 'codex-1.json')!;
  const rClaude = results.find((r) => r.credentialName === 'claude-403.json')!;
  const rAgOk = results.find((r) => r.credentialName === 'ag-ok.json')!;
  const rAgTo = results.find((r) => r.credentialName === 'ag-to.json')!;

  assert.equal(rCodex.status, 'ok');
  assert.equal(codexAttempts, 2);
  assert.equal(JSON.stringify(rCodex.snapshots).includes('secret-jwt-must-not-leak'), false);

  // Failed refresh MUST preserve previous good timestamp & snapshots!
  assert.equal(rClaude.status, 'error');
  assert.equal(rClaude.errorStatus, 403);
  assert.equal(rClaude.lastGoodObservedAtMs, priorTs);
  assert.equal(rClaude.snapshots.length, 1);
  assert.equal(rClaude.snapshots[0].remaining_pct, 60);

  assert.equal(rAgOk.status, 'ok');
  assert.equal(rAgOk.snapshots[0].remaining_pct, 90);

  assert.equal(rAgTo.status, 'error');
  assert.match(rAgTo.error ?? '', /timed out/i);
});

test('normalizePluginListResponse preserves menus, config_fields, quota and oauth capabilities', () => {
  const norm = normalizePluginListResponse({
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
        supports_oauth: false,
        config_fields: [
          { name: 'priority', type: 'integer', description: 'Plugin execution priority' },
          { name: 'mode', type: 'enum', enum_values: ['strict', 'advisory'], description: 'Scheduling mode' },
        ],
        menus: [],
        metadata: {
          name: 'Quota Aware Scheduler',
          version: '1.1.0',
          author: 'router-for-me',
        },
      },
      {
        id: 'custom-ui-plugin',
        registered: true,
        configured: true,
        enabled: true,
        effective_enabled: true,
        menus: [{ path: 'dashboard', menu: 'Dashboard', description: 'Custom panel' }],
        metadata: { name: 'Custom UI', version: '0.2.0' },
      },
    ],
  });

  assert.equal(norm.pluginsEnabled, true);
  assert.equal(norm.pluginsDir, '/var/lib/cliproxy/plugins');
  assert.equal(norm.plugins.length, 2);
  assert.equal(norm.plugins[0].supportsQuota, true);
  assert.equal(norm.plugins[0].quotaProvider, 'claude');
  assert.equal(norm.plugins[0].configFields.length, 2);
  assert.equal(norm.plugins[0].menus.length, 0);
  assert.equal(norm.plugins[1].menus.length, 1);
  assert.equal(norm.plugins[1].menus[0].path, 'dashboard');
});
