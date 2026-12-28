import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Button,
  Flex,
  Icon,
  Label,
  Select,
  Text,
  TextInput,
} from '@gravity-ui/uikit';
import {
  ArrowsRotateLeft,
  Copy,
  Cpu,
  Server,
} from '@gravity-ui/icons';
import { ConsoleTable, StateNotice } from '@cliproxy-finops/ui';
import { useConsole } from '../state/consoleStore';
import { compareSemver } from '../utils/parityHelpers';

export { compareSemver };

export const CONSOLE_RELEASE_TAG = 'v1.0.0-rc.2+parity';

const CHANNEL_OPTIONS = ['claude', 'codex', 'gemini', 'antigravity', 'vertex', 'kimi', 'xai'] as const;

/**
 * 16.1 & 16.2: Dedicated System Information & Live Model Catalog (`#/system`).
 * - Displays CLIProxyAPI version, commit, build date, normalized Server ID, plugin support,
 *   Console release identifier, Analytics version, and upstream latest-version check with offline handling.
 * - Searchable grouped `/v1/models` catalog with configurable inference origin, explicit client API key
 *   (NEVER sends the management key!), copy model ID, per-channel definitions, and explicit POST /models/refresh.
 */
export const SystemScreen: React.FC = () => {
  const { dataMode, connection, mgmtAdapter, mgmtCaps, liveHealth, connectionVersion, setRoute } = useConsole();

  // System metadata state (16.1)
  const [serverId, setServerId] = useState<string | null>(null);
  const [latestVersion, setLatestVersion] = useState<string | null>(null);
  const [metaError, setMetaError] = useState<string | null>(null);
  const [latestError, setLatestError] = useState<string | null>(null);
  const [checkingMeta, setCheckingMeta] = useState(false);

  // Live /v1/models catalog state (16.2)
  const [inferenceOrigin, setInferenceOrigin] = useState(connection.proxyBaseUrl);
  const [clientApiKey, setClientApiKey] = useState('');
  const [inferenceModels, setInferenceModels] = useState<Array<{ id: string; owned_by: string }>>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [modelSearch, setModelSearch] = useState('');

  // Per-channel definitions & POST /models/refresh (16.2)
  const [selectedChannel, setSelectedChannel] = useState<string>('claude');
  const [channelModels, setChannelModels] = useState<string[]>([]);
  const [refreshingCatalog, setRefreshingCatalog] = useState(false);
  const [refreshResult, setRefreshResult] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  useEffect(() => {
    setInferenceOrigin(connection.proxyBaseUrl);
    setClientApiKey('');
    setInferenceModels([]);
    setModelsError(null);
  }, [connection.proxyBaseUrl, connectionVersion]);

  const loadMetadata = useCallback(async () => {
    if (dataMode !== 'live' || !mgmtCaps) return;
    setCheckingMeta(true);
    setMetaError(null);
    setLatestError(null);
    try {
      const [srvOutcome, verOutcome] = await Promise.all([
        mgmtAdapter
          .getServerId()
          .then((r) => ({ ok: true as const, id: r['server-id'] ?? r.server_id ?? null }))
          .catch((e) => ({ ok: false as const, error: e instanceof Error ? e.message : 'Failed to fetch server ID' })),
        mgmtAdapter
          .getLatestVersion()
          .then((r) => ({ ok: true as const, ver: r['latest-version'] ?? r.latest_version ?? null }))
          .catch((e) => ({ ok: false as const, error: e instanceof Error ? e.message : 'Offline / latest check unavailable' })),
      ]);
      if (srvOutcome.ok && srvOutcome.id) {
        setServerId(srvOutcome.id);
      } else if (!srvOutcome.ok) {
        setMetaError(srvOutcome.error);
      }
      if (verOutcome.ok && verOutcome.ver) {
        setLatestVersion(verOutcome.ver);
      } else if (!verOutcome.ok) {
        // Preserve last confirmed metadata on offline error!
        setLatestError(verOutcome.error);
      }
    } finally {
      setCheckingMeta(false);
    }
  }, [dataMode, mgmtAdapter, mgmtCaps]);

  useEffect(() => {
    void loadMetadata();
  }, [loadMetadata, connectionVersion]);

  useEffect(() => {
    if (dataMode !== 'live' || !mgmtCaps) {
      setChannelModels([]);
      return;
    }
    let cancelled = false;
    mgmtAdapter
      .getChannelModels(selectedChannel)
      .then((res) => {
        if (!cancelled) {
          setChannelModels((res.models ?? []).map((m) => String(m.id ?? '').trim()).filter(Boolean));
        }
      })
      .catch(() => {
        if (!cancelled) setChannelModels([]);
      });
    return () => {
      cancelled = true;
    };
  }, [dataMode, mgmtAdapter, mgmtCaps, selectedChannel]);

  const handleLoadInferenceModels = async () => {
    setModelsLoading(true);
    setModelsError(null);
    try {
      // 16.2: Strictly uses explicit clientApiKey (never the management secret key!)
      const res = await mgmtAdapter.listInferenceModels(inferenceOrigin, clientApiKey || undefined);
      const list = (res.data ?? []).map((m) => ({
        id: String(m.id ?? ''),
        owned_by: String(m.owned_by ?? 'unknown'),
      })).filter((m) => Boolean(m.id));
      setInferenceModels(list);
    } catch (err) {
      setModelsError(err instanceof Error ? err.message : 'Unable to query /v1/models');
    } finally {
      setModelsLoading(false);
    }
  };

  const handleRefreshCatalog = async () => {
    setRefreshingCatalog(true);
    setRefreshResult(null);
    try {
      const res = await mgmtAdapter.refreshModels();
      const changed = Array.isArray(res.changed_providers)
        ? (res.changed_providers as string[]).join(', ')
        : Array.isArray(res.providers)
        ? (res.providers as string[]).join(', ')
        : 'completed';
      setRefreshResult(`Backend model catalog refresh succeeded (changed providers: ${changed || 'none'}).`);
    } catch (err) {
      setRefreshResult(`Catalog refresh failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setRefreshingCatalog(false);
    }
  };

  const versionComparison = useMemo(
    () => compareSemver(mgmtCaps?.serverVersion, latestVersion),
    [mgmtCaps?.serverVersion, latestVersion]
  );

  const filteredModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    if (!q) return inferenceModels;
    return inferenceModels.filter(
      (m) => m.id.toLowerCase().includes(q) || m.owned_by.toLowerCase().includes(q)
    );
  }, [inferenceModels, modelSearch]);

  if (dataMode === 'live' && !mgmtCaps) {
    return (
      <StateNotice
        kind="permission_denied"
        title="Proxy Management Disconnected"
        description="Connect a CLIProxyAPI management key in Settings to inspect system version metadata and refresh model catalogs."
        actionLabel="Open Settings"
        onAction={() => setRoute('settings')}
      />
    );
  }

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
        <Flex direction="column" gap="spacing-half">
          <Text variant="header-2">System Information &amp; Model Catalog</Text>
          <Text variant="body-1" color="secondary">
            Server version, commit, normalized server ID, upstream release comparison, and live <span className="cpa-mono">/v1/models</span> catalog
          </Text>
        </Flex>
        <Button view="outlined" size="s" loading={checkingMeta} onClick={() => void loadMetadata()}>
          <Icon data={ArrowsRotateLeft} size={14} />
          Check System &amp; Release
        </Button>
      </Flex>

      {metaError && <Alert theme="warning" title="Server ID lookup warning" message={metaError} />}
      {latestError && (
        <Alert
          theme="info"
          title="Upstream latest-version check offline"
          message={`${latestError}. Last confirmed metadata is preserved below.`}
        />
      )}

      {/* 16.1: Version & Identity Metadata */}
      <div className="cpa-panel">
        <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
          <Flex alignItems="center" gap="spacing-1">
            <Icon data={Server} size={16} />
            <Text variant="subheader-2">Runtime Identity &amp; Versions</Text>
          </Flex>
          {versionComparison !== null && latestVersion && (
            <Label
              size="s"
              theme={versionComparison < 0 ? 'warning' : 'success'}
            >
              {versionComparison < 0
                ? `Update available: ${latestVersion}`
                : versionComparison === 0
                ? `Up to date (${latestVersion})`
                : `Ahead of release (${latestVersion})`}
            </Label>
          )}
        </Flex>
        <div className="cpa-kv-grid">
          <div className="cpa-kv-item">
            <Text variant="caption-2" color="secondary">CLIProxyAPI Server Version</Text>
            <Text variant="body-1" className="cpa-mono">
              {mgmtCaps?.serverVersion ?? 'Unknown'} ({mgmtCaps?.apiVersion.toUpperCase() ?? '—'})
            </Text>
          </div>
          <div className="cpa-kv-item">
            <Text variant="caption-2" color="secondary">Server Commit / Build Date</Text>
            <Text variant="body-1" className="cpa-mono">
              {mgmtCaps?.serverCommit ?? '—'} · {mgmtCaps?.buildDate ?? '—'}
            </Text>
          </div>
          <div className="cpa-kv-item">
            <Text variant="caption-2" color="secondary">Server ID</Text>
            <Flex alignItems="center" gap="spacing-1">
              <Text variant="body-1" className="cpa-mono">{serverId ?? 'Unavailable'}</Text>
              {serverId && (
                <Button view="flat" size="xs" onClick={() => void navigator.clipboard?.writeText(serverId)}>
                  <Icon data={Copy} size={12} />
                </Button>
              )}
            </Flex>
          </div>
          <div className="cpa-kv-item">
            <Text variant="caption-2" color="secondary">Plugin Host Support</Text>
            <Label size="xs" theme={mgmtCaps?.supportsPlugin ? 'success' : 'warning'}>
              {mgmtCaps?.supportsPlugin ? 'Supported (X-CPA-SUPPORT-PLUGIN=1)' : 'Disabled (no-plugin binary)'}
            </Label>
          </div>
          <div className="cpa-kv-item">
            <Text variant="caption-2" color="secondary">FinOps Console Release</Text>
            <Text variant="body-1" className="cpa-mono">{CONSOLE_RELEASE_TAG}</Text>
          </div>
          <div className="cpa-kv-item">
            <Text variant="caption-2" color="secondary">Analytics Service Version</Text>
            <Text variant="body-1" className="cpa-mono">{liveHealth?.version ?? 'Not connected'}</Text>
          </div>
        </div>
      </div>

      {/* 16.2: Available /v1/models Catalog (separate from Analytics usage!) */}
      <div className="cpa-panel">
        <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
          <Flex alignItems="center" gap="spacing-1">
            <Icon data={Cpu} size={16} />
            <Text variant="subheader-2">Client-Visible Model Catalog (<span className="cpa-mono">GET /v1/models</span>)</Text>
          </Flex>
          <Button
            view="outlined"
            size="s"
            loading={refreshingCatalog}
            disabled={mgmtCaps?.apiVersion !== 'v8'}
            onClick={() => void handleRefreshCatalog()}
          >
            <Icon data={ArrowsRotateLeft} size={14} />
            Refresh Backend Model Catalog
          </Button>
        </Flex>
        <Text variant="caption-2" color="secondary">
          Queries your inference origin with an explicit Client API Key (management credentials are NEVER sent to <span className="cpa-mono">/v1/models</span>). Displays unused available models independently of Analytics traffic.
        </Text>
        {refreshResult && (
          <Alert theme={refreshResult.includes('failed') ? 'danger' : 'success'} title={refreshResult} />
        )}
        <Flex gap="spacing-2" alignItems="flex-end" wrap="wrap">
          <div className="cpa-field-stack" style={{ flex: '1 1 240px' }}>
            <Text variant="caption-2" color="secondary">Inference Origin</Text>
            <TextInput
              aria-label="Inference Origin"
              value={inferenceOrigin}
              onUpdate={setInferenceOrigin}
              placeholder="https://proxy.example.com"
            />
          </div>
          <div className="cpa-field-stack" style={{ flex: '1 1 240px' }}>
            <Text variant="caption-2" color="secondary">
              Client API Key (optional if inference is open)
            </Text>
            <TextInput
              aria-label="Client API Key"
              type="password"
              value={clientApiKey}
              onUpdate={setClientApiKey}
              placeholder="sk-..."
            />
          </div>
          <Button view="action" size="m" loading={modelsLoading} onClick={() => void handleLoadInferenceModels()}>
            Load /v1/models
          </Button>
        </Flex>
        {modelsError && <Alert theme="warning" title="Unable to query /v1/models" message={modelsError} />}
        <div style={{ maxWidth: 320 }}>
          <TextInput
            size="s"
            placeholder="Search available models or owners…"
            value={modelSearch}
            onUpdate={setModelSearch}
            hasClear
          />
        </div>
        <ConsoleTable
          data={filteredModels}
          loading={modelsLoading && inferenceModels.length === 0}
          emptyMessage="Click 'Load /v1/models' above to query available models from your inference origin."
          columns={[
            { id: 'id', name: 'Model ID', cell: (r) => <span className="cpa-mono">{r.id}</span> },
            { id: 'owner', name: 'Owner / Group', cell: (r) => <Label size="xs" theme="info">{r.owned_by}</Label> },
            {
              id: 'copy',
              name: 'Copy',
              cell: (r) => (
                <Button
                  view="flat"
                  size="xs"
                  onClick={() => {
                    void navigator.clipboard?.writeText(r.id);
                    setCopiedId(r.id);
                  }}
                >
                  <Icon data={Copy} size={12} />
                  {copiedId === r.id ? 'Copied' : 'Copy'}
                </Button>
              ),
            },
          ]}
        />
      </div>

      {/* Per-Channel Backend Model Definitions */}
      <div className="cpa-panel">
        <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
          <Text variant="subheader-2">Channel Model Definitions</Text>
          <Select
            size="s"
            value={[selectedChannel]}
            onUpdate={(v) => setSelectedChannel(v[0] ?? 'claude')}
            options={CHANNEL_OPTIONS.map((c) => ({ value: c, content: c }))}
          />
        </Flex>
        {channelModels.length === 0 ? (
          <Text variant="caption-2" color="secondary">No channel model definitions returned for {selectedChannel}.</Text>
        ) : (
          <Flex gap="spacing-1" wrap="wrap">
            {channelModels.map((m) => (
              <Label key={m} size="xs" theme="normal" className="cpa-mono">{m}</Label>
            ))}
          </Flex>
        )}
      </div>
    </Flex>
  );
};
