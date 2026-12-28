import React, { useState } from 'react';
import { Button, Dialog, Flex, Label, SegmentedRadioGroup, Select, Text } from '@gravity-ui/uikit';
import { DatePicker } from '@gravity-ui/date-components';
import type { FleetSeatRow } from '../utils/quotaFleet';
import { formatCountdown, formatObservationAge } from '../utils/quotaDisplay';
import {
  byScope, calendarDays, quotaDate, timelineScale, upcomingResets,
  type CalendarZone, type QuotaReset, type ResetPeriod, type ResetScope,
} from '../utils/quotaCalendar';
import { ProviderLogo } from './ProviderLogo';
import '../styles/quotaCalendar.css';

interface Props {
  view: string;
  onViewChange: (view: string) => void;
  rows: FleetSeatRow[];
  nowMs: number;
  loading: boolean;
  credentials: boolean;
}

const periods: Record<ResetPeriod, string> = { '7d': '7 days', '5h': '5 hours', other: 'Other' };
const periodKeys = Object.keys(periods) as ResetPeriod[];

function nameOf(e: QuotaReset) {
  return [e.seat.title, e.window.modelScopeLabel].filter(Boolean).join(' · ');
}

function remaining(e: QuotaReset) {
  return e.window.remainingPct == null ? 'Unknown' : e.window.remainingPct + '%';
}

function tone(e: QuotaReset) {
  const pct = e.window.remainingPct;
  if (e.window.isStale) return 'secondary';
  if (pct === 0 || e.window.isRejected) return 'danger';
  if (pct === null) return 'secondary';
  return pct <= 25 ? 'warning' : 'positive';
}

function WindowCells({ event, zone, nowMs, onOpen, calendar }: {
  event: QuotaReset; zone: CalendarZone; nowMs: number; onOpen: () => void; calendar?: boolean;
}) {
  const end = quotaDate(event.end, zone);
  const label = [
    nameOf(event), event.window.shortLabel, remaining(event) + ' left',
    event.window.isStale ? 'stale' : '', 'resets ' + end.format('D MMM YYYY HH:mm:ss Z'),
  ].filter(Boolean).join(' · ');
  return (
    <>
      <Flex alignItems="center" gap="spacing-1" className="qr-name">
        <ProviderLogo provider={event.seat.providerId} size={18} />
        <Text variant="body-1" ellipsis>{event.seat.title}</Text>
        {event.window.isStale && <Label theme="warning" size="xs">Stale</Label>}
      </Flex>
      {event.window.modelScopeLabel && (
        <Text className="qr-model" variant="caption-2" color="secondary" ellipsis>
          Pool · {event.window.modelScopeLabel}
        </Text>
      )}
      <Text className="qr-left" variant="body-1" color={tone(event)}>{remaining(event)}{calendar && event.window.remainingPct !== null && ' left'}</Text>
      <Text className="qr-time" variant="body-1">{end.format(calendar ? 'HH:mm' : 'D MMM · HH:mm')}</Text>
      <Text className="qr-until" color="secondary" variant="caption-2">
        {calendar ? event.window.shortLabel : formatCountdown(event.end, nowMs)}
      </Text>
      <Button className="qr-open" view="flat" aria-label={label} title={label} onClick={onOpen} />
    </>
  );
}

type EventsProps = {
  events: QuotaReset[];
  nowMs: number;
  zone: CalendarZone;
  open: (key: string) => void;
};

function Timeline({ events, nowMs, zone, open, period }: EventsProps & { period: ResetPeriod }) {
  const { ticks, now, position } = timelineScale(nowMs, period, zone, events);
  const hourly = period === '5h';
  return (
    <div data-testid="quota-timeline">
      <Flex alignItems="center" wrap="wrap" justifyContent="space-between" gap="spacing-2" className="qr-legend">
        <Text variant="subheader-1">
          {hourly ? quotaDate(nowMs, zone).format('D MMM YYYY') :
            quotaDate(ticks[0].ms, zone).format('D MMM') + ' – ' +
            quotaDate(ticks[ticks.length - 1].ms, zone).format('D MMM YYYY')}
        </Text>
        <Flex alignItems="center" wrap="wrap" gap="spacing-2">
          <span className="qr-key qr-past" />Elapsed
          <span className="qr-key" />Time left
          <span className="qr-dot" />Reset
          <Text variant="subheader-1">Now {quotaDate(nowMs, zone).format('HH:mm')}</Text>
        </Flex>
      </Flex>
      <div className="qr-row qr-head" aria-hidden="true">
        <span className="qr-name">Subscription</span>
        <span className="qr-left">Left</span>
        <div className="qr-track qr-axis">
          {ticks.map(t => (
            <span key={t.ms} className={t.today ? 'qr-current' : ''} style={{ left: t.left, width: 100 / ticks.length + '%' }}>
              {!hourly && <Text variant="caption-1">{quotaDate(t.ms, zone).format('ddd')}</Text>}
              {quotaDate(t.ms, zone).format(hourly ? 'HH' : 'D')}
            </span>
          ))}
        </div>
        <span className="qr-time">Resets</span>
        <span className="qr-until">Time left</span>
      </div>
      {events.map(e => (
        <div className="qr-row qr-event" key={e.key} data-provider={e.seat.providerId}>
          <WindowCells event={e} nowMs={nowMs} zone={zone} onOpen={() => open(e.key)} />
          <div className="qr-track" aria-hidden="true">
            {ticks.map(t => <i key={t.ms} className="qr-line" style={{ left: t.left }} />)}
            {e.start !== null && <i className="qr-bar qr-past" style={{ left: position(e.start), right: 'calc(100% - ' + now + ')' }} />}
            <i className="qr-bar" style={{ left: now, right: 'calc(100% - ' + position(e.end) + ')' }} />
            <i className="qr-line qr-now" style={{ left: now }} />
            <i className="qr-dot" style={{ left: position(e.end) }} />
          </div>
        </div>
      ))}
    </div>
  );
}

function Calendar({ events, nowMs, zone, open }: EventsProps) {
  const [date, setDate] = useState<number | null>(null);
  const today = quotaDate(nowMs, zone).startOf('day');
  const anchor = date != null && date > today.valueOf() ? date : today.valueOf();
  const days = calendarDays(events, anchor, zone);
  const shown = days.reduce((sum, day) => sum + day.events.length, 0);
  const outside = events.find(e => e.end >= quotaDate(anchor, zone).startOf('day').add(8, 'day').valueOf());
  return (
    <>
      <Flex wrap="wrap" gap="spacing-2" alignItems="center">
        <div className="qr-picker">
          <DatePicker size="s" aria-label="First calendar date" label="From" format="DD MMM YYYY"
            timeZone={zone === 'UTC' ? 'UTC' : undefined} value={quotaDate(anchor, zone)}
            minValue={today} onUpdate={v => setDate(v?.isValid() ? v.startOf('day').valueOf() : null)} />
        </div>
        <Button size="s" view="outlined" onClick={() => setDate(null)}>Today</Button>
        <Text variant="caption-2" color="secondary">{shown} of {events.length} resets</Text>
        {outside && <Button size="s" view="flat" onClick={() => setDate(quotaDate(outside.end, zone).startOf('day').valueOf())}>
          Next reset · {quotaDate(outside.end, zone).format('D MMM')}
        </Button>}
      </Flex>
      <div className="qr-days" data-testid="quota-calendar-grid">
        {days.map(day => (
          <Flex key={day.start} direction="column" gap="spacing-2" className="qr-day">
            <Flex alignItems="center" justifyContent="space-between" gap="spacing-1" wrap="wrap">
              <Text variant="subheader-2">
                {day.start === today.valueOf() ? 'Today · ' : quotaDate(day.start, zone).format('ddd · ')}
                {quotaDate(day.start, zone).format('D MMM')}
              </Text>
              {day.events.length > 0 && <Label size="xs">{day.events.length}</Label>}
            </Flex>
            {!day.events.length && <Text color="secondary" variant="caption-2">No reported resets</Text>}
            {day.events.map(e => (
              <div className="qr-card qr-event" key={e.key} data-provider={e.seat.providerId}>
                <WindowCells calendar event={e} nowMs={nowMs} zone={zone} onOpen={() => open(e.key)} />
              </div>
            ))}
          </Flex>
        ))}
      </div>
    </>
  );
}

function ResetDetails({ event, related, zone, nowMs, close }: {
  event: QuotaReset; related: QuotaReset[]; zone: CalendarZone; nowMs: number; close: () => void;
}) {
  const format = (ms: number) => quotaDate(ms, zone).format('D MMM YYYY · HH:mm:ss Z');
  return (
    <Dialog open onOpenChange={v => { if (!v) close(); }} maxWidth="s" fullWidth aria-label="Quota window details">
      <Dialog.Header caption="Quota window details" />
      <Dialog.Body>
        <Flex direction="column" gap="spacing-3" className="qr-details">
          <Text variant="subheader-2">{event.seat.title} · {event.seat.providerId}</Text>
          {[event, ...related.filter(e => e.key !== event.key)].map(e => (
            <Flex key={e.key} direction="column" gap="spacing-1" className="qr-detail">
              <Text variant="subheader-1">{e.window.shortLabel} · {e.window.modelScopeLabel || 'Account-wide'}</Text>
              {e.window.snapshot.account_label && <Text color="secondary">{e.window.snapshot.account_label}</Text>}
              <Text color={tone(e)}>{remaining(e)} left · {e.window.isStale ? 'Stale · ' : ''}Observed {formatObservationAge(e.window.ageMs)}</Text>
              {e.start !== null && <Text variant="body-1">Estimated start · {format(e.start)}</Text>}
              <Text variant="body-1">Reset · {format(e.end)}</Text>
              <Text color="secondary">Resets {formatCountdown(e.end, nowMs)}</Text>
            </Flex>
          ))}
          <Text variant="caption-2" color="secondary">
            Start times use the reset and window length. Other limits may still apply after a reset.
          </Text>
        </Flex>
      </Dialog.Body>
    </Dialog>
  );
}

export function QuotaCalendar({ rows, nowMs, loading, credentials, view, onViewChange }: Props) {
  const [zone, setZone] = useState<CalendarZone>('local');
  const [chosenProvider, setProvider] = useState('all');
  const [scope, setScope] = useState<ResetScope>('overview');
  const [period, setPeriod] = useState<ResetPeriod | null>(null);
  const [calendarPeriod, setCalendarPeriod] = useState('all');
  const [chosen, setChosen] = useState<string | null>(null);
  const providers = [...new Set(rows.map(row => row.providerId))].sort();
  const provider = providers.includes(chosenProvider) ? chosenProvider : 'all';
  const seats = rows.filter(row => provider === 'all' || row.providerId === provider);
  const all = upcomingResets(seats, nowMs);
  const scoped = byScope(all, scope);
  const available = periodKeys.filter(p => scoped.some(e => e.period === p));
  const active = period && available.includes(period) ? period : available[0];
  const filter = view === 'timeline' ? active : calendarPeriod;
  const events = scoped.filter(e => filter === 'all' || e.period === filter);
  const selected = all.find(e => e.key === chosen);
  const scheduled = new Set(all.map(e => e.seat.key));
  const missing = seats.filter(s => !scheduled.has(s.key));
  const common = { nowMs, zone, events, open: setChosen };
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return (
    <section className="cpa-panel qr" data-testid="quota-planner" aria-label="Quota calendar">
      <Flex wrap="wrap" gap="spacing-2" justifyContent="space-between" alignItems="center">
        <Flex gap="spacing-2" alignItems="center" wrap="wrap">
          <Text variant="header-1">Quota calendar</Text>
          <Text variant="body-1" color="secondary">
            {seats.length} {credentials ? 'credentials' : 'subscriptions'} · {scoped.length} windows
          </Text>
        </Flex>
        <SegmentedRadioGroup aria-label="Quota view" value={view} onUpdate={onViewChange}>
          <SegmentedRadioGroup.Option value="timeline">Timeline</SegmentedRadioGroup.Option>
          <SegmentedRadioGroup.Option value="calendar">Calendar</SegmentedRadioGroup.Option>
        </SegmentedRadioGroup>
      </Flex>
      <Flex wrap="wrap" gap="spacing-2" alignItems="center" justifyContent="space-between">
        <Flex gap="spacing-2" wrap="wrap" className="qr-filters">
          <Select size="s" aria-label="Calendar provider" value={[provider]} onUpdate={v => setProvider(v[0] ?? 'all')}
            options={[{ value: 'all', content: 'All providers' }, ...providers.map(p => ({ value: p, content: p }))]} />
          <Select size="s" aria-label="Quota scope" value={[scope]} onUpdate={v => setScope(v[0] as ResetScope)}
            options={[{ value: 'overview', content: 'Overview' }, { value: 'general', content: 'Account-wide' }, { value: 'models', content: 'Model pools' }]} />
          <Select size="s" aria-label="Time zone" value={[zone]} onUpdate={v => setZone(v[0] as CalendarZone)}
            options={[{ value: 'local', content: 'Local · ' + local }, { value: 'UTC', content: 'UTC' }]} />
        </Flex>
        {view === 'timeline' && active ? (
          <SegmentedRadioGroup size="s" aria-label="Timeline window" value={active} onUpdate={v => setPeriod(v as ResetPeriod)}>
            {available.map(p => <SegmentedRadioGroup.Option key={p} value={p}>
              {periods[p]} ({scoped.filter(e => e.period === p).length})
            </SegmentedRadioGroup.Option>)}
          </SegmentedRadioGroup>
        ) : view === 'calendar' && (
          <Select size="s" aria-label="Calendar window" value={[calendarPeriod]} onUpdate={v => setCalendarPeriod(v[0] ?? 'all')}
            options={[{ value: 'all', content: 'All windows' }, ...periodKeys.map(p => ({ value: p, content: periods[p] }))]} />
        )}
      </Flex>
      {loading && !all.length ? <Text color="secondary">Loading quota windows…</Text> :
        !events.length ? <Text color="secondary">{all.length ? 'No upcoming resets match these filters.' : 'No upcoming reset times reported. Refresh quotas to check again.'}</Text> :
        view === 'timeline' ? <Timeline {...common} period={active} /> : <Calendar key={zone + provider + scope + calendarPeriod} {...common} />}
      {missing.length > 0 && !loading && <Text color="secondary" variant="caption-2" className="qr-missing">
        No upcoming reset reported ({missing.length}) · {missing.map(s => s.title).join(', ')}
      </Text>}
      <Text variant="caption-2" color="secondary">
        {view === 'timeline' ? 'Bars show time. Percentages show quota left. ' : ''}
        {scope === 'overview' && 'Model pools appear where an account-wide reset is unavailable. '}
        Select a window for exact times and other limits. Stale readings may have changed.
      </Text>
      {selected && <ResetDetails event={selected} nowMs={nowMs} zone={zone}
        related={all.filter(e => e.seat.key === selected.seat.key)} close={() => setChosen(null)} />}
    </section>
  );
}
