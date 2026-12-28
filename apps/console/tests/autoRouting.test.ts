import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatSchedulerWeight,
  parseSubscriptionRoutingSnapshot,
} from '../src/utils/autoRouting.ts';
import { resolveProviderBrand } from '../src/utils/providerBrand.ts';

test('parseSubscriptionRoutingSnapshot distinguishes computed scores, neutral fallback, custom priority, cooldown, and unavailable accounts', () => {
  const now = Date.UTC(2026, 11, 28, 12, 0, 0);
  const snap = parseSubscriptionRoutingSnapshot(
    {
      generated_at_ms: now,
      stale_after_minutes: 30,
      accounts: [
        {
          account: 'claude-01',
          provider: 'claude',
          status: 'active',
          is_computed: true,
          weight: 4.73,
          priority: 0,
          short_window: { remaining_pct: 90, resets_at_ms: now + 20 * 60_000 },
          weekly_window: { remaining_pct: 70, resets_at_ms: now + 3 * 86400_000 },
          last_observed_at_ms: now - 2 * 60_000,
        },
        {
          account: 'claude-02',
          provider: 'claude',
          status: 'active',
          is_computed: true,
          weight: 0.08,
          priority: 0,
          short_window: { remaining_pct: 4, resets_at_ms: now + 267 * 60_000 },
          weekly_window: { remaining_pct: 40, resets_at_ms: now + 3 * 86400_000 },
          last_observed_at_ms: now - 3 * 60_000,
        },
        {
          account: 'claude-03-stale',
          provider: 'claude',
          status: 'active',
          weight: 1.0,
          priority: 0,
          short_window: { remaining_pct: 55, resets_at_ms: now + 120 * 60_000 },
          last_observed_at_ms: now - 45 * 60_000, // > 30m stale => neutral fallback
        },
        {
          account: 'claude-fallback-key',
          provider: 'claude',
          status: 'deferred',
          priority: -100,
          weight: null,
        },
        {
          account: 'codex-cooling',
          provider: 'codex',
          status: 'cooldown',
          priority: 0,
          cooldown_remaining_seconds: 180,
          weight: 0,
        },
        {
          account: 'antigravity-01',
          provider: 'antigravity',
          status: 'unsupported',
          available: false,
          priority: 0,
          reason: 'Antigravity pool is outside quota-aware plugin scope',
        },
      ],
    },
    now
  );

  assert.equal(snap.rows.length, 6);

  const c1 = snap.rows.find((r) => r.account === 'claude-01');
  assert.ok(c1);
  assert.equal(c1.scoreKind, 'computed');
  assert.equal(formatSchedulerWeight(c1.weight), '4.73');
  assert.equal(c1.shortQuota?.remainingPct, 90);
  assert.equal(c1.observationStale, false);

  const c2 = snap.rows.find((r) => r.account === 'claude-02');
  assert.ok(c2);
  assert.equal(c2.scoreKind, 'computed');
  assert.equal(formatSchedulerWeight(c2.weight), '0.08');

  const c3 = snap.rows.find((r) => r.account === 'claude-03-stale');
  assert.ok(c3);
  assert.equal(c3.observationStale, true);
  assert.equal(c3.scoreKind, 'neutral_fallback');
  assert.equal(formatSchedulerWeight(c3.weight), '1.00');

  const customPrio = snap.rows.find((r) => r.account === 'claude-fallback-key');
  assert.ok(customPrio);
  assert.equal(customPrio.scoreKind, 'custom_priority');
  assert.match(customPrio.statusLabel, /P-100/);

  const cooling = snap.rows.find((r) => r.account === 'codex-cooling');
  assert.ok(cooling);
  assert.equal(cooling.scoreKind, 'cooldown');
  assert.equal(cooling.cooldownRemainingMs, 180_000);

  const unavail = snap.rows.find((r) => r.account === 'antigravity-01');
  assert.ok(unavail);
  assert.equal(unavail.scoreKind, 'unavailable');
  assert.equal(unavail.statusLabel, 'Unsupported pool');
});

test('parseSubscriptionRoutingSnapshot supports grouped pools and flat percentage/utilization fields', () => {
  const now = Date.UTC(2026, 11, 28, 12, 0, 0);
  const snap = parseSubscriptionRoutingSnapshot(
    {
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
  assert.equal(snap.rows[0].scoreKind, 'computed');
  assert.equal(formatSchedulerWeight(snap.rows[0].weight), '1.84');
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
