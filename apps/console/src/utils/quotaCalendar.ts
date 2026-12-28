import { dateTime } from '@gravity-ui/date-utils';
import type { FleetSeatRow } from './quotaFleet.ts';
import type { NormalizedQuotaWindow } from './quotaDisplay.ts';

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export type CalendarZone = 'local' | 'UTC';
export type ResetScope = 'overview' | 'general' | 'models';
export type ResetPeriod = '5h' | '7d' | 'other';

export interface QuotaReset {
  key: string;
  seat: FleetSeatRow;
  window: NormalizedQuotaWindow;
  period: ResetPeriod;
  end: number;
  start: number | null;
}

export function quotaDate(input: number, zone: CalendarZone) {
  return dateTime({ input, timeZone: zone === 'UTC' ? 'UTC' : undefined });
}

// Step by civil days, including 23- and 25-hour days in the local time zone.
export function dayBoundaries(anchor: number, zone: CalendarZone, first: number, count: number) {
  const day = quotaDate(anchor, zone).startOf('day');
  return Array.from({ length: count + 1 }, (_, i) => day.add(first + i, 'day').valueOf());
}

export function upcomingResets(seats: readonly FleetSeatRow[], now: number): QuotaReset[] {
  const resets: QuotaReset[] = [];
  for (const seat of seats) {
    for (const window of seat.planWindows) {
      const { resets_at_ms: end, window_seconds: seconds } = window.snapshot;
      if (window.isGenericRateLimit || window.isExpired || end == null || !(end > now && end <= 8.64e15)) continue;
      // Prefer the actual duration. A monthly limit need not be 30 days.
      const duration = seconds && seconds > 0 && Number.isFinite(seconds)
        ? seconds * 1000
        : window.shortLabel === '7d' ? 7 * DAY : window.shortLabel === '5h' ? 5 * HOUR : null;
      const period = duration === 5 * HOUR ? '5h' : duration === 7 * DAY ? '7d' : 'other';
      const start = duration && end - duration <= now && end >= duration ? end - duration : null;
      resets.push({ key: JSON.stringify([seat.key, window.key]), seat, window, period, start, end });
    }
  }
  return resets.sort((a, b) => a.end - b.end || a.seat.title.localeCompare(b.seat.title));
}

export function byScope(events: QuotaReset[], scope: ResetScope) {
  if (scope === 'models') return events.filter(e => e.window.modelScopeLabel);
  const general = events.filter(e => !e.window.modelScopeLabel);
  if (scope === 'general') return general;
  // Keep model-only subscriptions visible without double-counting parallel model limits.
  const groupKey = (e: QuotaReset) =>
    JSON.stringify([e.seat.key, e.window.snapshot.upstream_account_id,
      e.period === 'other' ? e.window.snapshot.window_kind : e.period]);
  const covered = new Set(general.map(groupKey));
  return events.filter(e => !e.window.modelScopeLabel || !covered.has(groupKey(e)));
}

export function calendarDays(events: QuotaReset[], anchor: number, zone: CalendarZone) {
  const edges = dayBoundaries(anchor, zone, 0, 8);
  return edges.slice(0, -1).map((start, index) => ({
    start, events: events.filter(e => e.end >= start && e.end < edges[index + 1]),
  }));
}

export function timelineScale(now: number, period: ResetPeriod, zone: CalendarZone, events: QuotaReset[]) {
  const hour = quotaDate(now, zone).startOf('hour').valueOf();
  let edges = period === '5h'
    ? Array.from({ length: 12 }, (_, i) => hour + (i - 5) * HOUR)
    : dayBoundaries(now, zone, -7, 15);
  if (period === 'other' && events.length) {
    const first = Math.min(now, ...events.map(e => e.start ?? now));
    const last = Math.max(...events.map(e => e.end));
    const step = Math.max(DAY, Math.ceil((last - first) / (12 * DAY)) * DAY);
    const start = quotaDate(first, zone).startOf('day').valueOf();
    edges = Array.from({ length: 14 }, (_, i) => start + i * step);
  }
  const min = edges[0];
  const range = edges[edges.length - 1] - min;
  const position = (ms: number) => Math.min(100, Math.max(0, 100 * (ms - min) / range)) + '%';
  const ticks = edges.slice(0, -1).map((ms, i) => ({
    ms, left: position(ms), today: ms <= now && now < edges[i + 1],
  }));
  return { position, ticks, now: position(now) };
}
