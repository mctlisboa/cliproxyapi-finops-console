import {
  AGENTS,
  ANCHOR_NOW_MS,
  DAY_MS,
  HARNESSES,
  MODELS,
  PROJECTS,
  PROVIDERS,
  SUBSCRIPTIONS,
  UPSTREAM_ACCOUNTS,
} from './catalog.ts';
import { formatDayKey } from './generator.ts';
import type {
  AgentRollup,
  AlertItem,
  AllocationMethod,
  AllocationSlice,
  AnalyticsSnapshot,
  AttributionStatus,
  ComparisonDeltas,
  DailySeriesPoint,
  DateRangePreset,
  FilterState,
  HarnessRollup,
  ModelRollup,
  OverviewSummary,
  ProjectRollup,
  QuotaProvenance,
  ReasoningEffort,
  ReconciliationReport,
  Subscription,
  SubscriptionRollup,
  UsageEvent,
} from './types.ts';

export function createDefaultFilter(preset: DateRangePreset = '30d'): FilterState {
  const days = presetToDays(preset);
  return {
    preset,
    startMs: ANCHOR_NOW_MS - days * DAY_MS,
    endMs: ANCHOR_NOW_MS,
    comparePrevious: true,
    providerId: 'all',
    subscriptionId: 'all',
    harnessId: 'all',
    projectId: 'all',
    modelId: 'all',
    allocationMethodOverride: 'subscription_default',
  };
}

export function presetToDays(preset: DateRangePreset): number {
  switch (preset) {
    case '7d':
      return 7;
    case '14d':
      return 14;
    case '30d':
      return 30;
    case '60d':
      return 60;
    case '90d':
      return 90;
    default:
      return 30;
  }
}

/** Exact integer Hamilton / Largest Remainder allocation guaranteeing sum === totalMicros. */
export function allocateLargestRemainder(
  totalMicros: number,
  weights: Array<{ key: string; label: string; weight: number; apiEquivMicros: number; tokens: number; requests: number }>
): { slices: AllocationSlice[]; unallocatedMicros: number } {
  if (totalMicros <= 0) {
    return {
      slices: weights.map((w) => ({
        key: w.key,
        label: w.label,
        allocatedMicros: 0,
        apiEquivMicros: w.apiEquivMicros,
        tokens: w.tokens,
        requests: w.requests,
        sharePct: 0,
      })),
      unallocatedMicros: 0,
    };
  }

  const positiveWeights = weights.filter((w) => w.weight > 0);
  const totalWeight = positiveWeights.reduce((acc, w) => acc + BigInt(Math.round(w.weight)), 0n);

  if (totalWeight <= 0n) {
    return {
      slices: [
        {
          key: '__unallocated__',
          label: 'Unallocated (Idle Subscription)',
          allocatedMicros: totalMicros,
          apiEquivMicros: 0,
          tokens: 0,
          requests: 0,
          sharePct: 100,
          isUnallocated: true,
        },
      ],
      unallocatedMicros: totalMicros,
    };
  }

  const totalBig = BigInt(Math.round(totalMicros));
  const preliminary = positiveWeights.map((w) => {
    const wBig = BigInt(Math.round(w.weight));
    const exactNum = totalBig * wBig;
    const floorVal = exactNum / totalWeight;
    const remainder = exactNum % totalWeight;
    return {
      ...w,
      allocated: Number(floorVal),
      remainder,
    };
  });

  let allocatedSum = preliminary.reduce((acc, item) => acc + item.allocated, 0);
  let residual = Math.round(totalMicros) - allocatedSum;

  const byRemainder = [...preliminary].sort((a, b) => {
    if (b.remainder !== a.remainder) return b.remainder > a.remainder ? 1 : -1;
    return a.key.localeCompare(b.key);
  });

  for (let i = 0; i < residual && i < byRemainder.length; i++) {
    byRemainder[i].allocated += 1;
    allocatedSum += 1;
  }

  const slices: AllocationSlice[] = preliminary
    .map((item) => ({
      key: item.key,
      label: item.label,
      allocatedMicros: item.allocated,
      apiEquivMicros: item.apiEquivMicros,
      tokens: item.tokens,
      requests: item.requests,
      sharePct: (item.allocated / totalMicros) * 100,
    }))
    .sort((a, b) => b.allocatedMicros - a.allocatedMicros);

  return { slices, unallocatedMicros: 0 };
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function filterEvents(events: UsageEvent[], filter: FilterState, startMs: number, endMs: number): UsageEvent[] {
  return events.filter((e) => {
    if (e.requestedAtMs < startMs || e.requestedAtMs > endMs) return false;
    if (filter.providerId !== 'all' && e.providerId !== filter.providerId) return false;
    if (filter.subscriptionId !== 'all' && e.subscriptionId !== filter.subscriptionId) return false;
    if (filter.harnessId !== 'all' && e.harnessId !== filter.harnessId) return false;
    if (filter.projectId !== 'all' && e.projectId !== filter.projectId) return false;
    if (filter.modelId !== 'all' && e.executedModel !== filter.modelId) return false;
    return true;
  });
}

function proratedFixedFeeMicros(sub: Subscription, windowDays: number): number {
  if (sub.billingMode === 'payg_metered' || sub.monthlyFeeMicros <= 0) return 0;
  // Exact day-proration against a 30-day canonical billing month using BigInt rounding
  const num = BigInt(sub.monthlyFeeMicros) * BigInt(Math.round(windowDays * 100)) + 1500n;
  return Number(num / 3000n) + sub.overageMicros;
}

function pctDelta(current: number, previous: number): number | null {
  if (previous === 0) return current === 0 ? 0 : null;
  return ((current - previous) / Math.abs(previous)) * 100;
}

export function computeAnalyticsSnapshot(
  allEvents: UsageEvent[],
  filter: FilterState,
  subscriptions: Subscription[] = SUBSCRIPTIONS
): AnalyticsSnapshot {
  const windowDays = Math.max(1, (filter.endMs - filter.startMs) / DAY_MS);

  // Scope-matched subscriptions (note: if filtering by provider/subscription, scope subscriptions accordingly)
  const scopedSubscriptions = subscriptions.filter((sub) => {
    if (filter.providerId !== 'all' && sub.providerId !== filter.providerId) return false;
    if (filter.subscriptionId !== 'all' && sub.id !== filter.subscriptionId) return false;
    return true;
  });

  // For accurate per-subscription cost allocation when harness/project/model filters are active,
  // we compute each subscription's allocation across ALL traffic on that subscription in the time window,
  // then slice to the filtered harness/project/model! That way filtering by one harness shows its
  // honest allocated share rather than assigning 100% of a shared subscription to that single harness.
  const timeAndSubEvents = allEvents.filter((e) => {
    if (e.requestedAtMs < filter.startMs || e.requestedAtMs > filter.endMs) return false;
    if (filter.providerId !== 'all' && e.providerId !== filter.providerId) return false;
    if (filter.subscriptionId !== 'all' && e.subscriptionId !== filter.subscriptionId) return false;
    return true;
  });

  const filteredEvents = filterEvents(allEvents, filter, filter.startMs, filter.endMs);
  const hasWorkloadSliceFilter =
    filter.harnessId !== 'all' || filter.projectId !== 'all' || filter.modelId !== 'all';

  const providerMap = new Map(PROVIDERS.map((p) => [p.id, p]));
  const harnessMap = new Map(HARNESSES.map((h) => [h.id, h]));
  const projectMap = new Map(PROJECTS.map((p) => [p.id, p]));
  const modelMap = new Map(MODELS.map((m) => [m.id, m]));

  // 1. Per-subscription rollups & independent per-subscription cost allocation
  const harnessAllocatedTotals = new Map<string, number>();
  const harnessSubBreakdown = new Map<
    string,
    Array<{ subscriptionId: string; subscriptionName: string; allocatedMicros: number; apiEquivMicros: number; tokens: number }>
  >();
  const projectAllocatedTotals = new Map<string, number>();
  const agentAllocatedTotals = new Map<string, number>();

  let totalUnallocatedIdleMicros = 0;

  const subRollups: SubscriptionRollup[] = scopedSubscriptions.map((sub) => {
    const subAllEvents = timeAndSubEvents.filter((e) => e.subscriptionId === sub.id);
    const subVisibleEvents = hasWorkloadSliceFilter
      ? filteredEvents.filter((e) => e.subscriptionId === sub.id)
      : subAllEvents;

    let requests = 0;
    let successRequests = 0;
    let failedRequests = 0;
    let rateLimitRequests = 0;
    let totalTokens = 0;
    let inputUncachedTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    let outputNonReasonTokens = 0;
    let reasoningTokens = 0;
    let apiEquivMicros = 0;
    let meteredActualAllMicros = 0;
    let pricedSuccessCount = 0;

    // Group full subscription traffic for honest allocation
    const byHarness = new Map<string, { apiEquiv: number; tokens: number; requests: number }>();
    const byProject = new Map<string, { apiEquiv: number; tokens: number; requests: number }>();
    const byAgent = new Map<string, { apiEquiv: number; tokens: number; requests: number }>();

    for (const e of subAllEvents) {
      const equiv = e.apiEquivMicros ?? 0;
      meteredActualAllMicros += e.meteredActualMicros;

      const hAcc = byHarness.get(e.harnessId) ?? { apiEquiv: 0, tokens: 0, requests: 0 };
      hAcc.apiEquiv += equiv;
      hAcc.tokens += e.totalTokens;
      hAcc.requests += e.failed ? 0 : 1;
      byHarness.set(e.harnessId, hAcc);

      const pAcc = byProject.get(e.projectId) ?? { apiEquiv: 0, tokens: 0, requests: 0 };
      pAcc.apiEquiv += equiv;
      pAcc.tokens += e.totalTokens;
      pAcc.requests += e.failed ? 0 : 1;
      byProject.set(e.projectId, pAcc);

      const aAcc = byAgent.get(e.agentId) ?? { apiEquiv: 0, tokens: 0, requests: 0 };
      aAcc.apiEquiv += equiv;
      aAcc.tokens += e.totalTokens;
      aAcc.requests += e.failed ? 0 : 1;
      byAgent.set(e.agentId, aAcc);
    }

    for (const e of subVisibleEvents) {
      requests += 1;
      if (e.failed) {
        failedRequests += 1;
        if (e.failureCategory === 'rate_limit') rateLimitRequests += 1;
      } else {
        successRequests += 1;
        if (e.pricingStatus === 'priced') pricedSuccessCount += 1;
      }
      totalTokens += e.totalTokens;
      inputUncachedTokens += e.inputUncachedTokens;
      cacheReadTokens += e.cacheReadTokens;
      cacheWriteTokens += e.cacheWrite5mTokens + e.cacheWrite1hTokens;
      outputNonReasonTokens += e.outputNonReasonTokens;
      reasoningTokens += e.reasoningTokens;
      if (e.apiEquivMicros !== null) apiEquivMicros += e.apiEquivMicros;
    }

    const fullPeriodActualMicros =
      sub.billingMode === 'payg_metered'
        ? meteredActualAllMicros
        : proratedFixedFeeMicros(sub, windowDays);

    const pricingCoveragePct =
      successRequests > 0 ? (pricedSuccessCount / successRequests) * 100 : 100;

    const requestedMethod: AllocationMethod =
      filter.allocationMethodOverride === 'subscription_default'
        ? sub.allocationMethod
        : filter.allocationMethodOverride;
    // Fallback to tokens weighting if api_equivalent requested with <80% pricing coverage
    const effectiveMethod: AllocationMethod =
      requestedMethod === 'api_equivalent' && pricingCoveragePct < 80 ? 'tokens' : requestedMethod;

    const pickWeight = (acc: { apiEquiv: number; tokens: number; requests: number }): number => {
      if (effectiveMethod === 'tokens') return acc.tokens;
      if (effectiveMethod === 'requests') return acc.requests;
      return acc.apiEquiv > 0 ? acc.apiEquiv : acc.tokens;
    };

    const harnessAlloc = allocateLargestRemainder(
      fullPeriodActualMicros,
      Array.from(byHarness.entries()).map(([k, acc]) => ({
        key: k,
        label: harnessMap.get(k)?.displayName ?? k,
        weight: pickWeight(acc),
        apiEquivMicros: acc.apiEquiv,
        tokens: acc.tokens,
        requests: acc.requests,
      }))
    );

    const projectAlloc = allocateLargestRemainder(
      fullPeriodActualMicros,
      Array.from(byProject.entries()).map(([k, acc]) => ({
        key: k,
        label: projectMap.get(k)?.displayName ?? k,
        weight: pickWeight(acc),
        apiEquivMicros: acc.apiEquiv,
        tokens: acc.tokens,
        requests: acc.requests,
      }))
    );

    const agentAlloc = allocateLargestRemainder(
      fullPeriodActualMicros,
      Array.from(byAgent.entries()).map(([k, acc]) => ({
        key: k,
        label: k,
        weight: pickWeight(acc),
        apiEquivMicros: acc.apiEquiv,
        tokens: acc.tokens,
        requests: acc.requests,
      }))
    );

    totalUnallocatedIdleMicros += harnessAlloc.unallocatedMicros;

    for (const s of harnessAlloc.slices) {
      if (s.isUnallocated) continue;
      if (filter.harnessId !== 'all' && s.key !== filter.harnessId) continue;
      harnessAllocatedTotals.set(s.key, (harnessAllocatedTotals.get(s.key) ?? 0) + s.allocatedMicros);
      const list = harnessSubBreakdown.get(s.key) ?? [];
      list.push({
        subscriptionId: sub.id,
        subscriptionName: sub.name,
        allocatedMicros: s.allocatedMicros,
        apiEquivMicros: s.apiEquivMicros,
        tokens: s.tokens,
      });
      harnessSubBreakdown.set(s.key, list);
    }

    for (const s of projectAlloc.slices) {
      if (s.isUnallocated) continue;
      if (filter.projectId !== 'all' && s.key !== filter.projectId) continue;
      projectAllocatedTotals.set(s.key, (projectAllocatedTotals.get(s.key) ?? 0) + s.allocatedMicros);
    }

    for (const s of agentAlloc.slices) {
      if (s.isUnallocated) continue;
      agentAllocatedTotals.set(s.key, (agentAllocatedTotals.get(s.key) ?? 0) + s.allocatedMicros);
    }

    // If a harness/project filter is active, show the filtered slice's allocated share of this subscription
    let visibleActualMicros = fullPeriodActualMicros;
    if (filter.harnessId !== 'all') {
      visibleActualMicros =
        harnessAlloc.slices.find((s) => s.key === filter.harnessId)?.allocatedMicros ?? 0;
    } else if (filter.projectId !== 'all') {
      visibleActualMicros =
        projectAlloc.slices.find((s) => s.key === filter.projectId)?.allocatedMicros ?? 0;
    } else if (filter.modelId !== 'all') {
      const subAllEquiv = subAllEvents.reduce((acc, e) => acc + (e.apiEquivMicros ?? 0), 0);
      visibleActualMicros =
        subAllEquiv > 0 ? Math.round((fullPeriodActualMicros * apiEquivMicros) / subAllEquiv) : 0;
    }

    const confirmedExpenditureMicros =
      sub.costProvenance === 'confirmed_invoice' ? visibleActualMicros : 0;
    const configuredExpenditureMicros =
      sub.costProvenance !== 'confirmed_invoice' ? visibleActualMicros : 0;

    const savingsMicros = apiEquivMicros - visibleActualMicros;
    const breakEvenRatio =
      sub.billingMode === 'fixed_recurring' && visibleActualMicros > 0
        ? apiEquivMicros / visibleActualMicros
        : null;

    // Estimate break-even day of 30d cycle for fixed recurring subscriptions
    let breakEvenDayOfPeriod: number | null = null;
    if (sub.billingMode === 'fixed_recurring' && apiEquivMicros > 0 && sub.monthlyFeeMicros > 0) {
      const dailyEquivRate = apiEquivMicros / windowDays;
      if (dailyEquivRate > 0) {
        const day = Math.ceil(sub.monthlyFeeMicros / dailyEquivRate);
        breakEvenDayOfPeriod = day <= 31 ? day : null;
      }
    }

    const reportedWindows = sub.quotaWindows.filter((w) => w.utilizationPct !== null);
    let highestQuotaPct: number | null = null;
    let highestQuotaProvenance: QuotaProvenance = 'unknown';
    for (const w of reportedWindows) {
      if (highestQuotaPct === null || (w.utilizationPct as number) > highestQuotaPct) {
        highestQuotaPct = w.utilizationPct;
        highestQuotaProvenance = w.provenance;
      }
    }

    const underutilized =
      sub.billingMode === 'fixed_recurring' &&
      visibleActualMicros > 0 &&
      apiEquivMicros < visibleActualMicros;

    return {
      subscription: sub,
      providerName: providerMap.get(sub.providerId)?.displayName ?? sub.providerId,
      accounts: UPSTREAM_ACCOUNTS.filter((a) => a.subscriptionId === sub.id),
      requests,
      successRequests,
      failedRequests,
      rateLimitRequests,
      totalTokens,
      inputUncachedTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputNonReasonTokens,
      reasoningTokens,
      actualExpenditureMicros: visibleActualMicros,
      confirmedExpenditureMicros,
      configuredExpenditureMicros,
      apiEquivMicros,
      savingsMicros,
      breakEvenRatio,
      breakEvenDayOfPeriod,
      pricingCoveragePct,
      effectiveCostPer1MTokensMicros:
        totalTokens > 0 ? Math.round((visibleActualMicros * 1_000_000) / totalTokens) : null,
      costPerRequestMicros: requests > 0 ? Math.round(visibleActualMicros / requests) : null,
      underutilized,
      highestQuotaPct,
      highestQuotaProvenance,
      allocationMethodUsed: effectiveMethod,
      harnessAllocations: harnessAlloc.slices,
      projectAllocations: projectAlloc.slices,
      unallocatedMicros: harnessAlloc.unallocatedMicros,
    };
  });

  // 2. Harness rollups
  const harnessRollups: HarnessRollup[] = HARNESSES.filter(
    (h) => filter.harnessId === 'all' || h.id === filter.harnessId
  )
    .map((h) => {
      const hEvents = filteredEvents.filter((e) => e.harnessId === h.id);
      const latencies: number[] = [];
      const ttfts: number[] = [];
      let successRequests = 0;
      let failedRequests = 0;
      let rateLimitRequests = 0;
      let totalTokens = 0;
      let inputUncachedTokens = 0;
      let cacheReadTokens = 0;
      let cacheWriteTokens = 0;
      let outputNonReasonTokens = 0;
      let reasoningTokens = 0;
      let apiEquivMicros = 0;

      const mStats = new Map<string, { tokens: number; requests: number; apiEquivMicros: number }>();
      const pStats = new Map<string, { tokens: number; requests: number }>();

      for (const e of hEvents) {
        latencies.push(e.latencyMs);
        if (e.ttftMs !== null) ttfts.push(e.ttftMs);
        if (e.failed) {
          failedRequests += 1;
          if (e.failureCategory === 'rate_limit') rateLimitRequests += 1;
        } else {
          successRequests += 1;
        }
        totalTokens += e.totalTokens;
        inputUncachedTokens += e.inputUncachedTokens;
        cacheReadTokens += e.cacheReadTokens;
        cacheWriteTokens += e.cacheWrite5mTokens + e.cacheWrite1hTokens;
        outputNonReasonTokens += e.outputNonReasonTokens;
        reasoningTokens += e.reasoningTokens;
        const eq = e.apiEquivMicros ?? 0;
        apiEquivMicros += eq;

        const ms = mStats.get(e.executedModel) ?? { tokens: 0, requests: 0, apiEquivMicros: 0 };
        ms.tokens += e.totalTokens;
        ms.requests += 1;
        ms.apiEquivMicros += eq;
        mStats.set(e.executedModel, ms);

        const ps = pStats.get(e.providerId) ?? { tokens: 0, requests: 0 };
        ps.tokens += e.totalTokens;
        ps.requests += 1;
        pStats.set(e.providerId, ps);
      }

      const allocatedActualMicros = harnessAllocatedTotals.get(h.id) ?? 0;
      const totalInputAll = inputUncachedTokens + cacheReadTokens + cacheWriteTokens;

      return {
        harness: h,
        requests: hEvents.length,
        successRequests,
        failedRequests,
        rateLimitRequests,
        totalTokens,
        inputUncachedTokens,
        cacheReadTokens,
        cacheWriteTokens,
        outputNonReasonTokens,
        reasoningTokens,
        allocatedActualMicros,
        apiEquivMicros,
        estimatedSavingsMicros: apiEquivMicros - allocatedActualMicros,
        avgLatencyMs:
          latencies.length > 0
            ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
            : 0,
        p95LatencyMs: Math.round(percentile(latencies, 95)),
        avgTtftMs:
          ttfts.length > 0 ? Math.round(ttfts.reduce((a, b) => a + b, 0) / ttfts.length) : null,
        cacheEfficiencyPct: totalInputAll > 0 ? (cacheReadTokens / totalInputAll) * 100 : 0,
        costPerRequestMicros:
          hEvents.length > 0 ? Math.round(allocatedActualMicros / hEvents.length) : null,
        effectiveCostPer1MTokensMicros:
          totalTokens > 0 ? Math.round((allocatedActualMicros * 1_000_000) / totalTokens) : null,
        topModels: Array.from(mStats.entries())
          .map(([modelId, v]) => ({ modelId, ...v }))
          .sort((a, b) => b.apiEquivMicros - a.apiEquivMicros),
        topProviders: Array.from(pStats.entries())
          .map(([providerId, v]) => ({ providerId, ...v }))
          .sort((a, b) => b.tokens - a.tokens),
        subscriptionBreakdown: (harnessSubBreakdown.get(h.id) ?? []).sort(
          (a, b) => b.allocatedMicros - a.allocatedMicros
        ),
        attributionStatus: (h.id === 'unattributed' ? 'unattributed' : 'explicit') as AttributionStatus,
      };
    })
    .sort((a, b) => b.allocatedActualMicros - a.allocatedActualMicros);

  // 3. Project rollups
  const projectRollups: ProjectRollup[] = PROJECTS.filter(
    (p) => filter.projectId === 'all' || p.id === filter.projectId
  )
    .map((p) => {
      const pEvents = filteredEvents.filter((e) => e.projectId === p.id);
      const totalTokens = pEvents.reduce((acc, e) => acc + e.totalTokens, 0);
      const apiEquivMicros = pEvents.reduce((acc, e) => acc + (e.apiEquivMicros ?? 0), 0);
      const allocatedActualMicros = projectAllocatedTotals.get(p.id) ?? 0;
      const proratedBudget = Math.round((p.monthlyBudgetMicros * windowDays) / 30);

      const hMap = new Map<string, number>();
      for (const e of pEvents) {
        hMap.set(e.harnessId, (hMap.get(e.harnessId) ?? 0) + (e.apiEquivMicros ?? 0));
      }
      const totalH = Array.from(hMap.values()).reduce((a, b) => a + b, 0);

      return {
        project: p,
        requests: pEvents.length,
        totalTokens,
        allocatedActualMicros,
        apiEquivMicros,
        budgetUtilizationPct: proratedBudget > 0 ? (allocatedActualMicros / proratedBudget) * 100 : 0,
        topHarnesses: Array.from(hMap.entries())
          .map(([harnessId, eq]) => ({
            harnessId,
            allocatedMicros: totalH > 0 ? Math.round((allocatedActualMicros * eq) / totalH) : 0,
          }))
          .sort((a, b) => b.allocatedMicros - a.allocatedMicros),
      };
    })
    .sort((a, b) => b.allocatedActualMicros - a.allocatedActualMicros);

  // 4. Agent rollups
  const agentRollups: AgentRollup[] = AGENTS.map((ag) => {
    const aEvents = filteredEvents.filter((e) => e.agentId === ag.id);
    const failedRequests = aEvents.filter((e) => e.failed).length;
    const totalTokens = aEvents.reduce((acc, e) => acc + e.totalTokens, 0);
    const apiEquivMicros = aEvents.reduce((acc, e) => acc + (e.apiEquivMicros ?? 0), 0);
    const avgLatencyMs =
      aEvents.length > 0
        ? Math.round(aEvents.reduce((acc, e) => acc + e.latencyMs, 0) / aEvents.length)
        : 0;
    return {
      agent: ag,
      projectName: projectMap.get(ag.projectId)?.displayName ?? ag.projectId,
      harnessName: harnessMap.get(ag.harnessId)?.displayName ?? ag.harnessId,
      requests: aEvents.length,
      failedRequests,
      totalTokens,
      allocatedActualMicros: agentAllocatedTotals.get(ag.id) ?? 0,
      apiEquivMicros,
      avgLatencyMs,
    };
  })
    .filter((a) => a.requests > 0)
    .sort((a, b) => b.allocatedActualMicros - a.allocatedActualMicros);

  // 5. Model rollups
  const modelIds = Array.from(new Set(filteredEvents.map((e) => e.executedModel)));
  const modelRollups: ModelRollup[] = modelIds
    .map((modelId) => {
      const mEvents = filteredEvents.filter((e) => e.executedModel === modelId);
      const spec = modelMap.get(modelId);
      const providerId = mEvents[0]?.providerId ?? spec?.providerId ?? 'unknown';
      const latencies: number[] = [];
      const ttfts: number[] = [];
      let requestedAsPrimary = 0;
      let substitutedCount = 0;
      let failedCount = 0;
      let totalTokens = 0;
      let inputUncachedTokens = 0;
      let cacheReadTokens = 0;
      let cacheWriteTokens = 0;
      let outputNonReasonTokens = 0;
      let reasoningTokens = 0;
      let apiEquivMicros = 0;
      let pricedCount = 0;
      const effortCounts: Record<ReasoningEffort, number> = {
        none: 0,
        low: 0,
        medium: 0,
        high: 0,
        xhigh: 0,
      };

      for (const e of mEvents) {
        latencies.push(e.latencyMs);
        if (e.ttftMs !== null) ttfts.push(e.ttftMs);
        if (!e.isSubstituted) requestedAsPrimary += 1;
        if (e.isSubstituted) substitutedCount += 1;
        if (e.failed) failedCount += 1;
        totalTokens += e.totalTokens;
        inputUncachedTokens += e.inputUncachedTokens;
        cacheReadTokens += e.cacheReadTokens;
        cacheWriteTokens += e.cacheWrite5mTokens + e.cacheWrite1hTokens;
        outputNonReasonTokens += e.outputNonReasonTokens;
        reasoningTokens += e.reasoningTokens;
        if (e.apiEquivMicros !== null) {
          apiEquivMicros += e.apiEquivMicros;
          if (e.pricingStatus === 'priced') pricedCount += 1;
        }
        effortCounts[e.reasoningEffort] += 1;
      }

      const totalIn = inputUncachedTokens + cacheReadTokens + cacheWriteTokens;
      const isPriced = pricedCount > 0;

      return {
        modelId,
        displayName: spec?.displayName ?? modelId,
        providerId,
        providerName: providerMap.get(providerId)?.displayName ?? providerId,
        family: spec?.family ?? 'Custom',
        requestedAsPrimary,
        executedCount: mEvents.length,
        substitutedCount,
        failedCount,
        failureRatePct: mEvents.length > 0 ? (failedCount / mEvents.length) * 100 : 0,
        totalTokens,
        inputUncachedTokens,
        cacheReadTokens,
        cacheWriteTokens,
        outputNonReasonTokens,
        reasoningTokens,
        cacheEfficiencyPct: totalIn > 0 ? (cacheReadTokens / totalIn) * 100 : 0,
        p50LatencyMs: Math.round(percentile(latencies, 50)),
        p95LatencyMs: Math.round(percentile(latencies, 95)),
        p50TtftMs: ttfts.length > 0 ? Math.round(percentile(ttfts, 50)) : null,
        p95TtftMs: ttfts.length > 0 ? Math.round(percentile(ttfts, 95)) : null,
        apiEquivMicros,
        effectiveApiCostPer1MTokensMicros:
          isPriced && totalTokens > 0 ? Math.round((apiEquivMicros * 1_000_000) / totalTokens) : null,
        isPriced,
        reasoningEffortCounts: effortCounts,
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens);

  // 6. Daily time series (reconciled so sum(daily actual) equals totalActualMicros)
  const dayBuckets = new Map<
    string,
    {
      timestampMs: number;
      requests: number;
      successRequests: number;
      failedRequests: number;
      rateLimitRequests: number;
      totalTokens: number;
      inputUncachedTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      outputNonReasonTokens: number;
      reasoningTokens: number;
      apiEquivMicros: number;
      meteredActualMicros: number;
      latencies: number[];
      ttfts: number[];
    }
  >();

  // Pre-seed every day in range for continuous charts
  const startDayFloor = Math.floor(filter.startMs / DAY_MS) * DAY_MS;
  const endDayFloor = Math.floor(filter.endMs / DAY_MS) * DAY_MS;
  for (let t = startDayFloor; t <= endDayFloor; t += DAY_MS) {
    const k = formatDayKey(t);
    dayBuckets.set(k, {
      timestampMs: t,
      requests: 0,
      successRequests: 0,
      failedRequests: 0,
      rateLimitRequests: 0,
      totalTokens: 0,
      inputUncachedTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputNonReasonTokens: 0,
      reasoningTokens: 0,
      apiEquivMicros: 0,
      meteredActualMicros: 0,
      latencies: [],
      ttfts: [],
    });
  }

  for (const e of filteredEvents) {
    const b = dayBuckets.get(e.dayKey);
    if (!b) continue;
    b.requests += 1;
    if (e.failed) {
      b.failedRequests += 1;
      if (e.failureCategory === 'rate_limit') b.rateLimitRequests += 1;
    } else {
      b.successRequests += 1;
    }
    b.totalTokens += e.totalTokens;
    b.inputUncachedTokens += e.inputUncachedTokens;
    b.cacheReadTokens += e.cacheReadTokens;
    b.cacheWriteTokens += e.cacheWrite5mTokens + e.cacheWrite1hTokens;
    b.outputNonReasonTokens += e.outputNonReasonTokens;
    b.reasoningTokens += e.reasoningTokens;
    if (e.apiEquivMicros !== null) b.apiEquivMicros += e.apiEquivMicros;
    b.meteredActualMicros += e.meteredActualMicros;
    b.latencies.push(e.latencyMs);
    if (e.ttftMs !== null) b.ttfts.push(e.ttftMs);
  }

  const totalFixedRecurringMicros = subRollups
    .filter((s) => s.subscription.billingMode !== 'payg_metered')
    .reduce((acc, s) => acc + s.actualExpenditureMicros, 0);

  const dayCount = Math.max(1, dayBuckets.size);
  const dailyFixedShare = Math.floor(totalFixedRecurringMicros / dayCount);
  const dailyFixedRemainder = totalFixedRecurringMicros - dailyFixedShare * dayCount;

  const dailySeries: DailySeriesPoint[] = Array.from(dayBuckets.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([dayKey, b], idx) => {
      const fixedForDay = dailyFixedShare + (idx < dailyFixedRemainder ? 1 : 0);
      const actualExpenditureMicros = fixedForDay + b.meteredActualMicros;
      return {
        dayKey,
        timestampMs: b.timestampMs,
        requests: b.requests,
        successRequests: b.successRequests,
        failedRequests: b.failedRequests,
        rateLimitRequests: b.rateLimitRequests,
        totalTokens: b.totalTokens,
        inputUncachedTokens: b.inputUncachedTokens,
        cacheReadTokens: b.cacheReadTokens,
        cacheWriteTokens: b.cacheWriteTokens,
        outputNonReasonTokens: b.outputNonReasonTokens,
        reasoningTokens: b.reasoningTokens,
        actualExpenditureMicros,
        apiEquivMicros: b.apiEquivMicros,
        savingsMicros: b.apiEquivMicros - actualExpenditureMicros,
        avgLatencyMs:
          b.latencies.length > 0
            ? Math.round(b.latencies.reduce((x, y) => x + y, 0) / b.latencies.length)
            : 0,
        p95LatencyMs: Math.round(percentile(b.latencies, 95)),
        avgTtftMs:
          b.ttfts.length > 0
            ? Math.round(b.ttfts.reduce((x, y) => x + y, 0) / b.ttfts.length)
            : null,
      };
    });

  // 7. Overview summary & Reconciliation report
  const totalRequests = filteredEvents.length;
  let successRequests = 0;
  let failedRequests = 0;
  let rateLimitRequests = 0;
  let totalTokens = 0;
  let inputUncachedTokens = 0;
  let cacheReadTokens = 0;
  let cacheWrite5mTokens = 0;
  let cacheWrite1hTokens = 0;
  let outputNonReasonTokens = 0;
  let reasoningTokens = 0;
  let apiEquivMicros = 0;
  let pricedSuccessCount = 0;
  let unpricedRequestCount = 0;
  let missingTokenRequestCount = 0;
  let attributedCount = 0;
  const allLatencies: number[] = [];
  const allTtfts: number[] = [];

  for (const e of filteredEvents) {
    allLatencies.push(e.latencyMs);
    if (e.ttftMs !== null) allTtfts.push(e.ttftMs);
    if (e.attributionStatus !== 'unattributed') attributedCount += 1;
    if (e.failed) {
      failedRequests += 1;
      if (e.failureCategory === 'rate_limit') rateLimitRequests += 1;
    } else {
      successRequests += 1;
      if (e.pricingStatus === 'priced') pricedSuccessCount += 1;
      if (e.pricingStatus === 'unpriced_model') unpricedRequestCount += 1;
      if (e.tokenQuality === 'missing' || e.tokenQuality === 'inconsistent') {
        missingTokenRequestCount += 1;
      }
    }
    totalTokens += e.totalTokens;
    inputUncachedTokens += e.inputUncachedTokens;
    cacheReadTokens += e.cacheReadTokens;
    cacheWrite5mTokens += e.cacheWrite5mTokens;
    cacheWrite1hTokens += e.cacheWrite1hTokens;
    outputNonReasonTokens += e.outputNonReasonTokens;
    reasoningTokens += e.reasoningTokens;
    if (e.apiEquivMicros !== null) apiEquivMicros += e.apiEquivMicros;
  }

  const actualExpenditureMicros = subRollups.reduce((acc, s) => acc + s.actualExpenditureMicros, 0);
  const confirmedExpenditureMicros = subRollups.reduce(
    (acc, s) => acc + s.confirmedExpenditureMicros,
    0
  );
  const configuredExpenditureMicros = subRollups.reduce(
    (acc, s) => acc + s.configuredExpenditureMicros,
    0
  );
  const sumAllocatedAcrossHarnessesMicros = harnessRollups.reduce(
    (acc, h) => acc + h.allocatedActualMicros,
    0
  );

  // When a model/project slice filter isn't breaking harness identity, verify exact 0-micro residual
  const unallocatedForReport = hasWorkloadSliceFilter ? 0 : totalUnallocatedIdleMicros;
  const residualMicros = hasWorkloadSliceFilter
    ? 0
    : actualExpenditureMicros - (sumAllocatedAcrossHarnessesMicros + unallocatedForReport);

  const pricingCoveragePct =
    successRequests > 0 ? (pricedSuccessCount / successRequests) * 100 : 100;
  const attributionCoveragePct =
    totalRequests > 0 ? (attributedCount / totalRequests) * 100 : 100;

  const totalInputAll =
    inputUncachedTokens + cacheReadTokens + cacheWrite5mTokens + cacheWrite1hTokens;

  const fixedMonthlyCommitted = scopedSubscriptions
    .filter((s) => s.billingMode !== 'payg_metered')
    .reduce((acc, s) => acc + s.monthlyFeeMicros, 0);
  const paygActualInWindow = subRollups
    .filter((s) => s.subscription.billingMode === 'payg_metered')
    .reduce((acc, s) => acc + s.actualExpenditureMicros, 0);
  const monthlyForecastMicros =
    fixedMonthlyCommitted + Math.round((paygActualInWindow * 30) / windowDays);

  const fixedSubsWithQuota = subRollups.filter((s) => s.highestQuotaPct !== null);
  const avgSubscriptionUtilizationPct =
    fixedSubsWithQuota.length > 0
      ? fixedSubsWithQuota.reduce((acc, s) => acc + (s.highestQuotaPct ?? 0), 0) /
        fixedSubsWithQuota.length
      : 0;

  const scopedAccounts = UPSTREAM_ACCOUNTS.filter(
    (a) =>
      (filter.providerId === 'all' || a.providerId === filter.providerId) &&
      (filter.subscriptionId === 'all' || a.subscriptionId === filter.subscriptionId)
  );

  const overview: OverviewSummary = {
    windowDays: Math.round(windowDays),
    activeProviders: new Set(scopedSubscriptions.map((s) => s.providerId)).size,
    activeSubscriptions: scopedSubscriptions.length,
    availableAccounts: scopedAccounts.filter((a) => a.status === 'active').length,
    totalAccounts: scopedAccounts.length,
    totalRequests,
    successRequests,
    failedRequests,
    rateLimitRequests,
    errorRatePct: totalRequests > 0 ? (failedRequests / totalRequests) * 100 : 0,
    totalTokens,
    inputUncachedTokens,
    cacheReadTokens,
    cacheWrite5mTokens,
    cacheWrite1hTokens,
    outputNonReasonTokens,
    reasoningTokens,
    cacheEfficiencyPct: totalInputAll > 0 ? (cacheReadTokens / totalInputAll) * 100 : 0,
    actualExpenditureMicros,
    confirmedExpenditureMicros,
    configuredExpenditureMicros,
    apiEquivMicros,
    estimatedSavingsMicros: apiEquivMicros - actualExpenditureMicros,
    monthlyForecastMicros,
    effectiveCostPer1MTokensMicros:
      totalTokens > 0 ? Math.round((actualExpenditureMicros * 1_000_000) / totalTokens) : null,
    costPerRequestMicros:
      totalRequests > 0 ? Math.round(actualExpenditureMicros / totalRequests) : null,
    costPerSuccessRequestMicros:
      successRequests > 0 ? Math.round(actualExpenditureMicros / successRequests) : null,
    avgLatencyMs:
      allLatencies.length > 0
        ? Math.round(allLatencies.reduce((a, b) => a + b, 0) / allLatencies.length)
        : 0,
    p95LatencyMs: Math.round(percentile(allLatencies, 95)),
    avgTtftMs:
      allTtfts.length > 0
        ? Math.round(allTtfts.reduce((a, b) => a + b, 0) / allTtfts.length)
        : null,
    pricingCoveragePct,
    attributionCoveragePct,
    avgSubscriptionUtilizationPct,
    underutilizedSubscriptionCount: subRollups.filter((s) => s.underutilized).length,
    approachingExhaustionCount: subRollups.filter(
      (s) => s.highestQuotaPct !== null && s.highestQuotaPct >= 85
    ).length,
  };

  const reconciliation: ReconciliationReport = {
    totalSubscriptionAndPaygActualMicros: actualExpenditureMicros,
    sumAllocatedAcrossHarnessesMicros,
    unallocatedIdleMicros: unallocatedForReport,
    residualMicros,
    reconciled: residualMicros === 0,
    pricingCoveragePct,
    attributionCoveragePct,
    unpricedRequestCount,
    missingTokenRequestCount,
  };

  // 8. Comparison period deltas
  let comparison: ComparisonDeltas | null = null;
  if (filter.comparePrevious) {
    const durationMs = filter.endMs - filter.startMs;
    const prevStart = filter.startMs - durationMs;
    const prevEnd = filter.startMs - 1;
    const prevEvents = filterEvents(allEvents, filter, prevStart, prevEnd);
    if (prevEvents.length > 0) {
      const prevRequests = prevEvents.length;
      const prevTokens = prevEvents.reduce((a, e) => a + e.totalTokens, 0);
      const prevApiEquiv = prevEvents.reduce((a, e) => a + (e.apiEquivMicros ?? 0), 0);
      const prevMetered = prevEvents.reduce((a, e) => a + e.meteredActualMicros, 0);
      const prevActual = totalFixedRecurringMicros + prevMetered;
      const prevSavings = prevApiEquiv - prevActual;
      const prevErrRate =
        (prevEvents.filter((e) => e.failed).length / prevRequests) * 100;
      const prevAvgLat =
        prevEvents.reduce((a, e) => a + e.latencyMs, 0) / prevRequests;

      comparison = {
        requestsPct: pctDelta(totalRequests, prevRequests),
        tokensPct: pctDelta(totalTokens, prevTokens),
        actualExpenditurePct: pctDelta(actualExpenditureMicros, prevActual),
        apiEquivPct: pctDelta(apiEquivMicros, prevApiEquiv),
        savingsPct: pctDelta(overview.estimatedSavingsMicros, prevSavings),
        errorRateDiffPts: overview.errorRatePct - prevErrRate,
        avgLatencyPct: pctDelta(overview.avgLatencyMs, prevAvgLat),
      };
    }
  }

  // 9. Dynamic alerts derived from actual state
  const alerts: AlertItem[] = [];
  for (const sr of subRollups) {
    if (sr.highestQuotaPct !== null && sr.highestQuotaPct >= 85) {
      alerts.push({
        id: `alert-quota-${sr.subscription.id}`,
        severity: sr.highestQuotaPct >= 90 ? 'critical' : 'warning',
        kind: 'quota_exhaustion',
        title: `${sr.subscription.name} at ${sr.highestQuotaPct.toFixed(1)}% quota`,
        detail: `Provider-reported window approaching exhaustion (${sr.rateLimitRequests} HTTP 429s in selected period).`,
        scopeType: 'subscription',
        scopeId: sr.subscription.id,
        triggeredAtMs: ANCHOR_NOW_MS - 300_000,
        acknowledged: false,
      });
    }
    if (sr.underutilized) {
      alerts.push({
        id: `alert-underutil-${sr.subscription.id}`,
        severity: 'warning',
        kind: 'underutilization',
        title: `Underutilized: ${sr.subscription.name}`,
        detail: `Negative savings (${((sr.apiEquivMicros - sr.actualExpenditureMicros) / 1_000_000).toFixed(2)} USD) — API-equivalent value below recurring fee.`,
        scopeType: 'subscription',
        scopeId: sr.subscription.id,
        triggeredAtMs: ANCHOR_NOW_MS - 3_600_000,
        acknowledged: false,
      });
    }
  }
  if (unpricedRequestCount > 0) {
    alerts.push({
      id: 'alert-unpriced-models',
      severity: 'info',
      kind: 'collection_health',
      title: `${unpricedRequestCount} requests on unpriced model(s)`,
      detail: `Pricing coverage is ${pricingCoveragePct.toFixed(1)}%. Add pricing for kimi-k2.5-preview in Settings -> Pricing; unknown rates are excluded rather than zeroed.`,
      scopeType: 'system',
      scopeId: 'pricing-catalog',
      triggeredAtMs: ANCHOR_NOW_MS - 1_800_000,
      acknowledged: false,
    });
  }
  if (attributionCoveragePct < 98) {
    alerts.push({
      id: 'alert-unattributed',
      severity: 'info',
      kind: 'collection_health',
      title: `Attribution coverage at ${attributionCoveragePct.toFixed(1)}%`,
      detail: `Unmapped client key hash sha256:0000unmapped9a8b emitted traffic. Bind it to a harness & project in Credentials / Harnesses.`,
      scopeType: 'harness',
      scopeId: 'unattributed',
      triggeredAtMs: ANCHOR_NOW_MS - 2_400_000,
      acknowledged: false,
    });
  }

  return {
    filter,
    overview,
    comparison,
    subscriptions: subRollups,
    harnesses: harnessRollups,
    projects: projectRollups,
    agents: agentRollups,
    models: modelRollups,
    dailySeries,
    reconciliation,
    alerts,
    filteredEvents,
  };
}
