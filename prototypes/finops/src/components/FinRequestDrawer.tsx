import React from 'react';
import { Alert, Button, Divider, Drawer, Flex, Icon, Label, Text } from '@gravity-ui/uikit';
import { ShieldCheck, Xmark } from '@gravity-ui/icons';
import {
  HARNESSES,
  PROJECTS,
  SUBSCRIPTIONS,
  formatMs,
  formatNumber,
  formatTimestampShort,
  formatUsdMicros,
  type UsageEvent,
} from '@cliproxy-finops/synthetic-data';

interface FinRequestDrawerProps {
  event: UsageEvent | null;
  onClose: () => void;
  onOpenSubscription: (subId: string) => void;
  onOpenHarness: (harnessId: string) => void;
}

export const FinRequestDrawer: React.FC<FinRequestDrawerProps> = ({
  event,
  onClose,
  onOpenSubscription,
  onOpenHarness,
}) => {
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
      size={500}
    >
      {event && (
        <div className="fin-drawer-body">
          <Flex direction="column" gap="spacing-4">
            <Flex justifyContent="space-between" alignItems="center" gap="spacing-2">
              <Flex direction="column" gap="spacing-1">
                <Flex alignItems="center" gap="spacing-2" wrap="wrap">
                  <Text variant="subheader-2" className="fin-mono">{event.requestId}</Text>
                  <Label size="xs" theme={event.failed ? 'danger' : 'success'}>
                    HTTP {event.httpStatus}
                  </Label>
                </Flex>
                <Text variant="caption-2" color="secondary" className="fin-mono">
                  {formatTimestampShort(event.requestedAtMs)} UTC · trace:{event.traceId}
                </Text>
              </Flex>
              <Button view="flat" size="s" onClick={onClose} aria-label="Close cost drawer">
                <Icon data={Xmark} size={16} />
              </Button>
            </Flex>

            <Alert
              theme="info"
              view="outlined"
              icon={<Icon data={ShieldCheck} size={16} />}
              title="Credential & Prompt Isolation"
              message="Only pseudonymous key hashes and canonical token counts are stored — zero prompts or raw keys."
            />

            <Flex direction="column" gap="spacing-2">
              <Text variant="subheader-1">Financial Valuation</Text>
              <div className="fin-kv-grid">
                <Text variant="caption-2" color="secondary">API-Equivalent Value</Text>
                <Text variant="subheader-2" className="fin-num">
                  {formatUsdMicros(event.apiEquivMicros, { decimals: 4 })}
                </Text>
                <Text variant="caption-2" color="secondary">Pricing Status</Text>
                <Label size="xs" theme={event.pricingStatus === 'priced' ? 'success' : 'warning'}>
                  {event.pricingStatus}
                </Label>
                <Text variant="caption-2" color="secondary">Pricing Schedule</Text>
                <Text variant="code-inline-1">{event.pricingScheduleId ?? 'none (unpriced)'}</Text>
                <Text variant="caption-2" color="secondary">Billing Mode</Text>
                <Text variant="body-2">
                  {sub?.billingMode === 'payg_metered'
                    ? `PAYG Metered (${formatUsdMicros(event.meteredActualMicros, { decimals: 4 })})`
                    : 'Covered by Fixed Subscription Pool'}
                </Text>
              </div>
            </Flex>

            <Divider />

            <Flex direction="column" gap="spacing-2">
              <Text variant="subheader-1">Attribution & Cost Centre</Text>
              <div className="fin-kv-grid">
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
                    Open ROI
                  </Button>
                </Flex>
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
                    Chargeback
                  </Button>
                </Flex>
                <Text variant="caption-2" color="secondary">Project</Text>
                <Text variant="body-2">
                  {project?.displayName ?? event.projectId} ({project?.costCentre ?? 'UNASSIGNED'})
                </Text>
                <Text variant="caption-2" color="secondary">Key Hash</Text>
                <Text variant="code-inline-1">{event.clientKeyHash}</Text>
              </div>
            </Flex>

            <Divider />

            <Flex direction="column" gap="spacing-2">
              <Text variant="subheader-1">Canonical Tokens & Performance</Text>
              <div className="fin-kv-grid">
                <Text variant="caption-2" color="secondary">Model (Alias → Exec)</Text>
                <Text variant="code-inline-1">
                  {event.requestedAlias} → {event.executedModel}
                </Text>
                <Text variant="caption-2" color="secondary">Uncached Input</Text>
                <Text variant="body-2" className="fin-num">{formatNumber(event.inputUncachedTokens)}</Text>
                <Text variant="caption-2" color="secondary">Cache Read</Text>
                <Text variant="body-2" className="fin-num">{formatNumber(event.cacheReadTokens)}</Text>
                <Text variant="caption-2" color="secondary">Cache Write (5m / 1h)</Text>
                <Text variant="body-2" className="fin-num">
                  {formatNumber(event.cacheWrite5mTokens)} / {formatNumber(event.cacheWrite1hTokens)}
                </Text>
                <Text variant="caption-2" color="secondary">Output / Reasoning</Text>
                <Text variant="body-2" className="fin-num">
                  {formatNumber(event.outputNonReasonTokens)} / {formatNumber(event.reasoningTokens)}
                </Text>
                <Text variant="caption-2" color="secondary">Latency / TTFT</Text>
                <Text variant="body-2" className="fin-num">
                  {formatMs(event.latencyMs)} / {formatMs(event.ttftMs)}
                </Text>
              </div>
            </Flex>
          </Flex>
        </div>
      )}
    </Drawer>
  );
};
