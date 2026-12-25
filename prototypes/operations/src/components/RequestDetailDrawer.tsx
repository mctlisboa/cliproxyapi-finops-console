import React from 'react';
import { Alert, Button, Divider, Drawer, Flex, Icon, Label, Text } from '@gravity-ui/uikit';
import { ShieldCheck, Xmark } from '@gravity-ui/icons';
import {
  HARNESSES,
  PROJECTS,
  PROVIDERS,
  SUBSCRIPTIONS,
  formatMs,
  formatNumber,
  formatTimestampShort,
  formatUsdMicros,
  type UsageEvent,
} from '@cliproxy-finops/synthetic-data';

interface RequestDetailDrawerProps {
  event: UsageEvent | null;
  onClose: () => void;
  onOpenSubscription: (subId: string) => void;
  onOpenHarness: (harnessId: string) => void;
}

export const RequestDetailDrawer: React.FC<RequestDetailDrawerProps> = ({
  event,
  onClose,
  onOpenSubscription,
  onOpenHarness,
}) => {
  const provider = event ? PROVIDERS.find((p) => p.id === event.providerId) : null;
  const sub = event ? SUBSCRIPTIONS.find((s) => s.id === event.subscriptionId) : null;
  const harness = event ? HARNESSES.find((h) => h.id === event.harnessId) : null;
  const project = event ? PROJECTS.find((p) => p.id === event.projectId) : null;

  return (
    <Drawer
      open={Boolean(event)}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      placement="right"
      size={520}
    >
      {event && (
        <div className="ops-drawer-body">
          <Flex direction="column" gap="spacing-4">
            <Flex alignItems="center" justifyContent="space-between" gap="spacing-2">
              <Flex direction="column" gap="spacing-1" style={{ minWidth: 0 }}>
                <Flex alignItems="center" gap="spacing-2" wrap="wrap">
                  <Text variant="subheader-2" className="ops-mono">
                    {event.requestId}
                  </Text>
                  <Label size="xs" theme={event.failed ? 'danger' : 'success'}>
                    HTTP {event.httpStatus}
                  </Label>
                  {event.isSubstituted && (
                    <Label size="xs" theme="warning">
                      Substituted
                    </Label>
                  )}
                </Flex>
                <Text variant="caption-2" color="secondary" className="ops-mono">
                  trace:{event.traceId} · {formatTimestampShort(event.requestedAtMs)} UTC ·{' '}
                  {event.collectionSource}
                </Text>
              </Flex>
              <Button view="flat" size="s" onClick={onClose} aria-label="Close request drawer">
                <Icon data={Xmark} size={16} />
              </Button>
            </Flex>

            <Alert
              theme="info"
              view="outlined"
              icon={<Icon data={ShieldCheck} size={16} />}
              title="Privacy & Credential Isolation Active"
              message="Prompts, completions, and raw API keys are never stored. Client identity is bound via server-side HMAC-SHA256 hash."
            />

            <Divider />

            <Flex direction="column" gap="spacing-2">
              <Text variant="subheader-1">Routing & Execution</Text>
              <div className="ops-kv-grid">
                <Text variant="caption-2" color="secondary">Provider / Executor</Text>
                <Text variant="body-2">
                  {provider?.displayName ?? event.providerId}{' '}
                  <Text variant="code-inline-1" color="secondary">({event.executorType})</Text>
                </Text>

                <Text variant="caption-2" color="secondary">Subscription</Text>
                <Flex alignItems="center" gap="spacing-2">
                  <Text variant="body-2">{sub?.name ?? event.subscriptionId}</Text>
                  <Button
                    size="xs"
                    view="outlined"
                    onClick={() => {
                      onClose();
                      onOpenSubscription(event.subscriptionId);
                    }}
                  >
                    Inspect
                  </Button>
                </Flex>

                <Text variant="caption-2" color="secondary">Upstream Account</Text>
                <Text variant="code-inline-1">{event.upstreamAccountId}</Text>

                <Text variant="caption-2" color="secondary">Requested Alias</Text>
                <Text variant="code-inline-1">{event.requestedAlias}</Text>

                <Text variant="caption-2" color="secondary">Executed / Response</Text>
                <Text variant="code-inline-1">
                  {event.executedModel} → {event.responseModel}
                </Text>

                <Text variant="caption-2" color="secondary">Mode & Tiers</Text>
                <Flex gap="spacing-1" wrap="wrap">
                  <Label size="xs" theme="normal">{event.stream ? 'streaming' : 'sync'}</Label>
                  <Label size="xs" theme="info">tier:{event.serviceTier}</Label>
                  <Label size="xs" theme="utility">reasoning:{event.reasoningEffort}</Label>
                </Flex>

                <Text variant="caption-2" color="secondary">Latency / TTFT</Text>
                <Text variant="body-2" className="ops-num">
                  {formatMs(event.latencyMs)} total · {formatMs(event.ttftMs)} TTFT
                </Text>
              </div>
            </Flex>

            <Divider />

            <Flex direction="column" gap="spacing-2">
              <Text variant="subheader-1">Attribution</Text>
              <div className="ops-kv-grid">
                <Text variant="caption-2" color="secondary">Status</Text>
                <Label
                  size="xs"
                  theme={
                    event.attributionStatus === 'explicit'
                      ? 'success'
                      : event.attributionStatus === 'reliably_detected'
                      ? 'info'
                      : 'warning'
                  }
                >
                  {event.attributionStatus}
                </Label>

                <Text variant="caption-2" color="secondary">Harness</Text>
                <Flex alignItems="center" gap="spacing-2">
                  <Text variant="body-2">{harness?.displayName ?? event.harnessId}</Text>
                  <Button
                    size="xs"
                    view="outlined"
                    onClick={() => {
                      onClose();
                      onOpenHarness(event.harnessId);
                    }}
                  >
                    Inspect
                  </Button>
                </Flex>

                <Text variant="caption-2" color="secondary">Project / Cost Centre</Text>
                <Text variant="body-2">
                  {project?.displayName ?? event.projectId} ({project?.costCentre ?? 'UNASSIGNED'})
                </Text>

                <Text variant="caption-2" color="secondary">Pseudonymous Key Hash</Text>
                <Text variant="code-inline-1">{event.clientKeyHash}</Text>
              </div>
            </Flex>

            <Divider />

            <Flex direction="column" gap="spacing-2">
              <Flex alignItems="center" justifyContent="space-between">
                <Text variant="subheader-1">Canonical Token Breakdown (v2)</Text>
                <Label size="xs" theme={event.tokenQuality === 'complete' ? 'success' : 'warning'}>
                  quality: {event.tokenQuality}
                </Label>
              </Flex>
              <div className="ops-kv-grid">
                <Text variant="caption-2" color="secondary">Input (Uncached)</Text>
                <Text variant="body-2" className="ops-num">{formatNumber(event.inputUncachedTokens)}</Text>
                <Text variant="caption-2" color="secondary">Cache Read</Text>
                <Text variant="body-2" className="ops-num">{formatNumber(event.cacheReadTokens)}</Text>
                <Text variant="caption-2" color="secondary">Cache Write (5m / 1h)</Text>
                <Text variant="body-2" className="ops-num">
                  {formatNumber(event.cacheWrite5mTokens)} / {formatNumber(event.cacheWrite1hTokens)}
                </Text>
                <Text variant="caption-2" color="secondary">Output (Non-Reasoning)</Text>
                <Text variant="body-2" className="ops-num">{formatNumber(event.outputNonReasonTokens)}</Text>
                <Text variant="caption-2" color="secondary">Reasoning Tokens</Text>
                <Text variant="body-2" className="ops-num">{formatNumber(event.reasoningTokens)}</Text>
                <Text variant="caption-2" color="secondary">Total Canonical</Text>
                <Text variant="subheader-1" className="ops-num">{formatNumber(event.totalTokens)}</Text>
              </div>
            </Flex>

            <Divider />

            <Flex direction="column" gap="spacing-2">
              <Text variant="subheader-1">Pricing Snapshot</Text>
              <div className="ops-kv-grid">
                <Text variant="caption-2" color="secondary">Pricing Status</Text>
                <Label
                  size="xs"
                  theme={event.pricingStatus === 'priced' ? 'success' : 'warning'}
                >
                  {event.pricingStatus}
                </Label>
                <Text variant="caption-2" color="secondary">API-Equivalent Cost</Text>
                <Text variant="subheader-1" className="ops-num">
                  {formatUsdMicros(event.apiEquivMicros, { decimals: 4 })}
                </Text>
                <Text variant="caption-2" color="secondary">Schedule ID</Text>
                <Text variant="code-inline-1">{event.pricingScheduleId ?? 'none (unpriced)'}</Text>
              </div>
            </Flex>

            <Divider />

            <Flex direction="column" gap="spacing-2">
              <Text variant="subheader-1">Allowlisted Response Headers</Text>
              <div className="ops-kv-grid">
                {Object.entries(event.safeHeaders).map(([k, v]) => (
                  <React.Fragment key={k}>
                    <Text variant="code-inline-1" color="secondary">{k}</Text>
                    <Text variant="code-inline-1">{v}</Text>
                  </React.Fragment>
                ))}
              </div>
            </Flex>
          </Flex>
        </div>
      )}
    </Drawer>
  );
};
