import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  QuotaSnapshotDTO,
  SubscriptionDTO,
  UpstreamAccountDTO,
} from '@cliproxy-finops/analytics-contracts';
import {
  QuotaRefreshCoordinator,
  computeCanonicalAccountKey,
  type ManagementCredentialFile,
} from '@cliproxy-finops/api-client';
import { buildFleetQuotaModel, classifySeatQuotaStatus } from '../src/utils/quotaFleet.ts';
import { normalizeQuotaWindow } from '../src/utils/quotaDisplay.ts';
import { buildRoutingFingerprint } from '../src/utils/routingBoard.ts';

const NOW = 1_798_400_000_000;

function makeSnap(partial: Partial<QuotaSnapshotDTO>): QuotaSnapshotDTO {
  return {
    upstream_account_id: 'acct-1',
    provider_id: 'claude',
    observed_at_ms: NOW - 60_000,
    window_kind: 'rolling_5h',
    model_scope: '*',
    provenance: 'provider_reported',
    utilization_pct: 20,
    remaining_pct: 80,
    remaining_units: null,
    limit_units: null,
    unit_label: 'percent',
    resets_at_ms: NOW + 3600_000,
    rate_limited: false,
    ...partial,
  };
}

function makeSub(id: string, provider_id = 'claude', name = id): SubscriptionDTO {
  return {
    id,
    name,
    provider_id,
    plan_name: 'Max',
    billing_mode: 'fixed_recurring',
    currency: 'USD',
    monthly_fee_micros: 200_000_000,
    overage_micros: 0,
    billing_frequency: 'monthly',
    billing_anchor_day: 1,
    cost_provenance: 'configured_recurring',
    allocation_method: 'api_equivalent',
    labels: {},
  };
}

test('Q01: Management-only 1 logical credential stays exactly 1 row before and after 3 refreshes', () => {
  const cred: ManagementCredentialFile = {
    name: 'codex-1.json',
    type: 'codex',
    auth_id: 'auth-codex-1',
    auth_index: 'idx-1',
    email: 'ops@example.com',
  };
  const reconciled = new Map<string, string>();

  // Before refresh
  const before = buildFleetQuotaModel({
    hasAnalytics: false,
    subscriptions: [],
    upstreamAccounts: [],
    storedQuotas: [],
    liveRefreshSnapshots: [],
    mgmtCredentials: [cred],
    refreshResults: {},
    reconciledKeys: reconciled,
    activeProxyInstanceId: 'local-management',
    nowMs: NOW,
  });
  assert.equal(before.unassignedRows.length, 1);

  // After refresh (snapshot has empty upstream_account_id in Management-only mode)
  const tempKey = computeCanonicalAccountKey({
    proxyInstanceId: 'local-management',
    providerId: 'codex',
    authId: 'auth-codex-1',
    authIndex: 'idx-1',
    fileName: 'codex-1.json',
  });
  const liveSnap = makeSnap({
    upstream_account_id: '',
    proxy_instance_id: 'local-management',
    provider_id: 'codex',
    auth_id: 'auth-codex-1',
    auth_index: 'idx-1',
    account_label: 'ops@example.com',
    window_kind: 'rolling_5h',
    utilization_pct: 15,
    remaining_pct: 85,
  });
  const after = buildFleetQuotaModel({
    hasAnalytics: false,
    subscriptions: [],
    upstreamAccounts: [],
    storedQuotas: [],
    liveRefreshSnapshots: [liveSnap, liveSnap, liveSnap],
    mgmtCredentials: [cred],
    refreshResults: {
      [tempKey]: {
        credentialKey: tempKey,
        credentialName: 'codex-1.json',
        providerId: 'codex',
        proxyInstanceId: 'local-management',
        identityStatus: 'idle_unregistered',
        upstreamAccountId: '',
        subscriptionId: '',
        accountLabel: 'ops@example.com',
        status: 'ok',
        outcome: 'complete',
        snapshots: [liveSnap],
        freshSnapshots: [liveSnap],
        observedAtMs: NOW,
        lastGoodObservedAtMs: NOW,
      },
    },
    reconciledKeys: reconciled,
    activeProxyInstanceId: 'local-management',
    nowMs: NOW,
  });
  assert.equal(after.unassignedRows.length, 1, 'Management-only MUST keep 1 logical row, never 2');
  assert.equal(after.unassignedRows[0].fiveHourLeft?.remainingPct, 85);
});

test('Q01: Full access reconciles resolved_account_ids (1 row, never 3), keeps paid count separate, and removes unassigned row after link', () => {
  const sub1 = makeSub('sub-1', 'claude', 'Claude Max 01');
  const cred: ManagementCredentialFile = {
    name: 'claude-idle.json',
    type: 'claude',
    auth_id: 'auth-idle-1',
    auth_index: 'idx-idle-1',
    email: 'same@example.com',
  };
  const cred2SameEmail: ManagementCredentialFile = {
    name: 'claude-idle-2.json',
    type: 'claude',
    auth_id: 'auth-idle-2',
    auth_index: 'idx-idle-2',
    email: 'same@example.com',
  };

  const coord = new QuotaRefreshCoordinator();
  const tempKey1 = computeCanonicalAccountKey({
    proxyInstanceId: 'proxy-1',
    providerId: 'claude',
    authId: 'auth-idle-1',
    authIndex: 'idx-idle-1',
  });
  coord.reconcileAccountId(tempKey1, 'acct-canonical-1');

  const storedSnap = makeSnap({
    upstream_account_id: 'acct-canonical-1',
    proxy_instance_id: 'proxy-1',
    provider_id: 'claude',
    auth_id: 'auth-idle-1',
    auth_index: 'idx-idle-1',
    account_label: 'same@example.com',
    utilization_pct: 11,
    remaining_pct: 89,
  });

  // Even before liveUpstreamAccounts reloads, reconciledKeys collapses tempKey1 -> acct-canonical-1!
  const postPersist = buildFleetQuotaModel({
    hasAnalytics: true,
    subscriptions: [sub1],
    upstreamAccounts: [],
    storedQuotas: [storedSnap],
    liveRefreshSnapshots: [],
    mgmtCredentials: [cred, cred2SameEmail],
    refreshResults: {
      'acct:acct-canonical-1': {
        credentialKey: tempKey1,
        credentialName: 'claude-idle.json',
        providerId: 'claude',
        proxyInstanceId: 'proxy-1',
        identityStatus: 'idle_unregistered',
        upstreamAccountId: 'acct-canonical-1',
        subscriptionId: '',
        accountLabel: 'same@example.com',
        status: 'ok',
        outcome: 'complete',
        snapshots: [storedSnap],
        freshSnapshots: [storedSnap],
        observedAtMs: NOW,
        lastGoodObservedAtMs: NOW,
      },
    },
    reconciledKeys: coord.getReconciledMap(),
    activeProxyInstanceId: 'proxy-1',
    nowMs: NOW,
  });

  assert.equal(postPersist.subscriptionRows.length, 1);
  assert.equal(postPersist.providerSummary.find((p) => p.provider === 'Total')?.seats, 1, 'Paid count must stay separate from unassigned');
  assert.equal(postPersist.unassignedRows.length, 2, '2 distinct credentials sharing email must stay 2 rows (never 1 merged, never 3 duplicated)');

  // Now assign acct-canonical-1 to sub-1 -> its standalone unassigned row MUST disappear!
  const linkedAcct: UpstreamAccountDTO = {
    id: 'acct-canonical-1',
    proxy_instance_id: 'proxy-1',
    provider_id: 'claude',
    auth_id: 'auth-idle-1',
    auth_index: 'idx-idle-1',
    account_label: 'same@example.com',
    auth_type: 'oauth',
    status: 'active',
    first_seen_at_ms: NOW - 10_000,
    active_subscription_id: 'sub-1',
  };
  const postAssign = buildFleetQuotaModel({
    hasAnalytics: true,
    subscriptions: [sub1],
    upstreamAccounts: [linkedAcct],
    storedQuotas: [{ ...storedSnap, subscription_id: 'sub-1' }],
    liveRefreshSnapshots: [],
    mgmtCredentials: [cred, cred2SameEmail],
    refreshResults: {},
    reconciledKeys: coord.getReconciledMap(),
    activeProxyInstanceId: 'proxy-1',
    nowMs: NOW,
  });

  assert.equal(postAssign.subscriptionRows.length, 1);
  assert.equal(postAssign.subscriptionRows[0].fiveHourLeft?.remainingPct, 89);
  assert.equal(postAssign.unassignedRows.length, 1, 'Assigned credential must disappear from unassigned rows');
});

test('Q02: General vs model-specific exhaustion across all 5 required cases + fleet counts', () => {
  // 1. General 5h 89% remaining, weekly code-review 0%
  const c1 = classifySeatQuotaStatus([
    normalizeQuotaWindow(makeSnap({ provider_id: 'codex', window_kind: 'rolling_5h', model_scope: '*', utilization_pct: 11, remaining_pct: 89 }), NOW),
    normalizeQuotaWindow(makeSnap({ provider_id: 'codex', window_kind: 'rolling_7d', model_scope: 'code-review', utilization_pct: 100, remaining_pct: 0, rate_limited: true }), NOW),
  ]);
  assert.equal(c1.status, 'partially_restricted');
  assert.equal(c1.fiveHourLeft?.remainingPct, 89);
  assert.equal(c1.sevenDayLeft, null, 'MUST NOT substitute code-review into general 7d column');
  assert.equal(c1.exhaustedModelPools.length, 1);
  assert.equal(c1.exhaustedModelPools[0].modelScopeLabel, 'code-review');

  // 2. Claude general weekly 65% remaining, Opus weekly 0%
  const c2 = classifySeatQuotaStatus([
    normalizeQuotaWindow(makeSnap({ provider_id: 'claude', window_kind: 'rolling_7d', model_scope: '*', utilization_pct: 35, remaining_pct: 65 }), NOW),
    normalizeQuotaWindow(makeSnap({ provider_id: 'claude', window_kind: 'rolling_7d', model_scope: 'opus', utilization_pct: 100, remaining_pct: 0, rate_limited: true }), NOW),
  ]);
  assert.equal(c2.status, 'partially_restricted');
  assert.equal(c2.sevenDayLeft?.remainingPct, 65);
  assert.equal(c2.exhaustedModelPools[0].modelScopeLabel, 'opus');

  // 3. Antigravity Gemini exhausted with another model available
  const c3 = classifySeatQuotaStatus([
    normalizeQuotaWindow(makeSnap({ provider_id: 'antigravity', window_kind: 'rolling_5h', model_scope: 'Gemini Pro · 5h', utilization_pct: 100, remaining_pct: 0, rate_limited: true }), NOW),
    normalizeQuotaWindow(makeSnap({ provider_id: 'antigravity', window_kind: 'rolling_5h', model_scope: 'Claude Sonnet · 5h', utilization_pct: 20, remaining_pct: 80 }), NOW),
  ]);
  assert.equal(c3.status, 'partially_restricted');
  assert.equal(c3.fiveHourLeft, null);
  assert.equal(c3.exhaustedModelPools[0].modelScopeLabel, 'Gemini Pro · 5h');

  // 4. Unknown general allowance with model-specific exhaustion -> partially_restricted (NOT exhausted!)
  const c4 = classifySeatQuotaStatus([
    normalizeQuotaWindow(makeSnap({ provider_id: 'claude', window_kind: 'rolling_7d', model_scope: '*', utilization_pct: null, remaining_pct: null }), NOW),
    normalizeQuotaWindow(makeSnap({ provider_id: 'claude', window_kind: 'rolling_7d', model_scope: 'opus', utilization_pct: 100, remaining_pct: 0, rate_limited: true }), NOW),
  ]);
  assert.equal(c4.status, 'partially_restricted');
  assert.equal(c4.sevenDayLeft?.remainingPct, null);

  // 5. Expired and stale (>30m) model-specific exhaustion -> NEVER marks seat exhausted or partially_restricted!
  const c5Expired = classifySeatQuotaStatus([
    normalizeQuotaWindow(makeSnap({ provider_id: 'claude', window_kind: 'rolling_7d', model_scope: '*', utilization_pct: 35, remaining_pct: 65 }), NOW),
    normalizeQuotaWindow(makeSnap({ provider_id: 'claude', window_kind: 'rolling_7d', model_scope: 'opus', utilization_pct: 100, remaining_pct: 0, rate_limited: true, resets_at_ms: NOW - 10_000 }), NOW),
  ]);
  assert.equal(c5Expired.status, 'available');

  const c5Stale = classifySeatQuotaStatus([
    normalizeQuotaWindow(makeSnap({ provider_id: 'claude', window_kind: 'rolling_7d', model_scope: '*', utilization_pct: 35, remaining_pct: 65 }), NOW),
    normalizeQuotaWindow(makeSnap({ provider_id: 'claude', window_kind: 'rolling_7d', model_scope: 'opus', utilization_pct: 100, remaining_pct: 0, rate_limited: true, observed_at_ms: NOW - 45 * 60_000 }), NOW),
  ]);
  assert.equal(c5Stale.status, 'available');

  // Fleet summary count check: 1 partially_restricted + 1 general exhausted = 2 seats, distinct columns!
  const fleet = buildFleetQuotaModel({
    hasAnalytics: true,
    subscriptions: [makeSub('sub-partial', 'claude'), makeSub('sub-gen-ex', 'claude')],
    upstreamAccounts: [],
    storedQuotas: [
      makeSnap({ upstream_account_id: 'a1', subscription_id: 'sub-partial', window_kind: 'rolling_7d', model_scope: '*', utilization_pct: 35, remaining_pct: 65 }),
      makeSnap({ upstream_account_id: 'a1', subscription_id: 'sub-partial', window_kind: 'rolling_7d', model_scope: 'opus', utilization_pct: 100, remaining_pct: 0, rate_limited: true }),
      makeSnap({ upstream_account_id: 'a2', subscription_id: 'sub-gen-ex', window_kind: 'rolling_5h', model_scope: '*', utilization_pct: 100, remaining_pct: 0, rate_limited: true }),
    ],
    liveRefreshSnapshots: [],
    mgmtCredentials: [],
    refreshResults: {},
    reconciledKeys: new Map(),
    activeProxyInstanceId: 'proxy-1',
    nowMs: NOW,
  });
  const total = fleet.providerSummary.find((r) => r.provider === 'Total')!;
  assert.equal(total.seats, 2);
  assert.equal(total.partiallyRestricted, 1);
  assert.equal(total.exhausted, 1);
});

test('Q04: buildRoutingFingerprint detects concurrent modifications to config OR credential priority/weight', () => {
  const cfg = { routing: { strategy: 'round-robin' }, 'api-keys': {} };
  const creds1 = [{ name: 'a.json', priority: 10, weight: 2, disabled: false }];
  const creds2PrioChanged = [{ name: 'a.json', priority: 20, weight: 2, disabled: false }];
  const creds3WeightChanged = [{ name: 'a.json', priority: 10, weight: 5, disabled: false }];

  const fpBase = buildRoutingFingerprint(cfg, creds1);
  assert.equal(fpBase, buildRoutingFingerprint(cfg, creds1));
  assert.notEqual(fpBase, buildRoutingFingerprint(cfg, creds2PrioChanged), 'Must detect concurrent credential priority edit');
  assert.notEqual(fpBase, buildRoutingFingerprint(cfg, creds3WeightChanged), 'Must detect concurrent credential weight edit');
});
