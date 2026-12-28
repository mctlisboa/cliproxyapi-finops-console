import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deriveAutoRoutingPanelState,
  formatSchedulerWeight,
  parseSubscriptionRoutingSnapshot,
} from '../src/utils/autoRouting.ts';
import { resolveProviderBrand } from '../src/utils/providerBrand.ts';

test('actual quota-aware v1.1.0 schema (at, observed, short, long, reset, retry, custom) parses computed weight 5.38 and all statuses accurately', () => {
  const atIso = '2026-12-28T13:00:00Z';
  const atMs = Date.parse(atIso);

  const snap = parseSubscriptionRoutingSnapshot({
    at: atIso,
    accounts: [
      {
        account: 'claude-seat-01.json',
        provider: 'claude',
        status: 'active',
        weight: 5.38,
        observed: '2026-12-28T12:57:00Z', // 3 minutes before `at`
        short: { remaining: 90, reset: '2026-12-28T13:20:00Z' },
        long: { remaining: 74, reset: '2027-01-01T00:00:00Z' },
      },
      {
        account: 'claude-seat-02-long-only.json',
        provider: 'claude',
        status: 'active',
        weight: 1.84,
        observed: '2026-12-28T12:55:00Z',
        short: { remaining: 0, reset: '2026-12-28T12:50:00Z' }, // expired short window
        long: { pct: 65, reset: '2027-01-02T00:00:00Z' }, // valid weekly window
      },
      {
        account: 'claude-seat-03-stale.json',
        provider: 'claude',
        status: 'active',
        weight: 1.0,
        observed: '2026-12-28T12:10:00Z', // 50 minutes old (> 30m stale)
        short: { remaining: 80, reset: '2026-12-28T14:00:00Z' },
        long: { remaining: 60, reset: '2027-01-02T00:00:00Z' },
      },
      {
        account: 'claude-fallback-key',
        provider: 'claude',
        status: 'custom',
        custom: true,
        priority: -100,
      },
      {
        account: 'codex-custom-status-only',
        provider: 'codex',
        status: 'custom',
      },
      {
        account: 'codex-cooling.json',
        provider: 'codex',
        status: 'active',
        retry: '2026-12-28T13:04:30Z', // 4m30s cooldown
        weight: 0,
      },
      {
        account: 'antigravity-01.json',
        provider: 'antigravity',
        status: 'unavailable',
        reason: 'Outside quota-aware plugin scope',
      },
    ],
  });

  // Snapshot timestamp parsed from `at`
  assert.equal(snap.generatedAtMs, atMs);
  assert.equal(snap.rows.length, 7);

  // 1. Weight 5.38 with `observed`, `short.reset`, `long.reset` MUST be Computed score
  const c1 = snap.rows.find((r) => r.account === 'claude-seat-01.json');
  assert.ok(c1);
  assert.equal(c1.scoreKind, 'computed');
  assert.equal(c1.statusLabel, 'Computed score');
  assert.equal(formatSchedulerWeight(c1.weight), '5.38');
  assert.equal(c1.lastObservedAtMs, Date.parse('2026-12-28T12:57:00Z'));
  assert.equal(c1.observationAgeMs, 3 * 60_000);
  assert.equal(c1.observationStale, false);
  assert.equal(c1.shortQuota?.remainingPct, 90);
  assert.equal(c1.shortQuota?.resetsAtMs, Date.parse('2026-12-28T13:20:00Z'));
  assert.equal(c1.shortQuota?.expired, false);
  assert.equal(c1.weeklyQuota?.remainingPct, 74);
  assert.equal(c1.weeklyQuota?.resetsAtMs, Date.parse('2027-01-01T00:00:00Z'));
  assert.equal(c1.weeklyQuota?.expired, false);

  // 2. Expired `short.reset` + valid `long` window => still Computed score
  const c2 = snap.rows.find((r) => r.account === 'claude-seat-02-long-only.json');
  assert.ok(c2);
  assert.equal(c2.shortQuota?.expired, true);
  assert.equal(c2.weeklyQuota?.remainingPct, 65);
  assert.equal(c2.weeklyQuota?.expired, false);
  assert.equal(c2.scoreKind, 'computed');

  // 3. Stale `observed` (> 30m before `at`) => Neutral fallback
  const c3 = snap.rows.find((r) => r.account === 'claude-seat-03-stale.json');
  assert.ok(c3);
  assert.equal(c3.observationStale, true);
  assert.equal(c3.observationAgeMs, 50 * 60_000);
  assert.equal(c3.scoreKind, 'neutral_fallback');

  // 4. `custom` flag + status => Custom priority (never unavailable / fallback)
  const customWithPrio = snap.rows.find((r) => r.account === 'claude-fallback-key');
  assert.ok(customWithPrio);
  assert.equal(customWithPrio.scoreKind, 'custom_priority');
  assert.equal(customWithPrio.statusLabel, 'Custom priority (P-100)');

  const customStatusOnly = snap.rows.find((r) => r.account === 'codex-custom-status-only');
  assert.ok(customStatusOnly);
  assert.equal(customStatusOnly.scoreKind, 'custom_priority');
  assert.equal(customStatusOnly.statusLabel, 'Custom priority');

  // 5. `retry` timestamp => Cooldown with accurate countdown
  const cooling = snap.rows.find((r) => r.account === 'codex-cooling.json');
  assert.ok(cooling);
  assert.equal(cooling.scoreKind, 'cooldown');
  assert.equal(cooling.cooldownUntilMs, Date.parse('2026-12-28T13:04:30Z'));
  assert.equal(cooling.cooldownRemainingMs, 270_000);

  // 6. Unavailable stays distinct from custom priority
  const unavail = snap.rows.find((r) => r.account === 'antigravity-01.json');
  assert.ok(unavail);
  assert.equal(unavail.scoreKind, 'unavailable');
});

test('parseSubscriptionRoutingSnapshot also handles legacy/verbose schemas, grouped pools, and expired retry timestamps', () => {
  const now = Date.UTC(2026, 11, 28, 12, 0, 0);
  const snap = parseSubscriptionRoutingSnapshot(
    {
      generated_at_ms: now,
      pools: [
        {
          provider: 'codex',
          accounts: [
            {
              name: 'codex-seat-a',
              five_hour_utilization_pct: 25,
              five_hour_reset_in_seconds: 1200,
              seven_day_remaining_pct: 60,
              observed_at: new Date(now - 60_000).toISOString(),
              retry: new Date(now - 30_000).toISOString(), // expired cooldown should not stay cooling
              scheduler_weight: 1.84,
            },
          ],
        },
      ],
    },
    now
  );

  assert.equal(snap.rows.length, 1);
  assert.equal(snap.rows[0].provider, 'codex');
  assert.equal(snap.rows[0].shortQuota?.remainingPct, 75);
  assert.equal(snap.rows[0].weeklyQuota?.remainingPct, 60);
  assert.equal(snap.rows[0].cooldownRemainingMs, null);
  assert.equal(snap.rows[0].scoreKind, 'computed');
  assert.equal(formatSchedulerWeight(snap.rows[0].weight), '1.84');
});

test('deriveAutoRoutingPanelState distinguishes Active, Disabled, Status unavailable (HTTP 503), and Demo', () => {
  assert.equal(
    deriveAutoRoutingPanelState({
      dataMode: 'live',
      pluginLoadError: 'HTTP 503 Service Unavailable',
      quotaAwarePlugin: null,
    }),
    'status_unavailable'
  );
  assert.equal(
    deriveAutoRoutingPanelState({
      dataMode: 'live',
      pluginLoadError: null,
      quotaAwarePlugin: { registered: true, effectiveEnabled: true },
    }),
    'active'
  );
  assert.equal(
    deriveAutoRoutingPanelState({
      dataMode: 'live',
      pluginLoadError: null,
      quotaAwarePlugin: { registered: true, effectiveEnabled: false },
    }),
    'disabled'
  );
  assert.equal(
    deriveAutoRoutingPanelState({
      dataMode: 'live',
      pluginLoadError: null,
      quotaAwarePlugin: null,
    }),
    'disabled'
  );
  assert.equal(
    deriveAutoRoutingPanelState({
      dataMode: 'synthetic',
      pluginLoadError: 'HTTP 503',
      quotaAwarePlugin: null,
    }),
    'demo'
  );
});

test('resolveProviderBrand maps canonical providers and unknown monograms cleanly', () => {
  assert.equal(resolveProviderBrand('claude').key, 'claude');
  assert.equal(resolveProviderBrand('Anthropic').key, 'claude');
  assert.equal(resolveProviderBrand('codex').key, 'codex');
  assert.equal(resolveProviderBrand('openai-compatibility').key, 'codex');
  assert.equal(resolveProviderBrand('antigravity').key, 'antigravity');
  assert.equal(resolveProviderBrand('gemini-cli').key, 'gemini');
  assert.equal(resolveProviderBrand('vertex').key, 'vertex');
  assert.equal(resolveProviderBrand('openrouter').key, 'openrouter');
  assert.equal(resolveProviderBrand('custom-vendor').key, 'unknown');
  assert.equal(resolveProviderBrand('custom-vendor').monogram, 'CU');
});
