import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Button,
  Dialog,
  Flex,
  Icon,
  Label,
  Select,
  Switch,
  Text,
  TextInput,
} from '@gravity-ui/uikit';
import {
  ArrowDown,
  ArrowUp,
  ArrowsRotateLeft,
  Check,
  Copy,
  Pencil,
  Plus,
  Rocket,
  TrashBin,
  Xmark,
} from '@gravity-ui/icons';
import { ConsoleTable, StateNotice } from '@cliproxy-finops/ui';
import { ProviderLogo } from '../components/ProviderLogo';
import { useConsole } from '../state/consoleStore';
import {
  NATIVE_PROVIDER_FAMILIES,
  NEUTRAL_QUICK_START_PRESETS,
  extractConfiguredProviderGroups,
  knownTokenSemanticsForFamily,
  serializeProviderGroupsForWire,
  validateProviderGroup,
  type NormalizedProviderGroup,
  type ProviderFamilyId,
  type ProviderKeyEntry,
  type ProviderModelAlias,
  type QuickStartPreset,
} from '../utils/providerConfig';
import { maskSecretKey } from '../utils/routingBoard';

function parseHeadersText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const k = line.slice(0, idx).trim();
    const v = line.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function formatHeadersText(headers: Record<string, string>): string {
  return Object.entries(headers)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n');
}

function parseModelsText(
  text: string,
  existingModels: readonly ProviderModelAlias[] = []
): ProviderModelAlias[] {
  const existingByName = new Map<string, ProviderModelAlias>();
  for (const em of existingModels) {
    if (em.raw && !existingByName.has(em.name)) {
      existingByName.set(em.name, em);
    }
  }
  const out: ProviderModelAlias[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const arrowIdx = trimmed.indexOf('=>');
    if (arrowIdx > 0) {
      const name = trimmed.slice(0, arrowIdx).trim();
      const alias = trimmed.slice(arrowIdx + 2).trim();
      const prev = existingByName.get(name);
      if (name) {
        out.push({
          name,
          ...(alias ? { alias } : {}),
          ...(prev?.raw ? { raw: { ...prev.raw } } : {}),
        });
      }
    } else {
      const prev = existingByName.get(trimmed);
      out.push({
        name: trimmed,
        ...(prev?.raw ? { raw: { ...prev.raw } } : {}),
      });
    }
  }
  return out;
}

function formatModelsText(models: readonly ProviderModelAlias[]): string {
  return models.map((m) => (m.alias ? `${m.name} => ${m.alias}` : m.name)).join('\n');
}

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

export interface ProvidersWorkbenchProps {
  initialQuickStart?: boolean;
}

/**
 * 03.1, 04.1, 04.2, 04.3:
 * AI Provider Workbench & Neutral Quick Start Presets (`#/ai-providers`, `#/quick-start`).
 * - Reads native v8 nested `api-keys` AND legacy top-level config arrays cleanly (04.1).
 * - Full create, clone, edit, disable, reorder, and delete preserving untouched siblings & unknown fields (04.2).
 * - Model discovery (preserving current selection on failure), validation, and key health diagnostics (04.3).
 * - Neutral Quick Start preset drawer with editable defaults, preview, and cancel with zero writes (03.1).
 */
export const ProvidersWorkbenchScreen: React.FC<ProvidersWorkbenchProps> = ({
  initialQuickStart = false,
}) => {
  const { dataMode, liveSummary, syntheticCatalog, mgmtAdapter, mgmtCaps, connectionVersion, setRoute } = useConsole();
  const [liveConfig, setLiveConfig] = useState<Record<string, unknown> | null>(null);
  const [configEtag, setConfigEtag] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ theme: 'success' | 'info' | 'warning' | 'danger'; text: string } | null>(null);

  // Key health metrics from /observability/usage/api-keys (04.3)
  const [keyHealthMap, setKeyHealthMap] = useState<Record<string, { requests?: number; failed?: number; status?: string }>>({});

  // Quick Start Preset Picker Drawer (03.1)
  const [quickStartOpen, setQuickStartOpen] = useState<boolean>(initialQuickStart);
  const [selectedPresetId, setSelectedPresetId] = useState<string>(NEUTRAL_QUICK_START_PRESETS[0].id);

  // Group Editor Drawer (04.2)
  const [editingGroup, setEditingGroup] = useState<{
    mode: 'create' | 'edit';
    originalIndex: number | null;
    group: NormalizedProviderGroup;
    headersText: string;
    modelsText: string;
    excludedText: string;
  } | null>(null);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [discoveringModels, setDiscoveringModels] = useState(false);
  const [discoveredModels, setDiscoveredModels] = useState<string[]>([]);
  const [discoveryWarning, setDiscoveryWarning] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<NormalizedProviderGroup | null>(null);

  useEffect(() => {
    if (initialQuickStart) setQuickStartOpen(true);
  }, [initialQuickStart]);

  const loadWorkbench = useCallback(async () => {
    if (dataMode !== 'live') {
      setLiveConfig(null);
      setConfigEtag(null);
      setLoadError(null);
      return;
    }
    if (!mgmtCaps) {
      setLiveConfig(null);
      setConfigEtag(null);
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const [cfgRes, usageRes] = await Promise.all([
        mgmtAdapter.getConfigWithMeta(),
        mgmtAdapter.getApiKeyUsage().catch(() => null),
      ]);
      setLiveConfig(cfgRes.data);
      setConfigEtag(cfgRes.etag);
      if (usageRes && typeof usageRes === 'object') {
        const nextHealth: Record<string, { requests?: number; failed?: number; status?: string }> = {};
        const entries = Array.isArray((usageRes as Record<string, unknown>).keys)
          ? ((usageRes as Record<string, unknown>).keys as Array<Record<string, unknown>>)
          : [];
        for (const entry of entries) {
          const id = String(entry.api_key ?? entry.key ?? entry.name ?? '').trim();
          if (!id) continue;
          nextHealth[id] = {
            requests: typeof entry.requests === 'number' ? entry.requests : undefined,
            failed: typeof entry.failed === 'number' ? entry.failed : undefined,
            status: typeof entry.status === 'string' ? entry.status : undefined,
          };
        }
        setKeyHealthMap(nextHealth);
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Failed to load provider configuration');
    } finally {
      setLoading(false);
    }
  }, [dataMode, mgmtAdapter, mgmtCaps]);

  useEffect(() => {
    void loadWorkbench();
  }, [loadWorkbench, connectionVersion]);

  const configuredGroups = useMemo(
    () => (liveConfig ? extractConfiguredProviderGroups(liveConfig) : []),
    [liveConfig]
  );

  // Observed telemetry providers that are not in configuredGroups (for visibility without hiding configured groups!)
  const observedOnlyProviders = useMemo(() => {
    if (dataMode !== 'live') {
      return syntheticCatalog.providers.map((p) => ({
        id: p.id,
        displayName: p.displayName,
        tokenSemantics: String(p.tokenSemantics),
        source: 'synthetic',
      }));
    }
    const configuredFamilies = new Set(configuredGroups.map((g) => g.family.toLowerCase()));
    const seen = new Set<string>();
    const out: Array<{ id: string; displayName: string; tokenSemantics: string; source: string }> = [];
    for (const p of liveSummary?.providers ?? []) {
      const id = p.provider_id.toLowerCase();
      if (configuredFamilies.has(id) || seen.has(id)) continue;
      seen.add(id);
      out.push({
        id: p.provider_id,
        displayName: p.provider_id,
        tokenSemantics: knownTokenSemanticsForFamily(p.provider_id),
        source: 'observed telemetry',
      });
    }
    return out;
  }, [dataMode, configuredGroups, liveSummary, syntheticCatalog.providers]);

  const openEditorForGroup = (group: NormalizedProviderGroup, mode: 'create' | 'edit') => {
    setEditorError(null);
    setDiscoveredModels([]);
    setDiscoveryWarning(null);
    setEditingGroup({
      mode,
      originalIndex: mode === 'edit' ? group.groupIndex : null,
      group: {
        ...group,
        keys: group.keys.map((k) => ({ ...k, raw: { ...k.raw } })),
        models: group.models.map((m) => ({ ...m, ...(m.raw ? { raw: { ...m.raw } } : {}) })),
        excludedModels: [...group.excludedModels],
        headers: { ...group.headers },
        raw: { ...group.raw },
      },
      headersText: formatHeadersText(group.headers),
      modelsText: formatModelsText(group.models),
      excludedText: group.excludedModels.join(', '),
    });
  };

  const openNewBlankGroup = (family: ProviderFamilyId = 'claude') => {
    openEditorForGroup(
      {
        id: `new:${family}:${Date.now()}`,
        family,
        groupIndex: -1,
        name: '',
        baseUrl: '',
        proxyUrl: '',
        prefix: '',
        priority: 0,
        disabled: false,
        headers: {},
        excludedModels: [],
        models: [],
        keys: [{ apiKey: '', weight: null, raw: {} }],
        sourceFormat: mgmtCaps?.apiVersion === 'v0' ? 'v0_legacy' : 'v8_nested',
        raw: {},
      },
      'create'
    );
  };

  const applyQuickStartPreset = (preset: QuickStartPreset) => {
    setQuickStartOpen(false);
    openEditorForGroup(
      {
        id: `preset:${preset.id}:${Date.now()}`,
        family: preset.family,
        groupIndex: -1,
        name: preset.defaultName,
        baseUrl: preset.defaultBaseUrl,
        proxyUrl: '',
        prefix: preset.defaultPrefix ?? '',
        priority: 0,
        disabled: false,
        headers: {},
        excludedModels: [],
        models: preset.defaultModels.map((m) => ({ ...m })),
        keys: [{ apiKey: '', weight: 1, raw: {} }],
        sourceFormat: mgmtCaps?.apiVersion === 'v0' ? 'v0_legacy' : 'v8_nested',
        raw: {},
      },
      'create'
    );
  };

  const handleDiscoverModels = async () => {
    if (!editingGroup) return;
    setDiscoveringModels(true);
    setDiscoveryWarning(null);
    try {
      const res = await mgmtAdapter.getChannelModels(editingGroup.group.family);
      const ids = (res.models ?? []).map((m) => String(m.id ?? '').trim()).filter(Boolean);
      if (ids.length === 0) {
        setDiscoveryWarning('Discovery returned zero models. Your current model selection has been preserved.');
      } else {
        setDiscoveredModels(ids);
      }
    } catch (err) {
      setDiscoveryWarning(
        `Model discovery failed (${err instanceof Error ? err.message : 'unavailable'}). Your current selection has been preserved.`
      );
    } finally {
      setDiscoveringModels(false);
    }
  };

  const commitFamilyGroups = async (
    family: ProviderFamilyId,
    nextFamilyGroups: NormalizedProviderGroup[],
    successText: string
  ) => {
    setSaving(true);
    setEditorError(null);
    try {
      // Pre-save conflict check via ETag / If-Match (04.2 + 14.1)
      const wireApiVersion = mgmtCaps?.apiVersion === 'v0' ? 'v0' : 'v8';
      const wireList = serializeProviderGroupsForWire(nextFamilyGroups, wireApiVersion);
      await mgmtAdapter.putApiKeysFamily(family, wireList, {
        ifMatch: configEtag ?? undefined,
      });
      await loadWorkbench();
      setNotice({ theme: 'success', text: successText });
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save provider family';
      setEditorError(msg);
      setNotice({ theme: 'danger', text: msg });
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleSaveEditor = async () => {
    if (!editingGroup) return;
    const finalized: NormalizedProviderGroup = {
      ...editingGroup.group,
      headers: parseHeadersText(editingGroup.headersText),
      models: parseModelsText(editingGroup.modelsText, editingGroup.group.models),
      excludedModels: editingGroup.excludedText
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    };
    const validationErr = validateProviderGroup(finalized);
    if (validationErr) {
      setEditorError(validationErr);
      return;
    }

    const siblings = configuredGroups.filter((g) => g.family === finalized.family);
    const nextList =
      editingGroup.mode === 'edit' && editingGroup.originalIndex !== null
        ? siblings.map((g) => (g.groupIndex === editingGroup.originalIndex ? finalized : g))
        : [...siblings, finalized];

    const ok = await commitFamilyGroups(
      finalized.family,
      nextList,
      `${editingGroup.mode === 'create' ? 'Created' : 'Updated'} provider group "${finalized.name || finalized.family}" (untouched siblings & unknown fields preserved).`
    );
    if (ok) {
      setEditingGroup(null);
    }
  };

  const handleReorderGroup = async (group: NormalizedProviderGroup, delta: -1 | 1) => {
    const siblings = configuredGroups.filter((g) => g.family === group.family);
    const idx = siblings.findIndex((g) => g.groupIndex === group.groupIndex);
    const swapIdx = idx + delta;
    if (idx < 0 || swapIdx < 0 || swapIdx >= siblings.length) return;
    const next = [...siblings];
    [next[idx], next[swapIdx]] = [next[swapIdx], next[idx]];
    await commitFamilyGroups(group.family, next, `Reordered "${group.name}" in ${group.family}.`);
  };

  const handleToggleDisable = async (group: NormalizedProviderGroup) => {
    const siblings = configuredGroups.filter((g) => g.family === group.family);
    const next = siblings.map((g) =>
      g.groupIndex === group.groupIndex ? { ...g, disabled: !g.disabled } : g
    );
    await commitFamilyGroups(
      group.family,
      next,
      `${group.disabled ? 'Enabled' : 'Disabled'} provider group "${group.name}".`
    );
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    const siblings = configuredGroups.filter((g) => g.family === deleteTarget.family);
    const next = siblings.filter((g) => g.groupIndex !== deleteTarget.groupIndex);
    const targetName = deleteTarget.name;
    setDeleteTarget(null);
    await commitFamilyGroups(
      deleteTarget.family,
      next,
      `Deleted provider group "${targetName}" and preserved remaining siblings.`
    );
  };

  const effectiveSettings = useMemo(() => {
    if (!liveConfig) return null;
    const routing = (liveConfig.routing as Record<string, unknown> | undefined) ?? {};
    return {
      port: liveConfig.port,
      debug: liveConfig.debug,
      strategy: routing.strategy ?? liveConfig['routing-strategy'] ?? 'round-robin',
      'session-affinity': routing['session-affinity'] ?? false,
      'remote-management': redactRemoteManagement(liveConfig['remote-management']),
    };
  }, [liveConfig]);

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
        <Flex direction="column" gap="spacing-half">
          <Text variant="header-2">AI Provider Workbench &amp; Quick Start</Text>
          <Text variant="body-1" color="secondary">
            Manage v8 nested <span className="cpa-mono">api-keys</span> provider groups, compatibility gateways, multi-key pools, and neutral Quick Start presets
          </Text>
        </Flex>
        <Flex alignItems="center" gap="spacing-2" wrap="wrap">
          {mgmtCaps && (
            <>
              <Button view="action" size="s" onClick={() => setQuickStartOpen(true)} data-testid="quick-start-btn">
                <Icon data={Rocket} size={14} />
                Quick Start Preset
              </Button>
              <Button view="outlined" size="s" onClick={() => openNewBlankGroup('claude')} data-testid="add-provider-group-btn">
                <Icon data={Plus} size={14} />
                Add Provider Group
              </Button>
            </>
          )}
          <Button view="outlined" size="s" onClick={() => setRoute('routing')}>
            Routing Policy
          </Button>
          <Button view="outlined" size="s" loading={loading} onClick={() => void loadWorkbench()}>
            <Icon data={ArrowsRotateLeft} size={14} />
            Reload
          </Button>
        </Flex>
      </Flex>

      {loadError && <Alert theme="danger" title="Failed to load provider configuration" message={loadError} />}
      {notice && <Alert theme={notice.theme} title={notice.text} />}

      {dataMode === 'live' && !mgmtCaps ? (
        <StateNotice
          kind="permission_denied"
          title="Proxy Management Disconnected"
          description="Connect a CLIProxyAPI management key in Settings to inspect and edit AI provider groups."
          actionLabel="Open Settings"
          onAction={() => setRoute('settings')}
        />
      ) : (
        <div className="cpa-panel">
          <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
            <Text variant="subheader-2">
              Configured API-Key Provider Groups ({configuredGroups.length})
            </Text>
            <Label theme={mgmtCaps ? 'success' : 'info'} size="xs">
              {mgmtCaps ? `${mgmtCaps.apiVersion.toUpperCase()} (${mgmtCaps.serverVersion ?? 'live'})` : 'Synthetic Preview'}
            </Label>
          </Flex>
          <ConsoleTable
            data={configuredGroups}
            loading={loading && configuredGroups.length === 0}
            emptyMessage="No API-key provider groups configured yet. Use Quick Start Preset or Add Provider Group above."
            columns={[
              {
                id: 'group',
                name: 'Provider Group',
                cell: (g) => (
                  <Flex alignItems="center" gap="spacing-2" style={{ minWidth: 0 }}>
                    <ProviderLogo provider={g.family} size={20} />
                    <Flex direction="column" style={{ minWidth: 0 }}>
                      <Flex alignItems="center" gap="spacing-1" wrap="wrap">
                        <Text variant="body-1">{g.name}</Text>
                        <Label size="xs" theme="info">{g.family}</Label>
                        {g.disabled && <Label size="xs" theme="warning">Disabled</Label>}
                        {g.prefix && <Label size="xs" theme="normal">prefix: {g.prefix}</Label>}
                      </Flex>
                      <Text variant="caption-2" color="secondary" className="cpa-mono" ellipsis>
                        {g.baseUrl || '(default upstream endpoint)'}
                      </Text>
                    </Flex>
                  </Flex>
                ),
              },
              {
                id: 'keys',
                name: 'Keys & Health',
                cell: (g) => (
                  <Flex direction="column" gap="spacing-half">
                    <Text variant="body-1" className="cpa-mono">
                      {g.keys.length} key(s) · P{g.priority}
                    </Text>
                    <Flex gap="spacing-1" wrap="wrap">
                      {g.keys.slice(0, 3).map((k, idx) => {
                        const h = keyHealthMap[k.apiKey];
                        const failed = (h?.failed ?? 0) > 0;
                        return (
                          <Label key={idx} size="xs" theme={k.disabled ? 'normal' : failed ? 'danger' : 'success'}>
                            {maskSecretKey(k.apiKey) || `#${idx + 1}`}
                            {k.weight != null ? ` (w:${k.weight})` : ''}
                            {failed ? ` · ${h?.failed} err` : ''}
                          </Label>
                        );
                      })}
                    </Flex>
                  </Flex>
                ),
              },
              {
                id: 'models',
                name: 'Models & Semantics',
                cell: (g) => (
                  <Flex direction="column" gap="spacing-half">
                    <Text variant="caption-2">
                      {g.models.length > 0 ? `${g.models.length} mapped model(s)` : 'Channel defaults'}
                      {g.excludedModels.length > 0 ? ` · ${g.excludedModels.length} excluded` : ''}
                    </Text>
                    <Label size="xs" theme="normal">
                      {knownTokenSemanticsForFamily(g.family)}
                    </Label>
                  </Flex>
                ),
              },
              {
                id: 'actions',
                name: 'Actions',
                cell: (g) => (
                  <Flex gap="spacing-1" wrap="wrap">
                    <Button view="outlined" size="xs" onClick={() => openEditorForGroup(g, 'edit')}>
                      <Icon data={Pencil} size={12} />
                      Edit
                    </Button>
                    <Button
                      view="outlined"
                      size="xs"
                      onClick={() =>
                        openEditorForGroup({ ...g, id: `clone:${Date.now()}`, name: `${g.name}-copy` }, 'create')
                      }
                    >
                      <Icon data={Copy} size={12} />
                      Clone
                    </Button>
                    <Button view="outlined" size="xs" onClick={() => void handleToggleDisable(g)}>
                      {g.disabled ? 'Enable' : 'Disable'}
                    </Button>
                    <Button view="flat" size="xs" aria-label="Move up" onClick={() => void handleReorderGroup(g, -1)}>
                      <Icon data={ArrowUp} size={12} />
                    </Button>
                    <Button view="flat" size="xs" aria-label="Move down" onClick={() => void handleReorderGroup(g, 1)}>
                      <Icon data={ArrowDown} size={12} />
                    </Button>
                    <Button view="flat-danger" size="xs" onClick={() => setDeleteTarget(g)}>
                      <Icon data={TrashBin} size={12} />
                    </Button>
                  </Flex>
                ),
              },
            ]}
          />
        </div>
      )}

      {observedOnlyProviders.length > 0 && (
        <div className="cpa-panel">
          <Text variant="subheader-2">Observed Providers (OAuth / Telemetry)</Text>
          <ConsoleTable
            data={observedOnlyProviders}
            emptyMessage="No observed providers."
            columns={[
              {
                id: 'id',
                name: 'Provider ID',
                cell: (r) => (
                  <Flex alignItems="center" gap="spacing-2">
                    <ProviderLogo provider={r.id} size={18} />
                    <span className="cpa-mono">{r.id}</span>
                  </Flex>
                ),
              },
              { id: 'name', name: 'Display Name', accessorKey: 'displayName' },
              { id: 'sem', name: 'Token Semantics', cell: (r) => <Label theme="info" size="xs">{r.tokenSemantics}</Label> },
              { id: 'src', name: 'Source', accessorKey: 'source' },
            ]}
          />
        </div>
      )}

      {effectiveSettings && (
        <div className="cpa-panel">
          <Text variant="subheader-2">Effective Proxy Config Summary (Redacted)</Text>
          <pre className="cpa-mono" style={{ margin: 0, fontSize: 12, maxHeight: 200, overflow: 'auto' }}>
            {JSON.stringify(effectiveSettings, null, 2)}
          </pre>
        </div>
      )}

      {/* 03.1: Neutral Quick Start Preset Picker Dialog (cancel performs zero writes) */}
      <Dialog open={quickStartOpen} maxWidth="s" onOpenChange={setQuickStartOpen}>
        <Dialog.Header caption="Quick Start — Neutral Provider Presets" />
        <Dialog.Body>
          <Flex direction="column" gap="spacing-3" className="cpa-dialog-body-stack">
            <Text variant="body-1" color="secondary">
              Choose a neutral provider template to pre-fill the provider editor. Every field stays editable before saving, and cancelling writes nothing to CLIProxyAPI.
            </Text>
            <Select
              label="Provider Preset"
              value={[selectedPresetId]}
              onUpdate={(v) => setSelectedPresetId(v[0] ?? NEUTRAL_QUICK_START_PRESETS[0].id)}
              options={NEUTRAL_QUICK_START_PRESETS.map((p) => ({
                value: p.id,
                content: `${p.label} (${p.family})`,
              }))}
            />
            {(() => {
              const preset = NEUTRAL_QUICK_START_PRESETS.find((p) => p.id === selectedPresetId);
              if (!preset) return null;
              return (
                <div className="cpa-kv-grid">
                  <div className="cpa-kv-item">
                    <Text variant="caption-2" color="secondary">Family</Text>
                    <Text variant="body-1" className="cpa-mono">{preset.family}</Text>
                  </div>
                  <div className="cpa-kv-item">
                    <Text variant="caption-2" color="secondary">Default Endpoint</Text>
                    <Text variant="body-1" className="cpa-mono">{preset.defaultBaseUrl}</Text>
                  </div>
                  <div className="cpa-kv-item">
                    <Text variant="caption-2" color="secondary">Starter Models</Text>
                    <Text variant="caption-2" className="cpa-mono">
                      {preset.defaultModels.map((m) => m.alias || m.name).join(', ')}
                    </Text>
                  </div>
                </div>
              );
            })()}
          </Flex>
        </Dialog.Body>
        <Dialog.Footer
          onClickButtonCancel={() => setQuickStartOpen(false)}
          onClickButtonApply={() => {
            const preset = NEUTRAL_QUICK_START_PRESETS.find((p) => p.id === selectedPresetId);
            if (preset) applyQuickStartPreset(preset);
          }}
          textButtonCancel="Cancel"
          textButtonApply="Customize & Configure"
        />
      </Dialog>

      {/* 04.2 + 04.3: Typed Provider Group & Key Pool Editor Drawer */}
      {editingGroup && (
        <div
          className="cpa-drawer-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="Provider group editor"
          onClick={(e) => {
            if (e.target === e.currentTarget) setEditingGroup(null);
          }}
        >
          <div className="cpa-drawer" style={{ maxWidth: 640 }}>
            <div className="cpa-drawer-header">
              <Text variant="subheader-2">
                {editingGroup.mode === 'create' ? 'Add Provider Group' : `Edit Group — ${editingGroup.group.name}`}
              </Text>
              <Button view="flat" size="s" onClick={() => setEditingGroup(null)} aria-label="Close editor">
                <Icon data={Xmark} size={16} />
              </Button>
            </div>
            <div className="cpa-drawer-body">
              {editorError && <Alert theme="danger" title="Validation / Save Error" message={editorError} />}
              <Select
                label="Provider Family"
                disabled={editingGroup.mode === 'edit'}
                value={[editingGroup.group.family]}
                onUpdate={(v) =>
                  setEditingGroup((prev) =>
                    prev
                      ? { ...prev, group: { ...prev.group, family: (v[0] ?? 'claude') as ProviderFamilyId } }
                      : null
                  )
                }
                options={NATIVE_PROVIDER_FAMILIES.map((f) => ({ value: f, content: f }))}
              />
              <div className="cpa-field-stack">
                <Text variant="caption-2" color="secondary">Group Name</Text>
                <TextInput
                  aria-label="Group Name"
                  value={editingGroup.group.name}
                  onUpdate={(v) =>
                    setEditingGroup((prev) => (prev ? { ...prev, group: { ...prev.group, name: v } } : null))
                  }
                />
              </div>
              <div className="cpa-field-stack">
                <Text variant="caption-2" color="secondary">
                  Base URL (optional for native families, required for openai-compatibility)
                </Text>
                <TextInput
                  aria-label="Base URL"
                  placeholder="https://api.example.com/v1"
                  value={editingGroup.group.baseUrl}
                  onUpdate={(v) =>
                    setEditingGroup((prev) => (prev ? { ...prev, group: { ...prev.group, baseUrl: v } } : null))
                  }
                />
              </div>
              <Flex gap="spacing-2" wrap="wrap">
                <div className="cpa-field-stack" style={{ flex: '1 1 160px' }}>
                  <Text variant="caption-2" color="secondary">Prefix (optional)</Text>
                  <TextInput
                    aria-label="Prefix (optional)"
                    value={editingGroup.group.prefix}
                    onUpdate={(v) =>
                      setEditingGroup((prev) => (prev ? { ...prev, group: { ...prev.group, prefix: v } } : null))
                    }
                  />
                </div>
                <div className="cpa-field-stack" style={{ flex: '1 1 120px' }}>
                  <Text variant="caption-2" color="secondary">Priority</Text>
                  <TextInput
                    aria-label="Priority"
                    type="number"
                    value={String(editingGroup.group.priority)}
                    onUpdate={(v) =>
                      setEditingGroup((prev) =>
                        prev ? { ...prev, group: { ...prev.group, priority: Number.parseInt(v, 10) || 0 } } : null
                      )
                    }
                  />
                </div>
              </Flex>
              <div className="cpa-field-stack">
                <Text variant="caption-2" color="secondary">Proxy URL (optional)</Text>
                <TextInput
                  aria-label="Proxy URL (optional)"
                  value={editingGroup.group.proxyUrl}
                  onUpdate={(v) =>
                    setEditingGroup((prev) => (prev ? { ...prev, group: { ...prev.group, proxyUrl: v } } : null))
                  }
                />
              </div>
              <Switch
                checked={editingGroup.group.disabled}
                onUpdate={(checked) =>
                  setEditingGroup((prev) => (prev ? { ...prev, group: { ...prev.group, disabled: checked } } : null))
                }
              >
                Group disabled
              </Switch>

              {/* Multi-key pool editor (retaining unknown per-key fields) */}
              <Flex direction="column" gap="spacing-2">
                <Flex alignItems="center" justifyContent="space-between">
                  <Text variant="subheader-1">API Key Pool ({editingGroup.group.keys.length})</Text>
                  <Button
                    view="outlined"
                    size="xs"
                    onClick={() =>
                      setEditingGroup((prev) =>
                        prev
                          ? {
                              ...prev,
                              group: {
                                ...prev.group,
                                keys: [...prev.group.keys, { apiKey: '', weight: null, raw: {} }],
                              },
                            }
                          : null
                      )
                    }
                  >
                    <Icon data={Plus} size={12} />
                    Add Key
                  </Button>
                </Flex>
                {editingGroup.group.keys.map((k: ProviderKeyEntry, idx: number) => (
                  <Flex key={idx} gap="spacing-2" alignItems="flex-end" wrap="wrap">
                    <div className="cpa-field-stack" style={{ flex: '2 1 180px' }}>
                      <Text variant="caption-2" color="secondary">Key #{idx + 1}</Text>
                      <TextInput
                        aria-label={`Key #${idx + 1}`}
                        type="password"
                        value={k.apiKey}
                        onUpdate={(v) =>
                          setEditingGroup((prev) => {
                            if (!prev) return null;
                            const nextKeys = [...prev.group.keys];
                            nextKeys[idx] = { ...nextKeys[idx], apiKey: v };
                            return { ...prev, group: { ...prev.group, keys: nextKeys } };
                          })
                        }
                      />
                    </div>
                    <div className="cpa-field-stack" style={{ flex: '0 1 100px', minWidth: 84 }}>
                      <Text variant="caption-2" color="secondary">Weight</Text>
                      <TextInput
                        aria-label={`Weight for key #${idx + 1}`}
                        type="number"
                        value={k.weight != null ? String(k.weight) : ''}
                        placeholder="default"
                        onUpdate={(v) =>
                          setEditingGroup((prev) => {
                            if (!prev) return null;
                            const nextKeys = [...prev.group.keys];
                            nextKeys[idx] = {
                              ...nextKeys[idx],
                              weight: v.trim() === '' ? null : Number.parseInt(v, 10),
                            };
                            return { ...prev, group: { ...prev.group, keys: nextKeys } };
                          })
                        }
                      />
                    </div>
                    {editingGroup.group.keys.length > 1 && (
                      <Button
                        view="flat-danger"
                        size="s"
                        onClick={() =>
                          setEditingGroup((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  group: {
                                    ...prev.group,
                                    keys: prev.group.keys.filter((_, i) => i !== idx),
                                  },
                                }
                              : null
                          )
                        }
                      >
                        <Icon data={TrashBin} size={14} />
                      </Button>
                    )}
                  </Flex>
                ))}
              </Flex>

              {/* Models & Discovery (04.3) */}
              <Flex direction="column" gap="spacing-1">
                <Flex alignItems="center" justifyContent="space-between">
                  <Text variant="subheader-1">Models &amp; Aliases (one per line: model or model =&gt; alias)</Text>
                  <Button view="outlined" size="xs" loading={discoveringModels} onClick={() => void handleDiscoverModels()}>
                    Discover Channel Models
                  </Button>
                </Flex>
                {discoveryWarning && <Alert theme="warning" title={discoveryWarning} />}
                {discoveredModels.length > 0 && (
                  <Flex gap="spacing-1" wrap="wrap">
                    {discoveredModels.slice(0, 20).map((m) => (
                      <Button
                        key={m}
                        size="xs"
                        view="outlined"
                        onClick={() =>
                          setEditingGroup((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  modelsText: prev.modelsText.includes(m)
                                    ? prev.modelsText
                                    : `${prev.modelsText ? `${prev.modelsText}\n` : ''}${m}`,
                                }
                              : null
                          )
                        }
                      >
                        + {m}
                      </Button>
                    ))}
                  </Flex>
                )}
                <textarea
                  className="cpa-code-editor"
                  style={{ minHeight: 80 }}
                  value={editingGroup.modelsText}
                  onChange={(e) =>
                    setEditingGroup((prev) => (prev ? { ...prev, modelsText: e.target.value } : null))
                  }
                />
              </Flex>

              <div className="cpa-field-stack">
                <Text variant="caption-2" color="secondary">Excluded Models (comma-separated)</Text>
                <TextInput
                  aria-label="Excluded Models (comma-separated)"
                  placeholder="e.g. claude-3-haiku-*, gpt-4-0314"
                  value={editingGroup.excludedText}
                  onUpdate={(v) => setEditingGroup((prev) => (prev ? { ...prev, excludedText: v } : null))}
                />
              </div>

              <Flex direction="column" gap="spacing-1">
                <Text variant="caption-2" color="secondary">Custom Headers (Header-Name: value, one per line)</Text>
                <textarea
                  className="cpa-code-editor"
                  style={{ minHeight: 64 }}
                  value={editingGroup.headersText}
                  onChange={(e) =>
                    setEditingGroup((prev) => (prev ? { ...prev, headersText: e.target.value } : null))
                  }
                />
              </Flex>

              <Flex gap="spacing-2" justifyContent="flex-end">
                <Button view="outlined" size="m" onClick={() => setEditingGroup(null)}>
                  Cancel
                </Button>
                <Button view="action" size="m" loading={saving} onClick={() => void handleSaveEditor()}>
                  <Icon data={Check} size={14} />
                  Save Provider Group
                </Button>
              </Flex>
            </div>
          </div>
        </div>
      )}

      {/* Confirm Delete Group */}
      <Dialog open={Boolean(deleteTarget)} onOpenChange={(o) => !o && setDeleteTarget(null)}>
        <Dialog.Header caption="Confirm Provider Group Deletion" />
        <Dialog.Body>
          <Text variant="body-1">
            Delete provider group &quot;{deleteTarget?.name}&quot; from family <span className="cpa-mono">{deleteTarget?.family}</span>? Sibling groups remain untouched.
          </Text>
        </Dialog.Body>
        <Dialog.Footer
          onClickButtonCancel={() => setDeleteTarget(null)}
          onClickButtonApply={() => void handleConfirmDelete()}
          propsButtonApply={{ loading: saving, view: 'outlined-danger' }}
          textButtonCancel="Cancel"
          textButtonApply="Delete Group"
        />
      </Dialog>
    </Flex>
  );
};
