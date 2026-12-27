import assert from 'node:assert/strict';
import test from 'node:test';
import type { UpstreamAccountDTO } from '@cliproxy-finops/analytics-contracts';
import {
  FIXED_PROVIDER_QUOTA_URLS,
  QuotaRefreshCoordinator,
  computeCanonicalAccountKey,
  parseAntigravityQuotaSnapshots,
  parseClaudeQuotaSnapshots,
  parseCodexQuotaSnapshots,
  resolveActiveProxyInstance,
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
          limit_window_seconds: 30 * 24 * 3600,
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
      proxyInstanceId: 'proxy-primary',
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

test('P1.3: Codex parser NEVER guesses 5h/7d when duration omitted and NEVER infers 100% from group blocked flag', () => {
  const now = 1_798_400_000_000;
  const { snapshots } = parseCodexQuotaSnapshots(
    {
      plan_type: 'team',
      rate_limit: {
        allowed: false,
        limit_reached: true,
        primary_window: {
          // Omitted limit_window_seconds AND omitted used_percent!
          reset_at: 1_798_410_000,
        },
        secondary_window: {
          used_percent: 40,
          // Omitted limit_window_seconds!
          reset_at: 1_798_900_000,
        },
      },
    },
    {
      proxyInstanceId: 'proxy-primary',
      upstreamAccountId: 'acct-codex-nodur',
      subscriptionId: 'sub-codex',
      providerId: 'codex',
      accountLabel: 'nodur-team',
      authId: 'auth-nd',
      authIndex: 'idx-nd',
      observedAtMs: now,
    }
  );

  assert.equal(snapshots.length, 2);
  // Must NOT guess rolling_5h or rolling_7d!
  assert.equal(snapshots.some((s) => s.window_kind === 'rolling_5h' || s.window_kind === 'rolling_7d'), false);
  assert.equal(snapshots[0].window_kind, 'unknown_window');
  // Must NOT infer 100% consumption from group-level limit_reached!
  assert.equal(snapshots[0].utilization_pct, null);
  assert.equal(snapshots[0].remaining_pct, null);
  assert.equal(snapshots[0].rate_limited, false);
  // Second window has valid used_percent=40 -> 60% remaining, still unknown duration!
  assert.equal(snapshots[1].window_kind, 'unknown_window_secondary');
  assert.equal(snapshots[1].remaining_pct, 60);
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
  assert.equal(claudeSnaps.find((s) => s.model_scope === 'sonnet')?.remaining_pct, 82);

  const agSnaps = parseAntigravityQuotaSnapshots(
    [
      {
        groups: [
          {
            displayName: 'Gemini Pro',
            buckets: [
              { bucketId: 'gemini-2.5-pro-5h', displayName: '5h pool', window: '5h', remainingFraction: 0.72, resetTime: '2026-12-27T21:00:00Z' },
              { bucketId: 'gemini-2.5-pro-weekly', displayName: 'Weekly pool', window: 'weekly', remainingFraction: 0.0, resetTime: '2027-01-03T00:00:00Z' },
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
  assert.equal(agSnaps.find((s) => s.window_kind === 'rolling_5h')?.remaining_pct, 72);
  assert.equal(agSnaps.find((s) => s.window_kind === 'rolling_7d')?.remaining_pct, 0);
});

test('P1.1: Identity resolution enforces exact proxy_instance_id, forbids substring matching, and reports ambiguity', () => {
  const accounts: UpstreamAccountDTO[] = [
    {
      id: 'acct-instA-1',
      proxy_instance_id: 'proxy-A',
      provider_id: 'codex',
      auth_id: 'shared-auth-id',
      auth_index: 'idx-1',
      account_label: 'alice@example.com',
      auth_type: 'oauth',
      status: 'active',
      first_seen_at_ms: 1000,
      active_subscription_id: 'sub-A',
    },
    {
      id: 'acct-instB-1',
      proxy_instance_id: 'proxy-B',
      provider_id: 'codex',
      auth_id: 'shared-auth-id',
      auth_index: 'idx-1',
      account_label: 'alice@example.com',
      auth_type: 'oauth',
      status: 'active',
      first_seen_at_ms: 1000,
      active_subscription_id: 'sub-B',
    },
    {
      id: 'acct-dup-1',
      proxy_instance_id: 'proxy-C',
      provider_id: 'claude',
      auth_id: 'dup-auth',
      auth_index: 'idx-dup-1',
      account_label: 'dup-1',
      auth_type: 'oauth',
      status: 'active',
      first_seen_at_ms: 1000,
      active_subscription_id: 'sub-C1',
    },
    {
      id: 'acct-dup-2',
      proxy_instance_id: 'proxy-C',
      provider_id: 'claude',
      auth_id: 'dup-auth',
      auth_index: 'idx-dup-2',
      account_label: 'dup-2',
      auth_type: 'oauth',
      status: 'active',
      first_seen_at_ms: 2000,
      active_subscription_id: 'sub-C2',
    },
  ];

  // Exact proxy instance isolation
  const cred: ManagementCredentialFile = { name: 'c.json', type: 'codex', auth_id: 'shared-auth-id', auth_index: 'idx-1' };
  const resA = resolveCredentialIdentity(cred, 'codex', accounts, 'proxy-A');
  const resB = resolveCredentialIdentity(cred, 'codex', accounts, 'proxy-B');
  assert.equal(resA.identityStatus, 'matched');
  assert.equal(resA.upstreamAccountId, 'acct-instA-1');
  assert.equal(resB.identityStatus, 'matched');
  assert.equal(resB.upstreamAccountId, 'acct-instB-1');

  // Unmatched instance returns idle_unregistered (NOT cross-instance match!)
  const resX = resolveCredentialIdentity(cred, 'codex', accounts, 'proxy-NEW');
  assert.equal(resX.identityStatus, 'idle_unregistered');
  assert.equal(resX.upstreamAccountId, '');

  // Ambiguous multi-match returns explicit ambiguous status
  const dupCred: ManagementCredentialFile = { name: 'd.json', type: 'claude', auth_id: 'dup-auth' };
  const resDup = resolveCredentialIdentity(dupCred, 'claude', accounts, 'proxy-C');
  assert.equal(resDup.identityStatus, 'ambiguous');
  assert.equal(resDup.upstreamAccountId, '');
});

test('P1.4: Empty HTTP 200 and partial refreshes preserve prior valid per-window readings intact', async () => {
  let currentNow = 1_798_400_000_000;
  let phase: 'initial' | 'empty' | 'partial' | 'fail' = 'initial';

  const caller: ProxyApiCaller = {
    async proxyApiCall() {
      if (phase === 'initial') {
        return {
          status_code: 200,
          body: {
            five_hour: { utilization: 40, resets_at: '2026-12-27T20:00:00Z' },
            seven_day: { utilization: 25, resets_at: '2027-01-01T15:00:00Z' },
          },
        };
      }
      if (phase === 'empty') {
        return { status_code: 200, body: {} };
      }
      if (phase === 'partial') {
        // Only 5h returned; 7d omitted!
        return {
          status_code: 200,
          body: {
            five_hour: { utilization: 60, resets_at: '2026-12-27T20:00:00Z' },
          },
        };
      }
      return { status_code: 500, body: { error: { message: 'boom' } } };
    },
  };

  const creds: ManagementCredentialFile[] = [
    { name: 'claude-1.json', type: 'claude', auth_id: 'auth-c1', auth_index: 'idx-c1' },
  ];
  const coord = new QuotaRefreshCoordinator();
  const opts = { proxyInstanceId: 'proxy-primary', force: true, maxRetries: 0, now: () => currentNow, sleep: async () => {} };

  // 1. Initial complete refresh
  const t0 = currentNow;
  const r1 = (await coord.refreshCredentials(caller, creds, [], opts))[0];
  assert.equal(r1.outcome, 'complete');
  assert.equal(r1.snapshots.length, 2);

  // 2. Empty HTTP 200 -> MUST preserve BOTH prior 5h and 7d windows and original timestamp t0!
  currentNow += 120_000;
  phase = 'empty';
  const r2 = (await coord.refreshCredentials(caller, creds, [], opts))[0];
  assert.equal(r2.outcome, 'empty_response');
  assert.equal(r2.lastGoodObservedAtMs, t0);
  assert.equal(r2.snapshots.length, 2);
  assert.equal(r2.freshSnapshots.length, 0);

  // 3. Partial response (only 5h updated to 60% used -> 40% left) -> 7d MUST still be preserved at 75% left from t0!
  currentNow += 120_000;
  const t2 = currentNow;
  phase = 'partial';
  const r3 = (await coord.refreshCredentials(caller, creds, [], opts))[0];
  assert.equal(r3.snapshots.length, 2);
  const w5h = r3.snapshots.find((s) => s.window_kind === 'rolling_5h')!;
  const w7d = r3.snapshots.find((s) => s.window_kind === 'rolling_7d')!;
  assert.equal(w5h.remaining_pct, 40);
  assert.equal(w5h.observed_at_ms, t2);
  assert.equal(w7d.remaining_pct, 75);
  assert.equal(w7d.observed_at_ms, t0);

  // 4. Failed refresh -> preserves BOTH windows and lastGoodObservedAtMs=t2!
  currentNow += 120_000;
  phase = 'fail';
  const r4 = (await coord.refreshCredentials(caller, creds, [], opts))[0];
  assert.equal(r4.outcome, 'error');
  assert.equal(r4.lastGoodObservedAtMs, t2);
  assert.equal(r4.snapshots.length, 2);
});

test('QuotaRefreshCoordinator handles mixed providers, retries, 403 permissions, timeouts, and allowlisted URLs only', async () => {
  const currentNow = 1_798_400_000_000;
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
      return { status_code: 404, body: {} };
    },
  };

  const creds: ManagementCredentialFile[] = [
    { name: 'codex-1.json', type: 'codex', auth_id: 'a-codex', auth_index: 'idx-codex-retry', id_token: 'secret-jwt-must-not-leak' },
    { name: 'claude-403.json', type: 'claude', auth_id: 'a-claude', auth_index: 'idx-claude-403' },
    { name: 'ag-to.json', type: 'antigravity', auth_id: 'a-ag-to', auth_index: 'idx-ag-timeout', project_id: 'proj-2' },
  ];

  const coord = new QuotaRefreshCoordinator();
  const results = await coord.refreshCredentials(caller, creds, [], {
    proxyInstanceId: 'proxy-primary',
    force: true,
    concurrency: 2,
    timeoutMs: 30,
    maxRetries: 1,
    baseBackoffMs: 1,
    now: () => currentNow,
    sleep: async () => {},
  });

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
  const rAgTo = results.find((r) => r.credentialName === 'ag-to.json')!;

  assert.equal(rCodex.status, 'ok');
  assert.equal(codexAttempts, 2);
  assert.equal(JSON.stringify(rCodex.snapshots).includes('secret-jwt-must-not-leak'), false);
  assert.equal(rClaude.status, 'error');
  assert.equal(rClaude.errorStatus, 403);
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
        ],
        menus: [],
        metadata: { name: 'Quota Aware Scheduler', version: '1.1.0', author: 'router-for-me' },
      },
    ],
  });
  assert.equal(norm.plugins.length, 1);
  assert.equal(norm.plugins[0].supportsQuota, true);
  assert.equal(norm.plugins[0].menus.length, 0);
});

test('Q03: Two proxies sharing identical credentials, different subscriptions & alternating heartbeat order never cross-attribute', async () => {
  // Alternating heartbeat order: [proxy-eu, proxy-us] vs [proxy-us, proxy-eu]
  const amb1 = resolveActiveProxyInstance({ collectorInstanceIds: ['proxy-eu', 'proxy-us'] });
  const amb2 = resolveActiveProxyInstance({ collectorInstanceIds: ['proxy-us', 'proxy-eu'] });
  assert.equal(amb1.status, 'ambiguous');
  assert.equal(amb2.status, 'ambiguous');
  assert.deepEqual(amb1.candidates, ['proxy-eu', 'proxy-us']);
  assert.deepEqual(amb2.candidates, ['proxy-eu', 'proxy-us']);

  // Single unambiguous instance auto-resolves
  const single = resolveActiveProxyInstance({ collectorInstanceIds: ['proxy-eu'] });
  assert.equal(single.status, 'resolved');
  assert.equal(single.instanceId, 'proxy-eu');

  // Authoritative management plugin config or explicit binding overrides alternating heartbeat order
  const boundEu = resolveActiveProxyInstance({
    explicitInstanceId: 'proxy-eu',
    collectorInstanceIds: ['proxy-us', 'proxy-eu'],
  });
  const cfgUs = resolveActiveProxyInstance({
    managementPluginInstanceId: 'proxy-us',
    collectorInstanceIds: ['proxy-eu', 'proxy-us'],
  });
  assert.equal(boundEu.status, 'resolved');
  assert.equal(boundEu.instanceId, 'proxy-eu');
  assert.equal(cfgUs.status, 'resolved');
  assert.equal(cfgUs.instanceId, 'proxy-us');

  // Two proxies with IDENTICAL auth_id & auth_index linked to DIFFERENT subscriptions
  const sharedAccounts: UpstreamAccountDTO[] = [
    {
      id: 'acct-eu-shared',
      proxy_instance_id: 'proxy-eu',
      provider_id: 'claude',
      auth_id: 'shared-auth-01',
      auth_index: 'idx-1',
      account_label: 'seat@corp.com',
      auth_type: 'oauth',
      status: 'active',
      first_seen_at_ms: 1000,
      active_subscription_id: 'sub-eu',
    },
    {
      id: 'acct-us-shared',
      proxy_instance_id: 'proxy-us',
      provider_id: 'claude',
      auth_id: 'shared-auth-01',
      auth_index: 'idx-1',
      account_label: 'seat@corp.com',
      auth_type: 'oauth',
      status: 'active',
      first_seen_at_ms: 1000,
      active_subscription_id: 'sub-us',
    },
  ];
  const cred: ManagementCredentialFile = {
    name: 'claude.json',
    type: 'claude',
    auth_id: 'shared-auth-01',
    auth_index: 'idx-1',
  };

  let callCount = 0;
  const caller: ProxyApiCaller = {
    async proxyApiCall() {
      callCount++;
      const util = callCount === 1 ? 20 : 70;
      return { status_code: 200, body: { five_hour: { utilization: util, resets_at: '2026-12-27T22:00:00Z' } } };
    },
  };

  const coord = new QuotaRefreshCoordinator();
  const resEu = (
    await coord.refreshCredentials(caller, [cred], sharedAccounts, {
      proxyInstanceId: 'proxy-eu',
      force: true,
      maxRetries: 0,
      sleep: async () => {},
    })
  )[0];
  const resUs = (
    await coord.refreshCredentials(caller, [cred], sharedAccounts, {
      proxyInstanceId: 'proxy-us',
      force: true,
      maxRetries: 0,
      sleep: async () => {},
    })
  )[0];

  assert.equal(resEu.upstreamAccountId, 'acct-eu-shared');
  assert.equal(resEu.subscriptionId, 'sub-eu');
  assert.equal(resEu.snapshots[0].remaining_pct, 80);

  assert.equal(resUs.upstreamAccountId, 'acct-us-shared');
  assert.equal(resUs.subscriptionId, 'sub-us');
  assert.equal(resUs.snapshots[0].remaining_pct, 30);

  // Verify reconcileAccountId migrates cache entry cleanly without duplicates
  const tempKey = computeCanonicalAccountKey({ proxyInstanceId: 'proxy-eu', providerId: 'codex', authId: 'idle-1' });
  assert.equal(coord.reconcileAccountId(tempKey, 'acct-codex-canon'), 'acct:acct-codex-canon');
});

test('A01: Proxy replacement at same URL detects obsolete/conflicting sessionStorage bindings and never persists to stale instance', () => {
  // Exact A01 reproduction:
  // Stored binding = old-proxy, Management plugin instance = current-proxy, Known collectors = [current-proxy]
  const conflict = resolveActiveProxyInstance({
    explicitInstanceId: 'old-proxy',
    managementPluginInstanceId: 'current-proxy',
    collectorInstanceIds: ['current-proxy'],
  });
  assert.equal(conflict.status, 'binding_conflict');
  assert.equal(conflict.instanceId, '', 'Must NEVER silently resolve to old-proxy');
  assert.equal(conflict.invalidBindingId, 'old-proxy');
  assert.equal(conflict.suggestedInstanceId, 'current-proxy');
  assert.deepEqual(conflict.candidates, ['current-proxy']);

  // Stale binding without plugin config (single known collector after proxy replacement)
  const staleSingle = resolveActiveProxyInstance({
    explicitInstanceId: 'old-proxy',
    collectorInstanceIds: ['current-proxy'],
  });
  assert.equal(staleSingle.status, 'stale_binding');
  assert.equal(staleSingle.instanceId, '');
  assert.equal(staleSingle.invalidBindingId, 'old-proxy');
  assert.equal(staleSingle.suggestedInstanceId, 'current-proxy');
  assert.deepEqual(staleSingle.candidates, ['current-proxy']);

  // Authoritative plugin conflict even when saved binding still exists in known collectors (two proxies)
  const conflictMulti1 = resolveActiveProxyInstance({
    explicitInstanceId: 'proxy-us',
    managementPluginInstanceId: 'proxy-eu',
    collectorInstanceIds: ['proxy-us', 'proxy-eu'],
  });
  const conflictMulti2 = resolveActiveProxyInstance({
    explicitInstanceId: 'proxy-us',
    managementPluginInstanceId: 'proxy-eu',
    collectorInstanceIds: ['proxy-eu', 'proxy-us'],
  });
  assert.equal(conflictMulti1.status, 'binding_conflict');
  assert.equal(conflictMulti1.suggestedInstanceId, 'proxy-eu');
  assert.deepEqual(conflictMulti1, conflictMulti2, 'Must preserve heartbeat-order independence');

  // Clearing the stale binding resolves cleanly to current-proxy even with 1 candidate
  const cleared = resolveActiveProxyInstance({
    explicitInstanceId: '',
    managementPluginInstanceId: 'current-proxy',
    collectorInstanceIds: ['current-proxy'],
  });
  assert.equal(cleared.status, 'resolved');
  assert.equal(cleared.instanceId, 'current-proxy');
  assert.equal(cleared.source, 'management_config');

  // Updating the explicit binding to current-proxy resolves cleanly
  const corrected = resolveActiveProxyInstance({
    explicitInstanceId: 'current-proxy',
    managementPluginInstanceId: 'current-proxy',
    collectorInstanceIds: ['current-proxy'],
  });
  assert.equal(corrected.status, 'resolved');
  assert.equal(corrected.instanceId, 'current-proxy');
  assert.equal(corrected.source, 'explicit_binding');
});
