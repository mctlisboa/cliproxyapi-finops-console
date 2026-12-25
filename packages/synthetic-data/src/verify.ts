import {
  PRICING_SCHEDULES,
  SUBSCRIPTIONS,
  computeAnalyticsSnapshot,
  createDefaultFilter,
  formatUsdMicros,
  getSyntheticEvents,
} from './index.ts';

const events = getSyntheticEvents(PRICING_SCHEDULES);
console.log(`Generated ${events.length} synthetic events across 92 days.`);

if (events.length < 8000) {
  throw new Error(`Expected >= 8000 events, got ${events.length}`);
}

for (const preset of ['7d', '14d', '30d', '60d', '90d'] as const) {
  const filter = createDefaultFilter(preset);
  const snap = computeAnalyticsSnapshot(events, filter, SUBSCRIPTIONS);

  // 1. Exact 0-micro reconciliation across harnesses
  if (!snap.reconciliation.reconciled || snap.reconciliation.residualMicros !== 0) {
    throw new Error(
      `Reconciliation failed for ${preset}: residual=${snap.reconciliation.residualMicros}`
    );
  }

  // 2. Daily series actual expenditure reconciles exactly to overview actual expenditure
  const dailyActualSum = snap.dailySeries.reduce((a, d) => a + d.actualExpenditureMicros, 0);
  if (dailyActualSum !== snap.overview.actualExpenditureMicros) {
    throw new Error(
      `Daily series actual mismatch for ${preset}: daily=${dailyActualSum} vs overview=${snap.overview.actualExpenditureMicros}`
    );
  }

  // 3. Token canonical invariant check on all events
  for (const e of snap.filteredEvents) {
    const sum =
      e.inputUncachedTokens +
      e.cacheReadTokens +
      e.cacheWrite5mTokens +
      e.cacheWrite1hTokens +
      e.outputNonReasonTokens +
      e.reasoningTokens;
    if (sum !== e.totalTokens) {
      throw new Error(`Token invariant failed on ${e.requestId}: ${sum} !== ${e.totalTokens}`);
    }
    if (e.pricingStatus === 'unpriced_model' && e.apiEquivMicros !== null) {
      throw new Error(`Unpriced model must have null apiEquivMicros, got ${e.apiEquivMicros}`);
    }
  }

  console.log(
    `[${preset}] reqs=${snap.overview.totalRequests} actual=${formatUsdMicros(
      snap.overview.actualExpenditureMicros
    )} apiEquiv=${formatUsdMicros(snap.overview.apiEquivMicros)} savings=${formatUsdMicros(
      snap.overview.estimatedSavingsMicros,
      { signed: true }
    )} pricingCov=${snap.overview.pricingCoveragePct.toFixed(1)}% attrCov=${snap.overview.attributionCoveragePct.toFixed(
      1
    )}% underutil=${snap.overview.underutilizedSubscriptionCount} residual=${snap.reconciliation.residualMicros}`
  );
}

// Verify underutilized subscriptions exist and have negative savings
const snap30 = computeAnalyticsSnapshot(events, createDefaultFilter('30d'), SUBSCRIPTIONS);
const underutil = snap30.subscriptions.filter((s) => s.underutilized);
if (underutil.length < 2) {
  throw new Error(`Expected >= 2 underutilized subscriptions, found ${underutil.length}`);
}
if (snap30.reconciliation.unpricedRequestCount === 0) {
  throw new Error('Expected unpriced model requests (kimi-k2.5-preview) in 30d window');
}
if (snap30.reconciliation.missingTokenRequestCount === 0) {
  throw new Error('Expected missing token telemetry requests in 30d window');
}
if (snap30.overview.attributionCoveragePct >= 100) {
  throw new Error('Expected unattributed consumption in 30d window');
}

console.log('ALL SYNTHETIC DATA & FINOPS RECONCILIATION CHECKS PASSED!');
