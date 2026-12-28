import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Button,
  Dialog,
  Flex,
  Icon,
  Label,
  SegmentedRadioGroup,
  Select,
  Switch,
  Text,
  TextInput,
} from '@gravity-ui/uikit';
import {
  ArrowsRotateLeft,
  ArrowUpRightFromSquare,
  Check,
  Eye,
  Puzzle,
  ShieldCheck,
  TrashBin,
  TriangleExclamation,
  Xmark,
} from '@gravity-ui/icons';
import type { PluginListEntry, PluginListResponse, PluginMenu } from '@cliproxy-finops/analytics-contracts';
import { resolveActiveProxyInstance } from '@cliproxy-finops/api-client';
import { ConsoleTable, StateNotice } from '@cliproxy-finops/ui';
import { useConsole } from '../state/consoleStore';
import { extractConfiguredPluginConfigs } from '../utils/routingBoard';
import { resolveSafePluginPageUrl } from '../utils/parityHelpers';

export { resolveSafePluginPageUrl };

const SENSITIVE_KEY_PATTERN = /key|secret|token|password|credential|auth/i;

function redactConfigForDisplay(cfg: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(cfg)) {
    if (SENSITIVE_KEY_PATTERN.test(k) && typeof v === 'string' && v.trim()) {
      out[k] = '•••••••• (redacted)';
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = redactConfigForDisplay(v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function derivePluginEffectiveStatus(
  plugin: PluginListEntry,
  pluginsEnabled: boolean
): { label: string; theme: 'success' | 'warning' | 'danger' | 'normal' | 'info' } {
  if (!pluginsEnabled) return { label: 'Global plugins off', theme: 'warning' };
  if (plugin.effectiveEnabled && plugin.registered) return { label: 'Active', theme: 'success' };
  if (!plugin.registered && plugin.configured) return { label: 'Configured only', theme: 'info' };
  if (!plugin.enabled) return { label: 'Disabled', theme: 'normal' };
  if (!plugin.registered) return { label: 'Not registered', theme: 'warning' };
  return { label: 'Inactive', theme: 'normal' };
}

interface StorePluginEntry {
  id: string;
  name: string;
  description: string;
  source: string;
  version: string;
  availableVersions: string[];
  author: string;
}

export const PluginsScreen: React.FC = () => {
  const {
    dataMode,
    connection,
    syntheticCatalog,
    mgmtAdapter,
    mgmtCaps,
    liveHealth,
    liveUpstreamAccounts,
    connectionVersion,
    selectedPluginId,
    selectedPluginMenuIndex,
    selectedPluginView,
    setSelectedPluginView,
    openPluginPage,
    clearSelectedPluginPage,
    setRoute,
  } = useConsole();

  const [pluginHealth, setPluginHealth] = useState<Record<string, unknown> | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  const [mgmtServerId, setMgmtServerId] = useState<string>('');
  const [pluginList, setPluginList] = useState<PluginListResponse | null>(null);
  const [pluginConfigs, setPluginConfigs] = useState<Record<string, Record<string, unknown>>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ theme: 'success' | 'info' | 'warning' | 'danger'; text: string } | null>(null);

  // Store state (12.4)
  const [storeLoading, setStoreLoading] = useState(false);
  const [storeError, setStoreError] = useState<string | null>(null);
  const [storeSources, setStoreSources] = useState<Array<{ id?: string; name?: string; status?: string; error?: string }>>([]);
  const [storePlugins, setStorePlugins] = useState<StorePluginEntry[]>([]);
  const [storeQuery, setStoreQuery] = useState('');
  const [installTarget, setInstallTarget] = useState<{ entry: StorePluginEntry; version: string } | null>(null);
  const [installing, setInstalling] = useState(false);

  // Installed plugin lifecycle & schema editor (12.3)
  const [inspectedPlugin, setInspectedPlugin] = useState<PluginListEntry | null>(null);
  const [draftPluginConfig, setDraftPluginConfig] = useState<Record<string, unknown>>({});
  const [savingPluginConfig, setSavingPluginConfig] = useState(false);
  const [toggleTarget, setToggleTarget] = useState<{ plugin: PluginListEntry; nextEnabled: boolean } | null>(null);
  const [uninstallTarget, setUninstallTarget] = useState<PluginListEntry | null>(null);
  const [lifecycleBusy, setLifecycleBusy] = useState(false);

  // Advertised plugin page state (13.1 + 13.2)
  const [activePage, setActivePage] = useState<{
    plugin: PluginListEntry;
    menu: PluginMenu;
    menuIndex: number;
    url: string;
  } | null>(null);
  const [pageUnavailableReason, setPageUnavailableReason] = useState<string | null>(null);

  const loadPlugins = useCallback(async () => {
    if (dataMode !== 'live') {
      const synth: PluginListResponse = {
        pluginsEnabled: true,
        pluginsDir: 'plugins',
        plugins: syntheticCatalog.plugins.map((p) => ({
          id: p.id,
          path: `plugins/${p.id}.so`,
          configured: true,
          registered: true,
          enabled: p.enabled,
          effectiveEnabled: p.enabled,
          supportsOAuth: false,
          supportsQuota: p.id.includes('quota'),
          logo: '',
          configFields: [
            { name: 'priority', type: 'integer', enumValues: [], description: 'Execution priority' },
          ],
          menus: [],
          metadata: {
            name: p.id,
            version: p.version,
            author: 'router-for-me',
            githubRepository: '',
            logo: '',
            configFields: [],
          },
        })),
      };
      setPluginList(synth);
      setPluginConfigs({});
      setPluginHealth(null);
      setConfigError(null);
      setHealthError(null);
      setError(null);
      setLoading(false);
      return;
    }

    if (!mgmtCaps) {
      setPluginList(null);
      setPluginHealth(null);
      setPluginConfigs({});
      setConfigError(null);
      setHealthError(null);
      setError(null);
      setLoading(false);
      return;
    }

    if (!mgmtCaps.supportsPlugin) {
      setPluginList({ pluginsEnabled: false, pluginsDir: 'plugins', plugins: [] });
      setPluginConfigs({});
      setPluginHealth(null);
      setConfigError(null);
      setHealthError(null);
      setError(null);
      setLoading(false);
      return;
    }

    setLoading(true);
    setError(null);
    setConfigError(null);
    setHealthError(null);
    try {
      // 12.2: Track inventory, config, and observer health independently!
      const [listRes, cfgOutcome, healthOutcome, srvOutcome] = await Promise.all([
        mgmtAdapter.listPluginsNormalized(),
        mgmtAdapter
          .getConfig()
          .then((cfg) => ({ ok: true as const, cfg }))
          .catch((err) => ({
            ok: false as const,
            error: err instanceof Error ? err.message : 'Unable to read /config',
          })),
        mgmtAdapter
          .getPluginHealth('finops-usage-observer')
          .then((health) => ({ ok: true as const, health }))
          .catch((err) => ({
            ok: false as const,
            error: err instanceof Error ? err.message : 'Unable to read observer health',
          })),
        mgmtAdapter.getServerId().catch(() => ({ server_id: '', 'server-id': '' })),
      ]);

      setPluginList(listRes);
      if (cfgOutcome.ok) {
        setPluginConfigs(extractConfiguredPluginConfigs(cfgOutcome.cfg));
        setConfigError(null);
      } else {
        setPluginConfigs({});
        setConfigError(cfgOutcome.error);
      }
      if (healthOutcome.ok) {
        setPluginHealth(healthOutcome.health);
        setHealthError(null);
      } else {
        setPluginHealth(null);
        setHealthError(healthOutcome.error);
      }
      setMgmtServerId(String(srvOutcome['server-id'] ?? srvOutcome.server_id ?? '').trim());

      // 13.2: Close obsolete open plugin page if the plugin was disabled or removed
      setActivePage((prev) => {
        if (!prev) return null;
        const stillThere = listRes.plugins.find((p) => p.id === prev.plugin.id);
        if (
          !listRes.pluginsEnabled ||
          !stillThere ||
          !stillThere.effectiveEnabled ||
          !stillThere.menus[prev.menuIndex]
        ) {
          setPageUnavailableReason(
            `Closed plugin page for "${prev.plugin.id}" because the plugin is no longer effectively active or no longer advertises menu #${prev.menuIndex}.`
          );
          return null;
        }
        return prev;
      });
    } catch (err) {
      setPluginList(null);
      setError(err instanceof Error ? err.message : 'Failed to fetch plugins from CLIProxyAPI');
    } finally {
      setLoading(false);
    }
  }, [dataMode, mgmtAdapter, mgmtCaps, syntheticCatalog.plugins]);

  const loadStore = useCallback(async () => {
    if (dataMode !== 'live' || !mgmtCaps || !mgmtCaps.supportsPlugin) return;
    setStoreLoading(true);
    setStoreError(null);
    try {
      const raw = await mgmtAdapter.listPluginStore();
      setStoreSources(raw.sources ?? []);
      const entries: StorePluginEntry[] = (raw.plugins ?? []).map((p) => {
        const versions = Array.isArray(p.versions)
          ? p.versions.map((v) => String(v)).filter(Boolean)
          : p.version
          ? [String(p.version)]
          : [];
        return {
          id: String(p.id ?? ''),
          name: String(p.name ?? p.id ?? ''),
          description: String(p.description ?? ''),
          source: String(p.source ?? 'default'),
          version: String(p.version ?? versions[0] ?? 'latest'),
          availableVersions: versions,
          author: String(p.author ?? ''),
        };
      }).filter((e) => Boolean(e.id));
      setStorePlugins(entries);
    } catch (err) {
      setStoreError(err instanceof Error ? err.message : 'Failed to query plugin store');
    } finally {
      setStoreLoading(false);
    }
  }, [dataMode, mgmtAdapter, mgmtCaps]);

  useEffect(() => {
    setInspectedPlugin(null);
    setActivePage(null);
    setPageUnavailableReason(null);
    void loadPlugins();
  }, [loadPlugins, connectionVersion]);

  useEffect(() => {
    if (selectedPluginView === 'store') {
      void loadStore();
    }
  }, [selectedPluginView, loadStore]);

  // 13.2: Honor deep link `#/plugin-pages/:pluginId/:menuIndex` with effective-state check & explicit error!
  useEffect(() => {
    if (!selectedPluginId || !pluginList) return;
    const found = pluginList.plugins.find((p) => p.id === selectedPluginId);
    if (!found) {
      setActivePage(null);
      setPageUnavailableReason(`Plugin "${selectedPluginId}" is not installed on this CLIProxyAPI server.`);
      return;
    }
    if (!pluginList.pluginsEnabled || !found.effectiveEnabled) {
      setActivePage(null);
      setPageUnavailableReason(
        `Plugin "${found.metadata?.name || found.id}" is currently inactive or disabled; its resource page cannot be opened.`
      );
      return;
    }
    if (selectedPluginMenuIndex != null) {
      const menu = found.menus[selectedPluginMenuIndex];
      if (!menu) {
        setActivePage(null);
        setPageUnavailableReason(
          `Menu index ${selectedPluginMenuIndex} is not advertised by "${found.id}".`
        );
        return;
      }
      const url = resolveSafePluginPageUrl(mgmtAdapter.getBaseUrl(), found.id, menu);
      if (url) {
        setPageUnavailableReason(null);
        setActivePage({ plugin: found, menu, menuIndex: selectedPluginMenuIndex, url });
      } else {
        setActivePage(null);
        setPageUnavailableReason(
          `Menu path "${menu.path}" for "${found.id}" failed origin/path safety validation.`
        );
      }
    } else {
      setInspectedPlugin(found);
      setDraftPluginConfig({ ...(pluginConfigs[found.id] ?? {}) });
    }
  }, [selectedPluginId, selectedPluginMenuIndex, pluginList, mgmtAdapter, pluginConfigs]);

  // 12.2: Match analytics collector strictly to the bound proxy instance (NEVER substitute collectors[0] from another proxy!)
  const matchedCollector = useMemo(() => {
    const collectors = liveHealth?.collectors ?? [];
    if (collectors.length === 0) return null;
    const obsCfg = pluginConfigs['finops-usage-observer'] ?? {};
    const fromCfg = typeof obsCfg.proxy_instance_id === 'string' ? obsCfg.proxy_instance_id.trim() : '';
    const bindingStorageKey = `cpa_proxy_instance_binding::${connection.proxyBaseUrl || 'local'}`;
    const explicitBinding =
      typeof window !== 'undefined' ? window.sessionStorage.getItem(bindingStorageKey) ?? '' : '';
    const resolved = resolveActiveProxyInstance({
      explicitInstanceId: explicitBinding,
      managementPluginInstanceId: fromCfg,
      managementServerId: mgmtServerId,
      collectorInstanceIds: collectors.map((c) => c.proxy_instance_id),
      accountInstanceIds: liveUpstreamAccounts.map((a) => a.proxy_instance_id),
    });
    if (resolved.status !== 'resolved' || !resolved.instanceId) return null;
    return collectors.find((c) => c.proxy_instance_id === resolved.instanceId) ?? null;
  }, [liveHealth, pluginConfigs, connection.proxyBaseUrl, mgmtServerId, liveUpstreamAccounts]);

  const rows = useMemo(() => {
    const enabledGlobal = pluginList?.pluginsEnabled ?? true;
    return (pluginList?.plugins ?? []).map((p) => {
      const cfg = pluginConfigs[p.id] ?? {};
      const priority = typeof cfg.priority === 'number' ? cfg.priority : null;
      return {
        plugin: p,
        id: p.id,
        displayName: p.metadata?.name || p.id,
        version: p.metadata?.version || '—',
        configuredPriority: priority,
        effective: derivePluginEffectiveStatus(p, enabledGlobal),
        isEffectivelyActive: enabledGlobal && p.effectiveEnabled && p.registered,
        config: cfg,
      };
    });
  }, [pluginList, pluginConfigs]);

  const openInspector = (plugin: PluginListEntry) => {
    setInspectedPlugin(plugin);
    setDraftPluginConfig({ ...(pluginConfigs[plugin.id] ?? {}) });
  };

  const handleSavePluginConfig = async () => {
    if (!inspectedPlugin) return;
    setSavingPluginConfig(true);
    try {
      const merged = { ...(pluginConfigs[inspectedPlugin.id] ?? {}), ...draftPluginConfig };
      await mgmtAdapter.putPluginConfig(inspectedPlugin.id, merged);
      setNotice({
        theme: 'success',
        text: `Saved configuration for "${inspectedPlugin.id}" (untouched fields preserved). Restart CLIProxyAPI if the plugin reads settings at boot.`,
      });
      await loadPlugins();
    } catch (err) {
      setNotice({
        theme: 'danger',
        text: `Failed to save plugin config: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setSavingPluginConfig(false);
    }
  };

  const handleConfirmToggle = async () => {
    if (!toggleTarget) return;
    setLifecycleBusy(true);
    try {
      await mgmtAdapter.updatePluginEnabled(toggleTarget.plugin.id, toggleTarget.nextEnabled);
      setNotice({
        theme: 'success',
        text: `${toggleTarget.nextEnabled ? 'Enabled' : 'Disabled'} plugin "${toggleTarget.plugin.id}".`,
      });
      setToggleTarget(null);
      await loadPlugins();
    } catch (err) {
      setNotice({ theme: 'danger', text: err instanceof Error ? err.message : 'Failed to toggle plugin' });
    } finally {
      setLifecycleBusy(false);
    }
  };

  const handleConfirmUninstall = async () => {
    if (!uninstallTarget) return;
    setLifecycleBusy(true);
    try {
      await mgmtAdapter.deletePlugin(uninstallTarget.id);
      setNotice({
        theme: 'success',
        text: `Uninstalled plugin "${uninstallTarget.id}". Note: immutable container deployments may require updating your mounted plugins volume or image.`,
      });
      setUninstallTarget(null);
      setInspectedPlugin(null);
      await loadPlugins();
    } catch (err) {
      setNotice({ theme: 'danger', text: err instanceof Error ? err.message : 'Failed to uninstall plugin' });
    } finally {
      setLifecycleBusy(false);
    }
  };

  const handleConfirmInstall = async () => {
    if (!installTarget) return;
    setInstalling(true);
    try {
      await mgmtAdapter.installPluginFromStore(installTarget.entry.id, {
        source: installTarget.entry.source,
        version: installTarget.version,
      });
      setNotice({
        theme: 'success',
        text: `Installed "${installTarget.entry.name}" (${installTarget.version} from ${installTarget.entry.source}).`,
      });
      setInstallTarget(null);
      await loadPlugins();
    } catch (err) {
      setNotice({
        theme: 'danger',
        text: `Install failed for "${installTarget.entry.id}" (active version preserved): ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setInstalling(false);
    }
  };

  if (dataMode === 'live' && !mgmtCaps) {
    return (
      <StateNotice
        kind="permission_denied"
        title="Proxy Management Disconnected"
        description="Connect a CLIProxyAPI management key in Settings to inspect and manage native plugins and Usage Observer health."
        actionLabel="Open Settings"
        onAction={() => setRoute('settings')}
      />
    );
  }

  // 12.1: Explicit capability gate when binary was compiled without plugin host (`X-CPA-SUPPORT-PLUGIN: 0`)
  if (dataMode === 'live' && mgmtCaps && !mgmtCaps.supportsPlugin) {
    return (
      <Flex direction="column" gap="spacing-3">
        <Text variant="header-2">Native Plugins &amp; Store</Text>
        <Alert
          theme="warning"
          title="Plugin host not supported on this CLIProxyAPI binary"
          message="The connected proxy advertised X-CPA-SUPPORT-PLUGIN=0 (built without CGO/plugin host support). Plugin inventory, store installation, and native observer endpoints are unavailable on this server."
        />
      </Flex>
    );
  }

  const metricValue = (fromHealth: unknown, fromMatchedCollector: unknown, fallback = 'Unknown'): string => {
    if (fromHealth !== undefined && fromHealth !== null) return String(fromHealth);
    if (fromMatchedCollector !== undefined && fromMatchedCollector !== null) return String(fromMatchedCollector);
    return fallback;
  };

  const reportingStatus = String(
    pluginHealth?.financial_reporting_status ??
      matchedCollector?.financial_reporting_status ??
      (dataMode === 'live' ? 'unknown' : 'complete')
  );

  const filteredStorePlugins = storePlugins.filter((p) => {
    const q = storeQuery.trim().toLowerCase();
    if (!q) return true;
    return `${p.id} ${p.name} ${p.description} ${p.source} ${p.author}`.toLowerCase().includes(q);
  });

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
        <Flex direction="column" gap="spacing-half">
          <Text variant="header-2">Native Plugins, Store &amp; Usage Observer Health</Text>
          <Text variant="body-1" color="secondary">
            Manage installed CLIProxyAPI native plugins, schema-driven settings, advertised UI pages, and store releases
          </Text>
        </Flex>
        <Flex alignItems="center" gap="spacing-2" wrap="wrap">
          <SegmentedRadioGroup
            size="s"
            value={selectedPluginView}
            onUpdate={(v) => setSelectedPluginView(v as 'installed' | 'store')}
          >
            <SegmentedRadioGroup.Option value="installed">Installed ({rows.length})</SegmentedRadioGroup.Option>
            <SegmentedRadioGroup.Option value="store">Plugin Store</SegmentedRadioGroup.Option>
          </SegmentedRadioGroup>
          {pluginList && (
            <Label size="s" theme={pluginList.pluginsEnabled ? 'success' : 'warning'}>
              {pluginList.pluginsEnabled ? 'Plugins Enabled' : 'Plugins Disabled Globally'}
              {pluginList.pluginsDir ? ` · ${pluginList.pluginsDir}` : ''}
            </Label>
          )}
          <Button
            view="outlined"
            size="s"
            loading={selectedPluginView === 'store' ? storeLoading : loading}
            onClick={() => void (selectedPluginView === 'store' ? loadStore() : loadPlugins())}
          >
            <Icon data={ArrowsRotateLeft} size={14} />
            Refresh
          </Button>
        </Flex>
      </Flex>

      {notice && <Alert theme={notice.theme} title={notice.text} />}
      {configError && (
        <Alert
          theme="warning"
          title="Plugin configuration read failed"
          message={`${configError}. Plugin inventory remains visible; stored config values are marked unavailable.`}
        />
      )}
      {healthError && (
        <Alert
          theme="warning"
          title="Usage Observer health endpoint unavailable or denied"
          message={`${healthError}. Live observer counters are shown as Unknown unless matched directly to this bound proxy instance.`}
        />
      )}
      {pageUnavailableReason && (
        <Alert
          theme="warning"
          title="Plugin Resource Page Unavailable"
          message={pageUnavailableReason}
          actions={
            <Alert.Action
              onClick={() => {
                setPageUnavailableReason(null);
                clearSelectedPluginPage();
              }}
            >
              Dismiss
            </Alert.Action>
          }
        />
      )}

      {/* Usage Observer Collector Health Strip — NEVER substitutes another proxy's collector or fake 0 drops (12.2)! */}
      <div className="cpa-metric-strip">
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">FINANCIAL REPORTING STATUS</Text>
          <Label
            theme={
              reportingStatus === 'incomplete'
                ? 'danger'
                : reportingStatus === 'complete'
                ? 'success'
                : 'warning'
            }
            size="s"
            icon={<Icon data={ShieldCheck} size={14} />}
          >
            {reportingStatus.toUpperCase()}
          </Label>
          <Text variant="caption-2" color="secondary">
            Source: {pluginHealth ? 'Live observer /health' : matchedCollector ? `Matched collector (${matchedCollector.proxy_instance_id})` : 'Unavailable'}
          </Text>
        </div>
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">RING BUFFER / PENDING</Text>
          <Text variant="header-2" className="cpa-num">
            {metricValue(pluginHealth?.buffer_depth, matchedCollector?.buffer_depth, 'Unknown')}
            {pluginHealth?.buffer_capacity != null ? ` / ${pluginHealth.buffer_capacity}` : ''}
          </Text>
          <Text variant="caption-2" color="secondary">
            Pending: {metricValue(pluginHealth?.events_pending, matchedCollector?.events_pending, 'Unknown')}
          </Text>
        </div>
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">OUTAGE SPOOL BYTES</Text>
          <Text variant="header-2" className="cpa-num">
            {metricValue(pluginHealth?.spool_bytes, matchedCollector?.spool_bytes, 'Unknown')}
          </Text>
        </div>
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">DROPPED / REJECTED</Text>
          <Text variant="header-2" className="cpa-num">
            {metricValue(pluginHealth?.events_dropped, matchedCollector?.events_dropped, 'Unknown')} /{' '}
            {metricValue(pluginHealth?.events_rejected, matchedCollector?.events_rejected, 'Unknown')}
          </Text>
          <Text variant="caption-2" color="secondary">
            Persisted: {metricValue(pluginHealth?.events_persisted, matchedCollector?.events_persisted ?? matchedCollector?.events_accepted, 'Unknown')}
          </Text>
        </div>
      </div>

      {selectedPluginView === 'store' ? (
        <div className="cpa-panel" data-testid="plugin-store-view">
          <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
            <Flex direction="column" gap="spacing-half">
              <Text variant="subheader-2">CLIProxyAPI Plugin Store</Text>
              <Text variant="caption-2" color="secondary">
                Browse plugin catalog sources, pin specific versions, and install into CLIProxyAPI&apos;s plugins directory. Immutable containers require persistent volume mounts for plugin binaries.
              </Text>
            </Flex>
            <div style={{ minWidth: 240 }}>
              <TextInput
                size="s"
                placeholder="Search store plugins or sources…"
                value={storeQuery}
                onUpdate={setStoreQuery}
                hasClear
              />
            </div>
          </Flex>
          {storeSources.length > 0 && (
            <Flex gap="spacing-1" wrap="wrap">
              {storeSources.map((s, idx) => (
                <Label key={idx} size="xs" theme={s.error ? 'danger' : 'info'}>
                  Source: {s.name || s.id || `#${idx + 1}`} ({s.status || (s.error ? 'error' : 'ready')})
                </Label>
              ))}
            </Flex>
          )}
          {storeError ? (
            <Alert theme="danger" title="Failed to load plugin store" message={storeError} />
          ) : (
            <ConsoleTable
              data={filteredStorePlugins}
              loading={storeLoading && storePlugins.length === 0}
              emptyMessage="No plugin store entries returned by CLIProxyAPI."
              columns={[
                {
                  id: 'plugin',
                  name: 'Plugin',
                  cell: (p) => (
                    <Flex direction="column">
                      <Flex alignItems="center" gap="spacing-1">
                        <Text variant="body-1">{p.name}</Text>
                        <Label size="xs" theme="info">{p.source}</Label>
                      </Flex>
                      <Text variant="caption-2" color="secondary">{p.description || p.id}</Text>
                    </Flex>
                  ),
                },
                { id: 'ver', name: 'Available Version', cell: (p) => <span className="cpa-mono">{p.version}</span> },
                {
                  id: 'installed',
                  name: 'Status',
                  cell: (p) => {
                    const inst = pluginList?.plugins.find((x) => x.id === p.id);
                    return inst ? (
                      <Label size="xs" theme="success">Installed ({inst.metadata?.version || 'active'})</Label>
                    ) : (
                      <Label size="xs" theme="normal">Available</Label>
                    );
                  },
                },
                {
                  id: 'install',
                  name: 'Action',
                  cell: (p) => (
                    <Button
                      view="action"
                      size="xs"
                      onClick={() => setInstallTarget({ entry: p, version: p.version })}
                    >
                      Install / Pin
                    </Button>
                  ),
                },
              ]}
            />
          )}
        </div>
      ) : error ? (
        <Alert
          theme="danger"
          title="Failed to load plugin inventory"
          message={error}
          actions={<Alert.Action onClick={() => void loadPlugins()}>Retry</Alert.Action>}
        />
      ) : loading && !pluginList ? (
        <StateNotice
          kind="loading"
          title="Loading installed plugins..."
          description="Querying CLIProxyAPI /plugins and plugin configuration metadata."
        />
      ) : rows.length === 0 ? (
        <StateNotice
          kind="empty"
          title="No Native Plugins Installed"
          description="Install a CLIProxyAPI native plugin in the server plugins directory or open the Plugin Store tab."
        />
      ) : (
        <div className="cpa-panel">
          <ConsoleTable
            data={rows}
            emptyMessage="No plugins found."
            columns={[
              {
                id: 'name',
                name: 'Plugin',
                cell: (r) => (
                  <Flex direction="column">
                    <Text variant="body-1">{r.displayName}</Text>
                    <Text variant="caption-2" color="secondary" className="cpa-mono">
                      {r.id} · v{r.version}
                      {r.plugin.metadata?.author ? ` · ${r.plugin.metadata.author}` : ''}
                    </Text>
                  </Flex>
                ),
              },
              {
                id: 'state',
                name: 'Effective State',
                cell: (r) => (
                  <Flex alignItems="center" gap="spacing-1" wrap="wrap">
                    <Label size="xs" theme={r.effective.theme}>
                      {r.effective.label}
                    </Label>
                    {r.configuredPriority != null && (
                      <Label size="xs" theme="info">
                        Priority {r.configuredPriority}
                      </Label>
                    )}
                  </Flex>
                ),
              },
              {
                id: 'caps',
                name: 'Capabilities',
                cell: (r) => (
                  <Flex alignItems="center" gap="spacing-1" wrap="wrap">
                    {r.plugin.registered && <Label size="xs" theme="normal">Registered</Label>}
                    {r.plugin.supportsQuota && (
                      <Label size="xs" theme="info">
                        Quota{r.plugin.quotaProvider ? `: ${r.plugin.quotaProvider}` : ''}
                      </Label>
                    )}
                    {r.plugin.supportsOAuth && (
                      <Label size="xs" theme="info">
                        OAuth{r.plugin.oauthProvider ? `: ${r.plugin.oauthProvider}` : ''}
                      </Label>
                    )}
                    {r.plugin.configFields.length > 0 && (
                      <Label size="xs" theme="normal">
                        {r.plugin.configFields.length} config field(s)
                      </Label>
                    )}
                    {r.plugin.menus.length > 0 ? (
                      <Label size="xs" theme={r.isEffectivelyActive ? 'success' : 'normal'}>
                        {r.plugin.menus.length} UI page(s)
                      </Label>
                    ) : (
                      <Label size="xs" theme="normal">Native details</Label>
                    )}
                  </Flex>
                ),
              },
              {
                id: 'actions',
                name: 'Actions',
                cell: (r) => (
                  <Flex alignItems="center" gap="spacing-1" wrap="wrap">
                    <Button
                      view="outlined"
                      size="xs"
                      onClick={() => openInspector(r.plugin)}
                      data-testid={`plugin-details-btn-${r.id}`}
                    >
                      <Icon data={Eye} size={12} />
                      Details / Settings
                    </Button>
                    {dataMode === 'live' && mgmtCaps?.apiVersion === 'v8' && (
                      <Button
                        view="outlined"
                        size="xs"
                        onClick={() => setToggleTarget({ plugin: r.plugin, nextEnabled: !r.plugin.enabled })}
                      >
                        {r.plugin.enabled ? 'Disable' : 'Enable'}
                      </Button>
                    )}
                    {/* 13.2: Only render menu launch buttons when plugin is effectively active! */}
                    {r.isEffectivelyActive &&
                      r.plugin.menus.map((m, idx) => {
                        const url = resolveSafePluginPageUrl(mgmtAdapter.getBaseUrl(), r.id, m);
                        if (!url) return null;
                        return (
                          <Button
                            key={`${r.id}-menu-${idx}`}
                            view="action"
                            size="xs"
                            onClick={() => {
                              setPageUnavailableReason(null);
                              setActivePage({ plugin: r.plugin, menu: m, menuIndex: idx, url });
                              openPluginPage(r.id, idx);
                            }}
                            data-testid={`plugin-page-btn-${r.id}-${idx}`}
                          >
                            <Icon data={ArrowUpRightFromSquare} size={12} />
                            {m.menu || `Page ${idx + 1}`}
                          </Button>
                        );
                      })}
                  </Flex>
                ),
              },
            ]}
          />
        </div>
      )}

      {/* Isolated Advertised Plugin Page Viewer */}
      {activePage && (
        <div className="cpa-panel" data-testid="plugin-advertised-page-viewer">
          <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
            <Flex alignItems="center" gap="spacing-2">
              <Icon data={Puzzle} size={16} />
              <Text variant="subheader-2">
                {activePage.plugin.metadata?.name || activePage.plugin.id} — {activePage.menu.menu || activePage.menu.path}
              </Text>
              <Label size="xs" theme="warning">Sandboxed Plugin UI</Label>
            </Flex>
            <Button
              view="flat"
              size="xs"
              onClick={() => {
                setActivePage(null);
                clearSelectedPluginPage();
                setSelectedPluginView('installed');
              }}
            >
              <Icon data={Xmark} size={14} />
              Close Page
            </Button>
          </Flex>
          <Alert
            theme="warning"
            title="Plugin resource isolation notice"
            message={`Serving ${activePage.url} inside a sandboxed iframe without parent DOM access.`}
          />
          <iframe
            title={`Plugin page ${activePage.plugin.id}`}
            src={activePage.url}
            sandbox="allow-scripts allow-forms"
            referrerPolicy="no-referrer"
            style={{
              width: '100%',
              minHeight: 460,
              border: '1px solid var(--g-color-line-generic)',
              borderRadius: 'var(--g-border-radius-s)',
              backgroundColor: 'var(--g-color-base-background)',
            }}
          />
        </div>
      )}

      {/* Native Plugin Details + Schema-Driven Settings Editor Drawer (12.3) */}
      {inspectedPlugin && (
        <div
          className="cpa-drawer-overlay"
          role="dialog"
          aria-modal="true"
          aria-label={`Plugin details: ${inspectedPlugin.id}`}
          onClick={(e) => {
            if (e.target === e.currentTarget) setInspectedPlugin(null);
          }}
        >
          <div className="cpa-drawer" data-testid="plugin-native-details-drawer">
            <div className="cpa-drawer-header">
              <Flex direction="column" gap="spacing-half">
                <Text variant="subheader-2">
                  {inspectedPlugin.metadata?.name || inspectedPlugin.id}
                </Text>
                <Text variant="caption-2" color="secondary" className="cpa-mono">
                  {inspectedPlugin.id}
                  {inspectedPlugin.metadata?.version ? ` · v${inspectedPlugin.metadata.version}` : ''}
                </Text>
              </Flex>
              <Button view="flat" size="s" aria-label="Close plugin details" onClick={() => setInspectedPlugin(null)}>
                <Icon data={Xmark} size={16} />
              </Button>
            </div>
            <div className="cpa-drawer-body">
              <Flex gap="spacing-1" wrap="wrap" alignItems="center">
                <Label size="s" theme={derivePluginEffectiveStatus(inspectedPlugin, pluginList?.pluginsEnabled ?? true).theme}>
                  {derivePluginEffectiveStatus(inspectedPlugin, pluginList?.pluginsEnabled ?? true).label}
                </Label>
                <Label size="s" theme="normal">Registered: {inspectedPlugin.registered ? 'Yes' : 'No'}</Label>
                <Label size="s" theme="normal">Configured: {inspectedPlugin.configured ? 'Yes' : 'No'}</Label>
              </Flex>

              {inspectedPlugin.menus.length === 0 && (
                <Alert
                  theme="info"
                  title="No custom UI page advertised"
                  message="This plugin does not advertise custom UI menus. Its metadata, capabilities, and settings editor are displayed natively below."
                />
              )}

              {/* Dynamic Schema-Driven Settings Form (12.3) */}
              {inspectedPlugin.configFields.length > 0 && dataMode === 'live' && mgmtCaps?.apiVersion === 'v8' && (
                <Flex direction="column" gap="spacing-2" className="cpa-panel">
                  <Text variant="subheader-1">Edit Plugin Settings (Untouched Fields Preserved)</Text>
                  {inspectedPlugin.configFields.map((field) => {
                    const currentVal = draftPluginConfig[field.name];
                    const isBool = field.type.toLowerCase().includes('bool');
                    const isInt = field.type.toLowerCase().includes('int') || field.type.toLowerCase().includes('num');
                    const isSecret = SENSITIVE_KEY_PATTERN.test(field.name);
                    if (isBool) {
                      return (
                        <Switch
                          key={field.name}
                          checked={Boolean(currentVal)}
                          onUpdate={(checked) =>
                            setDraftPluginConfig((prev) => ({ ...prev, [field.name]: checked }))
                          }
                        >
                          {field.name}{field.description ? ` — ${field.description}` : ''}
                        </Switch>
                      );
                    }
                    if (field.enumValues.length > 0) {
                      return (
                        <Select
                          key={field.name}
                          label={field.name}
                          value={currentVal != null ? [String(currentVal)] : []}
                          onUpdate={(v) =>
                            setDraftPluginConfig((prev) => ({ ...prev, [field.name]: v[0] ?? '' }))
                          }
                          options={field.enumValues.map((e) => ({ value: e, content: e }))}
                        />
                      );
                    }
                    return (
                      <TextInput
                        key={field.name}
                        label={field.name}
                        type={isSecret ? 'password' : isInt ? 'number' : 'text'}
                        placeholder={field.description || field.type}
                        value={currentVal != null ? String(currentVal) : ''}
                        onUpdate={(v) =>
                          setDraftPluginConfig((prev) => ({
                            ...prev,
                            [field.name]: isInt ? (v.trim() === '' ? undefined : Number(v)) : v,
                          }))
                        }
                      />
                    );
                  })}
                  <Flex gap="spacing-2" wrap="wrap">
                    <Button
                      view="action"
                      size="s"
                      loading={savingPluginConfig}
                      onClick={() => void handleSavePluginConfig()}
                    >
                      <Icon data={Check} size={14} />
                      Save Plugin Settings
                    </Button>
                    <Button
                      view="outlined-danger"
                      size="s"
                      onClick={() => setUninstallTarget(inspectedPlugin)}
                    >
                      <Icon data={TrashBin} size={14} />
                      Uninstall Plugin
                    </Button>
                  </Flex>
                </Flex>
              )}

              <Flex direction="column" gap="spacing-2">
                <Text variant="subheader-1">Stored Plugin Config (Redacted)</Text>
                <pre className="cpa-mono" style={{ margin: 0, fontSize: 12, overflow: 'auto' }}>
                  {JSON.stringify(
                    redactConfigForDisplay(pluginConfigs[inspectedPlugin.id] ?? {}),
                    null,
                    2
                  )}
                </pre>
              </Flex>
            </div>
          </div>
        </div>
      )}

      {/* Enable / Disable Confirmation (12.3) */}
      <Dialog open={Boolean(toggleTarget)} onOpenChange={(o) => !o && setToggleTarget(null)}>
        <Dialog.Header caption={`${toggleTarget?.nextEnabled ? 'Enable' : 'Disable'} Plugin`} />
        <Dialog.Body>
          <Text variant="body-1">
            {toggleTarget?.nextEnabled ? 'Enable' : 'Disable'} native plugin{' '}
            <span className="cpa-mono">{toggleTarget?.plugin.id}</span>? Changes persist in CLIProxyAPI config; some plugins may require a process restart to take full effect.
          </Text>
        </Dialog.Body>
        <Dialog.Footer
          onClickButtonCancel={() => setToggleTarget(null)}
          onClickButtonApply={() => void handleConfirmToggle()}
          propsButtonApply={{ loading: lifecycleBusy }}
          textButtonCancel="Cancel"
          textButtonApply={toggleTarget?.nextEnabled ? 'Enable' : 'Disable'}
        />
      </Dialog>

      {/* Uninstall Confirmation (12.3) */}
      <Dialog open={Boolean(uninstallTarget)} onOpenChange={(o) => !o && setUninstallTarget(null)}>
        <Dialog.Header caption={`Uninstall Plugin — ${uninstallTarget?.id ?? ''}`} />
        <Dialog.Body>
          <Alert
            theme="warning"
            title="Binary removal & container persistence notice"
            message={`Uninstalling "${uninstallTarget?.id}" removes its binary from the server plugins directory. A restart of CLIProxyAPI may be required to unload the active binary.`}
            icon={<Icon data={TriangleExclamation} size={16} />}
          />
        </Dialog.Body>
        <Dialog.Footer
          onClickButtonCancel={() => setUninstallTarget(null)}
          onClickButtonApply={() => void handleConfirmUninstall()}
          propsButtonApply={{ loading: lifecycleBusy, view: 'outlined-danger' }}
          textButtonCancel="Cancel"
          textButtonApply="Uninstall"
        />
      </Dialog>

      {/* Store Install / Version Pin Confirmation (12.4) */}
      <Dialog open={Boolean(installTarget)} maxWidth="s" onOpenChange={(o) => !o && setInstallTarget(null)}>
        <Dialog.Header caption={`Install Plugin — ${installTarget?.entry.name ?? ''}`} />
        <Dialog.Body>
          <Flex direction="column" gap="spacing-2" className="cpa-dialog-body-stack">
            <Text variant="body-1">
              Source: <span className="cpa-mono">{installTarget?.entry.source}</span>
            </Text>
            <Select
              label="Version"
              value={installTarget ? [installTarget.version] : []}
              onUpdate={(v) =>
                setInstallTarget((prev) => (prev ? { ...prev, version: v[0] ?? prev.version } : null))
              }
              options={(installTarget?.entry.availableVersions ?? [installTarget?.version ?? 'latest']).map((v) => ({
                value: v,
                content: v,
              }))}
            />
            <Text variant="caption-2" color="secondary">
              If installation fails, any previously installed plugin version remains active.
            </Text>
          </Flex>
        </Dialog.Body>
        <Dialog.Footer
          onClickButtonCancel={() => setInstallTarget(null)}
          onClickButtonApply={() => void handleConfirmInstall()}
          propsButtonApply={{ loading: installing }}
          textButtonCancel="Cancel"
          textButtonApply="Install Release"
        />
      </Dialog>
    </Flex>
  );
};
