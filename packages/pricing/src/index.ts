import type {
  CanonicalTokenBreakdown,
  PricingScheduleDTO,
  ServiceTier,
  TokenAccountingSemantics,
} from '@cliproxy-finops/analytics-contracts';

export const MICROS_PER_USD = 1_000_000;

export function usdToMicros(usd: number): number {
  return Math.round(usd * MICROS_PER_USD);
}

/**
 * Exact BigInt integer half-up rounding for (tokens * rateMicrosPer1M) / 1_000_000.
 * Zero IEEE-754 floating-point drift.
 */
export function priceTokensMicros(tokens: number, rateMicrosPer1M: number): number {
  if (tokens <= 0 || rateMicrosPer1M <= 0) return 0;
  const num = BigInt(Math.round(tokens)) * BigInt(Math.round(rateMicrosPer1M)) + 500_000n;
  return Number(num / 1_000_000n);
}

/**
 * Direct port of CLIProxyAPI v8.1.38 sdk/cliproxy/usage/accounting.go:tokenAccountingSemanticsFor.
 */
export function tokenAccountingSemanticsFor(
  provider: string,
  executorType = ''
): TokenAccountingSemantics {
  const p = provider.trim().toLowerCase();
  const e = executorType.trim().toLowerCase();
  const combined = `${p} ${e}`.trim();
  if (!combined || combined === 'unknown' || combined === 'unknown unknown') {
    return 'unknown';
  }
  if (
    e === 'openaicompatexecutor' ||
    p === 'openai-compatibility' ||
    p.startsWith('openai-compatible-')
  ) {
    return 'subset';
  }
  if (combined.includes('claude') || combined.includes('anthropic')) {
    return 'independent';
  }
  for (const m of ['gemini', 'aistudio', 'antigravity', 'vertex', 'interaction']) {
    if (combined.includes(m)) return 'separate_reasoning';
  }
  for (const m of ['openai', 'codex', 'xai', 'grok', 'kimi', 'qwen', 'deepseek', 'openrouter']) {
    if (combined.includes(m)) return 'subset';
  }
  return 'unknown';
}

export interface RawTokenCounts {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  cacheCreation5mTokens?: number | null;
  cacheCreation1hTokens?: number | null;
  totalTokens: number;
}

/**
 * Normalizes raw provider counters into mutually exclusive v2 token buckets.
 * Never assumes cached or reasoning tokens are blindly additive to totalTokens.
 */
export function normalizeTokenBreakdown(
  provider: string,
  executorType: string,
  raw: RawTokenCounts
): CanonicalTokenBreakdown {
  const semantics = tokenAccountingSemanticsFor(provider, executorType);
  const cacheRead = raw.cacheReadTokens > 0 ? raw.cacheReadTokens : raw.cachedTokens;
  const cacheWriteTotal = Math.max(0, raw.cacheCreationTokens);
  const cacheWrite5m =
    raw.cacheCreation5mTokens != null
      ? Math.max(0, raw.cacheCreation5mTokens)
      : Math.max(0, cacheWriteTotal - Math.max(0, raw.cacheCreation1hTokens ?? 0));
  const cacheWrite1h =
    raw.cacheCreation1hTokens != null ? Math.max(0, raw.cacheCreation1hTokens) : 0;

  if (
    raw.inputTokens < 0 ||
    raw.outputTokens < 0 ||
    raw.reasoningTokens < 0 ||
    cacheRead < 0 ||
    raw.totalTokens < 0
  ) {
    return {
      schemaVersion: 2,
      quality: 'inconsistent',
      totalTokens: Math.max(0, raw.totalTokens),
      inputUncachedTokens: 0,
      cacheReadTokens: 0,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 0,
      outputNonReasonTokens: 0,
      reasoningTokens: 0,
      unclassifiedTokens: Math.max(0, raw.totalTokens),
    };
  }

  if (raw.totalTokens === 0 && raw.inputTokens === 0 && raw.outputTokens === 0) {
    return {
      schemaVersion: 2,
      quality: 'missing',
      totalTokens: 0,
      inputUncachedTokens: 0,
      cacheReadTokens: 0,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 0,
      outputNonReasonTokens: 0,
      reasoningTokens: 0,
      unclassifiedTokens: 0,
    };
  }

  let inputUncached = 0;
  let outputNonReason = 0;
  const reasoning = raw.reasoningTokens;

  if (semantics === 'independent') {
    inputUncached = raw.inputTokens;
    outputNonReason = raw.outputTokens;
  } else if (semantics === 'separate_reasoning') {
    if (cacheRead + cacheWriteTotal > raw.inputTokens) {
      return {
        schemaVersion: 2,
        quality: 'inconsistent',
        totalTokens: raw.totalTokens,
        inputUncachedTokens: 0,
        cacheReadTokens: 0,
        cacheWrite5mTokens: 0,
        cacheWrite1hTokens: 0,
        outputNonReasonTokens: 0,
        reasoningTokens: 0,
        unclassifiedTokens: raw.totalTokens,
      };
    }
    inputUncached = raw.inputTokens - cacheRead - cacheWriteTotal;
    outputNonReason = raw.outputTokens;
  } else {
    // subset (OpenAI / Codex / OpenRouter / default)
    if (cacheRead + cacheWriteTotal > raw.inputTokens || reasoning > raw.outputTokens) {
      return {
        schemaVersion: 2,
        quality: 'inconsistent',
        totalTokens: raw.totalTokens,
        inputUncachedTokens: 0,
        cacheReadTokens: 0,
        cacheWrite5mTokens: 0,
        cacheWrite1hTokens: 0,
        outputNonReasonTokens: 0,
        reasoningTokens: 0,
        unclassifiedTokens: raw.totalTokens,
      };
    }
    inputUncached = raw.inputTokens - cacheRead - cacheWriteTotal;
    outputNonReason = raw.outputTokens - reasoning;
  }

  const computedTotal =
    inputUncached + cacheRead + cacheWrite5m + cacheWrite1h + outputNonReason + reasoning;
  const total = raw.totalTokens > 0 ? raw.totalTokens : computedTotal;

  if (total < computedTotal) {
    return {
      schemaVersion: 2,
      quality: 'inconsistent',
      totalTokens: total,
      inputUncachedTokens: 0,
      cacheReadTokens: 0,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 0,
      outputNonReasonTokens: 0,
      reasoningTokens: 0,
      unclassifiedTokens: total,
    };
  }

  const unclassified = total - computedTotal;
  return {
    schemaVersion: 2,
    quality: unclassified === 0 ? 'complete' : 'unclassified',
    totalTokens: total,
    inputUncachedTokens: inputUncached,
    cacheReadTokens: cacheRead,
    cacheWrite5mTokens: cacheWrite5m,
    cacheWrite1hTokens: cacheWrite1h,
    outputNonReasonTokens: outputNonReason,
    reasoningTokens: reasoning,
    unclassifiedTokens: unclassified,
  };
}

export function selectPricingSchedule(
  schedules: PricingScheduleDTO[],
  providerId: string,
  modelId: string,
  serviceTier: ServiceTier,
  totalInputTokens: number,
  requestedAtMs: number
): PricingScheduleDTO | null {
  const matches = schedules.filter(
    (s) =>
      s.provider_id === providerId &&
      s.model_id === modelId &&
      s.effective_from_ms <= requestedAtMs &&
      (s.effective_to_ms === null || requestedAtMs < s.effective_to_ms) &&
      totalInputTokens >= s.context_tier_min_tokens
  );
  if (matches.length === 0) return null;
  const exactTier = matches.filter((s) => s.service_tier === serviceTier);
  const pool = exactTier.length > 0 ? exactTier : matches.filter((s) => s.service_tier === 'standard');
  if (pool.length === 0) return null;
  pool.sort((a, b) =>
    b.context_tier_min_tokens !== a.context_tier_min_tokens
      ? b.context_tier_min_tokens - a.context_tier_min_tokens
      : b.effective_from_ms - a.effective_from_ms
  );
  return pool[0];
}

/**
 * Returns exact micro-USD cost for a canonical token breakdown or null if unpriced.
 * Never coerces an unknown price to 0.
 */
export function priceCanonicalTokens(
  breakdown: CanonicalTokenBreakdown,
  schedule: PricingScheduleDTO | null
): number | null {
  if (!schedule) return null;
  if (breakdown.quality === 'missing' || breakdown.quality === 'inconsistent') return null;

  const reasonRate = schedule.reasoning_micros_per_1m ?? schedule.output_micros_per_1m;
  return (
    priceTokensMicros(breakdown.inputUncachedTokens, schedule.input_micros_per_1m) +
    priceTokensMicros(breakdown.cacheReadTokens, schedule.cache_read_micros_per_1m) +
    priceTokensMicros(breakdown.cacheWrite5mTokens, schedule.cache_write_5m_micros_per_1m) +
    priceTokensMicros(breakdown.cacheWrite1hTokens, schedule.cache_write_1h_micros_per_1m) +
    priceTokensMicros(breakdown.outputNonReasonTokens, schedule.output_micros_per_1m) +
    priceTokensMicros(breakdown.reasoningTokens, reasonRate)
  );
}

/**
 * Exact integer Hamilton / Largest Remainder allocation guaranteeing zero residual micros.
 */
export function allocateLargestRemainder(
  totalMicros: number,
  weights: Array<{ key: string; weight: number }>
): { allocated: Record<string, number>; unallocatedMicros: number } {
  if (totalMicros <= 0) {
    return {
      allocated: Object.fromEntries(weights.map((w) => [w.key, 0])),
      unallocatedMicros: 0,
    };
  }
  const positive = weights.filter((w) => w.weight > 0);
  const totalWeight = positive.reduce((acc, w) => acc + BigInt(Math.round(w.weight)), 0n);
  if (totalWeight <= 0n) {
    return { allocated: {}, unallocatedMicros: Math.round(totalMicros) };
  }

  const totalBig = BigInt(Math.round(totalMicros));
  const prelim = positive.map((w) => {
    const wBig = BigInt(Math.round(w.weight));
    const num = totalBig * wBig;
    return {
      key: w.key,
      floor: Number(num / totalWeight),
      rem: num % totalWeight,
    };
  });

  let sum = prelim.reduce((a, p) => a + p.floor, 0);
  const residual = Math.round(totalMicros) - sum;
  const sorted = [...prelim].sort((a, b) => {
    if (b.rem !== a.rem) return b.rem > a.rem ? 1 : -1;
    return a.key.localeCompare(b.key);
  });

  for (let i = 0; i < residual && i < sorted.length; i++) {
    sorted[i].floor += 1;
    sum += 1;
  }

  return {
    allocated: Object.fromEntries(prelim.map((p) => [p.key, p.floor])),
    unallocatedMicros: 0,
  };
}

export function formatMicrosUsd(micros: number): string {
  return formatMicrosCurrency(micros, 'USD');
}

export function formatMicrosCurrency(
  micros: number | null | undefined,
  currency = 'USD'
): string {
  if (micros == null || !Number.isFinite(micros)) return '—';
  const cur = (currency || 'USD').toUpperCase();
  const sign = micros < 0 ? '-' : '';
  const absVal = Math.abs(micros) / 1_000_000;
  let numStr: string;
  if (absVal >= 1000) {
    numStr = absVal.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  } else if (absVal > 0 && absVal < 0.01) {
    numStr = absVal.toFixed(4);
  } else {
    numStr = absVal.toFixed(2);
  }
  switch (cur) {
    case 'USD':
      return `${sign}$${numStr}`;
    case 'EUR':
      return `${sign}€${numStr}`;
    case 'GBP':
      return `${sign}£${numStr}`;
    case 'AOA':
      return `${sign}Kz ${numStr}`;
    default:
      return `${sign}${cur} ${numStr}`;
  }
}

export function formatCompactNumber(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

export function formatPercent(pct: number): string {
  return `${pct.toFixed(1)}%`;
}
