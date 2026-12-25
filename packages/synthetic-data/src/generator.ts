import {
  ANCHOR_NOW_MS,
  CLIENT_IDENTITIES,
  DATASET_START_MS,
  DAY_MS,
  HOUR_MS,
  PRICING_SCHEDULES,
  SUBSCRIPTIONS,
  UPSTREAM_ACCOUNTS,
} from './catalog.ts';
import type {
  AttributionStatus,
  FailureCategory,
  PricingSchedule,
  ReasoningEffort,
  ServiceTier,
  TokenQuality,
  UsageEvent,
} from './types.ts';

/** Deterministic PRNG (Mulberry32) so both prototypes always see identical numbers. */
export function createRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Exact decimal-safe integer micro-USD calculation for a token bucket. */
export function priceTokensMicros(tokens: number, rateMicrosPer1M: number): number {
  if (tokens <= 0 || rateMicrosPer1M <= 0) return 0;
  const num = BigInt(Math.round(tokens)) * BigInt(Math.round(rateMicrosPer1M)) + 500_000n;
  return Number(num / 1_000_000n);
}

export function findPricingSchedule(
  schedules: PricingSchedule[],
  providerId: string,
  modelId: string,
  serviceTier: ServiceTier,
  inputTotalTokens: number,
  requestedAtMs: number
): PricingSchedule | null {
  const candidates = schedules.filter(
    (s) =>
      s.providerId === providerId &&
      s.modelId === modelId &&
      s.effectiveFromMs <= requestedAtMs &&
      (s.effectiveToMs === null || requestedAtMs < s.effectiveToMs) &&
      inputTotalTokens >= s.contextTierMinTokens
  );
  if (candidates.length === 0) return null;

  const exactTier = candidates.filter((s) => s.serviceTier === serviceTier);
  const pool = exactTier.length > 0 ? exactTier : candidates.filter((s) => s.serviceTier === 'standard');
  if (pool.length === 0) return null;

  // Prefer highest matching contextTierMinTokens and most recent effectiveFromMs
  pool.sort((a, b) => {
    if (b.contextTierMinTokens !== a.contextTierMinTokens) {
      return b.contextTierMinTokens - a.contextTierMinTokens;
    }
    return b.effectiveFromMs - a.effectiveFromMs;
  });
  return pool[0];
}

export function computeEventPricing(
  event: Pick<
    UsageEvent,
    | 'providerId'
    | 'responseModel'
    | 'executedModel'
    | 'serviceTier'
    | 'requestedAtMs'
    | 'failed'
    | 'tokenQuality'
    | 'inputUncachedTokens'
    | 'cacheReadTokens'
    | 'cacheWrite5mTokens'
    | 'cacheWrite1hTokens'
    | 'outputNonReasonTokens'
    | 'reasoningTokens'
    | 'subscriptionId'
  >,
  schedules: PricingSchedule[]
): {
  pricingScheduleId: string | null;
  pricingStatus: UsageEvent['pricingStatus'];
  apiEquivMicros: number | null;
  meteredActualMicros: number;
} {
  if (event.failed) {
    return {
      pricingScheduleId: null,
      pricingStatus: 'failed_zero',
      apiEquivMicros: 0,
      meteredActualMicros: 0,
    };
  }
  if (event.tokenQuality === 'missing' || event.tokenQuality === 'inconsistent') {
    return {
      pricingScheduleId: null,
      pricingStatus: 'missing_tokens',
      apiEquivMicros: null,
      meteredActualMicros: 0,
    };
  }
  const effectiveModel = event.responseModel || event.executedModel;
  const totalInput =
    event.inputUncachedTokens +
    event.cacheReadTokens +
    event.cacheWrite5mTokens +
    event.cacheWrite1hTokens;

  const schedule = findPricingSchedule(
    schedules,
    event.providerId,
    effectiveModel,
    event.serviceTier,
    totalInput,
    event.requestedAtMs
  );
  if (!schedule) {
    // Unknown prices are NEVER treated as zero.
    return {
      pricingScheduleId: null,
      pricingStatus: 'unpriced_model',
      apiEquivMicros: null,
      meteredActualMicros: 0,
    };
  }

  const reasonRate = schedule.reasoningMicrosPer1M ?? schedule.outputMicrosPer1M;
  const totalMicros =
    priceTokensMicros(event.inputUncachedTokens, schedule.inputMicrosPer1M) +
    priceTokensMicros(event.cacheReadTokens, schedule.cacheReadMicrosPer1M) +
    priceTokensMicros(event.cacheWrite5mTokens, schedule.cacheWrite5mMicrosPer1M) +
    priceTokensMicros(event.cacheWrite1hTokens, schedule.cacheWrite1hMicrosPer1M) +
    priceTokensMicros(event.outputNonReasonTokens, schedule.outputMicrosPer1M) +
    priceTokensMicros(event.reasoningTokens, reasonRate);

  const sub = SUBSCRIPTIONS.find((s) => s.id === event.subscriptionId);
  const meteredActualMicros = sub && sub.billingMode === 'payg_metered' ? totalMicros : 0;

  return {
    pricingScheduleId: schedule.id,
    pricingStatus: 'priced',
    apiEquivMicros: totalMicros,
    meteredActualMicros,
  };
}

export function formatDayKey(tsMs: number): string {
  const d = new Date(tsMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

interface WorkloadProfile {
  weight: number;
  clientIdentityId: string | null;
  clientKeyHash: string;
  harnessId: string;
  projectId: string;
  agentId: string;
  attributionStatus: AttributionStatus;
  providerId: string;
  subscriptionId: string;
  accountIds: string[];
  requestedAlias: string;
  executedModel: string;
  responseModel: string;
  isSubstituted: boolean;
  serviceTier: ServiceTier;
  reasoningEfforts: ReasoningEffort[];
  inRange: [number, number];
  cacheReadRange: [number, number];
  cacheWrite5mRange: [number, number];
  cacheWrite1hRange: [number, number];
  outRange: [number, number];
  reasonRange: [number, number];
  latRange: [number, number];
  ttftRange: [number, number];
  failRate: number;
  rateLimitShare: number;
}

const PROFILES: WorkloadProfile[] = [
  // Claude Code -> Claude Max 20x Core (Credvia & Core Platform, heavy cache hits!)
  {
    weight: 22,
    clientIdentityId: 'cid-cc-credvia',
    clientKeyHash: CLIENT_IDENTITIES[0].clientKeyHash,
    harnessId: 'claude-code',
    projectId: 'credvia',
    agentId: 'agent-interactive-credvia',
    attributionStatus: 'explicit',
    providerId: 'claude',
    subscriptionId: 'sub-claude-max-core',
    accountIds: ['acct-claude-01', 'acct-claude-02'],
    requestedAlias: 'claude-opus-latest',
    executedModel: 'claude-opus-4-6',
    responseModel: 'claude-opus-4-6',
    isSubstituted: false,
    serviceTier: 'standard',
    reasoningEfforts: ['medium', 'high', 'xhigh'],
    inRange: [5200, 24000],
    cacheReadRange: [75000, 290000],
    cacheWrite5mRange: [6500, 28000],
    cacheWrite1hRange: [0, 8000],
    outRange: [2200, 8200],
    reasonRange: [1200, 5800],
    latRange: [3400, 11500],
    ttftRange: [520, 1600],
    failRate: 0.022,
    rateLimitShare: 0.55,
  },
  {
    weight: 16,
    clientIdentityId: 'cid-cc-credvia',
    clientKeyHash: CLIENT_IDENTITIES[0].clientKeyHash,
    harnessId: 'claude-code',
    projectId: 'credvia',
    agentId: 'agent-interactive-credvia',
    attributionStatus: 'explicit',
    providerId: 'claude',
    subscriptionId: 'sub-claude-max-credvia',
    accountIds: ['acct-claude-03'],
    requestedAlias: 'claude-sonnet-fast',
    executedModel: 'claude-sonnet-4-6',
    responseModel: 'claude-sonnet-4-6',
    isSubstituted: true,
    serviceTier: 'standard',
    reasoningEfforts: ['low', 'medium', 'high'],
    inRange: [4800, 22000],
    cacheReadRange: [58000, 210000],
    cacheWrite5mRange: [5000, 22000],
    cacheWrite1hRange: [0, 4200],
    outRange: [1900, 6800],
    reasonRange: [700, 3800],
    latRange: [1900, 6800],
    ttftRange: [340, 980],
    failRate: 0.015,
    rateLimitShare: 0.35,
  },
  // Claude Code Core Platform SRE
  {
    weight: 8,
    clientIdentityId: 'cid-cc-platform',
    clientKeyHash: CLIENT_IDENTITIES[1].clientKeyHash,
    harnessId: 'claude-code',
    projectId: 'core-platform',
    agentId: 'agent-interactive-credvia',
    attributionStatus: 'explicit',
    providerId: 'claude',
    subscriptionId: 'sub-claude-max-core',
    accountIds: ['acct-claude-01', 'acct-claude-02'],
    requestedAlias: 'claude-sonnet-4-6',
    executedModel: 'claude-sonnet-4-6',
    responseModel: 'claude-sonnet-4-6',
    isSubstituted: false,
    serviceTier: 'standard',
    reasoningEfforts: ['low', 'medium'],
    inRange: [1200, 6200],
    cacheReadRange: [16000, 72000],
    cacheWrite5mRange: [1200, 6400],
    cacheWrite1hRange: [0, 800],
    outRange: [600, 2400],
    reasonRange: [150, 900],
    latRange: [1800, 5800],
    ttftRange: [310, 890],
    failRate: 0.018,
    rateLimitShare: 0.45,
  },
  // Codex CLI -> ChatGPT Pro Heavy (high quota pressure + frequent 429 bursts)
  {
    weight: 19,
    clientIdentityId: 'cid-codex-credvia',
    clientKeyHash: CLIENT_IDENTITIES[2].clientKeyHash,
    harnessId: 'codex-cli',
    projectId: 'credvia',
    agentId: 'agent-credvia-codex',
    attributionStatus: 'explicit',
    providerId: 'codex',
    subscriptionId: 'sub-chatgpt-pro-codex',
    accountIds: ['acct-codex-01', 'acct-codex-02'],
    requestedAlias: 'codex-default',
    executedModel: 'gpt-5.3-codex',
    responseModel: 'gpt-5.3-codex',
    isSubstituted: true,
    serviceTier: 'standard',
    reasoningEfforts: ['medium', 'high', 'xhigh'],
    inRange: [14000, 58000],
    cacheReadRange: [95000, 340000],
    cacheWrite5mRange: [0, 0],
    cacheWrite1hRange: [0, 0],
    outRange: [4800, 14500],
    reasonRange: [4200, 15500],
    latRange: [2800, 9400],
    ttftRange: [440, 1320],
    failRate: 0.052,
    rateLimitShare: 0.78,
  },
  // OpenCode -> Multi-provider (GPT-5.4 & Claude Sonnet)
  {
    weight: 10,
    clientIdentityId: 'cid-opencode-console',
    clientKeyHash: CLIENT_IDENTITIES[3].clientKeyHash,
    harnessId: 'opencode',
    projectId: 'cliproxy-console',
    agentId: 'agent-console-builder',
    attributionStatus: 'explicit',
    providerId: 'codex',
    subscriptionId: 'sub-chatgpt-pro-codex',
    accountIds: ['acct-codex-01', 'acct-codex-02'],
    requestedAlias: 'gpt-5-latest',
    executedModel: 'gpt-5.4',
    responseModel: 'gpt-5.4',
    isSubstituted: false,
    serviceTier: 'standard',
    reasoningEfforts: ['low', 'medium', 'high'],
    inRange: [1800, 8800],
    cacheReadRange: [14000, 58000],
    cacheWrite5mRange: [0, 0],
    cacheWrite1hRange: [0, 0],
    outRange: [700, 2600],
    reasonRange: [300, 1800],
    latRange: [2100, 7400],
    ttftRange: [380, 1080],
    failRate: 0.031,
    rateLimitShare: 0.65,
  },
  // Cursor IDE -> Claude Max Credvia + OpenRouter overflow
  {
    weight: 9,
    clientIdentityId: 'cid-cursor-credvia',
    clientKeyHash: CLIENT_IDENTITIES[4].clientKeyHash,
    harnessId: 'cursor',
    projectId: 'credvia',
    agentId: 'agent-cursor-ide',
    attributionStatus: 'explicit',
    providerId: 'claude',
    subscriptionId: 'sub-claude-max-credvia',
    accountIds: ['acct-claude-03'],
    requestedAlias: 'coding-default',
    executedModel: 'claude-sonnet-4-6',
    responseModel: 'claude-sonnet-4-6',
    isSubstituted: true,
    serviceTier: 'standard',
    reasoningEfforts: ['none', 'low', 'medium'],
    inRange: [1100, 5400],
    cacheReadRange: [9000, 42000],
    cacheWrite5mRange: [800, 3600],
    cacheWrite1hRange: [0, 0],
    outRange: [400, 1700],
    reasonRange: [0, 500],
    latRange: [1400, 4600],
    ttftRange: [280, 760],
    failRate: 0.014,
    rateLimitShare: 0.3,
  },
  // Gemini CLI -> Google AI Ultra (Antigravity, separate reasoning tokens)
  {
    weight: 11,
    clientIdentityId: 'cid-gemini-lab',
    clientKeyHash: CLIENT_IDENTITIES[5].clientKeyHash,
    harnessId: 'gemini-cli',
    projectId: 'agent-lab',
    agentId: 'agent-gemini-researcher',
    attributionStatus: 'explicit',
    providerId: 'gemini',
    subscriptionId: 'sub-gemini-ultra',
    accountIds: ['acct-gemini-01', 'acct-gemini-02'],
    requestedAlias: 'gemini-pro-latest',
    executedModel: 'gemini-3-pro-preview',
    responseModel: 'gemini-3-pro-preview',
    isSubstituted: false,
    serviceTier: 'standard',
    reasoningEfforts: ['medium', 'high', 'xhigh'],
    inRange: [28000, 125000],
    cacheReadRange: [55000, 240000],
    cacheWrite5mRange: [0, 0],
    cacheWrite1hRange: [0, 0],
    outRange: [4600, 14200],
    reasonRange: [5800, 19500],
    latRange: [2900, 10200],
    ttftRange: [490, 1450],
    failRate: 0.019,
    rateLimitShare: 0.4,
  },
  {
    weight: 6,
    clientIdentityId: 'cid-gemini-lab',
    clientKeyHash: CLIENT_IDENTITIES[5].clientKeyHash,
    harnessId: 'gemini-cli',
    projectId: 'cliproxy-console',
    agentId: 'agent-gemini-researcher',
    attributionStatus: 'explicit',
    providerId: 'gemini',
    subscriptionId: 'sub-gemini-ultra',
    accountIds: ['acct-gemini-01', 'acct-gemini-02'],
    requestedAlias: 'long-context-analyst',
    executedModel: 'gemini-2.5-pro',
    responseModel: 'gemini-2.5-pro',
    isSubstituted: true,
    serviceTier: 'standard',
    reasoningEfforts: ['low', 'medium', 'high'],
    inRange: [34000, 145000],
    cacheReadRange: [64000, 260000],
    cacheWrite5mRange: [0, 0],
    cacheWrite1hRange: [0, 0],
    outRange: [3800, 11800],
    reasonRange: [3600, 12800],
    latRange: [2400, 8600],
    ttftRange: [410, 1180],
    failRate: 0.012,
    rateLimitShare: 0.25,
  },
  // Background PR Reviewer -> Anthropic Direct PAYG (CI)
  {
    weight: 8,
    clientIdentityId: 'cid-bg-reviewer',
    clientKeyHash: CLIENT_IDENTITIES[6].clientKeyHash,
    harnessId: 'custom-agent',
    projectId: 'credvia',
    agentId: 'agent-bg-pr-reviewer',
    attributionStatus: 'explicit',
    providerId: 'anthropic-api',
    subscriptionId: 'sub-anthropic-payg',
    accountIds: ['acct-anthropic-payg-01'],
    requestedAlias: 'ci-fast-lint',
    executedModel: 'claude-haiku-4-5',
    responseModel: 'claude-haiku-4-5',
    isSubstituted: false,
    serviceTier: 'standard',
    reasoningEfforts: ['none'],
    inRange: [2600, 14000],
    cacheReadRange: [8000, 32000],
    cacheWrite5mRange: [1000, 4200],
    cacheWrite1hRange: [0, 1500],
    outRange: [450, 1500],
    reasonRange: [0, 0],
    latRange: [900, 2800],
    ttftRange: [210, 540],
    failRate: 0.011,
    rateLimitShare: 0.2,
  },
  // Background Nightly Test Healer -> OpenAI Direct PAYG (Flex & Priority)
  {
    weight: 7,
    clientIdentityId: 'cid-bg-healer',
    clientKeyHash: CLIENT_IDENTITIES[7].clientKeyHash,
    harnessId: 'custom-agent',
    projectId: 'core-platform',
    agentId: 'agent-bg-test-healer',
    attributionStatus: 'explicit',
    providerId: 'openai-api',
    subscriptionId: 'sub-openai-payg',
    accountIds: ['acct-openai-payg-01'],
    requestedAlias: 'ci-reasoning-mini',
    executedModel: 'o4-mini',
    responseModel: 'o4-mini',
    isSubstituted: false,
    serviceTier: 'flex',
    reasoningEfforts: ['medium', 'high'],
    inRange: [3000, 15000],
    cacheReadRange: [4000, 19000],
    cacheWrite5mRange: [0, 0],
    cacheWrite1hRange: [0, 0],
    outRange: [600, 2100],
    reasonRange: [900, 3600],
    latRange: [2600, 8100],
    ttftRange: [540, 1650],
    failRate: 0.016,
    rateLimitShare: 0.25,
  },
  // OpenAI Direct PAYG Priority Burst (GPT-5.4)
  {
    weight: 3.5,
    clientIdentityId: 'cid-bg-reviewer',
    clientKeyHash: CLIENT_IDENTITIES[6].clientKeyHash,
    harnessId: 'custom-agent',
    projectId: 'credvia',
    agentId: 'agent-bg-pr-reviewer',
    attributionStatus: 'explicit',
    providerId: 'openai-api',
    subscriptionId: 'sub-openai-payg',
    accountIds: ['acct-openai-payg-01'],
    requestedAlias: 'gpt-5.4',
    executedModel: 'gpt-5.4',
    responseModel: 'gpt-5.4',
    isSubstituted: false,
    serviceTier: 'priority',
    reasoningEfforts: ['high'],
    inRange: [2500, 11000],
    cacheReadRange: [6000, 24000],
    cacheWrite5mRange: [0, 0],
    cacheWrite1hRange: [0, 0],
    outRange: [700, 2400],
    reasonRange: [450, 1900],
    latRange: [1600, 4800],
    ttftRange: [290, 740],
    failRate: 0.01,
    rateLimitShare: 0.2,
  },
  // OpenRouter Overflow & Failover Substitution (DeepSeek R1 & Qwen3 Coder)
  {
    weight: 5,
    clientIdentityId: 'cid-opencode-console',
    clientKeyHash: CLIENT_IDENTITIES[3].clientKeyHash,
    harnessId: 'opencode',
    projectId: 'agent-lab',
    agentId: 'agent-console-builder',
    attributionStatus: 'explicit',
    providerId: 'openrouter',
    subscriptionId: 'sub-openrouter-payg',
    accountIds: ['acct-openrouter-01'],
    requestedAlias: 'claude-opus-4-6',
    executedModel: 'deepseek-r1-0528',
    responseModel: 'deepseek-r1-0528',
    isSubstituted: true,
    serviceTier: 'standard',
    reasoningEfforts: ['high'],
    inRange: [2200, 12000],
    cacheReadRange: [4000, 22000],
    cacheWrite5mRange: [0, 0],
    cacheWrite1hRange: [0, 0],
    outRange: [800, 3200],
    reasonRange: [1200, 4800],
    latRange: [3900, 13400],
    ttftRange: [780, 2400],
    failRate: 0.042,
    rateLimitShare: 0.5,
  },
  {
    weight: 3,
    clientIdentityId: 'cid-cursor-credvia',
    clientKeyHash: CLIENT_IDENTITIES[4].clientKeyHash,
    harnessId: 'cursor',
    projectId: 'cliproxy-console',
    agentId: 'agent-cursor-ide',
    attributionStatus: 'explicit',
    providerId: 'openrouter',
    subscriptionId: 'sub-openrouter-payg',
    accountIds: ['acct-openrouter-01'],
    requestedAlias: 'overflow-coder',
    executedModel: 'qwen3-coder-480b',
    responseModel: 'qwen3-coder-480b',
    isSubstituted: false,
    serviceTier: 'standard',
    reasoningEfforts: ['none'],
    inRange: [1900, 9200],
    cacheReadRange: [3000, 14000],
    cacheWrite5mRange: [0, 0],
    cacheWrite1hRange: [0, 0],
    outRange: [600, 2400],
    reasonRange: [0, 0],
    latRange: [2100, 6200],
    ttftRange: [420, 1150],
    failRate: 0.025,
    rateLimitShare: 0.35,
  },
  // Intentionally UNPRICED experimental model (kimi-k2.5-preview) -> proves unknown != $0
  {
    weight: 1.6,
    clientIdentityId: 'cid-gemini-lab',
    clientKeyHash: CLIENT_IDENTITIES[5].clientKeyHash,
    harnessId: 'opencode',
    projectId: 'agent-lab',
    agentId: 'agent-gemini-researcher',
    attributionStatus: 'reliably_detected',
    providerId: 'openrouter',
    subscriptionId: 'sub-openrouter-payg',
    accountIds: ['acct-openrouter-01'],
    requestedAlias: 'experimental-preview',
    executedModel: 'kimi-k2.5-preview',
    responseModel: 'kimi-k2.5-preview',
    isSubstituted: false,
    serviceTier: 'standard',
    reasoningEfforts: ['medium'],
    inRange: [2000, 8500],
    cacheReadRange: [0, 0],
    cacheWrite5mRange: [0, 0],
    cacheWrite1hRange: [0, 0],
    outRange: [700, 2100],
    reasonRange: [500, 1800],
    latRange: [2800, 7900],
    ttftRange: [560, 1500],
    failRate: 0.03,
    rateLimitShare: 0.3,
  },
  // Underutilized Claude Pro Sandbox (deliberately tiny weight -> negative savings!)
  {
    weight: 0.55,
    clientIdentityId: 'cid-cc-platform',
    clientKeyHash: CLIENT_IDENTITIES[1].clientKeyHash,
    harnessId: 'claude-code',
    projectId: 'core-platform',
    agentId: 'agent-interactive-credvia',
    attributionStatus: 'explicit',
    providerId: 'claude',
    subscriptionId: 'sub-claude-pro-sandbox',
    accountIds: ['acct-claude-04'],
    requestedAlias: 'claude-sonnet-4-6',
    executedModel: 'claude-sonnet-4-6',
    responseModel: 'claude-sonnet-4-6',
    isSubstituted: false,
    serviceTier: 'standard',
    reasoningEfforts: ['low'],
    inRange: [600, 2200],
    cacheReadRange: [1500, 6500],
    cacheWrite5mRange: [300, 1200],
    cacheWrite1hRange: [0, 0],
    outRange: [300, 950],
    reasonRange: [0, 200],
    latRange: [1500, 4100],
    ttftRange: [320, 780],
    failRate: 0.01,
    rateLimitShare: 0.2,
  },
  // Underutilized ChatGPT Plus Auxiliary (deliberately tiny weight -> negative savings!)
  {
    weight: 0.65,
    clientIdentityId: 'cid-codex-credvia',
    clientKeyHash: CLIENT_IDENTITIES[2].clientKeyHash,
    harnessId: 'codex-cli',
    projectId: 'core-platform',
    agentId: 'agent-credvia-codex',
    attributionStatus: 'explicit',
    providerId: 'codex',
    subscriptionId: 'sub-chatgpt-plus-aux',
    accountIds: ['acct-codex-03'],
    requestedAlias: 'gpt-5.4',
    executedModel: 'gpt-5.4',
    responseModel: 'gpt-5.4',
    isSubstituted: false,
    serviceTier: 'standard',
    reasoningEfforts: ['low'],
    inRange: [700, 2600],
    cacheReadRange: [1200, 5200],
    cacheWrite5mRange: [0, 0],
    cacheWrite1hRange: [0, 0],
    outRange: [320, 1100],
    reasonRange: [100, 400],
    latRange: [1700, 4500],
    ttftRange: [340, 820],
    failRate: 0.01,
    rateLimitShare: 0.2,
  },
  // Unattributed traffic (~3.5% of requests from an unmapped client API key hash)
  {
    weight: 4.5,
    clientIdentityId: null,
    clientKeyHash: 'sha256:0000unmapped9a8b',
    harnessId: 'unattributed',
    projectId: 'unattributed',
    agentId: 'agent-unattributed',
    attributionStatus: 'unattributed',
    providerId: 'claude',
    subscriptionId: 'sub-claude-max-core',
    accountIds: ['acct-claude-01'],
    requestedAlias: 'claude-sonnet-4-6',
    executedModel: 'claude-sonnet-4-6',
    responseModel: 'claude-sonnet-4-6',
    isSubstituted: false,
    serviceTier: 'standard',
    reasoningEfforts: ['none', 'low'],
    inRange: [900, 4200],
    cacheReadRange: [4000, 21000],
    cacheWrite5mRange: [400, 1800],
    cacheWrite1hRange: [0, 0],
    outRange: [350, 1400],
    reasonRange: [0, 300],
    latRange: [1600, 4900],
    ttftRange: [310, 840],
    failRate: 0.02,
    rateLimitShare: 0.4,
  },
];

const TOTAL_PROFILE_WEIGHT = PROFILES.reduce((acc, p) => acc + p.weight, 0);

function pickProfile(rng: () => number): WorkloadProfile {
  let r = rng() * TOTAL_PROFILE_WEIGHT;
  for (const p of PROFILES) {
    r -= p.weight;
    if (r <= 0) return p;
  }
  return PROFILES[0];
}

function randInt(rng: () => number, min: number, max: number): number {
  if (max <= min) return min;
  return Math.floor(min + rng() * (max - min + 1));
}

function makeSyntheticEvent(
  index: number,
  requestedAtMs: number,
  rng: () => number,
  schedules: PricingSchedule[]
): UsageEvent {
  const p = pickProfile(rng);
  const accountId = p.accountIds[index % p.accountIds.length];
  const account = UPSTREAM_ACCOUNTS.find((a) => a.id === accountId);

  const failed = rng() < p.failRate;
  let httpStatus = 200;
  let failureCategory: FailureCategory | null = null;
  const safeHeaders: Record<string, string> = {
    'x-upstream-request-id': `req_${(index * 2654435761 >>> 0).toString(16).padStart(8, '0')}`,
  };

  if (failed) {
    const fRoll = rng();
    if (fRoll < p.rateLimitShare) {
      httpStatus = 429;
      failureCategory = 'rate_limit';
      safeHeaders['retry-after'] = String(randInt(rng, 12, 90));
    } else if (fRoll < p.rateLimitShare + 0.16) {
      httpStatus = 529;
      failureCategory = 'upstream_5xx';
    } else if (fRoll < p.rateLimitShare + 0.28) {
      httpStatus = 499;
      failureCategory = 'client_cancel';
    } else {
      httpStatus = 502;
      failureCategory = 'upstream_5xx';
    }
  } else if (p.providerId === 'claude') {
    safeHeaders['anthropic-ratelimit-tokens-remaining'] = String(randInt(rng, 45_000, 380_000));
  } else if (p.providerId === 'codex' || p.providerId === 'openai-api') {
    safeHeaders['x-ratelimit-remaining-requests'] = String(randInt(rng, 18, 450));
  }

  // ~0.7% of successful events simulate missing upstream token telemetry
  const isMissingTelemetry = !failed && rng() < 0.007;
  const tokenQuality: TokenQuality = isMissingTelemetry ? 'missing' : 'complete';

  const inputUncachedTokens = failed || isMissingTelemetry ? 0 : randInt(rng, p.inRange[0], p.inRange[1]);
  const cacheReadTokens = failed || isMissingTelemetry ? 0 : randInt(rng, p.cacheReadRange[0], p.cacheReadRange[1]);
  const cacheWrite5mTokens = failed || isMissingTelemetry ? 0 : randInt(rng, p.cacheWrite5mRange[0], p.cacheWrite5mRange[1]);
  const cacheWrite1hTokens = failed || isMissingTelemetry ? 0 : randInt(rng, p.cacheWrite1hRange[0], p.cacheWrite1hRange[1]);
  const outputNonReasonTokens = failed || isMissingTelemetry ? 0 : randInt(rng, p.outRange[0], p.outRange[1]);
  const reasoningTokens = failed || isMissingTelemetry ? 0 : randInt(rng, p.reasonRange[0], p.reasonRange[1]);

  // Canonical non-overlapping total (all 6 buckets are mutually exclusive)
  const totalTokens =
    inputUncachedTokens +
    cacheReadTokens +
    cacheWrite5mTokens +
    cacheWrite1hTokens +
    outputNonReasonTokens +
    reasoningTokens;

  const stream = rng() < 0.88;
  const latencyMs = failed
    ? randInt(rng, 180, 2200)
    : randInt(rng, p.latRange[0], p.latRange[1]);
  const ttftMs =
    stream && !failed ? Math.min(latencyMs - 80, randInt(rng, p.ttftRange[0], p.ttftRange[1])) : null;
  const reasoningEffort = p.reasoningEfforts[randInt(rng, 0, p.reasoningEfforts.length - 1)];

  const baseEvent = {
    requestId: `cpa-req-${String(index + 1).padStart(6, '0')}`,
    traceId: ((index * 1103515245 + 12345) >>> 0).toString(16).padStart(8, '0'),
    requestedAtMs,
    dayKey: formatDayKey(requestedAtMs),
    collectionSource: 'native_plugin' as const,
    providerId: p.providerId,
    executorType: account?.authType === 'oauth' ? `${p.providerId}_oauth_executor` : 'openai_compat_executor',
    upstreamAccountId: accountId,
    subscriptionId: p.subscriptionId,
    requestedAlias: p.requestedAlias,
    executedModel: p.executedModel,
    responseModel: p.responseModel,
    isSubstituted: p.isSubstituted,
    reasoningEffort,
    serviceTier: p.serviceTier,
    stream,
    clientKeyHash: p.clientKeyHash,
    clientIdentityId: p.clientIdentityId,
    harnessId: p.harnessId,
    projectId: p.projectId,
    agentId: p.agentId,
    attributionStatus: p.attributionStatus,
    latencyMs,
    ttftMs,
    failed,
    httpStatus,
    failureCategory,
    tokenQuality,
    inputUncachedTokens,
    cacheReadTokens,
    cacheWrite5mTokens,
    cacheWrite1hTokens,
    outputNonReasonTokens,
    reasoningTokens,
    totalTokens,
    safeHeaders,
  };

  const pricing = computeEventPricing(baseEvent, schedules);

  return {
    ...baseEvent,
    ...pricing,
  };
}

let cachedBaseEvents: UsageEvent[] | null = null;

/**
 * Generates ~12,800 deterministic synthetic events spanning 92 days (2026-09-25 to 2026-12-25).
 * Cached in-memory so both prototypes stay instant and 100% consistent.
 */
export function getSyntheticEvents(schedules: PricingSchedule[] = PRICING_SCHEDULES): UsageEvent[] {
  if (schedules === PRICING_SCHEDULES && cachedBaseEvents) {
    return cachedBaseEvents;
  }

  const rng = createRng(20261225);
  const events: UsageEvent[] = [];
  const totalDays = Math.ceil((ANCHOR_NOW_MS - DATASET_START_MS) / DAY_MS);
  let seq = 0;

  for (let dayOffset = 0; dayOffset < totalDays; dayOffset++) {
    const dayStart = DATASET_START_MS + dayOffset * DAY_MS;
    const dow = new Date(dayStart).getUTCDay(); // 0=Sun, 6=Sat
    const isWeekend = dow === 0 || dow === 6;

    // Gentle upward adoption trend over the 90 days (from 0.78x to 1.24x)
    const growthFactor = 0.78 + (dayOffset / Math.max(1, totalDays - 1)) * 0.46;
    const baseDailyCount = isWeekend ? 82 : 162;
    const jitter = 0.88 + rng() * 0.24;
    const dayCount = Math.round(baseDailyCount * growthFactor * jitter);

    for (let i = 0; i < dayCount; i++) {
      // Diurnal distribution: peak 09:00..21:00 UTC + overnight background runs
      const isNightBg = rng() < 0.16;
      const hour = isNightBg ? randInt(rng, 0, 7) : randInt(rng, 8, 22);
      const minute = randInt(rng, 0, 59);
      const second = randInt(rng, 0, 59);
      const ts = dayStart + hour * HOUR_MS + minute * 60_000 + second * 1000;
      if (ts > ANCHOR_NOW_MS) continue;
      events.push(makeSyntheticEvent(seq++, ts, rng, schedules));
    }
  }

  events.sort((a, b) => a.requestedAtMs - b.requestedAtMs);

  if (schedules === PRICING_SCHEDULES) {
    cachedBaseEvents = events;
  }
  return events;
}

/** Re-prices an existing event array after pricing catalog changes in the UI. */
export function repriceEvents(events: UsageEvent[], schedules: PricingSchedule[]): UsageEvent[] {
  return events.map((ev) => {
    const pricing = computeEventPricing(ev, schedules);
    return {
      ...ev,
      ...pricing,
    };
  });
}

/** Generates one realistic live-stream event for simulated live updates. */
export function generateLiveTickEvent(
  tickSeq: number,
  timestampMs: number,
  schedules: PricingSchedule[]
): UsageEvent {
  const rng = createRng(990001 + tickSeq * 7919);
  return makeSyntheticEvent(500_000 + tickSeq, timestampMs, rng, schedules);
}
