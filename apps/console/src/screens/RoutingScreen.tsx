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
  TriangleExclamation,
} from '@gravity-ui/icons';
import type { PluginListEntry } from '@cliproxy-finops/analytics-contracts';
import { ConsoleTable, StateNotice } from '@cliproxy-finops/ui';
import { useConsole } from '../state/consoleStore';
import {
  buildRoutingBoard,
  buildRoutingFingerprint,
  extractConfiguredPluginConfigs,
  groupMembersByPriority,
  previewRouteForModel,
  type CatalogStatus,
  type RoutingBoard,
  type RoutingMember,
  type RoutingSettings,
  type RoutingStrategy,
} from '../utils/routingBoard';
import {
  deriveAutoRoutingPanelState,
  formatSchedulerWeight,
  parseSubscriptionRoutingSnapshot,
  type AutoRoutingAccountRow,
  type AutoRoutingQuotaCell,
  type AutoRoutingSnapshot,
} from '../utils/autoRouting';
import { formatCountdown, formatObservationAge } from '../utils/quotaDisplay';
import { ProviderLogo } from '../components/ProviderLogo';
import { ManagementApiError } from '@cliproxy-finops/api-client';
import { extractConfiguredProviderGroups, serializeProviderGroupsForWire, type ProviderFamilyId } from '../utils/providerConfig';

const QUOTA_AWARE_PLUGIN_ID = 'quota-aware';
const AUTO_ROUTING_REFRESH_MS = 30_000;

function formatCooldownRemaining(ms: number): string {
  const sec = Math.ceil(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.ceil(sec / 60);
  if (min < 60) return `${min}m`;
  return `${Math.floor(min / 60)}h ${min % 60}m`;
}

function autoScoreTheme(
  kind: AutoRoutingAccountRow['scoreKind']
): 'success' | 'info' | 'warning' | 'danger' | 'normal' {
  switch (kind) {
    case 'computed':
      return 'success';
    case 'neutral_fallback':
      return 'normal';
    case 'custom_priority':
      return 'info';
    case 'cooldown':
      return 'warning';
    case 'unavailable':
      return 'danger';
  }
}

function renderAutoQuotaCell(cell: AutoRoutingQuotaCell | null, nowMs: number): React.ReactNode {
  if (!cell) {
    return <Text variant="caption-2" color="secondary">—</Text>;
  }
  const pct = cell.remainingPct != null ? Math.round(cell.remainingPct) : null;
  const theme = cell.expired
    ? 'normal'
    : cell.stale
    ? 'warning'
    : pct !== null && pct <= 15
    ? 'danger'
    : pct !== null && pct <= 35
    ? 'warning'
    : 'success';
  return (
    <Flex direction="column" gap="spacing-half">
      <Flex alignItems="center" gap="spacing-1" wrap="wrap">
        {pct !== null ? (
          <Label size="xs" theme={theme} className="cpa-mono">
            {pct}%{cell.expired ? ' (exp)' : cell.stale ? ' (stale)' : ''}
          </Label>
        ) : (
          <Text variant="caption-2" color="secondary">
            {cell.expired ? 'Expired' : '—'}
          </Text>
        )}
      </Flex>
      {cell.resetsAtMs != null && (
        <Text variant="caption-2" color="secondary" className="cpa-mono">
          {cell.expired ? 'Reset' : `↺ ${formatCountdown(cell.resetsAtMs, nowMs)}`}
        </Text>
      )}
    </Flex>
  );
}

async function runBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let idx = 0;
  const worker = async () => {
    while (idx < items.length) {
      const i = idx++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return out;
}

export const RoutingScreen: React.FC = () => {
  const { dataMode, mgmtAdapter, mgmtCaps, connectionVersion, setRoute } = useConsole();

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pluginLoadError, setPluginLoadError] = useState<string | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [partialApplyReport, setPartialApplyReport] = useState<{
    applied: string[];
    failedTarget: string;
    failedError: string;
    skipped: string[];
  } | null>(null);
  const [loadedConfigFingerprint, setLoadedConfigFingerprint] = useState<string | null>(null);
  const [rawConfig, setRawConfig] = useState<Record<string, unknown> | null>(null);
  const [configEtag, setConfigEtag] = useState<string | null>(null);
  const [board, setBoard] = useState<RoutingBoard | null>(null);
  const [draftSettings, setDraftSettings] = useState<RoutingSettings | null>(null);
  const [draftPriorities, setDraftPriorities] = useState<Record<string, number>>({});
  // Keyed by `${memberKey}::${weightIndex}` so multi-key compat groups can edit each key weight independently (10.3)!
  const [draftWeights, setDraftWeights] = useState<Record<string, number | null>>({});
  const [plugins, setPlugins] = useState<PluginListEntry[]>([]);
  const [pluginConfigs, setPluginConfigs] = useState<Record<string, Record<string, unknown>>>({});
  const [autoRouting, setAutoRouting] = useState<AutoRoutingSnapshot | null>(null);
  const [autoRoutingLoading, setAutoRoutingLoading] = useState(false);
  const [autoRoutingError, setAutoRoutingError] = useState<string | null>(null);
  const [autoRoutingLastFetchedMs, setAutoRoutingLastFetchedMs] = useState<number | null>(null);
  const [modelPreviewQuery, setModelPreviewQuery] = useState('');
  const [reviewOpen, setReviewOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  // 10.4: Explicit confirmed operational resets (never executed on load)
  const [confirmClearAffinityOpen, setConfirmClearAffinityOpen] = useState(false);
  const [confirmResetCooldownOpen, setConfirmResetCooldownOpen] = useState(false);
  const [resetBusy, setResetBusy] = useState(false);

  // Tick every 5s so expired cooldowns and countdowns update smoothly (10.1)
  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 5_000);
    return () => clearInterval(t);
  }, []);

  const quotaAwarePlugin = useMemo(
    () => plugins.find((p) => p.id === QUOTA_AWARE_PLUGIN_ID) ?? null,
    [plugins]
  );

  const autoRoutingPanelState = useMemo(
    () =>
      deriveAutoRoutingPanelState({
        dataMode,
        pluginLoadError,
        quotaAwarePlugin,
      }),
    [dataMode, pluginLoadError, quotaAwarePlugin]
  );

  const loadAutoRouting = useCallback(
    async (explicitPlugin?: PluginListEntry | null) => {
      if (dataMode !== 'live') {
        const now = Date.now();
        setAutoRouting(
          parseSubscriptionRoutingSnapshot(
            {
              generated_at_ms: now,
              stale_after_minutes: 30,
              accounts: [
                {
                  account: 'claude-max-01.json',
                  provider: 'claude',
                  status: 'computed',
                  is_computed: true,
                  weight: 4.73,
                  priority: 0,
                  short_window: { remaining_pct: 90, resets_at_ms: now + 20 * 60_000 },
                  weekly_window: { remaining_pct: 68, resets_at_ms: now + 3 * 86400_000 },
                  last_observed_at_ms: now - 45_000,
                },
                {
                  account: 'claude-max-02.json',
                  provider: 'claude',
                  status: 'computed',
                  is_computed: true,
                  weight: 0.7,
                  priority: 0,
                  short_window: { remaining_pct: 35, resets_at_ms: now + 267 * 60_000 },
                  weekly_window: { remaining_pct: 42, resets_at_ms: now + 4 * 86400_000 },
                  last_observed_at_ms: now - 60_000,
                },
                {
                  account: 'codex-team-01.json',
                  provider: 'codex',
                  status: 'neutral_fallback',
                  is_fallback: true,
                  weight: 1.0,
                  priority: 0,
                  last_observed_at_ms: now - 40 * 60_000,
                  reason: 'Observation older than 30m — neutral fallback weight 1.00',
                },
              ],
            },
            now
          )
        );
        setAutoRoutingLastFetchedMs(now);
        setAutoRoutingError(null);
        setAutoRoutingLoading(false);
        return;
      }

      if (!mgmtCaps) {
        setAutoRouting(null);
        setAutoRoutingError(null);
        return;
      }

      const targetPlugin = explicitPlugin !== undefined ? explicitPlugin : quotaAwarePlugin;
      if (!targetPlugin || !targetPlugin.registered || !targetPlugin.effectiveEnabled) {
        setAutoRouting(null);
        setAutoRoutingError(null);
        return;
      }

      setAutoRoutingLoading(true);
      try {
        const advertisedRoute = targetPlugin.managementRoutes?.find(
          (r) => r.method === 'GET' && r.path.replace(/^\/+/, '').includes('subscription-routing')
        );
        // The core can advertise a v0 management path. The adapter adds the API prefix.
        const subpath = advertisedRoute
          ? advertisedRoute.path.replace(/^\/+/, '').replace(/^v0\/management\//, '')
          : 'subscription-routing';

        const fetchWithGen = async (gen?: string) => {
          const raw = await mgmtAdapter.getPluginRoute<unknown>(
            QUOTA_AWARE_PLUGIN_ID,
            subpath,
            { generation: gen }
          );
          const ts = Date.now();
          setAutoRouting(parseSubscriptionRoutingSnapshot(raw, ts));
          setAutoRoutingLastFetchedMs(ts);
          setAutoRoutingError(null);
        };

        try {
          await fetchWithGen(targetPlugin.runtimeGeneration);
        } catch (err) {
          // If plugin generation rotated after reload (409/412), re-read /plugins once and retry
          if (err instanceof ManagementApiError && (err.status === 409 || err.status === 412)) {
            const refreshed = await mgmtAdapter.listPluginsNormalized();
            setPlugins(refreshed.plugins);
            const nextPlugin = refreshed.plugins.find((p) => p.id === QUOTA_AWARE_PLUGIN_ID);
            if (nextPlugin?.registered && nextPlugin.effectiveEnabled) {
              await fetchWithGen(nextPlugin.runtimeGeneration);
              return;
            }
          }
          throw err;
        }
      } catch (err) {
        setAutoRoutingError(
          err instanceof Error
            ? err.message
            : 'Unable to fetch automatic subscription routing snapshot from quota-aware plugin'
        );
      } finally {
        setAutoRoutingLoading(false);
      }
    },
    [dataMode, mgmtCaps, mgmtAdapter, quotaAwarePlugin]
  );

  const loadBoard = useCallback(async () => {
    if (dataMode !== 'live') {
      const syntheticRaw = {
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
              models: [{ name: 'claude-sonnet-4-6' }, { name: 'claude-opus-4-6' }],
              keys: [{ 'api-key': 'sk-ant-demo-0001', weight: 3 }],
            },
          ],
        },
      };
      const syntheticCreds = [
        {
          name: 'claude-max-01.json',
          type: 'claude',
          email: 'ops-seat-01@example.com',
          priority: 20,
          weight: 2,
          models: ['claude-sonnet-4-6', 'claude-opus-4-6'],
          cooldowns: [],
        },
        {
          name: 'codex-team-01.json',
          type: 'codex',
          email: 'codex-seat-01@example.com',
          priority: 10,
          weight: 1,
          models: ['gpt-5.3-codex'],
          cooldowns: [],
        },
      ];
      const syntheticBoard = buildRoutingBoard(syntheticRaw, syntheticCreds);
      setRawConfig(syntheticRaw);
      setBoard(syntheticBoard);
      setDraftSettings(syntheticBoard.settings);
      setDraftPriorities({});
      setDraftWeights({});
      setPlugins([]);
      setPluginConfigs({});
      setPluginLoadError(null);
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
    setPluginLoadError(null);
    try {
      // Strictly READ-ONLY on load: GET /config, GET /credentials, GET /plugins (independent error!)
      const [cfgRes, credsRes, pluginsOutcome] = await Promise.all([
        mgmtAdapter.getConfigWithMeta(),
        mgmtAdapter.listCredentials(),
        mgmtAdapter
          .listPluginsNormalized()
          .then((res) => ({ ok: true as const, res }))
          .catch((err) => ({
            ok: false as const,
            error: err instanceof Error ? err.message : 'Unable to query /plugins',
          })),
      ]);

      const cfg = cfgRes.data;
      const files = credsRes.files ?? [];
      setRawConfig(cfg);
      setConfigEtag(cfgRes.etag);
      setLoadedConfigFingerprint(buildRoutingFingerprint(cfg, files));
      setPluginConfigs(extractConfiguredPluginConfigs(cfg));

      if (pluginsOutcome.ok) {
        setPlugins(pluginsOutcome.res.plugins);
        setPluginLoadError(null);
        const qa = pluginsOutcome.res.plugins.find((p) => p.id === QUOTA_AWARE_PLUGIN_ID) ?? null;
        void loadAutoRouting(qa);
      } else {
        setPlugins([]);
        setPluginLoadError(pluginsOutcome.error);
        setAutoRouting(null);
        setAutoRoutingError(null);
      }

      // Build immediately so board renders fast, then enrich with bounded-concurrency catalogs (10.2)
      const initialBoard = buildRoutingBoard(cfg, files);
      setBoard(initialBoard);
      setDraftSettings(initialBoard.settings);
      setDraftPriorities({});
      setDraftWeights({});
      setLoading(false);

      // 10.2: Bounded-concurrency fetch of credential & channel model catalogs
      const credNames = files
        .map((f) => String(f.name ?? '').trim())
        .filter(Boolean);
      const families = Array.from(
        new Set(
          files
            .map((f) => String(f.type ?? f.provider ?? '').trim().toLowerCase())
            .filter(Boolean)
        )
      );
      if (credNames.length > 0 || families.length > 0) {
        setCatalogLoading(true);
        try {
          const credCatalog: Record<string, { models: string[]; status: CatalogStatus }> = {};
          const chanCatalog: Record<string, { models: string[]; status: CatalogStatus }> = {};
          await Promise.all([
            runBounded(credNames.slice(0, 40), 4, async (name) => {
              try {
                const res = await mgmtAdapter.getCredentialModels(name);
                const ids = (res.models ?? []).map((m) => String(m.id ?? '').trim()).filter(Boolean);
                credCatalog[name] = { models: ids, status: ids.length > 0 ? 'loaded' : 'empty' };
              } catch {
                credCatalog[name] = { models: [], status: 'error' };
              }
            }),
            runBounded(families, 4, async (fam) => {
              try {
                const res = await mgmtAdapter.getChannelModels(fam);
                const ids = (res.models ?? []).map((m) => String(m.id ?? '').trim()).filter(Boolean);
                chanCatalog[fam] = { models: ids, status: ids.length > 0 ? 'loaded' : 'empty' };
              } catch {
                chanCatalog[fam] = { models: [], status: 'error' };
              }
            }),
          ]);
          setBoard(
            buildRoutingBoard(cfg, files, {
              credentialModels: credCatalog,
              channelModels: chanCatalog,
            })
          );
        } finally {
          setCatalogLoading(false);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load CLIProxyAPI routing state');
      setLoading(false);
    }
  }, [dataMode, mgmtAdapter, mgmtCaps]);

  useEffect(() => {
    setBoard(null);
    setDraftSettings(null);
    setDraftPriorities({});
    setDraftWeights({});
    setAutoRouting(null);
    setAutoRoutingError(null);
    setAutoRoutingLastFetchedMs(null);
    setNotice(null);
    void loadBoard();
  }, [loadBoard, connectionVersion]);

  // Load demo auto-routing snapshot in synthetic mode
  useEffect(() => {
    if (dataMode !== 'live') {
      void loadAutoRouting(null);
    }
  }, [dataMode, loadAutoRouting]);

  // Refresh automatic subscription routing every 30s strictly while tab is visible
  useEffect(() => {
    if (dataMode !== 'live') return;
    if (!quotaAwarePlugin?.registered || !quotaAwarePlugin.effectiveEnabled) return;

    const tick = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      void loadAutoRouting(quotaAwarePlugin);
    };

    const intervalId = window.setInterval(tick, AUTO_ROUTING_REFRESH_MS);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void loadAutoRouting(quotaAwarePlugin);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [dataMode, quotaAwarePlugin, loadAutoRouting]);

  const effectiveMembers: RoutingMember[] = useMemo(() => {
    if (!board) return [];
    return board.members.map((m) => ({
      ...m,
      priority: draftPriorities[m.key] ?? m.priority,
      weights: m.weights.map((w) => {
        const wk = `${m.key}::${w.index}`;
        return wk in draftWeights ? { ...w, weight: draftWeights[wk] } : w;
      }),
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

  const isLegacyV0 = mgmtCaps?.apiVersion === 'v0';

  const pendingChanges = useMemo(() => {
    if (!board || !draftSettings) return [];
    const changes: string[] = [];
    if (draftSettings.strategy !== board.settings.strategy) {
      changes.push(`Strategy: ${board.settings.strategy} → ${draftSettings.strategy}`);
    }
    if (!isLegacyV0 && draftSettings.sessionAffinity !== board.settings.sessionAffinity) {
      changes.push(
        `Session affinity: ${board.settings.sessionAffinity ? 'On' : 'Off'} → ${
          draftSettings.sessionAffinity ? 'On' : 'Off'
        }`
      );
    }
    if (!isLegacyV0 && draftSettings.requestRetry !== board.settings.requestRetry) {
      changes.push(`Request retries: ${board.settings.requestRetry} → ${draftSettings.requestRetry}`);
    }
    if (!isLegacyV0 && draftSettings.maxRetryCredentials !== board.settings.maxRetryCredentials) {
      changes.push(
        `Max retry credentials: ${board.settings.maxRetryCredentials} → ${draftSettings.maxRetryCredentials}`
      );
    }
    for (const m of board.members) {
      const nextPrio = draftPriorities[m.key];
      if (nextPrio !== undefined && nextPrio !== m.priority) {
        changes.push(`${m.name} (${m.kind}): priority ${m.priority} → ${nextPrio}`);
      }
      for (const w of m.weights) {
        const wk = `${m.key}::${w.index}`;
        if (wk in draftWeights && draftWeights[wk] !== w.weight) {
          changes.push(
            `${m.name} [${w.label}]: weight ${w.weight ?? 'default'} → ${draftWeights[wk] ?? 'default'}`
          );
        }
      }
    }
    return changes;
  }, [board, draftSettings, draftPriorities, draftWeights, isLegacyV0]);

  const stepPriority = (member: RoutingMember, delta: number) => {
    if (member.locked) return;
    const current = draftPriorities[member.key] ?? member.priority;
    setDraftPriorities((prev) => ({ ...prev, [member.key]: current + delta }));
  };

  const setWeightDraft = (memberKey: string, weightIndex: number, raw: string) => {
    const wk = `${memberKey}::${weightIndex}`;
    const trimmed = raw.trim();
    if (trimmed === '') {
      setDraftWeights((prev) => ({ ...prev, [wk]: null }));
      return;
    }
    const parsed = Number.parseInt(trimmed, 10);
    if (Number.isInteger(parsed) && parsed >= 0) {
      setDraftWeights((prev) => ({ ...prev, [wk]: parsed }));
    }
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

    // 1. Credential priority & weight edits
    for (const m of board.members) {
      if (m.location.kind !== 'credential') continue;
      const fields: Record<string, unknown> = {};
      if (draftPriorities[m.key] !== undefined && draftPriorities[m.key] !== m.priority) {
        fields.priority = draftPriorities[m.key];
      }
      const wk = `${m.key}::0`;
      if (wk in draftWeights && draftWeights[wk] !== (m.weights[0]?.weight ?? null)) {
        fields.weight = draftWeights[wk];
      }
      if (Object.keys(fields).length > 0) {
        const credName = m.location.name;
        const credAuthIndex = m.location.authIndex;
        plannedSteps.push({
          id: m.key,
          label: `Credential ${m.name} (${Object.keys(fields).join(', ')})`,
          run: async () => {
            await mgmtAdapter.patchCredentialFields(credName, fields, credAuthIndex);
          },
        });
      }
    }

    // 2. Native API-key & OpenAI-compatibility group priority/weight edits preserving siblings (10.3)
    const touchedFamilies = new Set<ProviderFamilyId>();
    for (const m of board.members) {
      if (m.location.kind === 'apiKey' || m.location.kind === 'compat') {
        const prioChanged = draftPriorities[m.key] !== undefined && draftPriorities[m.key] !== m.priority;
        const weightChanged = m.weights.some((w) => {
          const wk = `${m.key}::${w.index}`;
          return wk in draftWeights && draftWeights[wk] !== w.weight;
        });
        if (prioChanged || weightChanged) {
          touchedFamilies.add(
            m.location.kind === 'compat' ? 'openai-compatibility' : m.location.family
          );
        }
      }
    }

    if (touchedFamilies.size > 0 && rawConfig) {
      const allGroups = extractConfiguredProviderGroups(rawConfig);
      for (const fam of touchedFamilies) {
        const famGroups = allGroups
          .filter((g) => g.family === fam)
          .map((g) => {
            const nextKeys = g.keys.map((k, keyIdx) => {
              if (fam === 'openai-compatibility') {
                const mk = `compat:${g.groupIndex}`;
                const wk = `${mk}::${keyIdx}`;
                return wk in draftWeights ? { ...k, weight: draftWeights[wk] } : k;
              }
              const mk = `key:${fam}:${g.groupIndex}:${keyIdx}`;
              const wk = `${mk}::0`;
              return wk in draftWeights ? { ...k, weight: draftWeights[wk] } : k;
            });
            let nextPriority = g.priority;
            if (fam === 'openai-compatibility') {
              const mk = `compat:${g.groupIndex}`;
              if (draftPriorities[mk] !== undefined) nextPriority = draftPriorities[mk];
            } else {
              const mk0 = `key:${fam}:${g.groupIndex}:0`;
              if (draftPriorities[mk0] !== undefined) nextPriority = draftPriorities[mk0];
            }
            return { ...g, priority: nextPriority, keys: nextKeys };
          });
        plannedSteps.push({
          id: `family:${fam}`,
          label: `Provider family ${fam} priority/weights`,
          run: async () => {
            await mgmtAdapter.putApiKeysFamily(
              fam,
              serializeProviderGroupsForWire(famGroups, isLegacyV0 ? 'v0' : 'v8'),
              { ifMatch: configEtag ?? undefined }
            );
          },
        });
      }
    }

    // 3. Core routing config (10.4: uses v0 /routing/strategy when connected to legacy v0!)
    if (isLegacyV0) {
      if (draftSettings.strategy !== board.settings.strategy) {
        plannedSteps.push({
          id: 'v0-strategy',
          label: `Legacy routing strategy (${draftSettings.strategy})`,
          run: async () => {
            await mgmtAdapter.putRoutingStrategy(draftSettings.strategy);
          },
        });
      }
    } else {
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
            await mgmtAdapter.patchConfig(
              { routing: routingPatch },
              { ifMatch: configEtag ?? undefined }
            );
          },
        });
      }
    }

    // Q04 + 14.1: Pre-save concurrent change detection covering BOTH config AND credentials
    try {
      const [latestCfg, latestCreds] = await Promise.all([
        mgmtAdapter.getConfig(),
        mgmtAdapter.listCredentials(),
      ]);
      const latestFp = buildRoutingFingerprint(latestCfg, latestCreds.files ?? []);
      if (loadedConfigFingerprint && latestFp !== loadedConfigFingerprint) {
        setReviewOpen(false);
        setSaving(false);
        setError(
          'Concurrent configuration or credential routing change detected on CLIProxyAPI since this board loaded. No changes were applied — click Reload to fetch the latest state before editing.'
        );
        return;
      }
    } catch (err) {
      setReviewOpen(false);
      setSaving(false);
      setError(
        `Pre-save configuration/credential check failed (no changes applied): ${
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
    await loadBoard();
  };

  const handleConfirmClearAffinity = async () => {
    setResetBusy(true);
    try {
      await mgmtAdapter.clearSessionAffinity();
      setNotice('Cleared active session affinity bindings on CLIProxyAPI.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to clear session affinity');
    } finally {
      setResetBusy(false);
      setConfirmClearAffinityOpen(false);
    }
  };

  const handleConfirmResetCooldown = async () => {
    setResetBusy(true);
    try {
      await mgmtAdapter.resetCooldown({});
      setNotice('Reset active routing cooldowns on CLIProxyAPI.');
      await loadBoard();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to reset cooldowns');
    } finally {
      setResetBusy(false);
      setConfirmResetCooldownOpen(false);
    }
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
            Effective core routing strategy, provider &amp; credential priority tiers, per-key weights, session affinity, and live cooldowns · Read-only on load
          </Text>
        </Flex>
        <Flex alignItems="center" gap="spacing-2" wrap="wrap">
          {dataMode === 'live' && !isLegacyV0 && (
            <Button view="outlined" size="s" onClick={() => setConfirmClearAffinityOpen(true)}>
              Clear Affinity Cache
            </Button>
          )}
          {dataMode === 'live' && (
            <Button view="outlined" size="s" onClick={() => setConfirmResetCooldownOpen(true)}>
              Reset Cooldowns
            </Button>
          )}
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

      {isLegacyV0 && (
        <Alert
          theme="warning"
          title="Legacy /v0/management routing mode"
          message="Connected to a pre-v8 server. Strategy changes use PUT /v0/management/routing/strategy; session-affinity and retry fields require CLIProxyAPI v8."
        />
      )}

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
          }.`}
        />
      )}
      {notice && <Alert theme="success" title={notice} />}

      {loading && !board ? (
        <StateNotice kind="loading" title="Loading routing configuration..." description="Fetching /config, /credentials, and /plugins without modifying proxy state." />
      ) : board && draftSettings ? (
        <>
          {/* Read-only Automatic Subscription Routing (quota-aware plugin snapshot) ABOVE core editor */}
          <div className="cpa-panel" data-testid="automatic-subscription-routing-panel">
            <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
              <Flex direction="column" gap="spacing-half" style={{ minWidth: 0 }}>
                <Flex alignItems="center" gap="spacing-1" wrap="wrap">
                  <Icon data={Puzzle} size={16} />
                  <Text variant="subheader-2">Automatic Subscription Routing</Text>
                  <Label size="xs" theme="info">Read-only · Live Scheduler</Label>
                  {autoRoutingPanelState === 'active' && (
                    <Label size="xs" theme="success" data-testid="auto-routing-state-badge">
                      Active · {quotaAwarePlugin?.metadata?.name || 'quota-aware'}
                      {quotaAwarePlugin?.metadata?.version ? ` v${quotaAwarePlugin.metadata.version}` : ''}
                    </Label>
                  )}
                  {autoRoutingPanelState === 'status_unavailable' && (
                    <Label size="xs" theme="warning" data-testid="auto-routing-state-badge">
                      Status unavailable
                    </Label>
                  )}
                  {autoRoutingPanelState === 'disabled' && (
                    <Label size="xs" theme="normal" data-testid="auto-routing-state-badge">
                      Disabled
                    </Label>
                  )}
                  {autoRoutingPanelState === 'demo' && (
                    <Label size="xs" theme="warning" data-testid="auto-routing-state-badge">
                      Demo Preview
                    </Label>
                  )}
                </Flex>
                <Text variant="caption-2" color="secondary">
                  Live per-account weights computed by the quota-aware scheduler from recent quota windows (&le;30m). Refreshes every 30s while visible. Leave core routing weights below blank — live scores are never copied into saved settings.
                </Text>
              </Flex>
              <Flex alignItems="center" gap="spacing-2" wrap="wrap">
                {(autoRouting?.generatedAtMs ?? autoRoutingLastFetchedMs) && (
                  <Text variant="caption-2" color="secondary" className="cpa-mono">
                    Snapshot {formatObservationAge(Math.max(0, nowMs - (autoRouting?.generatedAtMs ?? autoRoutingLastFetchedMs!)))}
                  </Text>
                )}
                {(autoRoutingPanelState === 'demo' || autoRoutingPanelState === 'active') && (
                  <Button
                    view="outlined"
                    size="xs"
                    loading={autoRoutingLoading}
                    onClick={() => void loadAutoRouting(quotaAwarePlugin)}
                    data-testid="refresh-auto-routing-btn"
                  >
                    <Icon data={ArrowsRotateLeft} size={12} />
                    Refresh Scores
                  </Button>
                )}
              </Flex>
            </Flex>

            {autoRoutingError && autoRoutingPanelState === 'active' && (
              <Alert
                theme="warning"
                title="Automatic subscription routing snapshot unavailable"
                message={autoRoutingError}
              />
            )}

            {autoRoutingPanelState === 'status_unavailable' ? (
              <Alert
                theme="warning"
                title="Automatic scheduler status unavailable"
                message={`Unable to verify whether the quota-aware scheduler is active (${pluginLoadError}). The scheduler may still be running normally on CLIProxyAPI — retry loading plugin status before modifying core routing weights.`}
                actions={<Alert.Action onClick={() => void loadBoard()}>Retry</Alert.Action>}
              />
            ) : autoRoutingPanelState === 'disabled' ? (
              <Alert
                theme="info"
                title="Quota-aware automatic scheduler is disabled"
                message={
                  quotaAwarePlugin
                    ? `Plugin "${quotaAwarePlugin.id}" is installed but currently disabled or unregistered. Enable it in Plugins & Store to activate dynamic quota-weighted routing.`
                    : 'No quota-aware plugin is installed in GET /v8/management/plugins. Core routing settings below control account selection.'
                }
              />
            ) : (
              <ConsoleTable
                data={autoRouting?.rows ?? []}
                loading={autoRoutingLoading && !autoRouting}
                minWidth={780}
                emptyMessage="No accounts reported yet by the quota-aware subscription routing snapshot."
                columns={[
                  {
                    id: 'account',
                    name: 'Account',
                    cell: (r) => (
                      <Flex alignItems="center" gap="spacing-2" style={{ minWidth: 0 }}>
                        <ProviderLogo provider={r.provider} size={20} />
                        <Flex direction="column" style={{ minWidth: 0 }}>
                          <Text variant="body-1" ellipsis>{r.account}</Text>
                          <Text variant="caption-2" color="secondary" className="cpa-mono" ellipsis>
                            {r.provider}
                            {r.accountDetail ? ` · ${r.accountDetail}` : ''}
                          </Text>
                        </Flex>
                      </Flex>
                    ),
                  },
                  {
                    id: 'status',
                    name: 'Scheduler Status',
                    cell: (r) => (
                      <Flex direction="column" gap="spacing-half">
                        <Label size="xs" theme={autoScoreTheme(r.scoreKind)}>
                          {r.statusLabel}
                        </Label>
                        {r.reason && (
                          <Text variant="caption-2" color="secondary">{r.reason}</Text>
                        )}
                      </Flex>
                    ),
                  },
                  {
                    id: 'short',
                    name: 'Short Quota',
                    cell: (r) => renderAutoQuotaCell(r.shortQuota, nowMs),
                  },
                  {
                    id: 'weekly',
                    name: 'Weekly Quota',
                    cell: (r) => renderAutoQuotaCell(r.weeklyQuota, nowMs),
                  },
                  {
                    id: 'observed',
                    name: 'Last Observation',
                    cell: (r) =>
                      r.lastObservedAtMs != null ? (
                        <Flex direction="column" gap="spacing-half">
                          <Text
                            variant="caption-2"
                            color={r.observationStale ? 'warning' : 'secondary'}
                            className="cpa-mono"
                            title={new Date(r.lastObservedAtMs).toLocaleString()}
                          >
                            {formatObservationAge(Math.max(0, nowMs - r.lastObservedAtMs))}
                          </Text>
                          {r.observationStale && (
                            <Label size="xs" theme="warning">Stale (&gt;30m)</Label>
                          )}
                        </Flex>
                      ) : (
                        <Text variant="caption-2" color="secondary">None</Text>
                      ),
                  },
                  {
                    id: 'weight',
                    name: 'Live Weight',
                    cell: (r) => (
                      <Flex direction="column" gap="spacing-half">
                        <Text variant="body-2" className="cpa-mono">
                          {r.scoreKind === 'custom_priority' || r.scoreKind === 'unavailable'
                            ? '—'
                            : formatSchedulerWeight(r.weight)}
                        </Text>
                        <Text variant="caption-2" color="secondary">
                          {r.scoreKind === 'computed'
                            ? 'Computed'
                            : r.scoreKind === 'neutral_fallback'
                            ? 'Neutral fallback'
                            : r.scoreKind === 'custom_priority'
                            ? 'Core priority'
                            : r.scoreKind === 'cooldown'
                            ? 'Cooling down'
                            : 'Unavailable'}
                        </Text>
                      </Flex>
                    ),
                  },
                  {
                    id: 'cooldown',
                    name: 'Cooldown',
                    cell: (r) =>
                      r.cooldownRemainingMs != null && r.cooldownRemainingMs > 0 ? (
                        <Label size="xs" theme="warning" className="cpa-mono">
                          {formatCooldownRemaining(r.cooldownRemainingMs)}
                        </Label>
                      ) : (
                        <Text variant="caption-2" color="secondary">—</Text>
                      ),
                  },
                ]}
              />
            )}
          </div>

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
                    disabled={isLegacyV0}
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
                    disabled={isLegacyV0}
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
                    disabled={isLegacyV0}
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
                Core route predictions below reflect CLIProxyAPI&apos;s core selector. Active native routing plugins (e.g. quota-aware) configure their own priority independently and may override selection at runtime.
              </Text>
              {pluginLoadError && (
                <Alert
                  theme="warning"
                  title="Plugin inventory lookup failed"
                  message={`${pluginLoadError}. Core routing data remains visible and editable.`}
                />
              )}
              <ConsoleTable
                data={pluginPriorityRows}
                minWidth={320}
                emptyMessage="No native plugins configured on this CLIProxyAPI instance."
                columns={[
                  {
                    id: 'plugin',
                    name: 'Plugin',
                    cell: (r) => (
                      <Flex direction="column" style={{ minWidth: 0 }}>
                        <Text variant="body-1" ellipsis>{r.name}</Text>
                        <Text variant="caption-2" color="secondary" className="cpa-mono" ellipsis>
                          {r.id} · v{r.version}
                        </Text>
                      </Flex>
                    ),
                  },
                  {
                    id: 'prio',
                    name: 'Priority',
                    cell: (r) => (
                      <Label size="xs" theme={r.configuredPriority != null ? 'info' : 'normal'} className="cpa-mono">
                        {r.configuredPriority != null ? `Priority ${r.configuredPriority}` : 'Default'}
                      </Label>
                    ),
                  },
                  {
                    id: 'state',
                    name: 'State',
                    cell: (r) => (
                      <Label
                        size="xs"
                        theme={r.effectiveEnabled ? 'success' : r.registered ? 'warning' : 'normal'}
                      >
                        {r.effectiveEnabled ? 'Active' : r.registered ? 'Disabled' : 'Config only'}
                      </Label>
                    ),
                  },
                ]}
              />
            </div>
          </div>

          <div className="cpa-panel">
            <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
              <Flex direction="column" gap="spacing-half">
                <Text variant="subheader-2">Optional Core Priority Tiers &amp; Saved Weights</Text>
                <Text variant="caption-2" color="secondary">
                  Higher priority numbers serve first (Serving tier vs Standby tier). Leave weights blank when automatic quota routing is active.{' '}
                  {catalogLoading ? 'Loading credential & channel model catalogs…' : 'Enter a model ID to verify eligibility, prefixes, zero-weight exclusion, and active cooldowns.'}
                </Text>
              </Flex>
              <div style={{ minWidth: 220, flex: '1 1 240px', maxWidth: 340 }}>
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
                  name: 'Priority / Tier',
                  cell: (r) => (
                    <Flex alignItems="center" gap="spacing-1" wrap="wrap">
                      <Label size="xs" theme="info" className="cpa-mono">
                        P{r.member.priority}
                      </Label>
                      {r.status === 'eligible' && (
                        <Label size="xs" theme={r.tierRole === 'serving' ? 'success' : 'normal'}>
                          {r.tierRole === 'serving' ? 'Serving' : 'Standby'}
                        </Label>
                      )}
                      {!r.member.locked && dataMode === 'live' && (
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
                    <Flex alignItems="center" gap="spacing-2" style={{ minWidth: 0 }}>
                      <ProviderLogo provider={r.member.family} size={18} />
                      <Flex direction="column" style={{ minWidth: 0 }}>
                        <Text variant="body-1" ellipsis>{r.member.name}</Text>
                        <Text variant="caption-2" color="secondary" className="cpa-mono" ellipsis>
                          {r.member.family} · {r.member.kind}
                          {r.member.detail ? ` · ${r.member.detail}` : ''}
                        </Text>
                      </Flex>
                    </Flex>
                  ),
                },
                {
                  id: 'weight',
                  name: 'Weight(s)',
                  cell: (r) => (
                    <Flex gap="spacing-1" wrap="wrap" alignItems="center">
                      {r.member.weights.map((w) => (
                        <div key={w.index} style={{ width: 76 }}>
                          <TextInput
                            size="s"
                            type="number"
                            disabled={r.member.locked || dataMode !== 'live'}
                            placeholder="def"
                            value={w.weight !== null ? String(w.weight) : ''}
                            onUpdate={(v) => setWeightDraft(r.member.key, w.index, v)}
                            aria-label={`Weight for ${r.member.name} ${w.label}`}
                          />
                        </div>
                      ))}
                    </Flex>
                  ),
                },
                {
                  id: 'eligibility',
                  name: 'Route Status / Cooldown',
                  cell: (r) => (
                    <Flex direction="column" gap="spacing-half">
                      <Flex alignItems="center" gap="spacing-1" wrap="wrap">
                        <Label
                          size="xs"
                          theme={
                            r.status === 'eligible'
                              ? 'success'
                              : r.status === 'cooling_down' || r.status === 'unknown'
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
                      {r.status !== 'eligible' && (
                        <Text variant="caption-2" color="secondary">{r.reason}</Text>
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
              <Flex direction="column" gap="spacing-2" className="cpa-dialog-body-stack">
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
                  message="Only touched credential fields, provider family pools, and routing policy keys are updated; unrelated configuration remains intact."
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

          <Dialog open={confirmClearAffinityOpen} onOpenChange={setConfirmClearAffinityOpen}>
            <Dialog.Header caption="Clear Active Session Affinity Cache" />
            <Dialog.Body>
              <Text variant="body-1">
                Clearing session affinity unpins active sessions so future turns re-select credentials according to the current strategy. Cancelling performs zero writes.
              </Text>
            </Dialog.Body>
            <Dialog.Footer
              onClickButtonCancel={() => setConfirmClearAffinityOpen(false)}
              onClickButtonApply={() => void handleConfirmClearAffinity()}
              propsButtonApply={{ loading: resetBusy }}
              textButtonCancel="Cancel"
              textButtonApply="Clear Affinity"
            />
          </Dialog>

          <Dialog open={confirmResetCooldownOpen} onOpenChange={setConfirmResetCooldownOpen}>
            <Dialog.Header caption="Reset Active Routing Cooldowns" />
            <Dialog.Body>
              <Text variant="body-1">
                Manually resetting cooldowns re-enables cooling credentials immediately. Cancelling performs zero writes.
              </Text>
            </Dialog.Body>
            <Dialog.Footer
              onClickButtonCancel={() => setConfirmResetCooldownOpen(false)}
              onClickButtonApply={() => void handleConfirmResetCooldown()}
              propsButtonApply={{ loading: resetBusy }}
              textButtonCancel="Cancel"
              textButtonApply="Reset Cooldowns"
            />
          </Dialog>
        </>
      ) : null}
    </Flex>
  );
};
