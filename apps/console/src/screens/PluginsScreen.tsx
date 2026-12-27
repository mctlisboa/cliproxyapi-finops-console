import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, Button, Flex, Icon, Label, Text } from '@gravity-ui/uikit';
import {
  ArrowsRotateLeft,
  ArrowUpRightFromSquare,
  Eye,
  Puzzle,
  ShieldCheck,
  TriangleExclamation,
  Xmark,
} from '@gravity-ui/icons';
import type { PluginListEntry, PluginListResponse, PluginMenu } from '@cliproxy-finops/analytics-contracts';
import { ConsoleTable, StateNotice } from '@cliproxy-finops/ui';
import { useConsole } from '../state/consoleStore';
import { extractConfiguredPluginConfigs } from '../utils/routingBoard';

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

/**
 * Resolves an advertised plugin menu path strictly to the CLIProxyAPI plugin
 * resource endpoint (`/v0/resource/plugins/<id>/<path>`), rejecting unsafe schemes
 * or path traversal.
 */
export function resolveSafePluginPageUrl(
  baseUrl: string,
  pluginId: string,
  menu: PluginMenu
): string | null {
  const rawPath = (menu.path || '').trim();
  if (!rawPath) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(rawPath) || rawPath.startsWith('//') || rawPath.includes('..')) {
    return null;
  }
  const cleanRel = rawPath.replace(/^\/+/, '');
  const cleanBase = baseUrl.replace(/\/+$/, '');
  return `${cleanBase}/v0/resource/plugins/${encodeURIComponent(pluginId)}/${cleanRel}`;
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

export const PluginsScreen: React.FC = () => {
  const {
    dataMode,
    syntheticCatalog,
    mgmtAdapter,
    mgmtCaps,
    liveHealth,
    connectionVersion,
    selectedPluginId,
    selectedPluginMenuIndex,
    clearSelectedPluginPage,
    setRoute,
  } = useConsole();

  const [pluginHealth, setPluginHealth] = useState<Record<string, unknown> | null>(null);
  const [pluginList, setPluginList] = useState<PluginListResponse | null>(null);
  const [pluginConfigs, setPluginConfigs] = useState<Record<string, Record<string, unknown>>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [inspectedPlugin, setInspectedPlugin] = useState<PluginListEntry | null>(null);
  const [activePage, setActivePage] = useState<{
    plugin: PluginListEntry;
    menu: PluginMenu;
    url: string;
  } | null>(null);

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
      setError(null);
      setLoading(false);
      return;
    }

    if (!mgmtCaps) {
      setPluginList(null);
      setPluginHealth(null);
      setPluginConfigs({});
      setError(null);
      setLoading(false);
      return;
    }

    setLoading(true);
    setError(null);
    try {
      const [listRes, cfgRes, healthRes] = await Promise.all([
        mgmtAdapter.listPluginsNormalized(),
        mgmtAdapter.getConfig().catch(() => ({})),
        mgmtAdapter.getPluginHealth('finops-usage-observer').catch(() => null),
      ]);
      setPluginList(listRes);
      setPluginConfigs(extractConfiguredPluginConfigs(cfgRes));
      setPluginHealth(healthRes);
    } catch (err) {
      setPluginList(null);
      setError(err instanceof Error ? err.message : 'Failed to fetch plugins from CLIProxyAPI');
    } finally {
      setLoading(false);
    }
  }, [dataMode, mgmtAdapter, mgmtCaps, syntheticCatalog.plugins]);

  useEffect(() => {
    setInspectedPlugin(null);
    setActivePage(null);
    void loadPlugins();
  }, [loadPlugins, connectionVersion]);

  // Honor deep link `#/plugin-pages/:pluginId/:menuIndex` once plugins are loaded
  useEffect(() => {
    if (!selectedPluginId || !pluginList) return;
    const found = pluginList.plugins.find((p) => p.id === selectedPluginId);
    if (!found) return;
    if (selectedPluginMenuIndex != null && found.menus[selectedPluginMenuIndex]) {
      const menu = found.menus[selectedPluginMenuIndex];
      const url = resolveSafePluginPageUrl(mgmtAdapter.getBaseUrl(), found.id, menu);
      if (url) {
        setActivePage({ plugin: found, menu, url });
      } else {
        setInspectedPlugin(found);
      }
    } else {
      setInspectedPlugin(found);
    }
    clearSelectedPluginPage();
  }, [selectedPluginId, selectedPluginMenuIndex, pluginList, mgmtAdapter, clearSelectedPluginPage]);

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
        config: cfg,
      };
    });
  }, [pluginList, pluginConfigs]);

  if (dataMode === 'live' && !mgmtCaps) {
    return (
      <StateNotice
        kind="permission_denied"
        title="Proxy Management Disconnected"
        description="Connect a CLIProxyAPI management key in Settings to inspect installed native plugins, configuration schemas, and Usage Observer health."
        actionLabel="Open Settings"
        onAction={() => setRoute('settings')}
      />
    );
  }

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
        <Flex direction="column" gap="spacing-half">
          <Text variant="header-2">Native Plugins &amp; Usage Observer Health</Text>
          <Text variant="body-1" color="secondary">
            CLIProxyAPI native plugins, advertised capabilities, config schemas, and Usage Observer telemetry health
          </Text>
        </Flex>
        <Flex alignItems="center" gap="spacing-2">
          {pluginList && (
            <Label size="s" theme={pluginList.pluginsEnabled ? 'success' : 'warning'}>
              {pluginList.pluginsEnabled ? 'Plugins Enabled' : 'Plugins Disabled Globally'}
              {pluginList.pluginsDir ? ` · ${pluginList.pluginsDir}` : ''}
            </Label>
          )}
          <Button view="outlined" size="s" loading={loading} onClick={() => void loadPlugins()}>
            <Icon data={ArrowsRotateLeft} size={14} />
            Refresh
          </Button>
        </Flex>
      </Flex>

      {/* Usage Observer Collector Health Strip */}
      <div className="cpa-metric-strip">
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">FINANCIAL REPORTING STATUS</Text>
          <Label
            theme={
              String(pluginHealth?.financial_reporting_status ?? liveHealth?.financial_reporting_status ?? (dataMode === 'live' ? 'unknown' : 'complete')) === 'incomplete'
                ? 'danger'
                : String(pluginHealth?.financial_reporting_status ?? liveHealth?.financial_reporting_status ?? (dataMode === 'live' ? 'unknown' : 'complete')) === 'complete'
                ? 'success'
                : 'warning'
            }
            size="s"
            icon={<Icon data={ShieldCheck} size={14} />}
          >
            {String(pluginHealth?.financial_reporting_status ?? liveHealth?.financial_reporting_status ?? (dataMode === 'live' ? 'unknown' : 'complete')).toUpperCase()}
          </Label>
          <Text variant="caption-2" color="secondary">
            Persisted Completeness:{' '}
            {pluginHealth?.completeness_pct != null
              ? `${Number(pluginHealth.completeness_pct).toFixed(4)}%`
              : liveHealth?.collection_completeness_pct != null
              ? `${Number(liveHealth.collection_completeness_pct).toFixed(4)}%`
              : 'Unknown'}
          </Text>
        </div>
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">RING BUFFER / PENDING</Text>
          <Text variant="header-2" className="cpa-num">
            {String(pluginHealth?.buffer_depth ?? liveHealth?.collectors?.[0]?.buffer_depth ?? 0)} / {String(pluginHealth?.buffer_capacity ?? 16384)}
          </Text>
          <Text variant="caption-2" color="secondary">
            Pending: {String(pluginHealth?.events_pending ?? liveHealth?.collectors?.[0]?.events_pending ?? 0)}
          </Text>
        </div>
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">OUTAGE SPOOL BYTES</Text>
          <Text variant="header-2" className="cpa-num">
            {String(pluginHealth?.spool_bytes ?? liveHealth?.collectors?.[0]?.spool_bytes ?? 0)} B
          </Text>
        </div>
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">DROPPED / REJECTED</Text>
          <Text variant="header-2" className="cpa-num">
            {String(pluginHealth?.events_dropped ?? liveHealth?.collectors?.[0]?.events_dropped ?? 0)} / {String(pluginHealth?.events_rejected ?? liveHealth?.collectors?.[0]?.events_rejected ?? 0)}
          </Text>
          <Text variant="caption-2" color="secondary">
            Persisted: {String(pluginHealth?.events_persisted ?? liveHealth?.collectors?.[0]?.events_persisted ?? liveHealth?.collectors?.[0]?.events_accepted ?? 0)}
          </Text>
        </div>
      </div>

      {/* Explicit Error / Loading / Empty / Loaded States */}
      {error ? (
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
          description="Install a CLIProxyAPI native plugin (such as finops-usage-observer or quota-aware) in the server plugins directory to manage it here."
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
                      <Label size="xs" theme="success">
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
                      onClick={() => setInspectedPlugin(r.plugin)}
                      data-testid={`plugin-details-btn-${r.id}`}
                    >
                      <Icon data={Eye} size={12} />
                      Details
                    </Button>
                    {r.plugin.menus.map((m, idx) => {
                      const url = resolveSafePluginPageUrl(mgmtAdapter.getBaseUrl(), r.id, m);
                      if (!url) return null;
                      return (
                        <Button
                          key={`${r.id}-menu-${idx}`}
                          view="action"
                          size="xs"
                          onClick={() => setActivePage({ plugin: r.plugin, menu: m, url })}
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

      {/* Isolated Advertised Plugin Page Viewer (rendered ONLY when plugin advertises menus) */}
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
            <Button view="flat" size="xs" onClick={() => setActivePage(null)}>
              <Icon data={Xmark} size={14} />
              Close Page
            </Button>
          </Flex>
          <Alert
            theme="warning"
            title="Plugin resource isolation notice"
            message="This page is served by the native plugin via /v0/resource/plugins/ and rendered inside a sandboxed iframe without parent DOM access."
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

      {/* Native Plugin Details Drawer (for all plugins, including active plugins with no advertised menu) */}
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
              <Flex gap="spacing-1" wrap="wrap">
                <Label size="s" theme={derivePluginEffectiveStatus(inspectedPlugin, pluginList?.pluginsEnabled ?? true).theme}>
                  {derivePluginEffectiveStatus(inspectedPlugin, pluginList?.pluginsEnabled ?? true).label}
                </Label>
                <Label size="s" theme="normal">
                  Registered: {inspectedPlugin.registered ? 'Yes' : 'No'}
                </Label>
                <Label size="s" theme="normal">
                  Configured: {inspectedPlugin.configured ? 'Yes' : 'No'}
                </Label>
                {typeof pluginConfigs[inspectedPlugin.id]?.priority === 'number' && (
                  <Label size="s" theme="info">
                    Configured Priority: {String(pluginConfigs[inspectedPlugin.id].priority)}
                  </Label>
                )}
              </Flex>

              {inspectedPlugin.menus.length === 0 && (
                <Alert
                  theme="info"
                  title="No custom UI page advertised"
                  message="This plugin does not advertise custom UI menus. Its metadata, capabilities, and stored configuration are displayed natively below."
                />
              )}

              <div className="cpa-kv-grid">
                <div className="cpa-kv-item">
                  <Text variant="caption-2" color="secondary">Registered (Proxy Recognizes)</Text>
                  <Text variant="body-1">{inspectedPlugin.registered ? 'Yes' : 'No'}</Text>
                </div>
                <div className="cpa-kv-item">
                  <Text variant="caption-2" color="secondary">Enabled (Configuration)</Text>
                  <Text variant="body-1">{inspectedPlugin.enabled ? 'Enabled' : 'Disabled'}</Text>
                </div>
                <div className="cpa-kv-item">
                  <Text variant="caption-2" color="secondary">Active (Loaded in Runtime)</Text>
                  <Text variant="body-1">{inspectedPlugin.effectiveEnabled ? 'Active' : 'Inactive'}</Text>
                </div>
                <div className="cpa-kv-item">
                  <Text variant="caption-2" color="secondary">Handling Requests / Routing Evidence</Text>
                  <Text variant="body-1" color="secondary">
                    {inspectedPlugin.id === 'finops-usage-observer' && pluginHealth
                      ? 'Confirmed by collector health'
                      : 'Not proven by plugin list or priority alone'}
                  </Text>
                </div>
                <div className="cpa-kv-item">
                  <Text variant="caption-2" color="secondary">Binary Path</Text>
                  <Text variant="body-1" className="cpa-mono">{inspectedPlugin.path || '—'}</Text>
                </div>
                <div className="cpa-kv-item">
                  <Text variant="caption-2" color="secondary">Author</Text>
                  <Text variant="body-1">{inspectedPlugin.metadata?.author || '—'}</Text>
                </div>
                <div className="cpa-kv-item">
                  <Text variant="caption-2" color="secondary">Quota Capability</Text>
                  <Text variant="body-1">
                    {inspectedPlugin.supportsQuota
                      ? `Supported${inspectedPlugin.quotaProvider ? ` (${inspectedPlugin.quotaProvider})` : ''}`
                      : 'Not advertised'}
                  </Text>
                </div>
                <div className="cpa-kv-item">
                  <Text variant="caption-2" color="secondary">OAuth Capability</Text>
                  <Text variant="body-1">
                    {inspectedPlugin.supportsOAuth
                      ? (inspectedPlugin.oauthProviders?.join(', ') || inspectedPlugin.oauthProvider || 'Supported')
                      : 'Not advertised'}
                  </Text>
                </div>
              </div>

              <Flex direction="column" gap="spacing-2">
                <Text variant="subheader-1">Declared Configuration Schema</Text>
                {inspectedPlugin.configFields.length === 0 ? (
                  <Text variant="body-1" color="secondary">No configuration schema fields declared.</Text>
                ) : (
                  <ConsoleTable
                    data={inspectedPlugin.configFields}
                    emptyMessage="No config fields."
                    columns={[
                      { id: 'name', name: 'Field', cell: (f) => <span className="cpa-mono">{f.name}</span> },
                      { id: 'type', name: 'Type', cell: (f) => <Label size="xs" theme="info">{f.type}</Label> },
                      {
                        id: 'desc',
                        name: 'Description',
                        cell: (f) => (
                          <Text variant="caption-2" color="secondary">
                            {f.description || '—'}
                            {f.enumValues.length > 0 ? ` (${f.enumValues.join(' | ')})` : ''}
                          </Text>
                        ),
                      },
                    ]}
                  />
                )}
              </Flex>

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
    </Flex>
  );
};
