import { MICROS_PER_USD } from './catalog.ts';

export function formatUsdMicros(micros: number | null, opts?: { signed?: boolean; decimals?: number }): string {
  if (micros === null) return 'Unpriced';
  const decimals = opts?.decimals ?? 2;
  const val = micros / MICROS_PER_USD;
  const abs = Math.abs(val);
  const formatted = abs.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  if (val < 0) return `-$${formatted}`;
  if (opts?.signed && val > 0) return `+$${formatted}`;
  return `$${formatted}`;
}

export function formatTokensCompact(tokens: number): string {
  const abs = Math.abs(tokens);
  if (abs >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(Math.round(tokens));
}

export function formatNumber(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

export function formatPct(pct: number | null, decimals = 1): string {
  if (pct === null) return 'Unknown';
  return `${pct.toFixed(decimals)}%`;
}

export function formatDeltaPct(pct: number | null): string {
  if (pct === null) return 'N/A';
  const sign = pct > 0 ? '+' : '';
  return `${sign}${pct.toFixed(1)}%`;
}

export function formatMs(ms: number | null): string {
  if (ms === null) return '—';
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  return `${Math.round(ms)}ms`;
}

export function formatRelativeTime(tsMs: number, nowMs: number): string {
  const diff = tsMs - nowMs;
  const abs = Math.abs(diff);
  const mins = Math.round(abs / 60_000);
  if (mins < 1) return diff >= 0 ? 'in <1m' : 'just now';
  if (mins < 60) return diff >= 0 ? `in ${mins}m` : `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hrs < 48) {
    const label = remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
    return diff >= 0 ? `in ${label}` : `${label} ago`;
  }
  const days = Math.round(hrs / 24);
  return diff >= 0 ? `in ${days}d` : `${days}d ago`;
}

export function formatTimestampShort(tsMs: number): string {
  const d = new Date(tsMs);
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  return `${m}-${day} ${hh}:${mm}:${ss}`;
}
