export type AutoRoutingScoreKind =
  | 'computed'
  | 'neutral_fallback'
  | 'custom_priority'
  | 'cooldown'
  | 'unavailable';

export type AutoRoutingPanelState =
  | 'active'
  | 'disabled'
  | 'status_unavailable'
  | 'demo';

export interface AutoRoutingQuotaCell {
  remainingPct: number | null;
  resetsAtMs: number | null;
  expired: boolean;
  stale: boolean;
}

export interface AutoRoutingAccountRow {
  key: string;
  account: string;
  accountDetail: string;
  provider: string;
  statusRaw: string;
  scoreKind: AutoRoutingScoreKind;
  statusLabel: string;
  reason: string;
  shortQuota: AutoRoutingQuotaCell | null;
  weeklyQuota: AutoRoutingQuotaCell | null;
  lastObservedAtMs: number | null;
  observationAgeMs: number | null;
  observationStale: boolean;
  weight: number | null;
  priority: number | null;
  cooldownUntilMs: number | null;
  cooldownRemainingMs: number | null;
}

export interface AutoRoutingSnapshot {
  generatedAtMs: number | null;
  staleAfterMs: number;
  pluginEnabled: boolean;
  rows: AutoRoutingAccountRow[];
}

const DEFAULT_STALE_AFTER_MS = 30 * 60 * 1000; // 30 minutes per quota-aware scheduler contract

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function asString(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function asFiniteNumber(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function parseTimestampMs(v: unknown): number | null {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  if (typeof v === 'number' && Number.isFinite(v)) {
    if (v <= 0) return null;
    // Heuristic: epoch seconds (< 1e12) vs epoch milliseconds
    return v < 1_000_000_000_000 ? Math.round(v * 1000) : Math.round(v);
  }
  if (typeof v === 'string') {
    const trimmed = v.trim();
    if (!trimmed) return null;
    const num = Number(trimmed);
    if (Number.isFinite(num) && num > 0) {
      return num < 1_000_000_000_000 ? Math.round(num * 1000) : Math.round(num);
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function parseCooldownUntilMs(v: unknown, nowMs: number): number | null {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  if (typeof v === 'number' && Number.isFinite(v)) {
    if (v <= 0) return null;
    if (v >= 1_000_000_000_000) return Math.round(v);
    if (v >= 1_000_000_000) return Math.round(v * 1000);
    // Relative duration in seconds
    return nowMs + Math.round(v * 1000);
  }
  if (typeof v === 'string') {
    const trimmed = v.trim();
    if (!trimmed) return null;
    const num = Number(trimmed);
    if (Number.isFinite(num) && num > 0) {
      if (num >= 1_000_000_000_000) return Math.round(num);
      if (num >= 1_000_000_000) return Math.round(num * 1000);
      return nowMs + Math.round(num * 1000);
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function normalizePercent(raw: number | null, isUtilization = false): number | null {
  if (raw === null || !Number.isFinite(raw)) return null;
  const clamped = Math.max(0, Math.min(100, raw));
  return isUtilization ? Math.max(0, Math.min(100, 100 - clamped)) : clamped;
}

function parseWindowObject(
  obj: Record<string, unknown> | null,
  nowMs: number,
  observationStale: boolean
): AutoRoutingQuotaCell | null {
  if (!obj) return null;

  let remainingPct = normalizePercent(
    asFiniteNumber(
      obj.remaining_pct ??
        obj.remainingPct ??
        obj.remaining_percent ??
        obj.remainingPercent ??
        obj.remaining ??
        obj.left_pct ??
        obj.leftPct ??
        obj.left ??
        obj.pct ??
        obj.percent ??
        obj.available_pct ??
        obj.availablePct ??
        (typeof obj.available === 'number' ? obj.available : undefined)
    ),
    false
  );
  if (remainingPct === null) {
    const remRatio = asFiniteNumber(
      obj.remaining_ratio ?? obj.remainingRatio ?? obj.ratio ?? obj.fraction
    );
    if (remRatio !== null) {
      remainingPct = Math.max(0, Math.min(100, remRatio <= 1 ? remRatio * 100 : remRatio));
    }
  }
  if (remainingPct === null) {
    const util = asFiniteNumber(
      obj.utilization_pct ??
        obj.utilizationPct ??
        obj.used_pct ??
        obj.usedPct ??
        obj.utilization ??
        obj.used
    );
    if (util !== null) {
      const pctVal = util > 0 && util <= 1 && obj.utilization !== undefined ? util * 100 : util;
      remainingPct = normalizePercent(pctVal, true);
    }
  }

  const resetsAtMs =
    parseTimestampMs(
      obj.reset ??
        obj.resets ??
        obj.resets_at_ms ??
        obj.resetsAtMs ??
        obj.reset_at_ms ??
        obj.resetAtMs ??
        obj.resets_at ??
        obj.resetsAt ??
        obj.reset_at ??
        obj.resetAt ??
        obj.reset_time ??
        obj.resetTime
    ) ??
    (() => {
      const sec = asFiniteNumber(
        obj.reset_in ??
          obj.resetIn ??
          obj.reset_in_seconds ??
          obj.resetInSeconds ??
          obj.resets_in_seconds ??
          obj.resetsInSeconds ??
          obj.reset_seconds ??
          obj.resetSeconds
      );
      return sec !== null && sec > 0 ? nowMs + Math.round(sec * 1000) : null;
    })();

  if (remainingPct === null && resetsAtMs === null) return null;

  const expired =
    obj.expired === true ||
    obj.is_expired === true ||
    obj.usable === false && resetsAtMs !== null && resetsAtMs <= nowMs ||
    (resetsAtMs !== null && resetsAtMs <= nowMs);
  const stale = obj.stale === true || obj.is_stale === true || observationStale;

  return {
    remainingPct,
    resetsAtMs,
    expired,
    stale,
  };
}

function extractFlatWindow(
  item: Record<string, unknown>,
  prefixes: string[],
  nowMs: number,
  observationStale: boolean
): AutoRoutingQuotaCell | null {
  for (const p of prefixes) {
    const nested = item[p];
    if (isRecord(nested)) {
      const parsed = parseWindowObject(nested, nowMs, observationStale);
      if (parsed) return parsed;
    }
  }

  for (const p of prefixes) {
    const directNumeric = typeof item[p] === 'number' ? item[p] : undefined;
    const rem = asFiniteNumber(
      item[`${p}_remaining_pct`] ??
        item[`${p}_remaining_percent`] ??
        item[`${p}_remaining`] ??
        item[`${p}RemainingPct`] ??
        item[`${p}Remaining`] ??
        item[`${p}_left`] ??
        item[`${p}_pct`] ??
        directNumeric
    );
    const util = asFiniteNumber(
      item[`${p}_utilization_pct`] ??
        item[`${p}_used_pct`] ??
        item[`${p}_used`] ??
        item[`${p}UtilizationPct`] ??
        item[`${p}UsedPct`]
    );
    const resetsAtMs =
      parseTimestampMs(
        item[`${p}_reset`] ??
          item[`${p}Reset`] ??
          item[`${p}_resets_at_ms`] ??
          item[`${p}_reset_at_ms`] ??
          item[`${p}_resets_at`] ??
          item[`${p}_reset_at`] ??
          item[`${p}ResetsAtMs`] ??
          item[`${p}ResetsAt`] ??
          item[`${p}ResetAt`]
      ) ??
      (() => {
        const sec = asFiniteNumber(
          item[`${p}_reset_in`] ??
            item[`${p}_reset_in_seconds`] ??
            item[`${p}_resets_in_seconds`] ??
            item[`${p}ResetInSeconds`]
        );
        return sec !== null && sec > 0 ? nowMs + Math.round(sec * 1000) : null;
      })();

    const remainingPct =
      rem !== null ? normalizePercent(rem, false) : util !== null ? normalizePercent(util, true) : null;
    if (remainingPct !== null || resetsAtMs !== null) {
      const expired = resetsAtMs !== null && resetsAtMs <= nowMs;
      return {
        remainingPct,
        resetsAtMs,
        expired,
        stale: observationStale,
      };
    }
  }

  return null;
}

function classifyAccountScore(params: {
  statusRaw: string;
  reasonRaw: string;
  modeRaw: string;
  sourceRaw: string;
  customFlag: boolean;
  priority: number | null;
  weight: number | null;
  cooldownRemainingMs: number | null;
  availableFlag: boolean | null;
  fallbackFlag: boolean | null;
  computedFlag: boolean | null;
  hasUsableWindow: boolean;
  observationStale: boolean;
}): { scoreKind: AutoRoutingScoreKind; statusLabel: string; reason: string } {
  const statusLower = params.statusRaw.trim().toLowerCase();
  const modeLower = params.modeRaw.trim().toLowerCase();
  const sourceLower = params.sourceRaw.trim().toLowerCase();
  const combined = `${statusLower} ${params.reasonRaw.trim().toLowerCase()} ${modeLower} ${sourceLower}`.trim();

  // 1. Custom priority (explicitly separated from unavailable and neutral fallback!)
  if (
    params.customFlag ||
    statusLower === 'custom' ||
    modeLower === 'custom' ||
    sourceLower === 'custom' ||
    /\bcustom\b/.test(statusLower) ||
    combined.includes('custom_priority') ||
    combined.includes('custom priority') ||
    combined.includes('custom-priority') ||
    combined.includes('nonzero_priority') ||
    combined.includes('non-zero priority') ||
    combined.includes('priority_override') ||
    (params.priority !== null && params.priority !== 0)
  ) {
    return {
      scoreKind: 'custom_priority',
      statusLabel:
        params.priority !== null && params.priority !== 0
          ? `Custom priority (P${params.priority})`
          : 'Custom priority',
      reason:
        params.reasonRaw ||
        'Non-zero credential priority — quota-aware scheduler defers this pool to core routing.',
    };
  }

  // 2. Cooldown
  if (
    (params.cooldownRemainingMs !== null && params.cooldownRemainingMs > 0) ||
    combined.includes('cooldown') ||
    combined.includes('cooling') ||
    statusLower === 'retry' ||
    statusLower === 'rate_limited' ||
    statusLower === 'rate-limited'
  ) {
    return {
      scoreKind: 'cooldown',
      statusLabel: 'Cooldown',
      reason: params.reasonRaw || 'Account temporarily cooling down after rate limit or error.',
    };
  }

  // 3. Unavailable / disabled / exhausted / unsupported
  if (
    params.availableFlag === false ||
    combined.includes('unavailable') ||
    combined.includes('disabled') ||
    combined.includes('exhausted') ||
    combined.includes('unsupported') ||
    combined.includes('ineligible') ||
    combined.includes('paused') ||
    combined.includes('excluded') ||
    combined.includes('error') ||
    combined.includes('auth_failed')
  ) {
    const label = combined.includes('disabled')
      ? 'Disabled'
      : combined.includes('exhausted')
      ? 'Exhausted'
      : combined.includes('unsupported')
      ? 'Unsupported pool'
      : 'Unavailable';
    return {
      scoreKind: 'unavailable',
      statusLabel: label,
      reason: params.reasonRaw || 'Account is not currently eligible for automatic routing.',
    };
  }

  // 4. Explicit neutral fallback vs fresh computed score
  const isNeutralWeight = params.weight === null || Math.abs(params.weight - 1) <= 1e-6;
  const explicitFallback =
    params.fallbackFlag === true ||
    params.computedFlag === false ||
    statusLower === 'fallback' ||
    statusLower === 'neutral' ||
    statusLower === 'stale' ||
    statusLower === 'expired' ||
    statusLower === 'no_observation' ||
    statusLower === 'unobserved' ||
    (statusLower === 'default' && isNeutralWeight) ||
    combined.includes('fallback') ||
    combined.includes('neutral') ||
    combined.includes('stale') ||
    combined.includes('no_observation') ||
    combined.includes('unobserved');

  if (explicitFallback) {
    return {
      scoreKind: 'neutral_fallback',
      statusLabel: 'Neutral fallback',
      reason:
        params.reasonRaw ||
        (params.observationStale
          ? 'Observation older than 30m — using neutral weight 1.00.'
          : 'No usable active quota window — using neutral weight 1.00.'),
    };
  }

  if (
    params.computedFlag === true ||
    statusLower === 'computed' ||
    statusLower === 'scored' ||
    statusLower === 'fresh' ||
    combined.includes('computed') ||
    combined.includes('scored')
  ) {
    return {
      scoreKind: 'computed',
      statusLabel: 'Computed score',
      reason: params.reasonRaw || 'Fresh quota-weighted score from recent provider observation.',
    };
  }

  // Fresh usable window or non-neutral computed weight (e.g. 5.38, 0.08, 0.70)
  if (params.hasUsableWindow && !params.observationStale && params.weight !== null) {
    return {
      scoreKind: 'computed',
      statusLabel: 'Computed score',
      reason: params.reasonRaw || 'Fresh quota-weighted score from recent provider observation.',
    };
  }

  if (!params.observationStale && params.weight !== null && params.weight > 0 && !isNeutralWeight) {
    return {
      scoreKind: 'computed',
      statusLabel: 'Computed score',
      reason: params.reasonRaw || 'Fresh quota-weighted score from recent provider observation.',
    };
  }

  return {
    scoreKind: 'neutral_fallback',
    statusLabel: 'Neutral fallback',
    reason:
      params.reasonRaw ||
      (params.observationStale
        ? 'Observation older than 30m — using neutral fallback weight.'
        : 'No usable active quota window — using neutral fallback weight.'),
  };
}

function collectRawEntries(raw: unknown): Array<{ item: Record<string, unknown>; inheritedProvider?: string }> {
  if (Array.isArray(raw)) {
    return raw.filter(isRecord).map((item) => ({ item }));
  }
  if (!isRecord(raw)) return [];

  const listKeys = ['accounts', 'items', 'entries', 'members', 'subscriptions', 'candidates', 'rows'];
  for (const k of listKeys) {
    if (Array.isArray(raw[k])) {
      return (raw[k] as unknown[]).filter(isRecord).map((item) => ({ item }));
    }
  }

  // Support grouped pools: { pools: [{ provider: 'claude', accounts: [...] }] } or { providers: { claude: [...] } }
  if (Array.isArray(raw.pools)) {
    const out: Array<{ item: Record<string, unknown>; inheritedProvider?: string }> = [];
    for (const pool of raw.pools) {
      if (!isRecord(pool)) continue;
      const prov = asString(pool.provider ?? pool.provider_id ?? pool.name);
      for (const k of listKeys) {
        if (Array.isArray(pool[k])) {
          for (const entry of pool[k] as unknown[]) {
            if (isRecord(entry)) out.push({ item: entry, inheritedProvider: prov });
          }
          break;
        }
      }
    }
    return out;
  }

  if (isRecord(raw.providers)) {
    const out: Array<{ item: Record<string, unknown>; inheritedProvider?: string }> = [];
    for (const [prov, val] of Object.entries(raw.providers)) {
      if (Array.isArray(val)) {
        for (const entry of val) {
          if (isRecord(entry)) out.push({ item: entry, inheritedProvider: prov });
        }
      } else if (isRecord(val)) {
        for (const k of listKeys) {
          if (Array.isArray(val[k])) {
            for (const entry of val[k] as unknown[]) {
              if (isRecord(entry)) out.push({ item: entry, inheritedProvider: prov });
            }
            break;
          }
        }
      }
    }
    return out;
  }

  return [];
}

export function parseSubscriptionRoutingSnapshot(
  raw: unknown,
  nowMs?: number
): AutoRoutingSnapshot {
  const root = isRecord(raw) ? raw : {};
  const staleAfterMin = asFiniteNumber(
    root.stale_after_minutes ?? root.staleAfterMinutes ?? root.max_observation_age_minutes ?? root.ttl_minutes
  );
  const staleAfterSec = asFiniteNumber(
    root.stale_after_seconds ?? root.staleAfterSeconds ?? root.max_observation_age_seconds ?? root.max_age_seconds ?? root.ttl_seconds
  );
  const staleAfterMs =
    staleAfterMin !== null && staleAfterMin > 0
      ? staleAfterMin * 60_000
      : staleAfterSec !== null && staleAfterSec > 0
      ? staleAfterSec * 1000
      : DEFAULT_STALE_AFTER_MS;

  const generatedAtMs = parseTimestampMs(
    root.at ??
      root.generated_at_ms ??
      root.generatedAtMs ??
      root.generated_at ??
      root.generatedAt ??
      root.updated_at_ms ??
      root.updated_at ??
      root.timestamp ??
      root.ts
  );

  // When caller omits nowMs (e.g. deterministic fixture parsing), use the snapshot's own `at` timestamp!
  const refNowMs = nowMs ?? generatedAtMs ?? Date.now();

  const pluginEnabled = root.enabled !== false && root.active !== false;
  const rawEntries = collectRawEntries(raw);

  const rows: AutoRoutingAccountRow[] = rawEntries.map(({ item, inheritedProvider }, idx) => {
    const account =
      asString(
        item.account ??
          item.account_name ??
          item.accountName ??
          item.name ??
          item.label ??
          item.credential_name ??
          item.credentialName ??
          item.credential ??
          item.file ??
          item.email ??
          item.auth_id ??
          item.id
      ) || `Account #${idx + 1}`;
    const email = asString(item.email);
    const authIndex = asString(item.auth_index ?? item.authIndex ?? item.credential_id ?? item.id);
    const detailParts = [
      email && email !== account ? email : '',
      authIndex && authIndex !== account ? authIndex : '',
    ].filter(Boolean);
    const provider =
      asString(item.provider ?? item.provider_id ?? item.providerId ?? item.channel ?? item.family) ||
      inheritedProvider ||
      'unknown';

    const lastObservedAtMs = parseTimestampMs(
      item.observed ??
        item.observed_at_ms ??
        item.observedAtMs ??
        item.observed_at ??
        item.observedAt ??
        item.last_observed_at_ms ??
        item.lastObservedAtMs ??
        item.last_observation_at ??
        item.lastObservationAt ??
        item.last_observed_at ??
        item.lastObservedAt ??
        item.last_observation ??
        item.updated_at ??
        item.updatedAt
    );
    const observationAgeMs =
      lastObservedAtMs !== null ? Math.max(0, refNowMs - lastObservedAtMs) : null;
    const observationStale =
      item.stale === true ||
      item.observation_stale === true ||
      (observationAgeMs !== null && observationAgeMs > staleAfterMs);

    const shortQuota = extractFlatWindow(
      item,
      ['short', 'short_window', 'shortWindow', 'five_hour', 'fiveHour', 'window_5h', 'session', 'primary'],
      refNowMs,
      observationStale
    );
    const weeklyQuota = extractFlatWindow(
      item,
      ['long', 'long_window', 'longWindow', 'weekly', 'weekly_window', 'weeklyWindow', 'seven_day', 'sevenDay', 'window_7d', 'secondary'],
      refNowMs,
      observationStale
    );

    const cooldownUntilMs = parseCooldownUntilMs(
      item.retry ??
        item.retry_at ??
        item.retryAt ??
        item.retry_after ??
        item.retryAfter ??
        item.cooldown_until_ms ??
        item.cooldownUntilMs ??
        item.cooldown_until ??
        item.cooldownUntil ??
        item.next_retry_after ??
        item.nextRetryAfter ??
        item.cooldown_at ??
        item.cooldown,
      refNowMs
    );
    const cooldownRemSec = asFiniteNumber(
      item.cooldown_remaining_seconds ??
        item.cooldownRemainingSeconds ??
        item.cooldown_seconds ??
        item.retry_in_seconds ??
        item.retry_after_seconds
    );
    const cooldownRemainingMs =
      cooldownUntilMs !== null && cooldownUntilMs > refNowMs
        ? cooldownUntilMs - refNowMs
        : cooldownRemSec !== null && cooldownRemSec > 0
        ? Math.round(cooldownRemSec * 1000)
        : null;

    const priority = asFiniteNumber(item.priority ?? item.credential_priority ?? item.credentialPriority);
    const weight = asFiniteNumber(
      item.weight ??
        item.scheduler_weight ??
        item.schedulerWeight ??
        item.computed_weight ??
        item.computedWeight ??
        item.effective_weight ??
        item.effectiveWeight ??
        item.score
    );

    const hasUsableShort = Boolean(
      shortQuota && shortQuota.remainingPct !== null && !shortQuota.expired && !shortQuota.stale
    );
    const hasUsableWeekly = Boolean(
      weeklyQuota && weeklyQuota.remainingPct !== null && !weeklyQuota.expired && !weeklyQuota.stale
    );

    const statusRaw = asString(item.status ?? item.state);
    const reasonRaw = asString(item.reason ?? item.detail ?? item.message ?? item.note);
    const modeRaw = asString(item.weight_mode ?? item.weightMode ?? item.score_mode ?? item.scoreMode ?? item.mode);
    const sourceRaw = asString(item.weight_source ?? item.weightSource ?? item.source);

    const customFlag =
      item.custom === true ||
      item.custom_priority === true ||
      item.customPriority === true ||
      (typeof item.custom === 'number' && Number.isFinite(item.custom) && item.custom !== 0);

    const availableFlag =
      typeof item.available === 'boolean'
        ? item.available
        : typeof item.eligible === 'boolean'
        ? item.eligible
        : typeof item.disabled === 'boolean' && item.disabled
        ? false
        : null;
    const fallbackFlag =
      typeof item.is_fallback === 'boolean'
        ? item.is_fallback
        : typeof item.fallback === 'boolean'
        ? item.fallback
        : typeof item.neutral_fallback === 'boolean'
        ? item.neutral_fallback
        : typeof item.neutral === 'boolean'
        ? item.neutral
        : null;
    const computedFlag =
      typeof item.is_computed === 'boolean'
        ? item.is_computed
        : typeof item.computed === 'boolean'
        ? item.computed
        : null;

    const classified = classifyAccountScore({
      statusRaw,
      reasonRaw,
      modeRaw,
      sourceRaw,
      customFlag,
      priority,
      weight,
      cooldownRemainingMs,
      availableFlag,
      fallbackFlag,
      computedFlag,
      hasUsableWindow: hasUsableShort || hasUsableWeekly,
      observationStale,
    });

    return {
      key: `${provider}:${authIndex || account}:${idx}`,
      account,
      accountDetail: detailParts.join(' · '),
      provider,
      statusRaw,
      scoreKind: classified.scoreKind,
      statusLabel: classified.statusLabel,
      reason: classified.reason,
      shortQuota,
      weeklyQuota,
      lastObservedAtMs,
      observationAgeMs,
      observationStale,
      weight,
      priority,
      cooldownUntilMs,
      cooldownRemainingMs,
    };
  });

  // Sort: provider ASC, then eligible/computed first, then weight DESC, then account ASC
  const kindOrder: Record<AutoRoutingScoreKind, number> = {
    computed: 0,
    neutral_fallback: 1,
    cooldown: 2,
    custom_priority: 3,
    unavailable: 4,
  };
  rows.sort((a, b) => {
    const provCmp = a.provider.localeCompare(b.provider);
    if (provCmp !== 0) return provCmp;
    const kindCmp = kindOrder[a.scoreKind] - kindOrder[b.scoreKind];
    if (kindCmp !== 0) return kindCmp;
    const wDiff = (b.weight ?? -1) - (a.weight ?? -1);
    if (Math.abs(wDiff) > 1e-6) return wDiff;
    return a.account.localeCompare(b.account);
  });

  return {
    generatedAtMs,
    staleAfterMs,
    pluginEnabled,
    rows,
  };
}

export function deriveAutoRoutingPanelState(params: {
  dataMode: 'live' | 'synthetic';
  pluginLoadError: string | null;
  quotaAwarePlugin: { registered: boolean; effectiveEnabled: boolean } | null;
}): AutoRoutingPanelState {
  if (params.dataMode !== 'live') return 'demo';
  if (params.pluginLoadError) return 'status_unavailable';
  if (params.quotaAwarePlugin?.registered && params.quotaAwarePlugin?.effectiveEnabled) {
    return 'active';
  }
  return 'disabled';
}

export function formatSchedulerWeight(weight: number | null): string {
  if (weight === null || !Number.isFinite(weight)) return '—';
  return weight.toFixed(2);
}
