import React, { useEffect, useState } from 'react';
import {
  Alert,
  Button,
  Dialog,
  Flex,
  Icon,
  Label,
  SegmentedRadioGroup,
  Select,
  Text,
  TextInput,
} from '@gravity-ui/uikit';
import {
  ArrowsRotateLeft,
  Check,
  Database,
  HardDrive,
  Plus,
  ShieldCheck,
} from '@gravity-ui/icons';
import { ConsoleTable, StateNotice } from '@cliproxy-finops/ui';
import { formatMicrosUsd } from '@cliproxy-finops/pricing';
import { useConsole, type DataMode } from '../state/consoleStore';

function redactRemoteManagement(rm: unknown): Record<string, unknown> | undefined {
  if (!rm || typeof rm !== 'object') return undefined;
  const obj = rm as Record<string, unknown>;
  return {
    'allow-remote': obj['allow-remote'],
    'disable-control-panel': obj['disable-control-panel'],
    'panel-github-repository': obj['panel-github-repository'],
    'secret-key': obj['secret-key'] ? '[REDACTED]' : '(unset)',
  };
}

export const ProvidersScreen: React.FC = () => {
  const { dataMode, liveSummary, syntheticCatalog, mgmtAdapter, mgmtCaps } = useConsole();
  const [liveConfig, setLiveConfig] = useState<Record<string, unknown> | null>(null);

  useEffect(() => {
    if (!mgmtCaps) {
      setLiveConfig(null);
      return;
    }
    mgmtAdapter
      .getConfig()
      .then((cfg) => setLiveConfig(cfg))
      .catch(() => setLiveConfig(null));
  }, [mgmtAdapter, mgmtCaps]);

  const rows =
    dataMode === 'live'
      ? Array.from(
          (liveSummary?.models ?? []).reduce((acc, m) => {
            if (!acc.has(m.provider_id)) {
              acc.set(m.provider_id, {
                id: m.provider_id,
                displayName: m.provider_id,
                tokenSemantics:
                  m.provider_id === 'claude'
                    ? 'independent'
                    : m.provider_id === 'gemini' || m.provider_id === 'antigravity'
                    ? 'separate_reasoning'
                    : 'subset',
                billingModel: 'observed',
              });
            }
            return acc;
          }, new Map<string, { id: string; displayName: string; tokenSemantics: string; billingModel: string }>())
        ).map(([, v]) => v)
      : syntheticCatalog.providers;

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
        <Flex direction="column" gap="spacing-half">
          <Text variant="header-2">Provider &amp; Routing Management</Text>
          <Text variant="body-1" color="secondary">
            Direct /v8/management provider pools, OAuth model aliases, and token accounting semantics
          </Text>
        </Flex>
        <Label theme={mgmtCaps ? 'success' : 'info'} size="s">
          {mgmtCaps ? `Connected: ${mgmtCaps.apiVersion.toUpperCase()} (${mgmtCaps.serverVersion ?? 'live'})` : 'Proxy management not connected'}
        </Label>
      </Flex>

      <div className="cpa-panel">
        <ConsoleTable
          data={rows}
          emptyMessage="No providers observed in live telemetry yet. Connect CLIProxyAPI in Settings or ingest telemetry."
          columns={[
            { id: 'id', name: 'Provider ID', cell: (r) => <span className="cpa-mono">{r.id}</span> },
            { id: 'name', name: 'Display Name', accessorKey: 'displayName' },
            { id: 'sem', name: 'Token Semantics (v2)', cell: (r) => <Label theme="info" size="xs">{r.tokenSemantics}</Label> },
            { id: 'bill', name: 'Billing Model', accessorKey: 'billingModel' },
          ]}
        />
      </div>

      {liveConfig && (
        <div className="cpa-panel">
          <Text variant="subheader-2">Live CLIProxyAPI Config Snapshot (Redacted)</Text>
          <pre className="cpa-mono" style={{ margin: 0, fontSize: 12, maxHeight: 240, overflow: 'auto' }}>
            {JSON.stringify(
              {
                port: liveConfig['port'],
                debug: liveConfig['debug'],
                'routing-strategy': liveConfig['routing-strategy'],
                'remote-management': redactRemoteManagement(liveConfig['remote-management']),
              },
              null,
              2
            )}
          </pre>
        </div>
      )}
    </Flex>
  );
};

export const CredentialsScreen: React.FC = () => {
  const { dataMode, syntheticCatalog, liveIdentities, analyticsClient, mgmtAdapter, mgmtCaps, refreshLive } = useConsole();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [rawKey, setRawKey] = useState('');
  const [label, setLabel] = useState('');
  const [harnessId, setHarnessId] = useState('claude-code');
  const [projectId, setProjectId] = useState('platform');
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [liveCreds, setLiveCreds] = useState<Array<{ label: string; providerId: string; authType: string; status: string }>>([]);

  useEffect(() => {
    if (dataMode !== 'live' || !mgmtCaps) {
      setLiveCreds([]);
      return;
    }
    mgmtAdapter
      .listCredentials()
      .then((res) => {
        const files = res.files ?? [];
        setLiveCreds(
          files.map((f) => ({
            label: String(f.label ?? f.name ?? f.id ?? 'credential'),
            providerId: String(f.provider ?? f.type ?? 'unknown'),
            authType: String(f.auth_type ?? 'oauth'),
            status: f.disabled ? 'disabled' : 'active',
          }))
        );
      })
      .catch(() => setLiveCreds([]));
  }, [dataMode, mgmtAdapter, mgmtCaps]);

  const identities =
    dataMode === 'live'
      ? liveIdentities.map((i) => ({
          id: i.id,
          label: i.key_label,
          hashPrefix: `${i.client_key_hash.slice(0, 12)}...`,
          harness: i.harness_id,
          project: i.project_id,
          team: i.team,
          status: i.status,
        }))
      : syntheticCatalog.identities.map((i) => ({
          id: i.id,
          label: i.keyLabel,
          hashPrefix: `${i.clientKeyHash.slice(0, 12)}...`,
          harness: i.harnessId,
          project: i.projectId,
          team: i.team,
          status: i.status,
        }));

  const accountRows = dataMode === 'live' ? liveCreds : syntheticCatalog.accounts;

  const handleBindClientKey = async () => {
    setErrorMsg(null);
    if (!rawKey.trim() || !label.trim()) {
      setErrorMsg('Operator label and client API key are required.');
      return;
    }
    try {
      if (dataMode === 'live') {
        const { client_key_hash } = await analyticsClient.hashClientKey(rawKey.trim());
        await analyticsClient.upsertClientIdentity({
          id: `ci-${Date.now().toString(36)}`,
          identity_group_id: `grp-${harnessId}-${projectId}`,
          client_key_hash,
          key_label: label.trim(),
          harness_id: harnessId,
          project_id: projectId,
          agent_id: '',
          team: 'platform',
          environment: 'development',
          cost_centre: 'ENG-AI',
          status: 'active',
        });
        await refreshLive();
        setNotice('Client key hashed server-side via HMAC-SHA256 and bound to harness. Plaintext discarded.');
      } else {
        setNotice('In Live mode, the key is hashed via POST /api/v1/client-identities/hash and never stored in plaintext.');
      }
      setRawKey('');
      setLabel('');
      setDialogOpen(false);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to bind client key');
    }
  };

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
        <Flex direction="column" gap="spacing-half">
          <Text variant="header-2">Credentials, OAuth &amp; Client Key Attribution</Text>
          <Text variant="body-1" color="secondary">
            Zero raw client API keys or upstream OAuth tokens persisted in analytics storage
          </Text>
        </Flex>
        <Button view="action" size="m" onClick={() => setDialogOpen(true)}>
          <Icon data={Plus} size={14} />
          Bind Client Key (HMAC)
        </Button>
      </Flex>

      {notice && <Alert theme="success" title={notice} />}

      <div className="cpa-panel">
        <Text variant="subheader-2">Client Key HMAC Attribution Registry</Text>
        <ConsoleTable
          data={identities}
          emptyMessage="No client key attribution rules configured."
          columns={[
            { id: 'label', name: 'Key Label', accessorKey: 'label' },
            { id: 'hash', name: 'HMAC-SHA256 Digest', cell: (r) => <span className="cpa-mono">{r.hashPrefix}</span> },
            { id: 'harness', name: 'Harness', accessorKey: 'harness' },
            { id: 'proj', name: 'Project', accessorKey: 'project' },
            { id: 'status', name: 'Status', cell: (r) => <Label theme="success" size="xs">{r.status}</Label> },
          ]}
        />
      </div>

      <div className="cpa-panel">
        <Text variant="subheader-2">Upstream OAuth &amp; API Accounts</Text>
        <ConsoleTable
          data={accountRows}
          emptyMessage={
            dataMode === 'live'
              ? 'Connect CLIProxyAPI Management Key in Sign In / Settings to inspect live upstream credentials.'
              : 'No upstream accounts.'
          }
          columns={[
            { id: 'label', name: 'Account Label', accessorKey: 'label' },
            { id: 'prov', name: 'Provider', accessorKey: 'providerId' },
            { id: 'type', name: 'Auth Type', cell: (r) => <Label theme="info" size="xs">{r.authType}</Label> },
            {
              id: 'status',
              name: 'Health',
              cell: (r) => (
                <Label theme={r.status === 'active' ? 'success' : r.status === 'cooldown' ? 'warning' : 'danger'} size="xs">
                  {r.status}
                </Label>
              ),
            },
          ]}
        />
      </div>

      <Dialog open={dialogOpen} onOpenChange={(open) => !open && setDialogOpen(false)}>
        <Dialog.Header caption="Bind Client API Key via Server-Side HMAC" />
        <Dialog.Body>
          <Flex direction="column" gap="spacing-3" style={{ minWidth: 360 }}>
            {errorMsg && <Alert theme="danger" title={errorMsg} />}
            <Alert
              theme="info"
              title="Zero-Secret Guarantee"
              message="The plaintext key is hashed immediately using the server-side HMAC-SHA256 salt and discarded. Only the pseudonymous digest is stored."
            />
            <TextInput label="Operator Label" placeholder="e.g. Claude Code — Platform Dev" value={label} onUpdate={setLabel} />
            <TextInput label="Client API Key (Hashed Server-Side)" type="password" value={rawKey} onUpdate={setRawKey} />
            <Select
              label="Coding Harness"
              value={[harnessId]}
              onUpdate={(v) => setHarnessId(v[0] ?? 'claude-code')}
              options={[
                { value: 'claude-code', content: 'Claude Code' },
                { value: 'codex-cli', content: 'Codex CLI' },
                { value: 'opencode', content: 'OpenCode' },
                { value: 'cursor', content: 'Cursor' },
                { value: 'gemini-cli', content: 'Gemini CLI' },
                { value: 'custom-agent', content: 'Custom Agent' },
              ]}
            />
            <TextInput label="Project ID" value={projectId} onUpdate={setProjectId} />
          </Flex>
        </Dialog.Body>
        <Dialog.Footer
          onClickButtonCancel={() => setDialogOpen(false)}
          onClickButtonApply={() => void handleBindClientKey()}
          textButtonCancel="Cancel"
          textButtonApply="Hash & Bind"
        />
      </Dialog>
    </Flex>
  );
};

export const PluginsScreen: React.FC = () => {
  const { dataMode, syntheticCatalog, mgmtAdapter, mgmtCaps, liveHealth } = useConsole();
  const [pluginHealth, setPluginHealth] = useState<Record<string, unknown> | null>(null);
  const [livePlugins, setLivePlugins] = useState<Array<{ id: string; version: string; abi: string; caps: string; enabled: boolean }>>([]);

  useEffect(() => {
    if (dataMode !== 'live' || !mgmtCaps) {
      setPluginHealth(null);
      setLivePlugins([]);
      return;
    }
    mgmtAdapter
      .getPluginHealth('finops-usage-observer')
      .then((h) => setPluginHealth(h))
      .catch(() => setPluginHealth(null));
    mgmtAdapter
      .listPlugins()
      .then((res) => {
        const list = res.plugins ?? [];
        setLivePlugins(
          list.map((p) => {
            const meta = (p.metadata as Record<string, unknown> | null) ?? {};
            return {
              id: String(p.id ?? ''),
              version: String(meta.version ?? '—'),
              abi: 'C-ABI v1',
              caps: p.registered ? 'registered' : 'unregistered',
              enabled: Boolean(p.effective_enabled ?? p.enabled),
            };
          })
        );
      })
      .catch(() => setLivePlugins([]));
  }, [dataMode, mgmtAdapter, mgmtCaps]);

  const pluginRows =
    dataMode === 'live'
      ? livePlugins
      : syntheticCatalog.plugins.map((r) => ({
          id: r.id,
          version: r.version,
          abi: `ABI v${r.abiVersion} / Schema v${r.schemaVersion}`,
          caps: r.capabilities.join(', '),
          enabled: r.enabled,
        }));

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex direction="column" gap="spacing-half">
        <Text variant="header-2">Native Plugins &amp; Usage Observer Health</Text>
        <Text variant="body-1" color="secondary">
          CLIProxyAPI C-ABI v1 / RPC Schema v6+ native plugin lifecycle · Zero upstream source modifications
        </Text>
      </Flex>

      <div className="cpa-metric-strip">
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">PLUGIN STATUS</Text>
          <Label theme="success" size="s" icon={<Icon data={ShieldCheck} size={14} />}>
            {String(pluginHealth?.status ?? liveHealth?.collectors?.[0]?.status ?? (dataMode === 'live' ? 'disconnected' : 'healthy'))}
          </Label>
        </div>
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">RING BUFFER DEPTH</Text>
          <Text variant="header-2" className="cpa-num">
            {String(pluginHealth?.buffer_depth ?? liveHealth?.collectors?.[0]?.buffer_depth ?? 0)} / {String(pluginHealth?.buffer_capacity ?? 16384)}
          </Text>
        </div>
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">OUTAGE SPOOL BYTES</Text>
          <Text variant="header-2" className="cpa-num">
            {String(pluginHealth?.spool_bytes ?? liveHealth?.collectors?.[0]?.spool_bytes ?? 0)} B
          </Text>
        </div>
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">EVENTS DROPPED</Text>
          <Text variant="header-2" className="cpa-num">
            {String(pluginHealth?.events_dropped ?? liveHealth?.collectors?.[0]?.events_dropped ?? 0)}
          </Text>
        </div>
      </div>

      <div className="cpa-panel">
        <ConsoleTable
          data={pluginRows}
          emptyMessage={
            dataMode === 'live'
              ? 'Connect CLIProxyAPI Management Key in Sign In / Settings to query /v8/management/plugins.'
              : 'No plugins installed.'
          }
          columns={[
            { id: 'name', name: 'Plugin ID', cell: (r) => <span className="cpa-mono">{r.id}</span> },
            { id: 'ver', name: 'Version', accessorKey: 'version' },
            { id: 'abi', name: 'ABI / Schema', cell: (r) => <span className="cpa-mono">{r.abi}</span> },
            { id: 'caps', name: 'Capabilities', accessorKey: 'caps' },
            {
              id: 'en',
              name: 'State',
              cell: (r) => <Label theme={r.enabled ? 'success' : 'normal'} size="xs">{r.enabled ? 'Active' : 'Disabled'}</Label>,
            },
          ]}
        />
      </div>
    </Flex>
  );
};

export const PricingConfigScreen: React.FC = () => {
  const { dataMode, livePricing, syntheticSchedules, analyticsClient, refreshLive, upsertSyntheticPricing } = useConsole();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [provider, setProvider] = useState('kimi');
  const [model, setModel] = useState('kimi-k2.5-preview');
  const [inputUsd, setInputUsd] = useState('0.60');
  const [outputUsd, setOutputUsd] = useState('2.50');
  const [cacheReadUsd, setCacheReadUsd] = useState('0.15');
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const rows =
    dataMode === 'live'
      ? livePricing.map((p) => ({
          id: p.id,
          provider: p.provider_id,
          model: p.model_id,
          tier: p.service_tier,
          inputMicros: p.input_micros_per_1m,
          outputMicros: p.output_micros_per_1m,
          cacheReadMicros: p.cache_read_micros_per_1m,
          source: p.pricing_source,
        }))
      : syntheticSchedules.map((p) => ({
          id: p.id,
          provider: p.providerId,
          model: p.modelId,
          tier: p.serviceTier,
          inputMicros: p.inputMicrosPer1M,
          outputMicros: p.outputMicrosPer1M,
          cacheReadMicros: p.cacheReadMicrosPer1M,
          source: p.pricingSource,
        }));

  const handleSave = async () => {
    setErrorMsg(null);
    const inVal = Number(inputUsd);
    const outVal = Number(outputUsd);
    const crVal = Number(cacheReadUsd);
    if (!provider.trim() || !model.trim()) {
      setErrorMsg('Provider ID and Model ID are required.');
      return;
    }
    if (![inVal, outVal, crVal].every((v) => Number.isFinite(v) && v >= 0)) {
      setErrorMsg('All token rates must be finite non-negative numbers.');
      return;
    }
    const id = `prc-custom-${provider.trim()}-${model.trim().replace(/[^a-z0-9]+/gi, '-')}`;
    const inM = Math.round(inVal * 1_000_000);
    const outM = Math.round(outVal * 1_000_000);
    const crM = Math.round(crVal * 1_000_000);
    try {
      if (dataMode === 'live') {
        await analyticsClient.upsertPricing({
          id,
          provider_id: provider.trim(),
          model_id: model.trim(),
          service_tier: 'standard',
          context_tier_min_tokens: 0,
          currency: 'USD',
          input_micros_per_1m: inM,
          output_micros_per_1m: outM,
          cache_read_micros_per_1m: crM,
          cache_write_5m_micros_per_1m: 0,
          cache_write_1h_micros_per_1m: 0,
          reasoning_micros_per_1m: null,
          effective_from_ms: Date.UTC(2025, 0, 1),
          effective_to_ms: null,
          pricing_source: 'custom_override',
          notes: 'Operator custom override via Console',
        });
        await refreshLive();
      } else {
        upsertSyntheticPricing({
          id,
          providerId: provider.trim(),
          modelId: model.trim(),
          serviceTier: 'standard',
          contextTierMinTokens: 0,
          currency: 'USD',
          inputMicrosPer1M: inM,
          outputMicrosPer1M: outM,
          cacheReadMicrosPer1M: crM,
          cacheWrite5mMicrosPer1M: 0,
          cacheWrite1hMicrosPer1M: 0,
          reasoningMicrosPer1M: null,
          effectiveFromMs: Date.UTC(2025, 0, 1),
          effectiveToMs: null,
          pricingSource: 'custom_override',
          notes: 'Operator custom override via Console',
        });
      }
      setNotice(`Saved custom pricing override for ${provider}/${model} and re-priced historical events.`);
      setDialogOpen(false);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save pricing schedule');
    }
  };

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
        <Flex direction="column" gap="spacing-half">
          <Text variant="header-2">Versioned Pricing Catalogue</Text>
          <Text variant="body-1" color="secondary">
            Rates stored in exact USD micro-units per 1M tokens · Unknown models remain Unpriced (never $0)
          </Text>
        </Flex>
        <Button view="action" size="m" onClick={() => setDialogOpen(true)}>
          <Icon data={Plus} size={14} />
          Add Custom Pricing Override
        </Button>
      </Flex>

      {notice && <Alert theme="success" title={notice} />}

      <div className="cpa-panel">
        <ConsoleTable
          data={rows}
          emptyMessage="No pricing schedules found."
          columns={[
            { id: 'prov', name: 'Provider', accessorKey: 'provider' },
            { id: 'mod', name: 'Model', cell: (r) => <span className="cpa-mono">{r.model}</span> },
            { id: 'tier', name: 'Tier', accessorKey: 'tier' },
            { id: 'in', name: 'Input / 1M', cell: (r) => <span className="cpa-mono">{formatMicrosUsd(r.inputMicros)}</span> },
            { id: 'out', name: 'Output / 1M', cell: (r) => <span className="cpa-mono">{formatMicrosUsd(r.outputMicros)}</span> },
            { id: 'cr', name: 'Cache Read / 1M', cell: (r) => <span className="cpa-mono">{formatMicrosUsd(r.cacheReadMicros)}</span> },
            {
              id: 'src',
              name: 'Source',
              cell: (r) => <Label theme={r.source === 'custom_override' ? 'warning' : 'info'} size="xs">{r.source}</Label>,
            },
          ]}
        />
      </div>

      <Dialog open={dialogOpen} onOpenChange={(open) => !open && setDialogOpen(false)}>
        <Dialog.Header caption="Custom Pricing Schedule Override" />
        <Dialog.Body>
          <Flex direction="column" gap="spacing-3" style={{ minWidth: 340 }}>
            {errorMsg && <Alert theme="danger" title={errorMsg} />}
            <TextInput label="Provider ID" value={provider} onUpdate={setProvider} />
            <TextInput label="Model ID" value={model} onUpdate={setModel} />
            <TextInput label="Input ($ / 1M tokens)" type="number" value={inputUsd} onUpdate={setInputUsd} />
            <TextInput label="Output ($ / 1M tokens)" type="number" value={outputUsd} onUpdate={setOutputUsd} />
            <TextInput label="Cache Read ($ / 1M tokens)" type="number" value={cacheReadUsd} onUpdate={setCacheReadUsd} />
          </Flex>
        </Dialog.Body>
        <Dialog.Footer
          onClickButtonCancel={() => setDialogOpen(false)}
          onClickButtonApply={() => void handleSave()}
          textButtonCancel="Cancel"
          textButtonApply="Save & Re-price"
        />
      </Dialog>
    </Flex>
  );
};

export const ConfigEditorScreen: React.FC = () => {
  const { mgmtAdapter, mgmtCaps } = useConsole();
  const [yamlText, setYamlText] = useState(
    '# Connect to a live CLIProxyAPI instance in Sign In / Settings to load /v8/management/config.yaml\nport: 8317\nremote-management:\n  allow-remote: false\n  panel-github-repository: "https://github.com/mctlisboa/cliproxyapi-finops-console"\n'
  );
  const [notice, setNotice] = useState<string | null>(null);

  const loadYAML = async () => {
    try {
      const text = await mgmtAdapter.getConfigYaml();
      setYamlText(text);
      setNotice('Loaded live config.yaml from CLIProxyAPI.');
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'Unable to fetch config.yaml');
    }
  };

  const saveYAML = async () => {
    try {
      await mgmtAdapter.putConfigYaml(yamlText);
      setNotice('Updated config.yaml via Management API.');
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'Unable to save config.yaml');
    }
  };

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
        <Flex direction="column" gap="spacing-half">
          <Text variant="header-2">CLIProxyAPI Configuration Editor</Text>
          <Text variant="body-1" color="secondary">
            Direct /v8/management/config.yaml editor (full parity with upstream Management Center)
          </Text>
        </Flex>
        <Flex gap="spacing-2">
          <Button view="outlined" size="m" onClick={() => void loadYAML()}>
            <Icon data={ArrowsRotateLeft} size={14} />
            Reload from Proxy
          </Button>
          <Button view="action" size="m" disabled={!mgmtCaps} onClick={() => void saveYAML()}>
            <Icon data={Check} size={14} />
            Save YAML
          </Button>
        </Flex>
      </Flex>

      {notice && <Alert theme="info" title={notice} />}

      <div className="cpa-panel">
        <textarea
          className="cpa-code-editor"
          value={yamlText}
          onChange={(e) => setYamlText(e.target.value)}
          spellCheck={false}
        />
      </div>
    </Flex>
  );
};

export const LogsDiagnosticsScreen: React.FC = () => {
  const { mgmtAdapter, mgmtCaps } = useConsole();
  const [logs, setLogs] = useState<string>('Click "Fetch Live Logs" when connected to a running CLIProxyAPI instance.');

  const fetchLogs = async () => {
    try {
      const data = await mgmtAdapter.getLogs();
      setLogs(JSON.stringify(data, null, 2));
    } catch (e) {
      setLogs(`Unable to reach proxy logs endpoint: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
        <Flex direction="column" gap="spacing-half">
          <Text variant="header-2">Logs &amp; API Diagnostics</Text>
          <Text variant="body-1" color="secondary">
            Version-aware /v8/management primary adapter with /v0 deprecation guard (Jan 1, 2027)
          </Text>
        </Flex>
        <Button view="outlined" size="m" onClick={() => void fetchLogs()}>
          Fetch Live Logs
        </Button>
      </Flex>

      {mgmtCaps?.v0DeprecationWarning && (
        <Alert
          theme="warning"
          title="Legacy /v0/management API Detected"
          message="Upstream CLIProxyAPI retires /v0/management on January 1, 2027. Upgrade CLIProxyAPI to v8.x for /v8/management support."
        />
      )}

      {mgmtCaps?.homeModeDetected && (
        <Alert
          theme="info"
          title="CLIProxyAPI Home Mode Active"
          message="Local /v8/management endpoints are disabled while Home Mode is active. Analytics telemetry continues independently via the Usage Observer plugin."
        />
      )}

      <div className="cpa-panel">
        <Text variant="subheader-2">Diagnostic Output</Text>
        <pre className="cpa-code-editor" style={{ minHeight: 240, overflow: 'auto', margin: 0 }}>{logs}</pre>
      </div>
    </Flex>
  );
};

export const SettingsScreen: React.FC = () => {
  const { connection, setConnection, dataMode, setDataMode, refreshLive, liveHealth, analyticsClient } = useConsole();
  const [proxyUrl, setProxyUrl] = useState(connection.proxyBaseUrl);
  const [mgmtKey, setMgmtKey] = useState(connection.proxyMgmtKey);
  const [analyticsUrl, setAnalyticsUrl] = useState(connection.analyticsBaseUrl);
  const [analyticsTok, setAnalyticsTok] = useState(connection.analyticsToken);
  const [status, setStatus] = useState<string | null>(null);

  const handleSaveConn = async () => {
    setConnection({
      proxyBaseUrl: proxyUrl.trim(),
      proxyMgmtKey: mgmtKey,
      analyticsBaseUrl: analyticsUrl.trim(),
      analyticsToken: analyticsTok,
    });
    setStatus('Connection settings saved (tokens kept in sessionStorage only — never written to localStorage).');
    if (dataMode === 'live') {
      await refreshLive();
    }
  };

  const handleBackup = async () => {
    try {
      const json = await analyticsClient.triggerBackup();
      setStatus(`SQLite online backup created: ${json.backup_file}`);
    } catch (e) {
      setStatus(`Backup request failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex direction="column" gap="spacing-half">
        <Text variant="header-2">Settings, Backup &amp; Rollback</Text>
        <Text variant="body-1" color="secondary">
          Configure CLIProxyAPI &amp; Analytics Service endpoints, switch Live vs Synthetic mode, or export SQLite backups
        </Text>
      </Flex>

      {status && <Alert theme="info" title={status} />}

      <div className="cpa-grid-even">
        <div className="cpa-panel">
          <Text variant="subheader-2">Data Source &amp; Backend Endpoints</Text>
          <SegmentedRadioGroup size="m" value={dataMode} onUpdate={(v) => setDataMode(v as DataMode)}>
            <SegmentedRadioGroup.Option value="live">Live Backend (SQLite / Proxy)</SegmentedRadioGroup.Option>
            <SegmentedRadioGroup.Option value="synthetic">Synthetic Preview (92d Demo)</SegmentedRadioGroup.Option>
          </SegmentedRadioGroup>
          <TextInput label="CLIProxyAPI Base URL" value={proxyUrl} onUpdate={setProxyUrl} />
          <TextInput label="CLIProxyAPI Management Key (Session-Only)" type="password" value={mgmtKey} onUpdate={setMgmtKey} />
          <TextInput label="Analytics Service Base URL" value={analyticsUrl} onUpdate={setAnalyticsUrl} />
          <TextInput label="Analytics API Token (Session-Only)" type="password" value={analyticsTok} onUpdate={setAnalyticsTok} />
          <Flex gap="spacing-2">
            <Button view="action" size="m" onClick={() => void handleSaveConn()}>Save &amp; Test Connection</Button>
          </Flex>
        </div>

        <div className="cpa-panel">
          <Flex alignItems="center" gap="spacing-1">
            <Icon data={Database} size={16} />
            <Text variant="subheader-2">Database Health, Backup &amp; Panel Rollback</Text>
          </Flex>
          <div className="cpa-kv-grid">
            <div className="cpa-kv-item">
              <Text variant="caption-2" color="secondary">Database Driver</Text>
              <Text variant="body-1" className="cpa-mono">{liveHealth?.db_driver ?? 'sqlite (WAL)'}</Text>
            </div>
            <div className="cpa-kv-item">
              <Text variant="caption-2" color="secondary">Stored Events</Text>
              <Text variant="body-1" className="cpa-mono">{liveHealth?.total_events ?? 0}</Text>
            </div>
          </div>
          <Button view="outlined" size="m" onClick={() => void handleBackup()}>
            <Icon data={HardDrive} size={14} />
            Trigger SQLite Online Backup (VACUUM INTO)
          </Button>
          <Alert
            theme="normal"
            title="Zero-Fork Rollback to Official Management Center"
            message='To revert to the upstream panel at any time, reset remote-management.panel-github-repository to "https://github.com/router-for-me/Cli-Proxy-API-Management-Center" (or unset MANAGEMENT_STATIC_PATH) and restart CLIProxyAPI.'
          />
        </div>
      </div>
    </Flex>
  );
};
