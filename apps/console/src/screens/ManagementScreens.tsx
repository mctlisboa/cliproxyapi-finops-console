import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Checkbox,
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
  ArrowDownToLine,
  Check,
  CircleCheck,
  CircleXmark,
  Database,
  HardDrive,
  Link,
  Plus,
  ShieldCheck,
  TriangleExclamation,
} from '@gravity-ui/icons';
import type {
  AccountLinkPreviewResponse,
  PricingSyncRunDTO,
  RepricePreviewResponse,
} from '@cliproxy-finops/analytics-contracts';
import { ConsoleTable, StateNotice } from '@cliproxy-finops/ui';
import { formatCompactNumber, formatMicrosCurrency, formatMicrosUsd, formatPercent } from '@cliproxy-finops/pricing';
import type { AnalyticsProbeResult, ProxyProbeResult } from '../state/connectionDiscovery';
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
  const { dataMode, liveSummary, syntheticCatalog, mgmtAdapter, mgmtCaps, setRoute } = useConsole();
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

  const rows = useMemo(() => {
    if (dataMode !== 'live') {
      return syntheticCatalog.providers.map((p) => ({
        id: p.id,
        displayName: p.displayName,
        tokenSemantics: String(p.tokenSemantics),
        billingModel: String(p.billingModel),
        source: 'synthetic',
      }));
    }
    const acc = new Map<
      string,
      { id: string; displayName: string; tokenSemantics: string; billingModel: string; source: string }
    >();
    const inferSemantics = (pid: string) =>
      pid === 'claude'
        ? 'independent'
        : pid === 'gemini' || pid === 'antigravity'
        ? 'separate_reasoning'
        : 'subset';

    // P2 fix: Merge configured providers from live CLIProxyAPI config so unused providers never disappear
    if (liveConfig) {
      const configKeyMap: Array<[string, string]> = [
        ['claude-api-key', 'claude'],
        ['codex-api-key', 'codex'],
        ['gemini-api-key', 'gemini'],
        ['vertex-api-key', 'vertex'],
        ['openai-compatibility', 'openai-compatible'],
      ];
      for (const [cfgKey, provId] of configKeyMap) {
        const val = liveConfig[cfgKey];
        if (Array.isArray(val) && val.length > 0) {
          acc.set(provId, {
            id: provId,
            displayName: `${provId} (${val.length} configured)`,
            tokenSemantics: inferSemantics(provId),
            billingModel: 'configured',
            source: 'proxy_config',
          });
        }
      }
    }
    for (const p of liveSummary?.providers ?? []) {
      const existing = acc.get(p.provider_id);
      acc.set(p.provider_id, {
        id: p.provider_id,
        displayName: existing ? existing.displayName : p.provider_id,
        tokenSemantics: inferSemantics(p.provider_id),
        billingModel: existing ? 'configured + active' : 'observed',
        source: existing ? 'both' : 'telemetry',
      });
    }
    for (const m of liveSummary?.models ?? []) {
      if (!acc.has(m.provider_id)) {
        acc.set(m.provider_id, {
          id: m.provider_id,
          displayName: m.provider_id,
          tokenSemantics: inferSemantics(m.provider_id),
          billingModel: 'observed',
          source: 'telemetry',
        });
      }
    }
    for (const s of liveSummary?.subscriptions ?? []) {
      if (!acc.has(s.provider_id)) {
        acc.set(s.provider_id, {
          id: s.provider_id,
          displayName: s.provider_id,
          tokenSemantics: inferSemantics(s.provider_id),
          billingModel: 'subscribed (idle)',
          source: 'subscription',
        });
      }
    }
    return Array.from(acc.values());
  }, [dataMode, liveConfig, liveSummary, syntheticCatalog.providers]);

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
        <Flex direction="column" gap="spacing-half">
          <Text variant="header-2">Provider Inventory &amp; Token Semantics</Text>
          <Text variant="body-1" color="secondary">
            Direct /v8/management provider pools, OAuth model aliases, and token accounting semantics
          </Text>
        </Flex>
        <Flex alignItems="center" gap="spacing-2">
          <Button view="outlined" size="s" onClick={() => setRoute('routing')}>
            Open Routing Policy
          </Button>
          <Label theme={mgmtCaps ? 'success' : 'info'} size="s">
            {mgmtCaps ? `Connected: ${mgmtCaps.apiVersion.toUpperCase()} (${mgmtCaps.serverVersion ?? 'live'})` : 'Proxy management not connected'}
          </Label>
        </Flex>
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
  const {
    dataMode,
    accessMode,
    syntheticCatalog,
    liveIdentities,
    liveUpstreamAccounts,
    liveSubscriptions,
    analyticsClient,
    mgmtAdapter,
    mgmtCaps,
    refreshLive,
  } = useConsole();
  const hasAnalytics = accessMode !== 'management_only';
  const hasManagement = accessMode !== 'analytics_only';
  const [dialogOpen, setDialogOpen] = useState(false);
  const [rawKey, setRawKey] = useState('');
  const [label, setLabel] = useState('');
  const [harnessId, setHarnessId] = useState('claude-code');
  const [projectId, setProjectId] = useState('platform');
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [liveCreds, setLiveCreds] = useState<
    Array<{ name: string; label: string; providerId: string; authType: string; disabled: boolean; status: string }>
  >([]);

  // H1.2 / P0.2 Account-to-Subscription linking dialog state with explicit effective mode & preview
  const [linkModalAcct, setLinkModalAcct] = useState<{ id: string; label: string; providerId: string } | null>(null);
  const [linkSubId, setLinkSubId] = useState('');
  const [linkEffectiveMode, setLinkEffectiveMode] = useState<'first_activity' | 'now' | 'subscription_activation' | 'custom'>('first_activity');
  const [linkCustomDate, setLinkCustomDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [linkBackfill, setLinkBackfill] = useState(true);
  const [linkPreview, setLinkPreview] = useState<AccountLinkPreviewResponse | null>(null);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [oauthUrl, setOauthUrl] = useState<string | null>(null);

  const matchingProviderSubs = useMemo(() => {
    if (!linkModalAcct) return liveSubscriptions;
    return liveSubscriptions.filter(
      (s) => s.provider_id.toLowerCase() === linkModalAcct.providerId.toLowerCase()
    );
  }, [linkModalAcct, liveSubscriptions]);

  const computeLinkPayload = useCallback(() => {
    let customMs: number | undefined;
    if (linkEffectiveMode === 'custom') {
      const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(linkCustomDate.trim());
      if (dm) {
        customMs = Date.UTC(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]));
      }
    }
    return {
      subscription_id: linkSubId,
      effective_mode: linkEffectiveMode,
      effective_from_ms: customMs,
      backfill_unlinked: linkBackfill,
    };
  }, [linkSubId, linkEffectiveMode, linkCustomDate, linkBackfill]);

  useEffect(() => {
    if (!linkModalAcct || !linkSubId || dataMode !== 'live') {
      setLinkPreview(null);
      return;
    }
    let cancelled = false;
    analyticsClient
      .previewAccountSubscriptionLink(linkModalAcct.id, computeLinkPayload())
      .then((p) => {
        if (!cancelled) setLinkPreview(p);
      })
      .catch(() => {
        if (!cancelled) setLinkPreview(null);
      });
    return () => {
      cancelled = true;
    };
  }, [linkModalAcct, linkSubId, dataMode, analyticsClient, computeLinkPayload]);

  const loadProxyCreds = useCallback(() => {
    if (dataMode !== 'live' || !mgmtCaps) {
      setLiveCreds([]);
      return;
    }
    mgmtAdapter
      .listCredentials()
      .then((res) => {
        const files = res.files ?? [];
        setLiveCreds(
          files.map((f) => {
            const name = String(f.name ?? f.id ?? '');
            const disabled = Boolean(f.disabled);
            return {
              name,
              label: String(f.label ?? f.name ?? f.id ?? 'credential'),
              providerId: String(f.provider ?? f.type ?? 'unknown'),
              authType: String(f.auth_type ?? 'oauth'),
              disabled,
              status: disabled ? 'disabled' : 'active',
            };
          })
        );
      })
      .catch(() => setLiveCreds([]));
  }, [dataMode, mgmtAdapter, mgmtCaps]);

  useEffect(() => {
    loadProxyCreds();
  }, [loadProxyCreds]);

  const handleToggleCred = async (name: string, currentlyDisabled: boolean) => {
    try {
      await mgmtAdapter.patchCredentialStatus(name, !currentlyDisabled);
      setNotice(`Credential "${name}" ${currentlyDisabled ? 'enabled' : 'disabled'} via Management API.`);
      loadProxyCreds();
    } catch (e) {
      setNotice(`Failed to update credential "${name}": ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const handleStartOAuth = async (provider: string) => {
    try {
      const res = await mgmtAdapter.startOAuth(provider);
      if (res.url) {
        setOauthUrl(res.url);
        setNotice(`OAuth onboarding URL generated for ${provider}. Open the link below to authenticate.`);
      } else {
        setNotice(`OAuth initiated for ${provider} (state: ${res.state ?? 'pending'}).`);
      }
    } catch (e) {
      setNotice(`OAuth request failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const handleSaveAccountLink = async () => {
    if (!linkModalAcct || !linkSubId) {
      setLinkError('Please select a matching-provider target subscription.');
      return;
    }
    if (linkPreview?.overlap_conflict) {
      setLinkError(linkPreview.overlap_conflict);
      return;
    }
    setLinkError(null);
    try {
      const res = await analyticsClient.linkAccountSubscription(linkModalAcct.id, computeLinkPayload());
      await refreshLive();
      setNotice(
        `Linked account "${linkModalAcct.label}" to subscription "${linkSubId}"` +
          (res.backfilled_events > 0 ? ` (backfilled ${res.backfilled_events} previously unlinked events).` : '.')
      );
      setLinkModalAcct(null);
    } catch (err) {
      setLinkError(err instanceof Error ? err.message : 'Failed to link account to subscription');
    }
  };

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

  const accountRows: Array<{
    name?: string;
    label: string;
    providerId: string;
    authType: string;
    disabled?: boolean;
    status: string;
  }> =
    dataMode === 'live'
      ? liveCreds
      : syntheticCatalog.accounts.map((a) => ({
          label: a.label,
          providerId: a.providerId,
          authType: String(a.authType),
          status: String(a.status),
        }));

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
        {hasAnalytics && (
          <Button view="action" size="m" onClick={() => setDialogOpen(true)}>
            <Icon data={Plus} size={14} />
            Bind Client Key (HMAC)
          </Button>
        )}
      </Flex>

      {notice && <Alert theme="success" title={notice} />}
      {oauthUrl && (
        <Alert
          theme="info"
          title="OAuth Onboarding Ready"
          message={oauthUrl}
          actions={
            <Alert.Action onClick={() => window.open(oauthUrl, '_blank', 'noopener,noreferrer')}>
              Open OAuth Flow
            </Alert.Action>
          }
        />
      )}

      {dataMode === 'live' && hasAnalytics && (
        <div className="cpa-panel">
          <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
            <Flex direction="column" gap="spacing-half">
              <Text variant="subheader-2">Upstream Accounts → Subscription Assignment (Multi-Seat Attribution)</Text>
              <Text variant="caption-2" color="secondary">
                Assign each observed upstream account (AuthID / AuthIndex) to its exact subscription. Unlinked accounts stay explicitly unattributed.
              </Text>
            </Flex>
          </Flex>
          <ConsoleTable
            data={liveUpstreamAccounts}
            emptyMessage="No upstream accounts observed yet. Ingest telemetry events with AuthID/AuthIndex to register accounts automatically."
            columns={[
              { id: 'label', name: 'Account Label', accessorKey: 'account_label' },
              { id: 'prov', name: 'Provider', accessorKey: 'provider_id' },
              { id: 'auth', name: 'Auth ID', cell: (r) => <span className="cpa-mono">{r.auth_id || r.auth_index || r.id}</span> },
              {
                id: 'sub',
                name: 'Assigned Subscription',
                cell: (r) =>
                  r.active_subscription_id ? (
                    <Label theme="success" size="xs">{r.active_subscription_id}</Label>
                  ) : (
                    <Label theme="warning" size="xs">Unassigned</Label>
                  ),
              },
              {
                id: 'action',
                name: 'Assignment',
                cell: (r) => (
                  <Button
                    view="outlined"
                    size="xs"
                    onClick={(e) => {
                      e.stopPropagation();
                      const firstMatch = liveSubscriptions.find(
                        (s) => s.provider_id.toLowerCase() === r.provider_id.toLowerCase()
                      );
                      setLinkModalAcct({ id: r.id, label: r.account_label, providerId: r.provider_id });
                      setLinkSubId(r.active_subscription_id || firstMatch?.id || '');
                      setLinkEffectiveMode(r.active_subscription_id ? 'now' : 'first_activity');
                      setLinkBackfill(!r.active_subscription_id);
                      setLinkError(null);
                    }}
                  >
                    <Icon data={Link} size={12} />
                    {r.active_subscription_id ? 'Reassign' : 'Link Subscription'}
                  </Button>
                ),
              },
            ]}
          />
        </div>
      )}

      {hasAnalytics && (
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
      )}

      {hasManagement && (
        <div className="cpa-panel">
          <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
            <Text variant="subheader-2">Upstream OAuth &amp; API Credential Files (CLIProxyAPI)</Text>
            {dataMode === 'live' && mgmtCaps && (
              <Flex gap="spacing-1">
                <Button view="outlined" size="xs" onClick={() => void handleStartOAuth('anthropic')}>
                  + Claude OAuth
                </Button>
                <Button view="outlined" size="xs" onClick={() => void handleStartOAuth('codex')}>
                  + Codex OAuth
                </Button>
              </Flex>
            )}
          </Flex>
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
              ...(dataMode === 'live' && mgmtCaps
                ? [
                    {
                      id: 'toggle',
                      name: 'Control',
                      cell: (r: { name?: string; disabled?: boolean; label: string }) =>
                        r.name ? (
                          <Button
                            view="outlined"
                            size="xs"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleToggleCred(r.name!, Boolean(r.disabled));
                            }}
                          >
                            {r.disabled ? 'Enable' : 'Disable'}
                          </Button>
                        ) : null,
                    },
                  ]
                : []),
            ]}
          />
        </div>
      )}

      <Dialog open={Boolean(linkModalAcct)} onOpenChange={(open) => !open && setLinkModalAcct(null)}>
        <Dialog.Header caption={`Assign Account to Subscription — ${linkModalAcct?.label ?? ''}`} />
        <Dialog.Body>
          <Flex direction="column" gap="spacing-3" style={{ minWidth: 400 }}>
            {linkError && <Alert theme="danger" title={linkError} />}
            {linkPreview?.overlap_conflict && (
              <Alert theme="danger" title="Historical Assignment Overlap" message={linkPreview.overlap_conflict} />
            )}
            <Select
              label={`Target Subscription (${linkModalAcct?.providerId ?? ''} only)`}
              value={linkSubId ? [linkSubId] : []}
              onUpdate={(v) => setLinkSubId(v[0] ?? '')}
              options={matchingProviderSubs.map((s) => ({
                value: s.id,
                content: `${s.name} (${s.provider_id} · ${s.plan_name})`,
              }))}
            />
            <Select
              label="Effective From"
              value={[linkEffectiveMode]}
              onUpdate={(v) =>
                setLinkEffectiveMode(
                  (v[0] ?? 'first_activity') as 'first_activity' | 'now' | 'subscription_activation' | 'custom'
                )
              }
              options={[
                { value: 'first_activity', content: 'First observed activity (retrospective)' },
                { value: 'now', content: 'Effective immediately (now)' },
                { value: 'subscription_activation', content: 'Subscription activation date' },
                { value: 'custom', content: 'Custom UTC date' },
              ]}
            />
            {linkEffectiveMode === 'custom' && (
              <TextInput label="Custom Effective Date (UTC YYYY-MM-DD)" value={linkCustomDate} onUpdate={setLinkCustomDate} />
            )}
            <Checkbox checked={linkBackfill} onUpdate={setLinkBackfill}>
              Backfill unlinked historical events from effective timestamp
            </Checkbox>
            {linkPreview && (
              <Alert
                theme="info"
                title="Historical Backfill Preview"
                message={`Effective ${new Date(linkPreview.effective_from_ms).toISOString().slice(0, 19).replace('T', ' ')} UTC · Affects ${formatCompactNumber(linkPreview.affected_requests)} unlinked requests · ${formatCompactNumber(linkPreview.affected_tokens)} tokens · ${formatMicrosUsd(linkPreview.affected_api_equiv_micros)} API-equivalent value.`}
              />
            )}
          </Flex>
        </Dialog.Body>
        <Dialog.Footer
          onClickButtonCancel={() => setLinkModalAcct(null)}
          onClickButtonApply={() => void handleSaveAccountLink()}
          textButtonCancel="Cancel"
          textButtonApply="Save Assignment"
        />
      </Dialog>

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
  const {
    dataMode,
    accessMode,
    livePricing,
    liveUnpricedModels,
    livePricingSyncStatus,
    liveSummary,
    syntheticSchedules,
    syntheticSnapshot,
    analyticsClient,
    refreshLive,
    upsertSyntheticPricing,
  } = useConsole();

  const isDemo = accessMode === 'demo' || dataMode !== 'live';
  const [filterTab, setFilterTab] = useState<'all' | 'overrides' | 'fallback' | 'stale' | 'unsupported' | 'unpriced'>('all');
  const [searchText, setSearchText] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Add override modal (defaults effective date to TODAY UTC — NEVER Jan 2025!)
  const [dialogOpen, setDialogOpen] = useState(false);
  const [provider, setProvider] = useState('claude');
  const [model, setModel] = useState('claude-sonnet-4-6');
  const [inputUsd, setInputUsd] = useState('3.00');
  const [outputUsd, setOutputUsd] = useState('15.00');
  const [cacheReadUsd, setCacheReadUsd] = useState('0.30');
  const [cacheWrite5mUsd, setCacheWrite5mUsd] = useState('3.75');
  const [cacheWrite1hUsd, setCacheWrite1hUsd] = useState('0');
  const [effectiveDate, setEffectiveDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [overrideNotes, setOverrideNotes] = useState('');

  // Review sync changes modal
  const [changesOpen, setChangesOpen] = useState(false);
  const [syncRuns, setSyncRuns] = useState<PricingSyncRunDTO[]>([]);
  const [loadingRuns, setLoadingRuns] = useState(false);

  // Preview & confirm repricing modal
  const [repriceOpen, setRepriceOpen] = useState(false);
  const [repriceProvider, setRepriceProvider] = useState('');
  const [repriceModel, setRepriceModel] = useState('');
  const [repriceAllowEst, setRepriceAllowEst] = useState(false);
  const [repriceReason, setRepriceReason] = useState('Apply verified catalogue pricing');
  const [repricePreview, setRepricePreview] = useState<RepricePreviewResponse | null>(null);
  const [repriceLoading, setRepriceLoading] = useState(false);
  const [repriceExecuting, setRepriceExecuting] = useState(false);

  const allSchedules = useMemo(() => {
    if (dataMode === 'live') {
      return livePricing.map((p) => ({
        id: p.id,
        provider: p.provider_id,
        model: p.model_id,
        sourceProvider: p.source_provider_id ?? p.provider_id,
        sourceModel: p.source_model_id ?? p.model_id,
        tier: p.service_tier,
        contextMin: p.context_tier_min_tokens,
        currency: p.currency ?? 'USD',
        inputMicros: p.input_micros_per_1m,
        outputMicros: p.output_micros_per_1m,
        cacheReadMicros: p.cache_read_micros_per_1m,
        cacheWrite5mMicros: p.cache_write_5m_micros_per_1m,
        cacheWrite1hMicros: p.cache_write_1h_micros_per_1m,
        cacheWrite1hSupported: p.cache_write_1h_supported ?? true,
        source: p.pricing_source,
        freshness: p.freshness_status ?? (p.pricing_source === 'custom_override' ? 'override' : 'fresh'),
        version: p.version ?? 1,
        effectiveFromMs: p.effective_from_ms,
        validatedAtMs: p.validated_at_ms ?? null,
        unsupportedDims: p.unsupported_dimensions ?? [],
        status: p.status ?? 'active',
        notes: p.notes,
      }));
    }
    return syntheticSchedules.map((p) => ({
      id: p.id,
      provider: p.providerId,
      model: p.modelId,
      sourceProvider: p.providerId,
      sourceModel: p.modelId,
      tier: p.serviceTier,
      contextMin: p.contextTierMinTokens,
      currency: p.currency ?? 'USD',
      inputMicros: p.inputMicrosPer1M,
      outputMicros: p.outputMicrosPer1M,
      cacheReadMicros: p.cacheReadMicrosPer1M,
      cacheWrite5mMicros: p.cacheWrite5mMicrosPer1M,
      cacheWrite1hMicros: p.cacheWrite1hMicrosPer1M,
      cacheWrite1hSupported: true,
      source: p.pricingSource === 'official_vendor_list' ? 'models_dev' : p.pricingSource,
      freshness: p.pricingSource === 'custom_override' ? 'override' : 'fresh',
      version: 1,
      effectiveFromMs: p.effectiveFromMs,
      validatedAtMs: Date.now(),
      unsupportedDims: [] as string[],
      status: 'active',
      notes: p.notes,
    }));
  }, [dataMode, livePricing, syntheticSchedules]);

  const filteredSchedules = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    return allSchedules.filter((r) => {
      if (filterTab === 'overrides' && r.source !== 'custom_override') return false;
      if (filterTab === 'fallback' && r.source !== 'openrouter_estimate' && r.source !== 'openrouter_catalog') return false;
      if (filterTab === 'stale' && r.freshness !== 'stale' && r.freshness !== 'legacy_baseline') return false;
      if (filterTab === 'unsupported' && r.status !== 'unsupported' && r.unsupportedDims.length === 0) return false;
      if (!q) return true;
      return (
        r.provider.toLowerCase().includes(q) ||
        r.model.toLowerCase().includes(q) ||
        r.source.toLowerCase().includes(q)
      );
    });
  }, [allSchedules, filterTab, searchText]);

  const coverageStats = useMemo(() => {
    if (dataMode === 'live' && liveSummary) {
      const ov = liveSummary.overview;
      const totReqs = ov.total_requests;
      const pricedReqs = ov.priced_requests ?? Math.max(0, totReqs - (ov.unpriced_requests ?? 0));
      const totTok = ov.total_tokens;
      const pricedTok = ov.priced_tokens ?? totTok;
      return {
        reqPct: ov.pricing_coverage_pct,
        pricedReqs,
        totReqs,
        tokPct: ov.pricing_token_coverage_pct ?? ov.pricing_coverage_pct,
        pricedTok,
        totTok,
        fallbackReqs: ov.fallback_estimate_requests ?? 0,
        staleReqs: ov.stale_quote_requests ?? 0,
      };
    }
    const totReqs = syntheticSnapshot.overview.totalRequests;
    const unpricedReqs = syntheticSnapshot.filteredEvents.filter(
      (e) => e.pricingStatus !== 'priced' && e.pricingStatus !== 'failed_zero'
    ).length;
    const pricedReqs = Math.max(0, totReqs - unpricedReqs);
    const totTok = syntheticSnapshot.overview.totalTokens;
    const pricedTok = syntheticSnapshot.filteredEvents
      .filter((e) => e.pricingStatus === 'priced' || e.pricingStatus === 'failed_zero')
      .reduce((acc, e) => acc + e.totalTokens, 0);
    return {
      reqPct: syntheticSnapshot.overview.pricingCoveragePct,
      pricedReqs,
      totReqs,
      tokPct: totTok > 0 ? Math.round((pricedTok / totTok) * 1000) / 10 : 100,
      pricedTok,
      totTok,
      fallbackReqs: 0,
      staleReqs: 0,
    };
  }, [dataMode, liveSummary, syntheticSnapshot]);

  const handleSyncNow = async () => {
    if (isDemo) return;
    setSyncing(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const run = await analyticsClient.triggerPricingSync();
      await refreshLive();
      setNotice(
        `Pricing sync ${run.status}: models.dev=${run.primary_status}, OpenRouter=${run.fallback_status} (${run.added_count} added, ${run.updated_count} updated, ${run.unchanged_count} unchanged${run.quarantined_count > 0 ? `, ${run.quarantined_count} quarantined` : ''}).`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to synchronise pricing feeds');
    } finally {
      setSyncing(false);
    }
  };

  const handleOpenReviewChanges = async () => {
    setChangesOpen(true);
    if (isDemo) return;
    setLoadingRuns(true);
    try {
      const res = await analyticsClient.listPricingSyncRuns(15);
      setSyncRuns(res.runs ?? []);
    } catch {
      setSyncRuns([]);
    } finally {
      setLoadingRuns(false);
    }
  };

  const handlePreviewReprice = async () => {
    if (isDemo) return;
    setRepriceLoading(true);
    setErrorMsg(null);
    try {
      const res = await analyticsClient.previewReprice({
        provider_id: repriceProvider.trim() || undefined,
        model_id: repriceModel.trim() || undefined,
        allow_current_estimate: repriceAllowEst,
        reason: repriceReason.trim() || undefined,
      });
      setRepricePreview(res);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to preview repricing');
    } finally {
      setRepriceLoading(false);
    }
  };

  const handleConfirmReprice = async () => {
    if (isDemo || !repricePreview) return;
    setRepriceExecuting(true);
    setErrorMsg(null);
    try {
      const res = await analyticsClient.executeReprice({
        provider_id: repriceProvider.trim() || undefined,
        model_id: repriceModel.trim() || undefined,
        allow_current_estimate: repriceAllowEst,
        reason: repriceReason.trim() || 'Operator confirmed repricing',
        preview_digest: repricePreview.preview_digest,
        max_event_id: repricePreview.max_event_id,
      });
      await refreshLive();
      setNotice(
        `Repricing job ${res.job.id} complete: ${res.repriced} open event(s) restated, ${res.job.excluded_closed_events} closed-invoice event(s) protected.`
      );
      setRepriceOpen(false);
      setRepricePreview(null);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Repricing failed');
    } finally {
      setRepriceExecuting(false);
    }
  };

  const handleSave = async () => {
    setErrorMsg(null);
    const inVal = Number(inputUsd);
    const outVal = Number(outputUsd);
    const crVal = Number(cacheReadUsd);
    const cw5Val = Number(cacheWrite5mUsd);
    const cw1Val = Number(cacheWrite1hUsd);
    if (!provider.trim() || !model.trim()) {
      setErrorMsg('Provider ID and Model ID are required.');
      return;
    }
    if (![inVal, outVal, crVal, cw5Val, cw1Val].every((v) => Number.isFinite(v) && v >= 0)) {
      setErrorMsg('All token rates must be finite non-negative numbers.');
      return;
    }
    const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(effectiveDate.trim());
    if (!dm) {
      setErrorMsg('Effective date must use YYYY-MM-DD (UTC) format.');
      return;
    }
    const effectiveFromMs = Date.UTC(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]));
    const versionSuffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const id = `prc-custom-${provider.trim().toLowerCase()}-${model.trim().replace(/[^a-z0-9]+/gi, '-')}-${versionSuffix}`;
    const inM = Math.round(inVal * 1_000_000);
    const outM = Math.round(outVal * 1_000_000);
    const crM = Math.round(crVal * 1_000_000);
    const cw5M = Math.round(cw5Val * 1_000_000);
    const cw1M = Math.round(cw1Val * 1_000_000);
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
          cache_write_5m_micros_per_1m: cw5M,
          cache_write_1h_micros_per_1m: cw1M,
          cache_read_supported: true,
          cache_write_5m_supported: true,
          cache_write_1h_supported: cw1M > 0,
          reasoning_micros_per_1m: null,
          effective_from_ms: effectiveFromMs,
          effective_to_ms: null,
          pricing_source: 'custom_override',
          notes: overrideNotes.trim() || 'Operator custom override via Console',
        });
        await refreshLive();
        setNotice(
          `Saved manual override for ${provider}/${model} effective ${effectiveDate} UTC. Historical events were NOT silently changed — use "Preview repricing" to restate open periods.`
        );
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
          cacheWrite5mMicrosPer1M: cw5M,
          cacheWrite1hMicrosPer1M: cw1M,
          reasoningMicrosPer1M: null,
          effectiveFromMs,
          effectiveToMs: null,
          pricingSource: 'custom_override',
          notes: overrideNotes.trim() || 'Demo custom override',
        });
        setNotice(`Saved synthetic override for ${provider}/${model} effective ${effectiveDate} UTC.`);
      }
      setDialogOpen(false);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save pricing schedule');
    }
  };

  const feeds = livePricingSyncStatus?.feeds ?? [];

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
        <Flex direction="column" gap="spacing-half">
          <Text variant="header-2">Pricing Catalogue</Text>
          <Text variant="body-1" color="secondary">
            Automated models.dev primary + OpenRouter fallback · Exact micro-USD/1M integer rates · Manual overrides always preserved
          </Text>
        </Flex>
        <Flex alignItems="center" gap="spacing-2" wrap="wrap">
          <Button
            view="action"
            size="s"
            loading={syncing}
            disabled={isDemo || Boolean(livePricingSyncStatus?.offline_mode)}
            onClick={() => void handleSyncNow()}
          >
            <Icon data={ArrowsRotateLeft} size={14} />
            Sync prices now
          </Button>
          <Button view="outlined" size="s" onClick={() => void handleOpenReviewChanges()}>
            Review changes
          </Button>
          <Button
            view="outlined"
            size="s"
            disabled={isDemo}
            onClick={() => {
              setRepricePreview(null);
              setRepriceOpen(true);
            }}
          >
            Preview repricing
          </Button>
          <Button
            view="outlined"
            size="s"
            onClick={() => {
              setErrorMsg(null);
              setEffectiveDate(new Date().toISOString().slice(0, 10));
              setDialogOpen(true);
            }}
          >
            <Icon data={Plus} size={14} />
            Add override
          </Button>
        </Flex>
      </Flex>

      {isDemo && (
        <Alert
          theme="info"
          title="Demo mode — Live external feed sync and database repricing are disabled"
          message="Connect a live Analytics Service to run automated models.dev / OpenRouter catalogue sync and auditable repricing."
        />
      )}
      {notice && <Alert theme="success" title={notice} />}
      {errorMsg && <Alert theme="danger" title={errorMsg} />}

      {/* Coverage & Feed Status Cards */}
      <div className="cpa-metric-strip">
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">REQUEST COVERAGE</Text>
          <Text variant="header-2" className="cpa-num">{formatPercent(coverageStats.reqPct)}</Text>
          <Text variant="caption-2" color="secondary">
            {formatCompactNumber(coverageStats.pricedReqs)} / {formatCompactNumber(coverageStats.totReqs)} requests priced
          </Text>
        </div>
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">TOKEN COVERAGE</Text>
          <Text variant="header-2" className="cpa-num">{formatPercent(coverageStats.tokPct)}</Text>
          <Text variant="caption-2" color="secondary">
            {formatCompactNumber(coverageStats.pricedTok)} / {formatCompactNumber(coverageStats.totTok)} tokens priced
          </Text>
        </div>
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">ACTIVE QUOTES &amp; OVERRIDES</Text>
          <Text variant="header-2" className="cpa-num">{allSchedules.length}</Text>
          <Text variant="caption-2" color="secondary">
            {allSchedules.filter((s) => s.source === 'custom_override').length} override ·{' '}
            {allSchedules.filter((s) => s.source === 'openrouter_estimate').length} fallback est.
          </Text>
        </div>
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">UNPRICED OBSERVED MODELS</Text>
          <Text variant="header-2" className="cpa-num">{liveUnpricedModels.length}</Text>
          <Text variant="caption-2" color={liveUnpricedModels.length > 0 ? 'warning' : 'positive'}>
            {liveUnpricedModels.length > 0 ? 'Never coerced to $0' : 'All observed models covered'}
          </Text>
        </div>
      </div>

      {/* Separate Feed Status Cards (models.dev Primary + OpenRouter Fallback) */}
      {!isDemo && feeds.length > 0 && (
        <div className="cpa-grid-even">
          {feeds.map((f) => (
            <div key={f.feed_id} className="cpa-panel">
              <Flex alignItems="center" justifyContent="space-between" gap="spacing-2">
                <Flex direction="column" gap="spacing-half">
                  <Text variant="subheader-2">
                    {f.feed_id === 'models_dev' ? 'Primary Feed — models.dev' : 'Fallback Feed — OpenRouter'}
                  </Text>
                  <Text variant="caption-2" color="secondary" className="cpa-mono">
                    {f.feed_url}
                  </Text>
                </Flex>
                <Label
                  size="xs"
                  theme={
                    f.status === 'ok' || f.status === 'not_modified'
                      ? 'success'
                      : f.status === 'quarantined' || f.status === 'failed'
                      ? 'danger'
                      : 'info'
                  }
                >
                  {livePricingSyncStatus?.offline_mode ? 'OFFLINE' : f.status.toUpperCase()}
                </Label>
              </Flex>
              <Flex gap="spacing-3" wrap="wrap">
                <Text variant="caption-2" color="secondary">
                  Last success: {f.last_success_at_ms ? new Date(f.last_success_at_ms).toLocaleString() : 'Never'}
                </Text>
                <Text variant="caption-2" color="secondary">
                  Next due: {f.next_run_at_ms ? new Date(f.next_run_at_ms).toLocaleString() : 'On demand'}
                </Text>
                <Text variant="caption-2" color="secondary">
                  Published: {f.models_published} · Quarantined: {f.models_quarantined}
                </Text>
              </Flex>
              {f.last_error && (
                <Text variant="caption-2" color="danger">
                  Last error: {f.last_error}
                </Text>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Filter Bar & Table */}
      <div className="cpa-panel">
        <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
          <SegmentedRadioGroup
            size="s"
            value={filterTab}
            onUpdate={(v) => setFilterTab(v as typeof filterTab)}
          >
            <SegmentedRadioGroup.Option value="all">All ({allSchedules.length})</SegmentedRadioGroup.Option>
            <SegmentedRadioGroup.Option value="overrides">Overrides</SegmentedRadioGroup.Option>
            <SegmentedRadioGroup.Option value="fallback">Fallback Est.</SegmentedRadioGroup.Option>
            <SegmentedRadioGroup.Option value="stale">Stale / Legacy</SegmentedRadioGroup.Option>
            <SegmentedRadioGroup.Option value="unsupported">Unsupported</SegmentedRadioGroup.Option>
            <SegmentedRadioGroup.Option value="unpriced">
              Unpriced ({liveUnpricedModels.length})
            </SegmentedRadioGroup.Option>
          </SegmentedRadioGroup>
          <TextInput
            size="s"
            placeholder="Search provider or model..."
            value={searchText}
            onUpdate={setSearchText}
            style={{ width: 220, maxWidth: '100%' }}
          />
        </Flex>

        {filterTab === 'unpriced' ? (
          <ConsoleTable
            data={liveUnpricedModels}
            emptyMessage="No unpriced models observed in usage history."
            columns={[
              { id: 'prov', name: 'Provider', accessorKey: 'provider_id' },
              { id: 'mod', name: 'Model ID', cell: (r) => <span className="cpa-mono">{r.model_id}</span> },
              { id: 'reqs', name: 'Requests', cell: (r) => <span className="cpa-mono">{formatCompactNumber(r.requests)}</span> },
              { id: 'tok', name: 'Tokens', cell: (r) => <span className="cpa-mono">{formatCompactNumber(r.total_tokens)}</span> },
              {
                id: 'act',
                name: 'Action',
                cell: (r) => (
                  <Button
                    view="outlined"
                    size="xs"
                    onClick={() => {
                      setProvider(r.provider_id);
                      setModel(r.model_id);
                      setEffectiveDate(new Date().toISOString().slice(0, 10));
                      setDialogOpen(true);
                    }}
                  >
                    Add Override
                  </Button>
                ),
              },
            ]}
          />
        ) : (
          <ConsoleTable
            data={filteredSchedules}
            emptyMessage="No pricing schedules match the selected filter."
            columns={[
              { id: 'prov', name: 'Provider', accessorKey: 'provider' },
              {
                id: 'mod',
                name: 'Model',
                cell: (r) => (
                  <Flex direction="column">
                    <span className="cpa-mono">{r.model}</span>
                    {r.contextMin > 0 && (
                      <Text variant="caption-2" color="secondary">&gt;={formatCompactNumber(r.contextMin)} ctx</Text>
                    )}
                  </Flex>
                ),
              },
              { id: 'in', name: 'Input / 1M', cell: (r) => <span className="cpa-mono">{formatMicrosUsd(r.inputMicros)}</span> },
              { id: 'out', name: 'Output / 1M', cell: (r) => <span className="cpa-mono">{formatMicrosUsd(r.outputMicros)}</span> },
              { id: 'cr', name: 'Cache Read', cell: (r) => <span className="cpa-mono">{formatMicrosUsd(r.cacheReadMicros)}</span> },
              {
                id: 'cw',
                name: 'Cache Write (5m / 1h)',
                cell: (r) => (
                  <span className="cpa-mono">
                    {formatMicrosUsd(r.cacheWrite5mMicros)} / {r.cacheWrite1hSupported ? formatMicrosUsd(r.cacheWrite1hMicros) : 'N/A'}
                  </span>
                ),
              },
              {
                id: 'src',
                name: 'Source',
                cell: (r) => (
                  <Label
                    theme={
                      r.source === 'custom_override'
                        ? 'warning'
                        : r.source === 'models_dev'
                        ? 'success'
                        : r.source === 'openrouter_estimate'
                        ? 'info'
                        : 'normal'
                    }
                    size="xs"
                  >
                    {r.source} v{r.version}
                  </Label>
                ),
              },
              {
                id: 'fresh',
                name: 'Status',
                cell: (r) => (
                  <Label
                    theme={
                      r.freshness === 'fresh' || r.freshness === 'override'
                        ? 'success'
                        : r.freshness === 'unsupported' || r.freshness === 'quarantined'
                        ? 'danger'
                        : 'warning'
                    }
                    size="xs"
                  >
                    {r.freshness}
                  </Label>
                ),
              },
              {
                id: 'eff',
                name: 'Effective (UTC)',
                cell: (r) => <span className="cpa-mono">{new Date(r.effectiveFromMs).toISOString().slice(0, 10)}</span>,
              },
            ]}
          />
        )}
      </div>

      {/* Add Manual Override Modal */}
      <Dialog open={dialogOpen} onOpenChange={(open) => !open && setDialogOpen(false)}>
        <Dialog.Header caption="Add Manual Pricing Override" />
        <Dialog.Body>
          <Flex direction="column" gap="spacing-3" style={{ minWidth: 360 }}>
            {errorMsg && <Alert theme="danger" title={errorMsg} />}
            <Text variant="caption-2" color="secondary">
              Manual overrides always take precedence over automated feeds and are preserved across syncs. Historical events are NOT changed unless you run Preview repricing.
            </Text>
            <TextInput label="Provider ID" value={provider} onUpdate={setProvider} />
            <TextInput label="Model ID" value={model} onUpdate={setModel} />
            <TextInput label="Effective From (UTC YYYY-MM-DD)" value={effectiveDate} onUpdate={setEffectiveDate} />
            <TextInput label="Input ($ / 1M tokens)" type="number" value={inputUsd} onUpdate={setInputUsd} />
            <TextInput label="Output ($ / 1M tokens)" type="number" value={outputUsd} onUpdate={setOutputUsd} />
            <TextInput label="Cache Read ($ / 1M tokens)" type="number" value={cacheReadUsd} onUpdate={setCacheReadUsd} />
            <TextInput label="Cache Write 5m ($ / 1M tokens)" type="number" value={cacheWrite5mUsd} onUpdate={setCacheWrite5mUsd} />
            <TextInput label="Cache Write 1h ($ / 1M tokens, 0 if unsupported)" type="number" value={cacheWrite1hUsd} onUpdate={setCacheWrite1hUsd} />
            <TextInput label="Notes" placeholder="e.g. Enterprise negotiated rate" value={overrideNotes} onUpdate={setOverrideNotes} />
          </Flex>
        </Dialog.Body>
        <Dialog.Footer
          onClickButtonCancel={() => setDialogOpen(false)}
          onClickButtonApply={() => void handleSave()}
          textButtonCancel="Cancel"
          textButtonApply="Save Override"
        />
      </Dialog>

      {/* Review Pricing Sync Changes Modal */}
      <Dialog open={changesOpen} onOpenChange={(open) => !open && setChangesOpen(false)}>
        <Dialog.Header caption="Pricing Catalogue Sync History & Changes" />
        <Dialog.Body>
          <Flex direction="column" gap="spacing-3" style={{ minWidth: 460, maxWidth: 680 }}>
            {loadingRuns ? (
              <Text variant="body-1" color="secondary">Loading sync runs...</Text>
            ) : syncRuns.length === 0 ? (
              <Text variant="body-1" color="secondary">No sync runs recorded yet. Trigger "Sync prices now" in live mode.</Text>
            ) : (
              syncRuns.slice(0, 5).map((run) => (
                <div key={run.id} className="cpa-panel">
                  <Flex alignItems="center" justifyContent="space-between" gap="spacing-2">
                    <Text variant="body-2" className="cpa-mono">
                      {new Date(run.started_at_ms).toLocaleString()} ({run.trigger_kind})
                    </Text>
                    <Label size="xs" theme={run.status === 'success' ? 'success' : run.status === 'partial' ? 'warning' : 'danger'}>
                      {run.status.toUpperCase()}
                    </Label>
                  </Flex>
                  <Text variant="caption-2" color="secondary">
                    Primary: {run.primary_status} · Fallback: {run.fallback_status} · +{run.added_count} added · {run.updated_count} updated · {run.unchanged_count} unchanged
                  </Text>
                  {run.changes && run.changes.length > 0 && (
                    <Flex direction="column" gap="spacing-half">
                      {run.changes.slice(0, 8).map((c, idx) => (
                        <Text key={idx} variant="caption-2" className="cpa-mono">
                          [{c.action}] {c.provider_id}/{c.model_id} ({c.source}): in {formatMicrosUsd(c.new_input_micros)} / out {formatMicrosUsd(c.new_output_micros)}
                        </Text>
                      ))}
                    </Flex>
                  )}
                </div>
              ))
            )}
          </Flex>
        </Dialog.Body>
        <Dialog.Footer onClickButtonCancel={() => setChangesOpen(false)} textButtonCancel="Close" />
      </Dialog>

      {/* Auditable Preview & Confirm Repricing Modal */}
      <Dialog open={repriceOpen} onOpenChange={(open) => !open && setRepriceOpen(false)}>
        <Dialog.Header caption="Preview & Confirm Historical Repricing" />
        <Dialog.Body>
          <Flex direction="column" gap="spacing-3" style={{ minWidth: 420 }}>
            <Text variant="caption-2" color="secondary">
              Repricing is resumable, auditable, and strictly skips closed billing periods and confirmed invoices. Expired post-retention hourly rollups are preserved.
            </Text>
            <TextInput
              label="Filter Provider (optional)"
              placeholder="Leave blank for all providers"
              value={repriceProvider}
              onUpdate={(v) => {
                setRepriceProvider(v);
                setRepricePreview(null);
              }}
            />
            <TextInput
              label="Filter Model (optional)"
              placeholder="Leave blank for all models"
              value={repriceModel}
              onUpdate={(v) => {
                setRepriceModel(v);
                setRepricePreview(null);
              }}
            />
            <TextInput label="Audit Reason" value={repriceReason} onUpdate={setRepriceReason} />
            <Checkbox
              checked={repriceAllowEst}
              onUpdate={(v) => {
                setRepriceAllowEst(v);
                setRepricePreview(null);
              }}
            >
              Estimate older unpriced events using current active quote (labelled as historical estimate)
            </Checkbox>
            <Button view="outlined" size="m" loading={repriceLoading} onClick={() => void handlePreviewReprice()}>
              Calculate Dry-Run Preview
            </Button>

            {repricePreview && (
              <Alert
                theme={repricePreview.affected_events > 0 ? 'warning' : 'info'}
                title={`Dry-run impact: ${repricePreview.affected_events} open event(s) will update`}
                message={[
                  `${repricePreview.excluded_closed_events} event(s) in closed/confirmed billing periods are protected and will NOT change.`,
                  ...Object.entries(repricePreview.by_currency).map(
                    ([cur, imp]) =>
                      `${cur}: ${formatMicrosCurrency(imp.old_micros, cur)} → ${formatMicrosCurrency(imp.new_micros, cur)} (Δ ${imp.delta_micros >= 0 ? '+' : ''}${formatMicrosCurrency(imp.delta_micros, cur)})`
                  ),
                ].join(' ')}
              />
            )}
          </Flex>
        </Dialog.Body>
        <Dialog.Footer
          onClickButtonCancel={() => setRepriceOpen(false)}
          onClickButtonApply={() => void handleConfirmReprice()}
          textButtonCancel="Cancel"
          textButtonApply={repriceExecuting ? 'Repricing...' : 'Confirm Repricing'}
          propsButtonApply={{ disabled: !repricePreview || repricePreview.affected_events === 0 || repriceExecuting }}
        />
      </Dialog>
    </Flex>
  );
};

function computeLineDiff(before: string, after: string): Array<{ kind: 'same' | 'add' | 'del'; line: string }> {
  const a = before.split('\n');
  const b = after.split('\n');
  const max = Math.max(a.length, b.length);
  const out: Array<{ kind: 'same' | 'add' | 'del'; line: string }> = [];
  for (let i = 0; i < max; i++) {
    const la = a[i];
    const lb = b[i];
    if (la === lb && la !== undefined) {
      out.push({ kind: 'same', line: la });
    } else {
      if (la !== undefined) out.push({ kind: 'del', line: la });
      if (lb !== undefined) out.push({ kind: 'add', line: lb });
    }
  }
  return out;
}

function validateBasicYaml(yaml: string): string | null {
  const trimmed = yaml.trim();
  if (!trimmed) return 'Configuration YAML cannot be empty.';
  const lines = trimmed.split('\n');
  let hasKeyValue = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (/^\t+/.test(l)) {
      return `Line ${i + 1}: YAML indentation cannot contain tab characters.`;
    }
    if (/^[a-zA-Z0-9_-]+\s*:/.test(l.trim())) {
      hasKeyValue = true;
    }
  }
  if (!hasKeyValue) return 'YAML does not appear to contain any top-level configuration keys.';
  return null;
}

export const ConfigEditorScreen: React.FC = () => {
  const { mgmtAdapter, mgmtCaps } = useConsole();
  const [yamlText, setYamlText] = useState('');
  const [originalYaml, setOriginalYaml] = useState('');
  const [lastBackupYaml, setLastBackupYaml] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [validationErr, setValidationErr] = useState<string | null>(null);
  const [conflictErr, setConflictErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ theme: 'info' | 'success' | 'danger' | 'warning'; text: string } | null>(null);

  const loadYAML = useCallback(async () => {
    setLoading(true);
    setConflictErr(null);
    setValidationErr(null);
    try {
      const text = await mgmtAdapter.getConfigYaml();
      setYamlText(text);
      setOriginalYaml(text);
      setLoaded(true);
      setNotice({ theme: 'info', text: 'Loaded live config.yaml from CLIProxyAPI.' });
    } catch (e) {
      setLoaded(false);
      setNotice({
        theme: 'danger',
        text: `Unable to load live config.yaml (saving remains locked): ${e instanceof Error ? e.message : String(e)}`,
      });
    } finally {
      setLoading(false);
    }
  }, [mgmtAdapter]);

  // H1.1 (P0): Always auto-load real config.yaml on mount; never pre-fill an example that could overwrite prod!
  useEffect(() => {
    if (!mgmtCaps) {
      setLoaded(false);
      setYamlText('');
      setOriginalYaml('');
      return;
    }
    void loadYAML();
  }, [mgmtCaps, loadYAML]);

  const isDirty = loaded && yamlText !== originalYaml;
  const diffLines = useMemo(() => computeLineDiff(originalYaml, yamlText), [originalYaml, yamlText]);
  const changedDiffLines = useMemo(() => diffLines.filter((d) => d.kind !== 'same'), [diffLines]);

  const handleRequestSave = () => {
    setConflictErr(null);
    const err = validateBasicYaml(yamlText);
    if (err) {
      setValidationErr(err);
      return;
    }
    setValidationErr(null);
    setConfirmOpen(true);
  };

  const handleConfirmSave = async () => {
    setSaving(true);
    setConflictErr(null);
    try {
      // H1.1 Concurrent modification detection: re-fetch live config before overwriting!
      const currentLive = await mgmtAdapter.getConfigYaml();
      if (currentLive !== originalYaml) {
        setConflictErr(
          'Concurrent modification detected: config.yaml on the proxy changed since you loaded it. Save aborted to prevent data loss — reload and re-apply your edits.'
        );
        setSaving(false);
        return;
      }
      setLastBackupYaml(originalYaml);
      await mgmtAdapter.putConfigYaml(yamlText);
      setOriginalYaml(yamlText);
      setConfirmOpen(false);
      setNotice({
        theme: 'success',
        text: 'Saved config.yaml cleanly via Management API. Pre-save backup retained in memory for 1-click rollback.',
      });
    } catch (e) {
      setConflictErr(e instanceof Error ? e.message : 'Unable to save config.yaml');
    } finally {
      setSaving(false);
    }
  };

  const handleDownloadBackup = () => {
    const content = originalYaml || yamlText;
    if (!content) return;
    const blob = new Blob([content], { type: 'text/yaml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `cliproxyapi-config-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.yaml`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleRestoreBackup = () => {
    if (!lastBackupYaml) return;
    setYamlText(lastBackupYaml);
    setNotice({
      theme: 'warning',
      text: 'Restored pre-save backup into editor. Review Diff & Save to push rollback to CLIProxyAPI.',
    });
  };

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
        <Flex direction="column" gap="spacing-half">
          <Text variant="header-2">CLIProxyAPI Configuration Editor</Text>
          <Text variant="body-1" color="secondary">
            Safe /v8/management/config.yaml editor · Auto-loaded · Diff preview · Concurrent-write protection · Local backup
          </Text>
        </Flex>
        <Flex gap="spacing-2" wrap="wrap">
          <Button view="outlined" size="m" disabled={!mgmtCaps || loading} onClick={() => void loadYAML()}>
            <Icon data={ArrowsRotateLeft} size={14} />
            {loading ? 'Loading...' : 'Reload Live YAML'}
          </Button>
          <Button view="outlined" size="m" disabled={!loaded} onClick={handleDownloadBackup}>
            <Icon data={ArrowDownToLine} size={14} />
            Download Backup
          </Button>
          {lastBackupYaml && (
            <Button view="outlined" size="m" onClick={handleRestoreBackup}>
              Restore Pre-Save Backup
            </Button>
          )}
          <Button view="action" size="m" disabled={!mgmtCaps || !loaded || !isDirty} onClick={handleRequestSave}>
            <Icon data={Check} size={14} />
            Review Diff &amp; Save
          </Button>
        </Flex>
      </Flex>

      {!mgmtCaps && (
        <Alert
          theme="warning"
          title="CLIProxyAPI Management API Not Connected"
          message="Sign in with a valid CLIProxyAPI Management Key in Settings to load and safely edit config.yaml. Saving is disabled until the live configuration loads successfully."
        />
      )}

      {notice && <Alert theme={notice.theme} title={notice.text} />}
      {validationErr && <Alert theme="danger" title="YAML Validation Error" message={validationErr} />}

      <div className="cpa-panel">
        <textarea
          className="cpa-code-editor"
          value={yamlText}
          disabled={!loaded}
          placeholder={
            mgmtCaps
              ? 'Loading live config.yaml from CLIProxyAPI...'
              : 'Connect CLIProxyAPI Management API to load live config.yaml (read-only until loaded).'
          }
          onChange={(e) => setYamlText(e.target.value)}
          spellCheck={false}
        />
      </div>

      <Dialog open={confirmOpen} onOpenChange={(open) => !open && setConfirmOpen(false)}>
        <Dialog.Header caption="Confirm CLIProxyAPI Configuration Changes" />
        <Dialog.Body>
          <Flex direction="column" gap="spacing-2" style={{ minWidth: 480, maxWidth: 680 }}>
            {conflictErr && (
              <Alert
                theme="danger"
                title="Write Aborted — Concurrent Modification"
                message={conflictErr}
                icon={<Icon data={TriangleExclamation} size={16} />}
              />
            )}
            <Text variant="body-1">
              Review the exact {changedDiffLines.length} changed line(s) below before writing to <span className="cpa-mono">config.yaml</span>:
            </Text>
            <pre
              className="cpa-code-editor"
              style={{ maxHeight: 280, minHeight: 120, overflow: 'auto', margin: 0, fontSize: 12 }}
            >
              {changedDiffLines
                .slice(0, 120)
                .map((d) => `${d.kind === 'add' ? '+' : '-'} ${d.line}`)
                .join('\n')}
            </pre>
          </Flex>
        </Dialog.Body>
        <Dialog.Footer
          onClickButtonCancel={() => setConfirmOpen(false)}
          onClickButtonApply={() => void handleConfirmSave()}
          textButtonCancel="Cancel"
          textButtonApply={saving ? 'Verifying & Saving...' : 'Confirm & Save YAML'}
        />
      </Dialog>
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

function probeLabelTheme(status: string): 'success' | 'danger' | 'warning' | 'normal' {
  if (status === 'connected') return 'success';
  if (status === 'auth_failed') return 'danger';
  if (status === 'disabled' || status === 'timeout' || status === 'unreachable' || status === 'unavailable') {
    return 'warning';
  }
  return 'normal';
}

function probeLabelIcon(status: string) {
  if (status === 'connected') return CircleCheck;
  if (status === 'auth_failed') return CircleXmark;
  return TriangleExclamation;
}

export const SettingsScreen: React.FC = () => {
  const {
    connection,
    accessMode,
    setAccessMode,
    dataMode,
    setDataMode,
    rememberServer,
    setRememberServer,
    updateLiveConnection,
    liveHealth,
    analyticsClient,
  } = useConsole();
  const [proxyUrl, setProxyUrl] = useState(connection.proxyBaseUrl);
  const [mgmtKey, setMgmtKey] = useState(connection.proxyMgmtKey);
  const [analyticsUrl, setAnalyticsUrl] = useState(connection.analyticsBaseUrl);
  const [analyticsTok, setAnalyticsTok] = useState(connection.analyticsToken);
  const [rememberChoice, setRememberChoice] = useState(rememberServer);
  const [saving, setSaving] = useState(false);
  const [proxyProbe, setProxyProbe] = useState<ProxyProbeResult | null>(null);
  const [analyticsProbe, setAnalyticsProbe] = useState<AnalyticsProbeResult | null>(null);
  const [statusBanner, setStatusBanner] = useState<{
    theme: 'info' | 'success' | 'warning' | 'danger';
    title: string;
    message?: string;
  } | null>(null);

  const saveAbortRef = useRef<AbortController | null>(null);
  const attemptSeqRef = useRef(0);

  useEffect(() => {
    setProxyUrl(connection.proxyBaseUrl);
    setMgmtKey(connection.proxyMgmtKey);
    setAnalyticsUrl(connection.analyticsBaseUrl);
    setAnalyticsTok(connection.analyticsToken);
    setRememberChoice(rememberServer);
  }, [
    connection.proxyBaseUrl,
    connection.proxyMgmtKey,
    connection.analyticsBaseUrl,
    connection.analyticsToken,
    rememberServer,
  ]);

  useEffect(() => {
    return () => {
      saveAbortRef.current?.abort();
    };
  }, []);

  const invalidatePendingValidation = () => {
    attemptSeqRef.current += 1;
    saveAbortRef.current?.abort();
    saveAbortRef.current = null;
    setSaving(false);
    setProxyProbe(null);
    setAnalyticsProbe(null);
    setStatusBanner(null);
  };

  const hasUnsavedChanges =
    proxyUrl.trim() !== connection.proxyBaseUrl.trim() ||
    mgmtKey.trim() !== connection.proxyMgmtKey.trim() ||
    analyticsUrl.trim() !== connection.analyticsBaseUrl.trim() ||
    analyticsTok.trim() !== connection.analyticsToken.trim();

  const handleResetActive = () => {
    invalidatePendingValidation();
    setProxyUrl(connection.proxyBaseUrl);
    setMgmtKey(connection.proxyMgmtKey);
    setAnalyticsUrl(connection.analyticsBaseUrl);
    setAnalyticsTok(connection.analyticsToken);
  };

  const handleSaveConn = async () => {
    const attemptId = ++attemptSeqRef.current;
    saveAbortRef.current?.abort();
    const controller = new AbortController();
    saveAbortRef.current = controller;

    setSaving(true);
    setStatusBanner(null);
    setProxyProbe(null);
    setAnalyticsProbe(null);

    try {
      const res = await updateLiveConnection(
        {
          proxyBaseUrl: proxyUrl.trim(),
          proxyMgmtKey: mgmtKey.trim(),
          analyticsBaseUrl: analyticsUrl.trim(),
          analyticsToken: analyticsTok.trim(),
          serverName: connection.serverName ?? '',
        },
        { rememberUrls: rememberChoice, signal: controller.signal }
      );
      if (attemptSeqRef.current !== attemptId || res.cancelled) {
        return;
      }
      setProxyProbe(res.proxyProbe);
      setAnalyticsProbe(res.analyticsProbe);
      if (res.ok) {
        setStatusBanner({
          theme: 'success',
          title: res.message,
          message: 'Navigation, available functionality, and dashboard data have been updated.',
        });
      } else {
        setStatusBanner({
          theme:
            res.proxyProbe.status === 'auth_failed' || res.analyticsProbe.status === 'auth_failed'
              ? 'danger'
              : 'warning',
          title: 'Connection validation failed',
          message: res.message,
        });
      }
    } finally {
      if (attemptSeqRef.current === attemptId) {
        setSaving(false);
      }
      if (saveAbortRef.current === controller) {
        saveAbortRef.current = null;
      }
    }
  };

  const handleDataModeChange = (nextMode: DataMode) => {
    invalidatePendingValidation();
    if (nextMode === 'synthetic') {
      setDataMode('synthetic');
      setAccessMode('demo');
      setStatusBanner({
        theme: 'info',
        title: 'Switched to 92-day Synthetic Preview mode.',
      });
    } else {
      setDataMode('live');
      if (accessMode === 'demo') {
        void handleSaveConn();
      }
    }
  };

  const handleBackup = async () => {
    try {
      const json = await analyticsClient.triggerBackup();
      setStatusBanner({
        theme: 'success',
        title: `SQLite online backup created: ${json.backup_file}`,
      });
    } catch (e) {
      setStatusBanner({
        theme: 'danger',
        title: `Backup request failed: ${e instanceof Error ? e.message : String(e)}`,
      });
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

      {statusBanner && (
        <Alert
          theme={statusBanner.theme}
          title={statusBanner.title}
          message={statusBanner.message}
        />
      )}

      <div className="cpa-grid-even">
        <div className="cpa-panel">
          <Flex alignItems="center" justifyContent="space-between" gap="spacing-2" wrap="wrap">
            <Text variant="subheader-2">Data Source &amp; Backend Endpoints</Text>
            <Label
              size="xs"
              theme={
                accessMode === 'full'
                  ? 'success'
                  : accessMode === 'demo'
                  ? 'warning'
                  : 'info'
              }
            >
              {accessMode === 'full'
                ? 'Active: Full access'
                : accessMode === 'management_only'
                ? 'Active: Management only'
                : accessMode === 'analytics_only'
                ? 'Active: Analytics only'
                : 'Active: Demo mode'}
            </Label>
          </Flex>
          <SegmentedRadioGroup
            size="m"
            value={dataMode}
            onUpdate={(v) => handleDataModeChange(v as DataMode)}
          >
            <SegmentedRadioGroup.Option value="live">Live Backend (SQLite / Proxy)</SegmentedRadioGroup.Option>
            <SegmentedRadioGroup.Option value="synthetic">Synthetic Preview (92d Demo)</SegmentedRadioGroup.Option>
          </SegmentedRadioGroup>
          <TextInput
            id="cpa-settings-proxy-url"
            label="CLIProxyAPI Base URL"
            value={proxyUrl}
            onUpdate={(v) => {
              setProxyUrl(v);
              invalidatePendingValidation();
            }}
          />
          <TextInput
            id="cpa-settings-mgmt-key"
            label="CLIProxyAPI Management Key (Session-Only)"
            type="password"
            value={mgmtKey}
            onUpdate={(v) => {
              setMgmtKey(v);
              invalidatePendingValidation();
            }}
          />
          <TextInput
            id="cpa-settings-analytics-url"
            label="Analytics Service Base URL"
            value={analyticsUrl}
            onUpdate={(v) => {
              setAnalyticsUrl(v);
              invalidatePendingValidation();
            }}
          />
          <TextInput
            id="cpa-settings-analytics-token"
            label="Analytics API Token (Session-Only)"
            type="password"
            value={analyticsTok}
            onUpdate={(v) => {
              setAnalyticsTok(v);
              invalidatePendingValidation();
            }}
          />
          <Checkbox
            size="m"
            checked={rememberChoice}
            onUpdate={(checked) => {
              setRememberChoice(checked);
              setRememberServer(checked);
            }}
          >
            Remember this server (URLs only — secrets stay session-only)
          </Checkbox>
          {(proxyProbe || analyticsProbe) && (
            <Flex direction="column" gap="spacing-2" className="cpa-service-status-list">
              {proxyProbe && (
                <Flex alignItems="center" justifyContent="space-between" gap="spacing-2">
                  <Text variant="caption-2" color="secondary">CLIProxyAPI</Text>
                  <Label
                    size="xs"
                    theme={probeLabelTheme(proxyProbe.status)}
                    icon={<Icon data={probeLabelIcon(proxyProbe.status)} size={12} />}
                  >
                    {proxyProbe.shortLabel}
                  </Label>
                </Flex>
              )}
              {analyticsProbe && (
                <Flex alignItems="center" justifyContent="space-between" gap="spacing-2">
                  <Text variant="caption-2" color="secondary">Analytics service</Text>
                  <Label
                    size="xs"
                    theme={probeLabelTheme(analyticsProbe.status)}
                    icon={<Icon data={probeLabelIcon(analyticsProbe.status)} size={12} />}
                  >
                    {analyticsProbe.shortLabel}
                  </Label>
                </Flex>
              )}
            </Flex>
          )}
          <Flex gap="spacing-2" wrap="wrap">
            <Button
              view="action"
              size="m"
              loading={saving}
              disabled={saving}
              onClick={() => void handleSaveConn()}
            >
              {saving ? 'Validating…' : 'Save & Test Connection'}
            </Button>
            {hasUnsavedChanges && (
              <Button
                view="outlined"
                size="m"
                disabled={saving}
                onClick={handleResetActive}
              >
                Reset to active connection
              </Button>
            )}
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
