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
  Tab,
  TabList,
  TabPanel,
  TabProvider,
  Text,
  TextInput,
} from '@gravity-ui/uikit';
import {
  ArrowRotateRight,
  Pencil,
  Plus,
  ShieldCheck,
} from '@gravity-ui/icons';
import {
  ANCHOR_NOW_MS,
  HARNESSES,
  PROJECTS,
  formatNumber,
  formatRelativeTime,
  formatUsdMicros,
  usdToMicros,
  type ClientIdentity,
  type PluginInfo,
  type PricingSchedule,
  type Provider,
  type UpstreamAccount,
} from '@cliproxy-finops/synthetic-data';
import type { OpsStore } from '../state/useOpsStore';
import { OpsTable } from '../components/OpsTable';

export const ProviderManagementScreen: React.FC<{ store: OpsStore }> = ({ store }) => {
  const { providers, updateProviderRouting, accounts } = store;

  return (
    <Flex direction="column" gap="spacing-4">
      <Alert
        theme="info"
        view="outlined"
        title="CLIProxyAPI v8.1.38 Provider Control Plane (Simulated Prototype State)"
        message="Maps directly to /v8/management/config/upstream and /v8/management/routing. Changes here are local to the prototype session."
      />
      <div className="ops-grid-2">
        {providers.map((p) => {
          const pAccts = accounts.filter((a) => a.providerId === p.id);
          const active = pAccts.filter((a) => a.status === 'active').length;
          return (
            <div key={p.id} className="ops-panel">
              <div className="ops-panel-header">
                <Flex direction="column" gap="spacing-half">
                  <Flex alignItems="center" gap="spacing-2">
                    <Text variant="subheader-1">{p.displayName}</Text>
                    <Label size="xs" theme={p.status === 'healthy' ? 'success' : 'warning'}>
                      {p.status}
                    </Label>
                  </Flex>
                  <Text variant="caption-2" color="secondary" className="ops-mono">{p.baseUrl}</Text>
                </Flex>
                <Label size="xs" theme="info">{p.tokenSemantics}</Label>
              </div>
              <div className="ops-panel-body">
                <Flex direction="column" gap="spacing-3">
                  <Flex justifyContent="space-between" alignItems="center" gap="spacing-2">
                    <Text variant="body-2" color="secondary">Routing Strategy</Text>
                    <Select
                      size="s"
                      width={200}
                      value={[p.routingStrategy]}
                      onUpdate={(vals) =>
                        updateProviderRouting(p.id, (vals[0] as Provider['routingStrategy']) ?? 'round-robin')
                      }
                      options={[
                        { value: 'round-robin', content: 'round-robin' },
                        { value: 'weighted-round-robin', content: 'weighted-round-robin' },
                        { value: 'fill-first', content: 'fill-first' },
                      ]}
                    />
                  </Flex>
                  <Flex justifyContent="space-between" alignItems="center">
                    <Text variant="body-2" color="secondary">Active Upstream Credentials</Text>
                    <Text variant="body-2" className="ops-num">{active} / {pAccts.length}</Text>
                  </Flex>
                </Flex>
              </div>
            </div>
          );
        })}
      </div>
    </Flex>
  );
};

export const CredentialManagementScreen: React.FC<{ store: OpsStore }> = ({ store }) => {
  const {
    accounts,
    toggleAccountStatus,
    resetAccountCooldown,
    clientIdentities,
    addClientIdentity,
  } = store;

  const [tab, setTab] = useState<'upstream' | 'client'>('upstream');
  const [mapModalOpen, setMapModalOpen] = useState(false);
  const [newLabel, setNewLabel] = useState('credvia-eval-runner (…9f11)');
  const [newHarness, setNewHarness] = useState('claude-code');
  const [newProject, setNewProject] = useState('credvia');

  const acctCols = useMemo<ColumnDef<UpstreamAccount, unknown>[]>(
    () => [
      {
        id: 'label',
        header: 'Credential',
        accessorFn: (a) => a.label,
        cell: ({ row }) => (
          <Flex direction="column" gap="spacing-half">
            <Text variant="body-2">{row.original.label}</Text>
            <Text variant="caption-2" color="secondary" className="ops-mono">
              {row.original.authId} · {row.original.accountHash}
            </Text>
          </Flex>
        ),
      },
      {
        id: 'provider',
        header: 'Provider / Type',
        accessorFn: (a) => a.providerId,
        cell: ({ row }) => (
          <Flex alignItems="center" gap="spacing-2">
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
          <Label
            size="xs"
            theme={
              row.original.status === 'active'
                ? 'success'
                : row.original.status === 'cooldown'
                ? 'warning'
                : 'danger'
            }
          >
            {row.original.status}
          </Label>
        ),
      },
      {
        id: 'weights',
        header: 'Priority / Weight',
        accessorFn: (a) => a.priority,
        cell: ({ row }) => (
          <Text variant="body-2" className="ops-num">
            P{row.original.priority} / W{row.original.weight}
          </Text>
        ),
      },
      {
        id: 'verified',
        header: 'Last Verified',
        accessorFn: (a) => a.lastVerifiedAtMs,
        cell: ({ row }) => (
          <Text variant="caption-2" color="secondary">
            {formatRelativeTime(row.original.lastVerifiedAtMs, ANCHOR_NOW_MS)}
          </Text>
        ),
      },
      {
        id: 'actions',
        header: 'Controls',
        cell: ({ row }) => (
          <Flex alignItems="center" gap="spacing-2">
            <Switch
              size="m"
              checked={row.original.status !== 'disabled'}
              onUpdate={() => toggleAccountStatus(row.original.id)}
            />
            {row.original.status === 'cooldown' && (
              <Button
                size="xs"
                view="outlined-warning"
                onClick={() => resetAccountCooldown(row.original.id)}
              >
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
        header: 'Client Key Identity (No Raw Keys Stored)',
        accessorFn: (c) => c.keyLabel,
        cell: ({ row }) => (
          <Flex direction="column" gap="spacing-half">
            <Text variant="body-2">{row.original.keyLabel}</Text>
            <Text variant="caption-2" color="secondary" className="ops-mono">{row.original.clientKeyHash}</Text>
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
        cell: ({ row }) => (
          <Text variant="body-2">
            {row.original.projectId} ({row.original.costCentre})
          </Text>
        ),
      },
      {
        id: 'env',
        header: 'Environment',
        accessorFn: (c) => c.environment,
        cell: ({ row }) => <Label size="xs" theme="normal">{row.original.environment}</Label>,
      },
      {
        id: 'status',
        header: 'State',
        accessorFn: (c) => c.status,
        cell: ({ row }) => <Label size="xs" theme="success">{row.original.status}</Label>,
      },
    ],
    []
  );

  return (
    <Flex direction="column" gap="spacing-4">
      <Alert
        theme="success"
        view="outlined"
        icon={<Icon data={ShieldCheck} size={16} />}
        title="Zero-Secret Analytics Guarantee"
        message="Upstream OAuth files live exclusively in CLIProxyAPI (/v8/management/credentials). Analytics stores only HMAC-SHA256 pseudonymous client key hashes."
      />

      <div className="ops-panel">
        <div className="ops-panel-header">
          <TabProvider value={tab} onUpdate={(v) => setTab(v as typeof tab)}>
            <TabList size="m">
              <Tab value="upstream">Upstream OAuth & API Credentials ({accounts.length})</Tab>
              <Tab value="client">Client API Key Attribution ({clientIdentities.length})</Tab>
            </TabList>
            <TabPanel value="upstream" />
            <TabPanel value="client" />
          </TabProvider>

          {tab === 'client' && (
            <Button size="s" view="action" onClick={() => setMapModalOpen(true)}>
              <Icon data={Plus} size={14} />
              Bind Client Key
            </Button>
          )}
        </div>

        {tab === 'upstream' ? (
          <OpsTable data={accounts} columns={acctCols} minWidth={880} />
        ) : (
          <OpsTable data={clientIdentities} columns={clientCols} minWidth={800} />
        )}
      </div>

      <Dialog open={mapModalOpen} onOpenChange={(open) => { if (!open) setMapModalOpen(false); }}>
        <Dialog.Header caption="Bind Pseudonymous Client Key to Harness" />
        <Dialog.Body>
          <Flex direction="column" gap="spacing-3">
            <TextInput label="Operator Label" value={newLabel} onUpdate={setNewLabel} />
            <Select
              label="Harness"
              value={[newHarness]}
              onUpdate={(v) => setNewHarness(v[0] ?? 'claude-code')}
              options={HARNESSES.filter((h) => h.id !== 'unattributed').map((h) => ({
                value: h.id,
                content: h.displayName,
              }))}
            />
            <Select
              label="Project"
              value={[newProject]}
              onUpdate={(v) => setNewProject(v[0] ?? 'credvia')}
              options={PROJECTS.filter((p) => p.id !== 'unattributed').map((p) => ({
                value: p.id,
                content: `${p.displayName} (${p.costCentre})`,
              }))}
            />
          </Flex>
        </Dialog.Body>
        <Dialog.Footer
          textButtonApply="Create Pseudonymous Binding"
          textButtonCancel="Cancel"
          onClickButtonCancel={() => setMapModalOpen(false)}
          onClickButtonApply={() => {
            const proj = PROJECTS.find((p) => p.id === newProject) ?? PROJECTS[0];
            addClientIdentity({
              id: `cid-custom-${Date.now()}`,
              identityGroupId: `grp-${Date.now()}`,
              clientKeyHash: `sha256:${Math.abs(Date.now()).toString(16).slice(-16)}`,
              keyLabel: newLabel || 'new-client-key',
              harnessId: newHarness,
              projectId: proj.id,
              agentId: 'agent-interactive-credvia',
              team: proj.team,
              environment: proj.environment,
              costCentre: proj.costCentre,
              status: 'active',
              createdAtMs: ANCHOR_NOW_MS,
              lastUsedAtMs: ANCHOR_NOW_MS,
            });
            setMapModalOpen(false);
          }}
        />
      </Dialog>
    </Flex>
  );
};

export const PluginManagementScreen: React.FC<{ store: OpsStore }> = ({ store }) => {
  const { plugins, togglePluginEnabled, installStorePlugin, updatePluginConfig } = store;
  const [editing, setEditing] = useState<PluginInfo | null>(null);
  const [endpointVal, setEndpointVal] = useState('');

  const installed = plugins.filter((p) => p.installed);
  const storeCatalog = plugins.filter((p) => !p.installed);
  const obsPlugin = plugins.find((p) => p.id === 'finops-usage-observer');

  return (
    <Flex direction="column" gap="spacing-4">
      {obsPlugin?.health && (
        <div className="ops-panel">
          <div className="ops-panel-header">
            <Flex alignItems="center" gap="spacing-2">
              <Text variant="subheader-1">Native Usage Observer Telemetry Health</Text>
              <Label size="xs" theme={obsPlugin.enabled ? 'success' : 'warning'}>
                {obsPlugin.enabled ? 'usage.handle ACTIVE' : 'DISABLED'}
              </Label>
            </Flex>
            <Text variant="caption-2" color="secondary" className="ops-mono">
              C ABI v{obsPlugin.abiVersion} · Schema v{obsPlugin.schemaVersion} · /v8/management/plugin-routes/finops-usage-observer/health
            </Text>
          </div>
          <div className="ops-panel-body">
            <div className="ops-grid-3">
              <Flex direction="column" gap="spacing-1">
                <Text variant="caption-2" color="secondary">CALLBACK OVERHEAD</Text>
                <Text variant="header-2" className="ops-num">{obsPlugin.health.avgCallbackUs} µs</Text>
                <Text variant="caption-2" color="positive">Non-blocking ring-buffer push</Text>
              </Flex>
              <Flex direction="column" gap="spacing-1">
                <Text variant="caption-2" color="secondary">RING BUFFER / DISK SPOOL</Text>
                <Text variant="header-2" className="ops-num">
                  {obsPlugin.health.bufferDepth} / {formatNumber(obsPlugin.health.bufferCapacity)}
                </Text>
                <Progress value={(obsPlugin.health.bufferDepth / obsPlugin.health.bufferCapacity) * 100} size="xs" theme="success" />
              </Flex>
              <Flex direction="column" gap="spacing-1">
                <Text variant="caption-2" color="secondary">ACCEPTED / DROPPED</Text>
                <Text variant="header-2" className="ops-num">
                  {formatNumber(obsPlugin.health.eventsAccepted)} / {obsPlugin.health.eventsDropped}
                </Text>
                <Text variant="caption-2" color="secondary">Panic boundary: fusePlugin active</Text>
              </Flex>
            </div>
          </div>
        </div>
      )}

      <div className="ops-panel">
        <div className="ops-panel-header">
          <Text variant="subheader-1">Installed Dynamic Library Plugins ({installed.length})</Text>
        </div>
        <div className="ops-panel-body">
          <Flex direction="column" gap="spacing-3">
            {installed.map((pl) => (
              <Flex
                key={pl.id}
                alignItems="center"
                justifyContent="space-between"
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
                    <Label size="xs" theme="info">ABI v{pl.abiVersion} / Schema v{pl.schemaVersion}</Label>
                    {pl.capabilities.map((c) => (
                      <Label key={c} size="xs" theme="utility">{c}</Label>
                    ))}
                  </Flex>
                  <Text variant="body-2" color="secondary">{pl.description}</Text>
                </Flex>
                <Flex alignItems="center" gap="spacing-2">
                  <Button
                    size="s"
                    view="outlined"
                    onClick={() => {
                      setEditing(pl);
                      setEndpointVal(String(pl.config.analytics_endpoint ?? ''));
                    }}
                  >
                    ConfigFields
                  </Button>
                  <Switch
                    size="m"
                    checked={pl.enabled}
                    onUpdate={() => togglePluginEnabled(pl.id)}
                  />
                </Flex>
              </Flex>
            ))}
          </Flex>
        </div>
      </div>

      {storeCatalog.length > 0 && (
        <div className="ops-panel">
          <div className="ops-panel-header">
            <Text variant="subheader-1">Plugin Store Catalog (/v8/management/plugins/store)</Text>
          </div>
          <div className="ops-panel-body">
            {storeCatalog.map((pl) => (
              <Flex key={pl.id} alignItems="center" justifyContent="space-between" gap="spacing-3" wrap="wrap">
                <Flex direction="column" gap="spacing-half">
                  <Text variant="subheader-1">{pl.name} v{pl.version}</Text>
                  <Text variant="body-2" color="secondary">{pl.description}</Text>
                </Flex>
                <Button size="s" view="action" onClick={() => installStorePlugin(pl.id)}>
                  Install from Store
                </Button>
              </Flex>
            ))}
          </div>
        </div>
      )}

      <Dialog open={Boolean(editing)} onOpenChange={(open) => { if (!open) setEditing(null); }}>
        <Dialog.Header caption={`Plugin ConfigFields — ${editing?.name ?? ''}`} />
        <Dialog.Body>
          {editing && (
            <Flex direction="column" gap="spacing-3">
              {editing.config.analytics_endpoint !== undefined ? (
                <TextInput
                  label="analytics_endpoint"
                  value={endpointVal}
                  onUpdate={setEndpointVal}
                />
              ) : (
                <Text variant="body-2" color="secondary">
                  Current config: {JSON.stringify(editing.config)}
                </Text>
              )}
            </Flex>
          )}
        </Dialog.Body>
        <Dialog.Footer
          textButtonApply="Save Config"
          textButtonCancel="Cancel"
          onClickButtonCancel={() => setEditing(null)}
          onClickButtonApply={() => {
            if (editing && editing.config.analytics_endpoint !== undefined) {
              updatePluginConfig(editing.id, {
                ...editing.config,
                analytics_endpoint: endpointVal,
              });
            }
            setEditing(null);
          }}
        />
      </Dialog>
    </Flex>
  );
};

export const PricingConfigScreen: React.FC<{ store: OpsStore }> = ({ store }) => {
  const { pricingSchedules, upsertPricingSchedule, addKimiPreviewPricing, snapshot } = store;
  const [editing, setEditing] = useState<PricingSchedule | null>(null);
  const [inRate, setInRate] = useState('');
  const [outRate, setOutRate] = useState('');

  const hasKimi = pricingSchedules.some((s) => s.modelId === 'kimi-k2.5-preview');

  const cols = useMemo<ColumnDef<PricingSchedule, unknown>[]>(
    () => [
      {
        id: 'model',
        header: 'Model / Tier',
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
        id: 'input',
        header: 'Input / 1M',
        accessorFn: (s) => s.inputMicrosPer1M,
        cell: ({ row }) => <Text variant="body-2" className="ops-num">{formatUsdMicros(row.original.inputMicrosPer1M)}</Text>,
      },
      {
        id: 'output',
        header: 'Output / 1M',
        accessorFn: (s) => s.outputMicrosPer1M,
        cell: ({ row }) => <Text variant="body-2" className="ops-num">{formatUsdMicros(row.original.outputMicrosPer1M)}</Text>,
      },
      {
        id: 'cacheRead',
        header: 'Cache Read / 1M',
        accessorFn: (s) => s.cacheReadMicrosPer1M,
        cell: ({ row }) => <Text variant="body-2" className="ops-num">{formatUsdMicros(row.original.cacheReadMicrosPer1M)}</Text>,
      },
      {
        id: 'cacheWrite',
        header: 'Write 5m / 1h',
        accessorFn: (s) => s.cacheWrite5mMicrosPer1M,
        cell: ({ row }) => (
          <Text variant="body-2" className="ops-num">
            {formatUsdMicros(row.original.cacheWrite5mMicrosPer1M)} / {formatUsdMicros(row.original.cacheWrite1hMicrosPer1M)}
          </Text>
        ),
      },
      {
        id: 'source',
        header: 'Source',
        accessorFn: (s) => s.pricingSource,
        cell: ({ row }) => (
          <Label size="xs" theme={row.original.pricingSource === 'custom_override' ? 'warning' : 'info'}>
            {row.original.pricingSource}
          </Label>
        ),
      },
      {
        id: 'edit',
        header: 'Override',
        cell: ({ row }) => (
          <Button
            size="xs"
            view="outlined"
            onClick={() => {
              setEditing(row.original);
              setInRate((row.original.inputMicrosPer1M / 1_000_000).toFixed(2));
              setOutRate((row.original.outputMicrosPer1M / 1_000_000).toFixed(2));
            }}
          >
            <Icon data={Pencil} size={12} />
            Edit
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
          title={`Unpriced Model Detected: kimi-k2.5-preview (${snapshot.reconciliation.unpricedRequestCount} requests in window)`}
          message="Unknown prices are never coerced to $0.00. Add a schedule to watch Pricing Coverage and API-Equivalent totals recalculate live."
          actions={
            <Button size="s" view="action" onClick={addKimiPreviewPricing}>
              Add kimi-k2.5-preview ($0.60 / $2.40 per 1M)
            </Button>
          }
        />
      )}

      <div className="ops-panel">
        <div className="ops-panel-header">
          <Flex direction="column" gap="spacing-half">
            <Text variant="subheader-1">Versioned Pricing Catalog ({pricingSchedules.length} Schedules)</Text>
            <Text variant="caption-2" color="secondary">
              Decimal-safe integer micro-USD rates. Edits immediately re-price all 92 days of synthetic events.
            </Text>
          </Flex>
        </div>
        <OpsTable data={pricingSchedules} columns={cols} minWidth={880} />
      </div>

      <Dialog open={Boolean(editing)} onOpenChange={(open) => { if (!open) setEditing(null); }}>
        <Dialog.Header caption={`Override Pricing — ${editing?.modelId ?? ''}`} />
        <Dialog.Body>
          <Flex direction="column" gap="spacing-3">
            <TextInput label="Input USD per 1M tokens" value={inRate} onUpdate={setInRate} type="number" />
            <TextInput label="Output USD per 1M tokens" value={outRate} onUpdate={setOutRate} type="number" />
          </Flex>
        </Dialog.Body>
        <Dialog.Footer
          textButtonApply="Apply Live Override"
          textButtonCancel="Cancel"
          onClickButtonCancel={() => setEditing(null)}
          onClickButtonApply={() => {
            if (editing) {
              const iVal = Number(inRate);
              const oVal = Number(outRate);
              if (!Number.isNaN(iVal) && !Number.isNaN(oVal) && iVal >= 0 && oVal >= 0) {
                upsertPricingSchedule({
                  ...editing,
                  inputMicrosPer1M: usdToMicros(iVal),
                  outputMicrosPer1M: usdToMicros(oVal),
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

export const GeneralSettingsScreen: React.FC<{ store: OpsStore }> = ({ store }) => {
  const { settings, setSettings, theme, setTheme, collectionHealth } = store;

  return (
    <Flex direction="column" gap="spacing-4">
      <div className="ops-grid-2">
        <div className="ops-panel">
          <div className="ops-panel-header">
            <Text variant="subheader-1">CLIProxyAPI Integration & Rollback</Text>
          </div>
          <div className="ops-panel-body">
            <Flex direction="column" gap="spacing-4">
              <TextInput
                label="panel-github-repository"
                value={settings.panelRepo}
                onUpdate={(v) => setSettings((s) => ({ ...s, panelRepo: v }))}
              />
              <Select
                label="Management API Adapter"
                value={[settings.managementApiMode]}
                onUpdate={(v) =>
                  setSettings((s) => ({
                    ...s,
                    managementApiMode: (v[0] as 'v8_auto' | 'v0_legacy') ?? 'v8_auto',
                  }))
                }
                options={[
                  { value: 'v8_auto', content: '/v8/management (Primary, auto-fallback v0)' },
                  { value: 'v0_legacy', content: '/v0/management (Deprecated — retires Jan 1, 2027)' },
                ]}
              />
              <Select
                label="Telemetry Collection Mode"
                value={[settings.collectionMode]}
                onUpdate={(v) =>
                  setSettings((s) => ({
                    ...s,
                    collectionMode: (v[0] as typeof settings.collectionMode) ?? 'native_plugin',
                  }))
                }
                options={[
                  { value: 'native_plugin', content: 'Native Usage Observer Plugin (Preferred, WAL spool)' },
                  { value: 'queue_http', content: 'HTTP Usage Queue Fallback (Best-Effort / Non-Lossless)' },
                  { value: 'queue_resp', content: 'Redis RESP Fallback (Single-Consumer Lease)' },
                ]}
              />
              <Switch
                checked={settings.autoUpdatePanel}
                onUpdate={(c) => setSettings((s) => ({ ...s, autoUpdatePanel: c }))}
                content="Allow 3-hour management.html auto-updater (with SHA-256 verification)"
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
                Restore Official Upstream Panel URL (Rollback)
              </Button>
            </Flex>
          </div>
        </div>

        <div className="ops-panel">
          <div className="ops-panel-header">
            <Text variant="subheader-1">Analytics Storage, Retention & Preferences</Text>
          </div>
          <div className="ops-panel-body">
            <Flex direction="column" gap="spacing-4">
              <Flex justifyContent="space-between" alignItems="center">
                <Text variant="body-2">Appearance Theme</Text>
                <Select
                  size="s"
                  width={160}
                  value={[theme]}
                  onUpdate={(v) => setTheme((v[0] as 'dark' | 'light') ?? 'dark')}
                  options={[
                    { value: 'dark', content: 'Dark (Ops Default)' },
                    { value: 'light', content: 'Light' },
                  ]}
                />
              </Flex>
              <Flex justifyContent="space-between" alignItems="center">
                <Text variant="body-2">Display Timezone</Text>
                <Select
                  size="s"
                  width={180}
                  value={[settings.timezone]}
                  onUpdate={(v) =>
                    setSettings((s) => ({
                      ...s,
                      timezone: (v[0] as typeof settings.timezone) ?? 'UTC',
                    }))
                  }
                  options={[
                    { value: 'UTC', content: 'UTC' },
                    { value: 'America/New_York', content: 'America/New_York' },
                    { value: 'Europe/London', content: 'Europe/London' },
                    { value: 'Asia/Tokyo', content: 'Asia/Tokyo' },
                  ]}
                />
              </Flex>
              <Flex justifyContent="space-between" alignItems="center">
                <Text variant="body-2">SQLite WAL Database Size</Text>
                <Text variant="code-inline-1">{collectionHealth.analyticsDbSizeMb} MiB (WAL mode)</Text>
              </Flex>
              <Flex justifyContent="space-between" alignItems="center">
                <Text variant="body-2">Raw Event / Hourly Rollup Retention</Text>
                <Text variant="code-inline-1">
                  {settings.retentionDaysRaw}d raw / {settings.retentionDaysRollup}d rollups
                </Text>
              </Flex>
              <Switch
                checked={settings.requestLogEnabled}
                onUpdate={(c) => setSettings((s) => ({ ...s, requestLogEnabled: c }))}
                content="Upstream CLIProxyAPI request-log (disabled by default to avoid storing prompts)"
              />
            </Flex>
          </div>
        </div>
      </div>
    </Flex>
  );
};
