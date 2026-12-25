import React, { useMemo, useState } from 'react';
import type { ColumnDef } from '@tanstack/react-table';
import {
  Alert,
  Button,
  Dialog,
  Flex,
  Icon,
  Label,
  Progress,
  Select,
  Switch,
  Text,
  TextInput,
} from '@gravity-ui/uikit';
import { ArrowRotateRight, Pencil, Plus, ShieldCheck } from '@gravity-ui/icons';
import {
  ANCHOR_NOW_MS,
  HARNESSES,
  PROJECTS,
  formatNumber,
  formatUsdMicros,
  usdToMicros,
  type ClientIdentity,
  type PricingSchedule,
  type Provider,
  type UpstreamAccount,
} from '@cliproxy-finops/synthetic-data';
import type { FinOpsStore } from '../state/useFinOpsStore';
import { FinTable } from '../components/FinPrimitives';

export const FinPricingConfigScreen: React.FC<{ store: FinOpsStore }> = ({ store }) => {
  const { pricingSchedules, upsertPricingSchedule, addKimiPreviewPricing, snapshot } = store;
  const [editing, setEditing] = useState<PricingSchedule | null>(null);
  const [inUsd, setInUsd] = useState('');
  const [outUsd, setOutUsd] = useState('');

  const hasKimi = pricingSchedules.some((s) => s.modelId === 'kimi-k2.5-preview');

  const cols = useMemo<ColumnDef<PricingSchedule, unknown>[]>(
    () => [
      {
        id: 'model',
        header: 'Model & Context / Service Tier',
        accessorFn: (s) => s.modelId,
        cell: ({ row }) => (
          <Flex direction="column" gap="spacing-half">
            <Text variant="code-inline-1">{row.original.modelId}</Text>
            <Text variant="caption-2" color="secondary">
              {row.original.providerId} · tier:{row.original.serviceTier}
              {row.original.contextTierMinTokens > 0 ? ` · >${formatNumber(row.original.contextTierMinTokens)} ctx` : ''}
            </Text>
          </Flex>
        ),
      },
      {
        id: 'in',
        header: 'Input / 1M',
        accessorFn: (s) => s.inputMicrosPer1M,
        cell: ({ row }) => <Text variant="body-2" className="fin-num">{formatUsdMicros(row.original.inputMicrosPer1M)}</Text>,
      },
      {
        id: 'out',
        header: 'Output / 1M',
        accessorFn: (s) => s.outputMicrosPer1M,
        cell: ({ row }) => <Text variant="body-2" className="fin-num">{formatUsdMicros(row.original.outputMicrosPer1M)}</Text>,
      },
      {
        id: 'cache',
        header: 'Cache Read / 5m / 1h',
        accessorFn: (s) => s.cacheReadMicrosPer1M,
        cell: ({ row }) => (
          <Text variant="caption-2" color="secondary" className="fin-num">
            {formatUsdMicros(row.original.cacheReadMicrosPer1M)} / {formatUsdMicros(row.original.cacheWrite5mMicrosPer1M)} /{' '}
            {formatUsdMicros(row.original.cacheWrite1hMicrosPer1M)}
          </Text>
        ),
      },
      {
        id: 'src',
        header: 'Source',
        accessorFn: (s) => s.pricingSource,
        cell: ({ row }) => (
          <Label size="xs" theme={row.original.pricingSource === 'custom_override' ? 'warning' : 'info'}>
            {row.original.pricingSource}
          </Label>
        ),
      },
      {
        id: 'act',
        header: 'Simulate',
        cell: ({ row }) => (
          <Button
            size="xs"
            view="outlined"
            onClick={() => {
              setEditing(row.original);
              setInUsd((row.original.inputMicrosPer1M / 1_000_000).toFixed(2));
              setOutUsd((row.original.outputMicrosPer1M / 1_000_000).toFixed(2));
            }}
          >
            <Icon data={Pencil} size={12} />
            Override
          </Button>
        ),
      },
    ],
    []
  );

  return (
    <Flex direction="column" gap="spacing-4">
      {!hasKimi && (
        <Alert
          theme="warning"
          title={`Unpriced Experimental Model: kimi-k2.5-preview (${snapshot.reconciliation.unpricedRequestCount} reqs)`}
          message="Unknown prices are strictly excluded (never zeroed). Add a live schedule below to recalculate API-Equivalent totals and Pricing Coverage."
          actions={
            <Button size="s" view="action" onClick={addKimiPreviewPricing}>
              Add kimi-k2.5-preview ($0.60 / $2.40)
            </Button>
          }
        />
      )}

      <div className="fin-surface">
        <div className="fin-surface-head">
          <Flex direction="column" gap="spacing-half">
            <Text variant="subheader-2">Versioned Direct-API Pricing Catalog ({pricingSchedules.length})</Text>
            <Text variant="caption-2" color="secondary">
              Includes historical Nov 1 GPT-5.4 price revision, &gt;200k long-context tier, 5m/1h cache writes, and Flex/Priority tiers
            </Text>
          </Flex>
        </div>
        <FinTable data={pricingSchedules} columns={cols} minWidth={860} />
      </div>

      <Dialog open={Boolean(editing)} onOpenChange={(o) => { if (!o) setEditing(null); }}>
        <Dialog.Header caption={`Live Pricing Override — ${editing?.modelId ?? ''}`} />
        <Dialog.Body>
          <Flex direction="column" gap="spacing-3">
            <TextInput label="Input USD / 1M" value={inUsd} onUpdate={setInUsd} type="number" />
            <TextInput label="Output USD / 1M" value={outUsd} onUpdate={setOutUsd} type="number" />
          </Flex>
        </Dialog.Body>
        <Dialog.Footer
          textButtonApply="Re-Price 90d Dataset"
          textButtonCancel="Cancel"
          onClickButtonCancel={() => setEditing(null)}
          onClickButtonApply={() => {
            if (editing) {
              const i = Number(inUsd);
              const o = Number(outUsd);
              if (!Number.isNaN(i) && !Number.isNaN(o) && i >= 0 && o >= 0) {
                upsertPricingSchedule({
                  ...editing,
                  inputMicrosPer1M: usdToMicros(i),
                  outputMicrosPer1M: usdToMicros(o),
                  pricingSource: 'custom_override',
                });
              }
            }
            setEditing(null);
          }}
        />
      </Dialog>
    </Flex>
  );
};

export const FinProvidersScreen: React.FC<{ store: FinOpsStore }> = ({ store }) => {
  const { providers, updateProviderRouting, accounts } = store;

  return (
    <div className="fin-grid-12">
      {providers.map((p) => {
        const accts = accounts.filter((a) => a.providerId === p.id);
        return (
          <div key={p.id} className="fin-col-6">
            <div className="fin-surface">
              <div className="fin-surface-head">
                <Flex direction="column" gap="spacing-half">
                  <Flex alignItems="center" gap="spacing-2">
                    <Text variant="subheader-1">{p.displayName}</Text>
                    <Label size="xs" theme={p.status === 'healthy' ? 'success' : 'warning'}>{p.status}</Label>
                  </Flex>
                  <Text variant="caption-2" color="secondary" className="fin-mono">{p.baseUrl}</Text>
                </Flex>
                <Label size="xs" theme="info">{p.tokenSemantics}</Label>
              </div>
              <div className="fin-surface-body">
                <Flex justifyContent="space-between" alignItems="center" gap="spacing-2" wrap="wrap">
                  <Text variant="body-2" color="secondary">
                    {accts.filter((a) => a.status === 'active').length}/{accts.length} active credentials
                  </Text>
                  <Select
                    size="s"
                    width={200}
                    value={[p.routingStrategy]}
                    onUpdate={(v) =>
                      updateProviderRouting(p.id, (v[0] as Provider['routingStrategy']) ?? 'round-robin')
                    }
                    options={[
                      { value: 'round-robin', content: 'round-robin' },
                      { value: 'weighted-round-robin', content: 'weighted-round-robin' },
                      { value: 'fill-first', content: 'fill-first' },
                    ]}
                  />
                </Flex>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
};

export const FinCredentialsScreen: React.FC<{ store: FinOpsStore }> = ({ store }) => {
  const { accounts, toggleAccountStatus, resetAccountCooldown, clientIdentities, addClientIdentity } = store;
  const [modalOpen, setModalOpen] = useState(false);
  const [label, setLabel] = useState('credvia-codex-ci (…4a20)');
  const [harnessId, setHarnessId] = useState('codex-cli');
  const [projectId, setProjectId] = useState('credvia');

  const acctCols = useMemo<ColumnDef<UpstreamAccount, unknown>[]>(
    () => [
      {
        id: 'label',
        header: 'Upstream Account',
        accessorFn: (a) => a.label,
        cell: ({ row }) => (
          <Flex direction="column" gap="spacing-half">
            <Text variant="subheader-1">{row.original.label}</Text>
            <Text variant="caption-2" color="secondary" className="fin-mono">{row.original.authId}</Text>
          </Flex>
        ),
      },
      {
        id: 'type',
        header: 'Provider / Auth',
        accessorFn: (a) => a.providerId,
        cell: ({ row }) => (
          <Flex gap="spacing-1">
            <Label size="xs" theme="normal">{row.original.providerId}</Label>
            <Label size="xs" theme="info">{row.original.authType}</Label>
          </Flex>
        ),
      },
      {
        id: 'status',
        header: 'Status',
        accessorFn: (a) => a.status,
        cell: ({ row }) => (
          <Label size="xs" theme={row.original.status === 'active' ? 'success' : row.original.status === 'cooldown' ? 'warning' : 'danger'}>
            {row.original.status}
          </Label>
        ),
      },
      {
        id: 'ctrl',
        header: 'Actions',
        cell: ({ row }) => (
          <Flex alignItems="center" gap="spacing-2">
            <Switch
              checked={row.original.status !== 'disabled'}
              onUpdate={() => toggleAccountStatus(row.original.id)}
            />
            {row.original.status === 'cooldown' && (
              <Button size="xs" view="outlined-warning" onClick={() => resetAccountCooldown(row.original.id)}>
                <Icon data={ArrowRotateRight} size={12} />
                Reset
              </Button>
            )}
          </Flex>
        ),
      },
    ],
    [toggleAccountStatus, resetAccountCooldown]
  );

  const clientCols = useMemo<ColumnDef<ClientIdentity, unknown>[]>(
    () => [
      {
        id: 'label',
        header: 'Client Key Label & HMAC Hash',
        accessorFn: (c) => c.keyLabel,
        cell: ({ row }) => (
          <Flex direction="column" gap="spacing-half">
            <Text variant="subheader-1">{row.original.keyLabel}</Text>
            <Text variant="caption-2" color="secondary" className="fin-mono">{row.original.clientKeyHash}</Text>
          </Flex>
        ),
      },
      {
        id: 'harness',
        header: 'Harness',
        accessorFn: (c) => c.harnessId,
        cell: ({ row }) => <Label size="xs" theme="info">{row.original.harnessId}</Label>,
      },
      {
        id: 'project',
        header: 'Project / Cost Centre',
        accessorFn: (c) => c.projectId,
        cell: ({ row }) => <Text variant="body-2">{row.original.projectId} ({row.original.costCentre})</Text>,
      },
    ],
    []
  );

  return (
    <Flex direction="column" gap="spacing-5">
      <Alert
        theme="success"
        view="outlined"
        icon={<Icon data={ShieldCheck} size={16} />}
        title="Credential Isolation Verified"
        message="Raw CLIProxyAPI client keys and upstream OAuth secrets are never written to the Analytics database."
      />

      <div className="fin-surface">
        <div className="fin-surface-head">
          <Text variant="subheader-2">Client API Key → Harness & Cost-Centre Bindings ({clientIdentities.length})</Text>
          <Button size="s" view="action" onClick={() => setModalOpen(true)}>
            <Icon data={Plus} size={14} />
            Bind Key Identity
          </Button>
        </div>
        <FinTable data={clientIdentities} columns={clientCols} minWidth={720} />
      </div>

      <div className="fin-surface">
        <div className="fin-surface-head">
          <Text variant="subheader-2">Upstream OAuth & API Credentials ({accounts.length})</Text>
        </div>
        <FinTable data={accounts} columns={acctCols} minWidth={720} />
      </div>

      <Dialog open={modalOpen} onOpenChange={(o) => { if (!o) setModalOpen(false); }}>
        <Dialog.Header caption="Bind Client Key Hash to Harness & Cost Centre" />
        <Dialog.Body>
          <Flex direction="column" gap="spacing-3">
            <TextInput label="Key Label" value={label} onUpdate={setLabel} />
            <Select
              label="Harness"
              value={[harnessId]}
              onUpdate={(v) => setHarnessId(v[0] ?? 'codex-cli')}
              options={HARNESSES.filter((h) => h.id !== 'unattributed').map((h) => ({
                value: h.id,
                content: h.displayName,
              }))}
            />
            <Select
              label="Project"
              value={[projectId]}
              onUpdate={(v) => setProjectId(v[0] ?? 'credvia')}
              options={PROJECTS.filter((p) => p.id !== 'unattributed').map((p) => ({
                value: p.id,
                content: `${p.displayName} (${p.costCentre})`,
              }))}
            />
          </Flex>
        </Dialog.Body>
        <Dialog.Footer
          textButtonApply="Save Pseudonymous Mapping"
          textButtonCancel="Cancel"
          onClickButtonCancel={() => setModalOpen(false)}
          onClickButtonApply={() => {
            const proj = PROJECTS.find((p) => p.id === projectId) ?? PROJECTS[0];
            addClientIdentity({
              id: `cid-fin-${Date.now()}`,
              identityGroupId: `grp-${Date.now()}`,
              clientKeyHash: `sha256:${Math.abs(Date.now()).toString(16).slice(-16)}`,
              keyLabel: label || 'new-key',
              harnessId,
              projectId: proj.id,
              agentId: 'agent-credvia-codex',
              team: proj.team,
              environment: proj.environment,
              costCentre: proj.costCentre,
              status: 'active',
              createdAtMs: ANCHOR_NOW_MS,
              lastUsedAtMs: ANCHOR_NOW_MS,
            });
            setModalOpen(false);
          }}
        />
      </Dialog>
    </Flex>
  );
};

export const FinPluginsScreen: React.FC<{ store: FinOpsStore }> = ({ store }) => {
  const { plugins, togglePluginEnabled, installStorePlugin } = store;
  const obs = plugins.find((p) => p.id === 'finops-usage-observer');

  return (
    <Flex direction="column" gap="spacing-5">
      {obs?.health && (
        <div className="fin-surface">
          <div className="fin-surface-head">
            <Flex alignItems="center" gap="spacing-2">
              <Text variant="subheader-2">FinOps Usage Observer Plugin (C ABI v{obs.abiVersion} / Schema v{obs.schemaVersion})</Text>
              <Label size="xs" theme={obs.enabled ? 'success' : 'warning'}>
                {obs.enabled ? 'Collecting' : 'Disabled'}
              </Label>
            </Flex>
          </div>
          <div className="fin-surface-body">
            <Flex direction="column" gap="spacing-2">
              <Flex justifyContent="space-between">
                <Text variant="body-2">Ring Buffer ({obs.health.bufferDepth} / {formatNumber(obs.health.bufferCapacity)})</Text>
                <Text variant="body-2" className="fin-num">
                  {obs.health.avgCallbackUs}µs callback · {obs.health.eventsDropped} dropped
                </Text>
              </Flex>
              <Progress value={(obs.health.bufferDepth / obs.health.bufferCapacity) * 100} size="xs" theme="success" />
            </Flex>
          </div>
        </div>
      )}

      <div className="fin-surface">
        <div className="fin-surface-head">
          <Text variant="subheader-2">Installed & Store Plugins ({plugins.length})</Text>
        </div>
        <div className="fin-surface-body">
          <Flex direction="column" gap="spacing-4">
            {plugins.map((pl) => (
              <Flex
                key={pl.id}
                justifyContent="space-between"
                alignItems="center"
                gap="spacing-3"
                wrap="wrap"
                style={{
                  paddingBottom: 'var(--g-spacing-3)',
                  borderBottom: '1px solid var(--g-color-line-generic)',
                }}
              >
                <Flex direction="column" gap="spacing-1" style={{ flex: 1, minWidth: 240 }}>
                  <Flex alignItems="center" gap="spacing-2" wrap="wrap">
                    <Text variant="subheader-1">{pl.name}</Text>
                    <Label size="xs" theme="normal">v{pl.version}</Label>
                    <Label size="xs" theme="info">{pl.installed ? 'Installed' : 'Plugin Store'}</Label>
                  </Flex>
                  <Text variant="body-2" color="secondary">{pl.description}</Text>
                </Flex>
                {pl.installed ? (
                  <Switch checked={pl.enabled} onUpdate={() => togglePluginEnabled(pl.id)} />
                ) : (
                  <Button size="s" view="action" onClick={() => installStorePlugin(pl.id)}>
                    Install Plugin
                  </Button>
                )}
              </Flex>
            ))}
          </Flex>
        </div>
      </div>
    </Flex>
  );
};

export const FinSettingsScreen: React.FC<{ store: FinOpsStore }> = ({ store }) => {
  const { settings, setSettings, theme, setTheme, collectionHealth } = store;

  return (
    <div className="fin-grid-12">
      <div className="fin-col-6">
        <div className="fin-surface">
          <div className="fin-surface-head">
            <Text variant="subheader-2">FinOps Budget & Workspace Preferences</Text>
          </div>
          <div className="fin-surface-body">
            <Flex direction="column" gap="spacing-4">
              <TextInput
                label="Monthly Spend Cap (USD)"
                type="number"
                value={String(settings.monthlyBudgetCapUsd)}
                onUpdate={(v) => {
                  const n = Number(v);
                  if (!Number.isNaN(n) && n > 0) {
                    setSettings((s) => ({ ...s, monthlyBudgetCapUsd: n }));
                  }
                }}
              />
              <Select
                label="Appearance Theme"
                value={[theme]}
                onUpdate={(v) => setTheme((v[0] as 'light' | 'dark') ?? 'light')}
                options={[
                  { value: 'light', content: 'Light (FinOps Editorial Default)' },
                  { value: 'dark', content: 'Dark' },
                ]}
              />
              <Select
                label="Display Timezone"
                value={[settings.timezone]}
                onUpdate={(v) =>
                  setSettings((s) => ({ ...s, timezone: (v[0] as typeof settings.timezone) ?? 'UTC' }))
                }
                options={[
                  { value: 'UTC', content: 'UTC' },
                  { value: 'America/New_York', content: 'America/New_York' },
                  { value: 'Europe/London', content: 'Europe/London' },
                  { value: 'Asia/Tokyo', content: 'Asia/Tokyo' },
                ]}
              />
              <Text variant="caption-2" color="secondary">
                SQLite WAL DB: {collectionHealth.analyticsDbSizeMb} MiB · Retention: {settings.retentionDaysRaw}d raw / {settings.retentionDaysRollup}d rollups
              </Text>
            </Flex>
          </div>
        </div>
      </div>

      <div className="fin-col-6">
        <div className="fin-surface">
          <div className="fin-surface-head">
            <Text variant="subheader-2">CLIProxyAPI v8 Compatibility & Panel Rollback</Text>
          </div>
          <div className="fin-surface-body">
            <Flex direction="column" gap="spacing-4">
              <TextInput
                label="panel-github-repository"
                value={settings.panelRepo}
                onUpdate={(v) => setSettings((s) => ({ ...s, panelRepo: v }))}
              />
              <Select
                label="Telemetry Collection Mechanism"
                value={[settings.collectionMode]}
                onUpdate={(v) =>
                  setSettings((s) => ({ ...s, collectionMode: (v[0] as typeof settings.collectionMode) ?? 'native_plugin' }))
                }
                options={[
                  { value: 'native_plugin', content: 'Native Usage Observer Plugin (Preferred)' },
                  { value: 'queue_http', content: 'HTTP Usage Queue (Best-Effort Fallback)' },
                  { value: 'queue_resp', content: 'Redis RESP Queue (Single-Consumer Fallback)' },
                ]}
              />
              <Switch
                checked={settings.autoUpdatePanel}
                onUpdate={(c) => setSettings((s) => ({ ...s, autoUpdatePanel: c }))}
                content="Enable SHA-256 verified management.html auto-updater"
              />
              <Button
                size="s"
                view="outlined-warning"
                onClick={() =>
                  setSettings((s) => ({
                    ...s,
                    panelRepo: 'https://github.com/router-for-me/Cli-Proxy-API-Management-Center',
                  }))
                }
              >
                Rollback to Official Upstream Management Center
              </Button>
            </Flex>
          </div>
        </div>
      </div>
    </div>
  );
};
