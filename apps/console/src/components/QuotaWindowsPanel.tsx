import React from 'react';
import { Flex, Label, Text } from '@gravity-ui/uikit';
import type { QuotaSnapshotDTO } from '@cliproxy-finops/analytics-contracts';
import { ProvenanceLabel } from '@cliproxy-finops/ui';
import { formatCompactNumber } from '@cliproxy-finops/pricing';
import {
  formatCountdown,
  formatLocalResetTime,
  formatObservationAge,
  formatRemainingLabel,
  normalizeQuotaWindow,
  sortNormalizedWindows,
  type NormalizedQuotaWindow,
} from '../utils/quotaDisplay';

export interface QuotaWindowsPanelProps {
  snapshots: readonly QuotaSnapshotDTO[];
  nowMs?: number;
  emptyMessage?: string;
  compact?: boolean;
}

const WindowMeterRow: React.FC<{ w: NormalizedQuotaWindow; nowMs: number; compact?: boolean }> = ({
  w,
  nowMs,
  compact,
}) => {
  const { snapshot: q } = w;
  const remaining = w.remainingPct;
  const barWidth = w.isExpired || remaining === null ? 0 : Math.max(0, Math.min(100, remaining));
  const fillClass =
    w.isExpired || w.isStale
      ? 'cpa-bar-fill-brand'
      : w.isRejected || (remaining !== null && remaining <= 15)
      ? 'cpa-bar-fill-danger'
      : remaining !== null && remaining <= 35
      ? 'cpa-bar-fill-warn'
      : 'cpa-bar-fill-ok';

  const resetLocal = formatLocalResetTime(q.resets_at_ms, nowMs);
  const countdown = formatCountdown(q.resets_at_ms, nowMs);

  return (
    <Flex direction="column" gap="spacing-1" style={{ minWidth: 0, width: '100%' }} data-testid={`quota-window-${q.window_kind}-${q.model_scope}`}>
      <Flex justifyContent="space-between" alignItems="center" wrap="wrap" gap="spacing-1" style={{ minWidth: 0 }}>
        <Flex alignItems="center" gap="spacing-1" wrap="wrap" style={{ minWidth: 0 }}>
          <Text variant={compact ? 'body-1' : 'subheader-1'} className="cpa-wrap-anywhere">{w.windowLabel}</Text>
          {w.modelScopeLabel && (
            <Label size="xs" theme="info">
              {w.modelScopeLabel}
            </Label>
          )}
          {q.plan_type && (
            <Label size="xs" theme="normal">
              {q.plan_type}
            </Label>
          )}
        </Flex>
        <Flex alignItems="center" gap="spacing-1" wrap="wrap" style={{ minWidth: 0 }}>
          {w.isExpired ? (
            <Label size="xs" theme="normal">
              Expired
            </Label>
          ) : w.isStale ? (
            <Label size="xs" theme="warning">
              Last known (stale)
            </Label>
          ) : w.isRejected ? (
            <Label size="xs" theme="danger">
              Exhausted
            </Label>
          ) : null}
          <ProvenanceLabel provenance={q.provenance} />
          <Text
            variant={compact ? 'caption-2' : 'body-2'}
            className="cpa-mono"
            color={
              w.isExpired || remaining === null
                ? 'secondary'
                : w.isRejected || remaining <= 15
                ? 'danger'
                : w.isStale
                ? 'warning'
                : 'positive'
            }
          >
            {formatRemainingLabel(w)}
          </Text>
        </Flex>
      </Flex>

      {!w.isExpired && remaining !== null && (
        <div className="cpa-bar-track" aria-label={`${w.windowLabel}: ${Math.round(remaining)}% remaining`}>
          <div className={fillClass} style={{ width: `${barWidth}%` }} />
        </div>
      )}

      <Text variant="caption-2" color="secondary" className="cpa-wrap-anywhere">
        {q.remaining_units != null && q.limit_units != null
          ? `${formatCompactNumber(q.remaining_units)} / ${formatCompactNumber(q.limit_units)} ${q.unit_label || 'units'} left · `
          : ''}
        {q.resets_at_ms != null
          ? w.isExpired
            ? `Reset at ${resetLocal} · `
            : `Resets ${countdown} (${resetLocal}) · `
          : 'Reset time unavailable · '}
        Observed {formatObservationAge(w.ageMs)}
      </Text>
    </Flex>
  );
};

export const QuotaWindowsPanel: React.FC<QuotaWindowsPanelProps> = ({
  snapshots,
  nowMs = Date.now(),
  emptyMessage = 'No provider-reported quota windows observed yet. Unavailable quotas are never fabricated from billing cycles or token totals.',
  compact = false,
}) => {
  const normalized = sortNormalizedWindows(
    snapshots.map((s) => normalizeQuotaWindow(s, nowMs))
  );
  const planWindows = normalized.filter((w) => !w.isGenericRateLimit);
  const genericLimits = normalized.filter((w) => w.isGenericRateLimit);

  if (normalized.length === 0) {
    return (
      <Text variant="body-1" color="secondary">
        {emptyMessage}
      </Text>
    );
  }

  return (
    <Flex direction="column" gap="spacing-3">
      {planWindows.length > 0 && (
        <Flex direction="column" gap="spacing-2">
          {planWindows.map((w) => (
            <WindowMeterRow key={w.key} w={w} nowMs={nowMs} compact={compact} />
          ))}
        </Flex>
      )}
      {genericLimits.length > 0 && (
        <Flex direction="column" gap="spacing-2">
          <Text variant="caption-2" color="secondary">
            GENERIC API RATE LIMITS (SEPARATE FROM PLAN QUOTA WINDOWS)
          </Text>
          {genericLimits.map((w) => (
            <WindowMeterRow key={w.key} w={w} nowMs={nowMs} compact={compact} />
          ))}
        </Flex>
      )}
    </Flex>
  );
};
