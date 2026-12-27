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
  BranchesRight,
  CircleCheck,
  Puzzle,
  ShieldCheck,
  TriangleExclamation,
} from '@gravity-ui/icons';
import type { PluginListEntry } from '@cliproxy-finops/analytics-contracts';
import { ConsoleTable, StateNotice } from '@cliproxy-finops/ui';
import { useConsole } from '../state/consoleStore';
import {
  buildRoutingBoard,
  extractConfiguredPluginConfigs,
  groupMembersByPriority,
  previewRouteForModel,
  type RoutingBoard,
  type RoutingMember,
  type RoutingSettings,
  type RoutingStrategy,
} from '../utils/routingBoard';

function formatCooldownRemaining(ms: number): string {
  const sec = Math.ceil(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.ceil(sec / 60);
  if (min < 60) return `${min}m`;
  return `${Math.floor(min / 60)}h ${min % 60}m`;
}

export const RoutingScreen: React.FC = () => {
  const { dataMode, mgmtAdapter, mgmtCaps, connectionVersion, setRoute } = useConsole();

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [partialApplyReport, setPartialApplyReport] = useState<{
    applied: string[];
    failedTarget: string;
    failedError: string;
    skipped: string[];
  } | null>(null);
  const [loadedConfigFingerprint, setLoadedConfigFingerprint] = useState<string | null>(null);
  const [board, setBoard] = useState<RoutingBoard | null>(null);
  const [draftSettings, setDraftSettings] = useState<RoutingSettings | null>(null);
  const [draftPriorities, setDraftPriorities] = useState<Record<string, number>>({});
  const [draftWeights, setDraftWeights] = useState<Record<string, number | null>>({});
  const [plugins, setPlugins] = useState<PluginListEntry[]>([]);
  const [pluginConfigs, setPluginConfigs] = useState<Record<string, Record<string, unknown>>>({});
  const [modelPreviewQuery, setModelPreviewQuery] = useState('');
  const [reviewOpen, setReviewOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 5_000);
    return () => clearInterval(t);
  }, []);

  const loadBoard = useCallback(async () => {
    if (dataMode !== 'live') {
      // Synthetic preview board (read-only)
      const syntheticBoard = buildRoutingBoard(
        {
          routing: {
            strategy: 'weighted-round-robin',
            'session-affinity': true,
            retry: { 'request-retry': 2, 'max-retry-credentials': 3 },
          },
          'api-keys': {
            claude: [
              {
                name: 'Anthropic Enterprise Pool',
                'base-url': 'https://api.anthropic.com',
                priority: 10,
                keys: [{ 'api-key': 'sk-ant-demo-0001', weight: 3 }],
              },
            ],
          },
        },
        [
          {
            name: 'claude-max-01.json',
            type: 'claude',
            email: 'ops-seat-01@example.com',
            priority: 20,
            weight: 2,
          },
          {
            name: 'codex-team-01.json',
            type: 'codex',
            email: 'codex-seat-01@example.com',
            priority: 10,
            weight: 1,
          },
        ]
      );
      setBoard(syntheticBoard);
      setDraftSettings(syntheticBoard.settings);
      setDraftPriorities({});
      setDraftWeights({});
      setPlugins([]);
      setPluginConfigs({});
      setError(null);
      setLoading(false);
      return;
    }

    if (!mgmtCaps) {
      setBoard(null);
      setError(null);
      setLoading(false);
      return;
    }

    setLoading(true);
    setError(null);
    try {
      // Strictly READ-ONLY on load: GET /config, GET /credentials, GET /plugins
      const [cfg, credsRes, pluginsRes] = await Promise.all([
        mgmtAdapter.getConfig(),
        mgmtAdapter.listCredentials(),
        mgmtAdapter.listPluginsNormalized().catch(() => ({
          pluginsEnabled: false,
          pluginsDir: 'plugins',
          plugins: [] as PluginListEntry[],
        })),
      ]);
      const nextBoard = buildRoutingBoard(cfg, credsRes.files ?? []);
      setLoadedConfigFingerprint(
        JSON.stringify({
          routing: (cfg as Record<string, unknown>)?.routing ?? null,
          'api-keys': (cfg as Record<string, unknown>)?.['api-keys'] ?? null,
        })
      );
      setBoard(nextBoard);
      setDraftSettings(nextBoard.settings);
      setDraftPriorities({});
      setDraftWeights({});
      setPlugins(pluginsRes.plugins);
      setPluginConfigs(extractConfiguredPluginConfigs(cfg));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load CLIProxyAPI routing state');
    } finally {
      setLoading(false);
    }
  }, [dataMode, mgmtAdapter, mgmtCaps]);

  useEffect(() => {
    setBoard(null);
    setDraftSettings(null);
    setDraftPriorities({});
    setDraftWeights({});
    setNotice(null);
    void loadBoard();
  }, [loadBoard, connectionVersion]);

  const effectiveMembers: RoutingMember[] = useMemo(() => {
    if (!board) return [];
    return board.members.map((m) => ({
      ...m,
      priority: draftPriorities[m.key] ?? m.priority,
      weights:
        draftWeights[m.key] !== undefined
          ? m.weights.map((w, i) => (i === 0 ? { ...w, weight: draftWeights[m.key] } : w))
          : m.weights,
    }));
  }, [board, draftPriorities, draftWeights]);

  const tiers = useMemo(() => groupMembersByPriority(effectiveMembers), [effectiveMembers]);

  const previewItems = useMemo(() => {
    if (!board || !draftSettings) return [];
    return previewRouteForModel(
      { members: effectiveMembers, settings: draftSettings },
      modelPreviewQuery,
      nowMs
    );
  }, [board, draftSettings, effectiveMembers, modelPreviewQuery, nowMs]);

  const pendingChanges = useMemo(() => {
    if (!board || !draftSettings) return [];
    const changes: string[] = [];
    if (draftSettings.strategy !== board.settings.strategy) {
      changes.push(`Strategy: ${board.settings.strategy} → ${draftSettings.strategy}`);
    }
    if (draftSettings.sessionAffinity !== board.settings.sessionAffinity) {
      changes.push(
        `Session affinity: ${board.settings.sessionAffinity ? 'On' : 'Off'} → ${
          draftSettings.sessionAffinity ? 'On' : 'Off'
        }`
      );
    }
    if (draftSettings.requestRetry !== board.settings.requestRetry) {
      changes.push(`Request retries: ${board.settings.requestRetry} → ${draftSettings.requestRetry}`);
    }
    if (draftSettings.maxRetryCredentials !== board.settings.maxRetryCredentials) {
      changes.push(
        `Max retry credentials: ${board.settings.maxRetryCredentials} → ${draftSettings.maxRetryCredentials}`
      );
    }
    for (const m of board.members) {
      const nextPrio = draftPriorities[m.key];
      if (nextPrio !== undefined && nextPrio !== m.priority) {
        changes.push(`${m.name}: priority ${m.priority} → ${nextPrio}`);
      }
      const nextWeight = draftWeights[m.key];
      if (nextWeight !== undefined && nextWeight !== (m.weights[0]?.weight ?? null)) {
        changes.push(`${m.name}: weight ${m.weights[0]?.weight ?? 'default'} → ${nextWeight ?? 'default'}`);
      }
    }
    return changes;
  }, [board, draftSettings, draftPriorities, draftWeights]);

  const stepPriority = (member: RoutingMember, delta: number) => {
    if (member.locked) return;
    const current = draftPriorities[member.key] ?? member.priority;
    setDraftPriorities((prev) => ({ ...prev, [member.key]: current + delta }));
  };

  const handleApplyChanges = async () => {
    if (!board || !draftSettings || dataMode !== 'live' || saving) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    setPartialApplyReport(null);

    const plannedSteps: Array<{
      id: string;
      label: string;
      run: () => Promise<void>;
    }> = [];

    for (const m of board.members) {
      if (m.location.kind !== 'credential') continue;
      const fields: Record<string, unknown> = {};
      if (draftPriorities[m.key] !== undefined && draftPriorities[m.key] !== m.priority) {
        fields.priority = draftPriorities[m.key];
      }
      if (
        draftWeights[m.key] !== undefined &&
        draftWeights[m.key] !== (m.weights[0]?.weight ?? null)
      ) {
        fields.weight = draftWeights[m.key];
      }
      if (Object.keys(fields).length > 0) {
        const credName = m.location.name;
        plannedSteps.push({
          id: m.key,
          label: `Credential ${m.name} (${Object.keys(fields).join(', ')})`,
          run: async () => {
            await mgmtAdapter.patchCredentialFields(credName, fields);
          },
        });
      }
    }

    const routingPatch: Record<string, unknown> = {};
    if (draftSettings.strategy !== board.settings.strategy) {
      routingPatch.strategy = draftSettings.strategy;
    }
    if (draftSettings.sessionAffinity !== board.settings.sessionAffinity) {
      routingPatch['session-affinity'] = draftSettings.sessionAffinity;
    }
    if (
      draftSettings.requestRetry !== board.settings.requestRetry ||
      draftSettings.maxRetryCredentials !== board.settings.maxRetryCredentials
    ) {
      routingPatch.retry = {
        'request-retry': draftSettings.requestRetry,
        'max-retry-credentials': draftSettings.maxRetryCredentials,
      };
    }
    if (Object.keys(routingPatch).length > 0) {
      plannedSteps.push({
        id: 'config',
        label: `Core routing config (${Object.keys(routingPatch).join(', ')})`,
        run: async () => {
          await mgmtAdapter.patchConfig({ routing: routingPatch });
        },
      });
    }

    // Pre-save concurrent configuration change detection (snapshot comparison)
    try {
      const latestCfg = await mgmtAdapter.getConfig();
      const latestFp = JSON.stringify({
        routing: (latestCfg as Record<string, unknown>)?.routing ?? null,
        'api-keys': (latestCfg as Record<string, unknown>)?.['api-keys'] ?? null,
      });
      if (loadedConfigFingerprint && latestFp !== loadedConfigFingerprint) {
        setReviewOpen(false);
        setSaving(false);
        setError(
          'Concurrent configuration change detected on CLIProxyAPI since this board loaded. No changes were applied — click Reload to fetch the latest configuration before editing.'
        );
        return;
      }
    } catch (err) {
      setReviewOpen(false);
      setSaving(false);
      setError(
        `Pre-save configuration check failed (no changes applied): ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      return;
    }

    const applied: string[] = [];
    let failedStep: { label: string; error: string } | null = null;
    const skipped: string[] = [];

    for (let i = 0; i < plannedSteps.length; i++) {
      const step = plannedSteps[i];
      if (failedStep) {
        skipped.push(step.label);
        continue;
      }
      try {
        await step.run();
        applied.push(step.label);
      } catch (err) {
        failedStep = {
          label: step.label,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    setReviewOpen(false);
    setSaving(false);
    if (failedStep) {
      setPartialApplyReport({
        applied,
        failedTarget: failedStep.label,
        failedError: failedStep.error,
        skipped,
      });
    } else {
      setNotice(`Applied ${applied.length} routing operation(s) and reloaded live configuration.`);
    }
    // Always reload board so UI reflects exactly what landed on the server
    await loadBoard();
  };

  const pluginPriorityRows = useMemo(() => {
    const ids = new Set<string>([...plugins.map((p) => p.id), ...Object.keys(pluginConfigs)]);
    return Array.from(ids)
      .sort()
      .map((id) => {
        const entry = plugins.find((p) => p.id === id);
        const cfg = pluginConfigs[id] ?? {};
        const priority = typeof cfg.priority === 'number' ? cfg.priority : null;
        return {
          id,
          name: entry?.metadata?.name || id,
          version: entry?.metadata?.version || '—',
          registered: entry?.registered ?? false,
          effectiveEnabled: entry?.effectiveEnabled ?? false,
          configuredEnabled: entry?.enabled ?? cfg.enabled !== false,
          configuredPriority: priority,
          supportsQuota: entry?.supportsQuota ?? false,
        };
      });
  }, [plugins, pluginConfigs]);

  if (dataMode === 'live' && !mgmtCaps) {
    return (
      <StateNotice
        kind="permission_denied"
        title="Proxy Management Disconnected"
        description="Connect a CLIProxyAPI management key in Settings to inspect and manage routing strategy, priority tiers, weights, and cooldowns."
        actionLabel="Open Settings"
        onAction={() => setRoute('settings')}
      />
    );
  }

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
        <Flex direction="column" gap="spacing-half">
          <Text variant="header-2">Routing &amp; Scheduling Policy</Text>
          <Text variant="body-1" color="secondary">
            Effective core routing strategy, provider &amp; credential priority tiers, weights, session affinity, and cooldowns · Read-only on load
          </Text>
        </Flex>
        <Flex alignItems="center" gap="spacing-2">
          <Button view="outlined" size="s" loading={loading} onClick={() => void loadBoard()}>
            <Icon data={ArrowsRotateLeft} size={14} />
            Reload
          </Button>
          {pendingChanges.length > 0 && dataMode === 'live' && (
            <>
              <Button
                view="flat"
                size="s"
                onClick={() => {
                  if (board) setDraftSettings(board.settings);
                  setDraftPriorities({});
                  setDraftWeights({});
                }}
              >
                Discard ({pendingChanges.length})
              </Button>
              <Button view="action" size="s" onClick={() => setReviewOpen(true)}>
                Review &amp; Save ({pendingChanges.length})
              </Button>
            </>
          )}
        </Flex>
      </Flex>

      {error && (
        <Alert
          theme="danger"
          title="Unable to load or save routing state"
          message={error}
          actions={<Alert.Action onClick={() => void loadBoard()}>Reload Live Config</Alert.Action>}
        />
      )}
      {partialApplyReport && (
        <Alert
          theme="danger"
          title={`Partial routing save — failed on ${partialApplyReport.failedTarget}`}
          message={`Error: ${partialApplyReport.failedError}. Applied (${partialApplyReport.applied.length}): ${
            partialApplyReport.applied.join('; ') || 'none'
          }. Skipped (${partialApplyReport.skipped.length}): ${
            partialApplyReport.skipped.join('; ') || 'none'
          }. Recovery: the board has been reloaded from live CLIProxyAPI state; review what landed before retrying remaining edits.`}
        />
      )}
      {notice && <Alert theme="success" title={notice} />}

      {loading && !board ? (
        <StateNotice kind="loading" title="Loading routing configuration..." description="Fetching /config, /credentials, and /plugins without modifying proxy state." />
      ) : board && draftSettings ? (
        <>
          {/* Core Routing Strategy vs Native Plugin Priority — Explicitly Separated */}
          <div className="cpa-grid-even">
            <div className="cpa-panel" data-testid="core-routing-policy-panel">
              <Flex alignItems="center" justifyContent="space-between" gap="spacing-2">
                <Flex alignItems="center" gap="spacing-1">
                  <Icon data={BranchesRight} size={16} />
                  <Text variant="subheader-2">Core Routing Strategy</Text>
                </Flex>
                <Label size="xs" theme="info">CLIProxyAPI Core</Label>
              </Flex>

              <Flex direction="column" gap="spacing-2">
                <Select
                  label="Effective Strategy"
                  value={[draftSettings.strategy]}
                  onUpdate={(v) =>
                    setDraftSettings({
                      ...draftSettings,
                      strategy: (v[0] ?? 'round-robin') as RoutingStrategy,
                    })
                  }
                  options={[
                    { value: 'round-robin', content: 'Round Robin (default)' },
                    { value: 'weighted-round-robin', content: 'Weighted Round Robin' },
                    { value: 'fill-first', content: 'Fill First (priority drain)' },
                  ]}
                />
                <Flex alignItems="center" justifyContent="space-between">
                  <Flex direction="column" gap="spacing-half">
                    <Text variant="body-1">Session Affinity</Text>
                    <Text variant="caption-2" color="secondary">
                      Pin repeat turns in a session to the same upstream credential when eligible
                    </Text>
                  </Flex>
                  <Switch
                    checked={draftSettings.sessionAffinity}
                    onUpdate={(checked) =>
                      setDraftSettings({ ...draftSettings, sessionAffinity: checked })
                    }
                  />
                </Flex>
                <Flex gap="spacing-2" wrap="wrap">
                  <TextInput
                    label="Request Retries"
                    type="number"
                    value={String(draftSettings.requestRetry)}
                    onUpdate={(v) =>
                      setDraftSettings({
                        ...draftSettings,
                        requestRetry: Math.max(0, Number.parseInt(v, 10) || 0),
                      })
                    }
                  />
                  <TextInput
                    label="Max Retry Credentials"
                    type="number"
                    value={String(draftSettings.maxRetryCredentials)}
                    onUpdate={(v) =>
                      setDraftSettings({
                        ...draftSettings,
                        maxRetryCredentials: Math.max(0, Number.parseInt(v, 10) || 0),
                      })
                    }
                  />
                </Flex>
                <Text variant="caption-2" color="secondary">
                  Force model prefix: {draftSettings.forceModelPrefix ? 'Enabled' : 'Disabled'} ·
                  Active priority tiers: {tiers.length} · Schedulable members: {effectiveMembers.length}
                </Text>
              </Flex>
            </div>

            <div className="cpa-panel" data-testid="native-plugin-priority-panel">
              <Flex alignItems="center" justifyContent="space-between" gap="spacing-2">
                <Flex alignItems="center" gap="spacing-1">
                  <Icon data={Puzzle} size={16} />
                  <Text variant="subheader-2">Native Plugin Priority (Separate)</Text>
                </Flex>
                <Button view="flat" size="xs" onClick={() => setRoute('plugins')}>
                  Open Plugins
                </Button>
              </Flex>
              <Text variant="caption-2" color="secondary">
                Native plugins configure their own execution priority independently from core routing strategy. Registration and configured priority confirm the plugin is active, but do not by themselves establish which scheduler selected a specific historical request.
              </Text>
              <ConsoleTable
                data={pluginPriorityRows}
                emptyMessage="No native plugins configured on this CLIProxyAPI instance."
                columns={[
                  {
                    id: 'plugin',
                    name: 'Plugin',
                    cell: (r) => (
                      <Flex direction="column">
                        <Text variant="body-1">{r.name}</Text>
                        <Text variant="caption-2" color="secondary" className="cpa-mono">
                          {r.id} · v{r.version}
                        </Text>
                      </Flex>
                    ),
                  },
                  {
                    id: 'prio',
                    name: 'Config Priority',
                    cell: (r) => (
                      <Label size="xs" theme={r.configuredPriority != null ? 'info' : 'normal'}>
                        {r.configuredPriority != null ? `Priority ${r.configuredPriority}` : 'Default'}
                      </Label>
                    ),
                  },
                  {
                    id: 'state',
                    name: 'Effective State',
                    cell: (r) => (
                      <Label
                        size="xs"
                        theme={r.effectiveEnabled ? 'success' : r.registered ? 'warning' : 'normal'}
                      >
                        {r.effectiveEnabled ? 'Active' : r.registered ? 'Disabled' : 'Configured only'}
                      </Label>
                    ),
                  },
                ]}
              />
            </div>
          </div>

          {/* Priority Tiers & Model Route Preview */}
          <div className="cpa-panel">
            <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
              <Flex direction="column" gap="spacing-half">
                <Text variant="subheader-2">Priority Tiers, Weights &amp; Active Cooldowns</Text>
                <Text variant="caption-2" color="secondary">
                  Higher priority numbers are selected first. Filter by model ID to preview eligibility and active cooldowns without mutating proxy state.
                </Text>
              </Flex>
              <div style={{ minWidth: 260 }}>
                <TextInput
                  size="s"
                  placeholder="Preview route for model (e.g. claude-sonnet-4-6)…"
                  value={modelPreviewQuery}
                  onUpdate={setModelPreviewQuery}
                  hasClear
                />
              </div>
            </Flex>

            <ConsoleTable
              data={previewItems}
              emptyMessage="No schedulable API keys or OAuth credentials configured."
              columns={[
                {
                  id: 'priority',
                  name: 'Priority',
                  cell: (r) => (
                    <Flex alignItems="center" gap="spacing-1">
                      <Label size="xs" theme="info" className="cpa-mono">
                        P{r.member.priority}
                      </Label>
                      {r.member.kind === 'credential' && !r.member.locked && dataMode === 'live' && (
                        <>
                          <Button
                            view="flat"
                            size="xs"
                            aria-label={`Increase priority for ${r.member.name}`}
                            onClick={() => stepPriority(r.member, 1)}
                          >
                            <Icon data={ArrowUp} size={12} />
                          </Button>
                          <Button
                            view="flat"
                            size="xs"
                            aria-label={`Decrease priority for ${r.member.name}`}
                            onClick={() => stepPriority(r.member, -1)}
                          >
                            <Icon data={ArrowDown} size={12} />
                          </Button>
                        </>
                      )}
                    </Flex>
                  ),
                },
                {
                  id: 'member',
                  name: 'Member',
                  cell: (r) => (
                    <Flex direction="column">
                      <Text variant="body-1">{r.member.name}</Text>
                      <Text variant="caption-2" color="secondary" className="cpa-mono">
                        {r.member.family} · {r.member.kind}
                        {r.member.detail ? ` · ${r.member.detail}` : ''}
                      </Text>
                    </Flex>
                  ),
                },
                {
                  id: 'weight',
                  name: 'Weight',
                  cell: (r) => (
                    <span className="cpa-mono">
                      {r.member.weights.map((w) => w.weight ?? 1).join(', ')}
                    </span>
                  ),
                },
                {
                  id: 'eligibility',
                  name: 'Route Status / Cooldown',
                  cell: (r) => (
                    <Flex alignItems="center" gap="spacing-1" wrap="wrap">
                      <Label
                        size="xs"
                        theme={
                          r.status === 'eligible'
                            ? 'success'
                            : r.status === 'cooling_down'
                            ? 'warning'
                            : r.status === 'disabled'
                            ? 'normal'
                            : 'danger'
                        }
                        icon={
                          <Icon
                            data={r.status === 'eligible' ? CircleCheck : TriangleExclamation}
                            size={12}
                          />
                        }
                      >
                        {r.status === 'cooling_down' && r.cooldownRemainingMs != null
                          ? `Cooldown (${formatCooldownRemaining(r.cooldownRemainingMs)})`
                          : r.status.replace(/_/g, ' ')}
                      </Label>
                      {r.member.locked && <Label size="xs" theme="normal">Runtime-only</Label>}
                      {r.member.prefix && (
                        <Label size="xs" theme="info">prefix: {r.member.prefix}</Label>
                      )}
                    </Flex>
                  ),
                },
              ]}
            />
          </div>

          <Dialog open={reviewOpen} onOpenChange={setReviewOpen}>
            <Dialog.Header caption="Confirm Routing Changes" />
            <Dialog.Body>
              <Flex direction="column" gap="spacing-2" style={{ minWidth: 360 }}>
                <Text variant="body-1">
                  The following changes will be applied to CLIProxyAPI and verified on reload:
                </Text>
                {pendingChanges.map((c, idx) => (
                  <Text key={idx} variant="body-1" className="cpa-mono">
                    • {c}
                  </Text>
                ))}
                <Alert
                  theme="info"
                  title="Non-destructive write"
                  message="Only touched credential fields and routing policy keys are updated; unrelated configuration remains intact."
                />
              </Flex>
            </Dialog.Body>
            <Dialog.Footer
              onClickButtonCancel={() => setReviewOpen(false)}
              onClickButtonApply={() => void handleApplyChanges()}
              propsButtonApply={{ loading: saving }}
              textButtonCancel="Cancel"
              textButtonApply="Apply Changes"
            />
          </Dialog>
        </>
      ) : null}
    </Flex>
  );
};
