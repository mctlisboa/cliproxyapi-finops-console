import type { QuotaSnapshotDTO } from '@cliproxy-finops/analytics-contracts';

export const QUOTA_STALE_AFTER_MS = 30 * 60 * 1000; // 30 minutes

export interface NormalizedQuotaWindow {
  key: string;
  snapshot: QuotaSnapshotDTO;
  isGenericRateLimit: boolean;
  windowLabel: string;
  shortLabel: string;
  modelScopeLabel: string | null;
  remainingPct: number | null;
  utilizationPct: number | null;
  ageMs: number;
  isExpired: boolean;
  isStale: boolean;
  isRejected: boolean;
  sortRank: number;
}

export function isGenericRateLimitWindow(q: QuotaSnapshotDTO): boolean {
  const kind = (q.window_kind || '').toLowerCase();
  const unit = (q.unit_label || '').toLowerCase();
  return (
    kind === 'rolling_tokens' ||
    kind === 'rolling_requests' ||
    unit === 'tokens' ||
    unit === 'requests'
  );
}

export function computeRemainingPct(q: QuotaSnapshotDTO): number | null {
  if (
    typeof q.remaining_pct === 'number' &&
    Number.isFinite(q.remaining_pct) &&
    q.remaining_pct >= 0 &&
    q.remaining_pct <= 100
  ) {
    return Math.round(q.remaining_pct * 100) / 100;
  }
  if (
    typeof q.utilization_pct === 'number' &&
    Number.isFinite(q.utilization_pct) &&
    q.utilization_pct >= 0 &&
    q.utilization_pct <= 100
  ) {
    return Math.round((100 - q.utilization_pct) * 100) / 100;
  }
  return null;
}

export function formatWindowHeading(windowKind: string): { label: string; shortLabel: string; rank: number } {
  const k = (windowKind || '').toLowerCase();
  if (k === 'rolling_5h' || k === 'five_hour' || k === '5h') {
    return { label: '5h left', shortLabel: '5h', rank: 0 };
  }
  if (k === 'rolling_7d' || k === 'seven_day' || k === 'weekly' || k === '7d') {
    return { label: '7d left', shortLabel: '7d', rank: 1 };
  }
  if (k === 'rolling_monthly' || k === 'monthly' || k === '30d') {
    return { label: 'Monthly left', shortLabel: 'Monthly', rank: 2 };
  }
  if (k === 'rolling_tokens') {
    return { label: 'Token limit', shortLabel: 'Tokens', rank: 20 };
  }
  if (k === 'rolling_requests') {
    return { label: 'Request limit', shortLabel: 'Requests', rank: 21 };
  }
  if (k === 'provider_pool') {
    return { label: 'Model pool left', shortLabel: 'Pool', rank: 5 };
  }
  if (k === 'unknown_window' || k.startsWith('unknown_window_')) {
    return { label: 'Window (duration unknown)', shortLabel: 'Unknown window', rank: 8 };
  }
  const clean = k.replace(/^rolling_|^unified_/, '').replace(/_/g, ' ');
  return { label: clean ? `${clean} left` : 'Quota window', shortLabel: clean || 'Window', rank: 10 };
}

export function normalizeQuotaWindow(
  q: QuotaSnapshotDTO & { received_at_ms?: number },
  nowMs = Date.now(),
  receivedAtMs?: number
): NormalizedQuotaWindow {
  const remainingPct = computeRemainingPct(q);
  const utilizationPct =
    typeof q.utilization_pct === 'number' &&
    Number.isFinite(q.utilization_pct) &&
    q.utilization_pct >= 0 &&
    q.utilization_pct <= 100
      ? Math.round(q.utilization_pct * 100) / 100
      : remainingPct !== null
      ? Math.round((100 - remainingPct) * 100) / 100
      : null;

  // 09.1: Always advance reading age as nowMs progresses on an open tab!
  // Anchor server-reported age_ms to receipt time when available, and fall back to
  // max(age_ms, nowMs - observed_at_ms) so a fixed server age_ms never freezes freshness.
  const anchorReceivedMs =
    typeof receivedAtMs === 'number' && Number.isFinite(receivedAtMs)
      ? receivedAtMs
      : typeof q.received_at_ms === 'number' && Number.isFinite(q.received_at_ms)
      ? q.received_at_ms
      : null;
  const observedDeltaMs =
    typeof q.observed_at_ms === 'number' && Number.isFinite(q.observed_at_ms)
      ? Math.max(0, nowMs - q.observed_at_ms)
      : 0;
  const serverAgeMs =
    typeof q.age_ms === 'number' && Number.isFinite(q.age_ms) && q.age_ms >= 0 ? q.age_ms : null;

  let ageMs: number;
  if (serverAgeMs !== null && anchorReceivedMs !== null) {
    ageMs = Math.max(0, serverAgeMs + Math.max(0, nowMs - anchorReceivedMs));
  } else if (serverAgeMs !== null) {
    ageMs = Math.max(serverAgeMs, observedDeltaMs);
  } else {
    ageMs = observedDeltaMs;
  }

  const isExpired =
    q.resets_at_ms != null ? q.resets_at_ms <= nowMs : Boolean(q.is_expired);
  const isStale = !isExpired && (ageMs > QUOTA_STALE_AFTER_MS || Boolean(q.is_stale));
  const isRejected =
    !isExpired &&
    !isStale &&
    (q.window_status === 'rejected' || Boolean(q.rate_limited));

  const heading = formatWindowHeading(q.window_kind);
  const scope = (q.model_scope || '*').trim();
  const modelScopeLabel = scope && scope !== '*' ? scope : null;

  return {
    key: `${q.upstream_account_id}|${q.window_kind}|${q.unit_label || 'percent'}|${scope}`,
    snapshot: q,
    isGenericRateLimit: isGenericRateLimitWindow(q),
    windowLabel: heading.label,
    shortLabel: heading.shortLabel,
    modelScopeLabel,
    remainingPct,
    utilizationPct,
    ageMs,
    isExpired,
    isStale,
    isRejected,
    sortRank: heading.rank,
  };
}

export function sortNormalizedWindows(windows: NormalizedQuotaWindow[]): NormalizedQuotaWindow[] {
  return [...windows].sort((a, b) => {
    if (a.isGenericRateLimit !== b.isGenericRateLimit) return a.isGenericRateLimit ? 1 : -1;
    if (a.sortRank !== b.sortRank) return a.sortRank - b.sortRank;
    const scopeA = a.modelScopeLabel ?? '';
    const scopeB = b.modelScopeLabel ?? '';
    if (scopeA !== scopeB) return scopeA.localeCompare(scopeB);
    return b.snapshot.observed_at_ms - a.snapshot.observed_at_ms;
  });
}

export function formatCountdown(resetsAtMs: number | null, nowMs = Date.now()): string {
  if (resetsAtMs == null || !Number.isFinite(resetsAtMs)) return 'Reset time unavailable';
  const diff = resetsAtMs - nowMs;
  if (diff <= 0) return 'Reset elapsed';
  const totalMin = Math.ceil(diff / 60_000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `in ${days}d ${hours}h`;
  if (hours > 0) return `in ${hours}h ${mins}m`;
  return `in ${mins}m`;
}

export function formatLocalResetTime(resetsAtMs: number | null, nowMs = Date.now()): string {
  if (resetsAtMs == null || !Number.isFinite(resetsAtMs)) return '';
  const dt = new Date(resetsAtMs);
  const sameDay =
    dt.getFullYear() === new Date(nowMs).getFullYear() &&
    dt.getMonth() === new Date(nowMs).getMonth() &&
    dt.getDate() === new Date(nowMs).getDate();
  if (sameDay) {
    return dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  return dt.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatObservationAge(ageMs: number): string {
  if (!Number.isFinite(ageMs) || ageMs < 0) return 'just now';
  if (ageMs < 60_000) return `${Math.max(1, Math.round(ageMs / 1000))}s ago`;
  if (ageMs < 3_600_000) return `${Math.round(ageMs / 60_000)}m ago`;
  if (ageMs < 86_400_000) return `${(ageMs / 3_600_000).toFixed(1)}h ago`;
  return `${Math.round(ageMs / 86_400_000)}d ago`;
}

export function formatRemainingLabel(w: NormalizedQuotaWindow): string {
  if (w.isExpired) return 'Window reset — awaiting refresh';
  if (w.remainingPct === null) return 'Unavailable';
  const pctText = `${Math.round(w.remainingPct)}% left`;
  if (w.isStale) return `${pctText} (last known)`;
  return pctText;
}
