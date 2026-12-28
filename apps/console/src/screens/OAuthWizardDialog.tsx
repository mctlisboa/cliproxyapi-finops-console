import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  ArrowUpRightFromSquare,
  CloudArrowUpIn,
  Copy,
  Key,
  PlugConnection,
  ShieldCheck,
  TriangleExclamation,
  Xmark,
} from '@gravity-ui/icons';
import type { PluginListEntry } from '@cliproxy-finops/analytics-contracts';
import { StateNotice } from '@cliproxy-finops/ui';
import { useConsole } from '../state/consoleStore';
import {
  createInitialOAuthAttemptState,
  reduceOAuthStartBegin,
  reduceOAuthStartError,
  reduceOAuthStartSuccess,
  type OAuthAttemptPhase,
  type OAuthAttemptState,
} from '../utils/parityHelpers';

export {
  createInitialOAuthAttemptState,
  reduceOAuthStartBegin,
  reduceOAuthStartError,
  reduceOAuthStartSuccess,
  type OAuthAttemptPhase,
  type OAuthAttemptState,
};

export interface OAuthProviderOption {
  id: string;
  label: string;
  description: string;
  supportsV0: boolean;
  flowType: 'browser' | 'device' | 'browser_or_device';
  isPlugin?: boolean;
  pluginId?: string;
}

export const BUILTIN_OAUTH_PROVIDERS: readonly OAuthProviderOption[] = [
  {
    id: 'anthropic',
    label: 'Claude (Anthropic)',
    description: 'Anthropic OAuth browser sign-in (PKCE)',
    supportsV0: true,
    flowType: 'browser',
  },
  {
    id: 'codex',
    label: 'OpenAI Codex',
    description: 'OpenAI Codex OAuth browser sign-in (PKCE)',
    supportsV0: true,
    flowType: 'browser',
  },
  {
    id: 'antigravity',
    label: 'Antigravity',
    description: 'Google Antigravity OAuth (unified PKCE on v8.1.38+)',
    supportsV0: true,
    flowType: 'browser',
  },
  {
    id: 'kimi',
    label: 'Kimi',
    description: 'Kimi OAuth / device sign-in',
    supportsV0: true,
    flowType: 'browser_or_device',
  },
  {
    id: 'kimi-ai',
    label: 'Kimi AI',
    description: 'Kimi AI OAuth sign-in (v8)',
    supportsV0: false,
    flowType: 'browser_or_device',
  },
  {
    id: 'xai',
    label: 'xAI',
    description: 'xAI OAuth / device sign-in (v8)',
    supportsV0: false,
    flowType: 'browser_or_device',
  },
  {
    id: 'devin',
    label: 'Devin',
    description: 'Devin OAuth sign-in (v8)',
    supportsV0: false,
    flowType: 'browser_or_device',
  },
  {
    id: 'meta',
    label: 'Meta',
    description: 'Meta OAuth sign-in (v8)',
    supportsV0: false,
    flowType: 'browser_or_device',
  },
  {
    id: 'copilot',
    label: 'GitHub Copilot',
    description: 'GitHub Copilot device-code flow (v8)',
    supportsV0: false,
    flowType: 'device',
  },
  {
    id: 'google-ultra',
    label: 'Google Ultra',
    description: 'Google Ultra OAuth sign-in (v8)',
    supportsV0: false,
    flowType: 'browser',
  },
];

export function buildOAuthProviderCatalog(plugins: readonly PluginListEntry[]): OAuthProviderOption[] {
  const seen = new Set<string>();
  const out: OAuthProviderOption[] = [];
  for (const p of BUILTIN_OAUTH_PROVIDERS) {
    seen.add(p.id);
    out.push(p);
  }
  for (const plugin of plugins) {
    if (!plugin.supportsOAuth || !plugin.effectiveEnabled) continue;
    const entries: Array<{ identifier: string; name?: string }> =
      plugin.oauthProviderEntries && plugin.oauthProviderEntries.length > 0
        ? plugin.oauthProviderEntries
        : (plugin.oauthProviders ?? (plugin.oauthProvider ? [plugin.oauthProvider] : [])).map((id) => ({
            identifier: id,
          }));
    for (const entry of entries) {
      const id = entry.identifier.trim().toLowerCase();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        label: entry.name || `${id} (Plugin: ${plugin.id})`,
        description: `Plugin-provided OAuth flow via ${plugin.metadata?.name || plugin.id}`,
        supportsV0: false,
        flowType: 'browser_or_device',
        isPlugin: true,
        pluginId: plugin.id,
      });
    }
  }
  return out;
}

type OnboardingMethod = 'oauth' | 'vertex_import' | 'siwc';

interface OAuthWizardBodyProps {
  initialProvider?: string;
  initialMethod?: OnboardingMethod;
  availableCredentials?: Array<{ name: string; authIndex?: string; providerId: string }>;
  onComplete?: () => void;
  onClose?: () => void;
}

export const OAuthWizardBody: React.FC<OAuthWizardBodyProps> = ({
  initialProvider = 'anthropic',
  initialMethod = 'oauth',
  availableCredentials = [],
  onComplete,
  onClose,
}) => {
  const { mgmtAdapter, mgmtCaps, connectionVersion, dataMode, refreshLive } = useConsole();
  const [method, setMethod] = useState<OnboardingMethod>(initialMethod);
  const [plugins, setPlugins] = useState<PluginListEntry[]>([]);
  const [selectedProvider, setSelectedProvider] = useState<string>(initialProvider);
  const [projectId, setProjectId] = useState('');
  const [attempt, setAttempt] = useState<OAuthAttemptState>(() =>
    createInitialOAuthAttemptState(connectionVersion)
  );
  const [manualCallbackUrl, setManualCallbackUrl] = useState('');
  const [submittingCallback, setSubmittingCallback] = useState(false);
  const [copiedNotice, setCopiedNotice] = useState<string | null>(null);
  const [popupBlocked, setPopupBlocked] = useState(false);

  // Vertex import state (08.3)
  const [vertexFile, setVertexFile] = useState<File | null>(null);
  const [vertexLocation, setVertexLocation] = useState('us-central1');
  const [vertexBusy, setVertexBusy] = useState(false);
  const [vertexResult, setVertexResult] = useState<{ theme: 'success' | 'danger'; text: string } | null>(null);

  // SIWC state (08.3)
  const [siwcCredName, setSiwcCredName] = useState('');
  const [siwcState, setSiwcState] = useState<string | null>(null);
  const [siwcUrl, setSiwcUrl] = useState<string | null>(null);
  const [siwcStatus, setSiwcStatus] = useState<string | null>(null);
  const [siwcError, setSiwcError] = useState<string | null>(null);
  const [siwcBusy, setSiwcBusy] = useState(false);

  const nextActionBtnRef = useRef<HTMLButtonElement | null>(null);
  const attemptRef = useRef(attempt);
  attemptRef.current = attempt;

  // Reset attempt if server connection switches mid-flow (08.1)
  useEffect(() => {
    setAttempt(createInitialOAuthAttemptState(connectionVersion));
    setManualCallbackUrl('');
    setPopupBlocked(false);
    setSiwcState(null);
    setSiwcUrl(null);
    setSiwcStatus(null);
    setSiwcError(null);
  }, [connectionVersion]);

  useEffect(() => {
    if (dataMode !== 'live' || !mgmtCaps || !mgmtCaps.supportsPlugin) return;
    let cancelled = false;
    mgmtAdapter
      .listPluginsNormalized()
      .then((res) => {
        if (!cancelled) setPlugins(res.plugins);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [dataMode, mgmtCaps, mgmtAdapter]);

  const catalog = useMemo(() => buildOAuthProviderCatalog(plugins), [plugins]);
  const currentProviderDef = useMemo(
    () => catalog.find((p) => p.id === selectedProvider) ?? catalog[0],
    [catalog, selectedProvider]
  );

  // Move keyboard focus directly to the next action button when an OAuth URL or device code arrives (08.5)
  useEffect(() => {
    if (attempt.phase === 'awaiting_auth' && (attempt.authUrl || attempt.verificationUri)) {
      window.requestAnimationFrame(() => nextActionBtnRef.current?.focus());
    }
  }, [attempt.phase, attempt.authUrl, attempt.verificationUri, attempt.attemptId]);

  // Poll /oauth/status while a stateToken is active (08.1 + 08.2)
  useEffect(() => {
    if (
      dataMode !== 'live' ||
      !attempt.stateToken ||
      (attempt.phase !== 'awaiting_auth' && attempt.phase !== 'polling')
    ) {
      return;
    }
    const activeAttemptId = attempt.attemptId;
    const activeConnVer = attempt.connectionVersion;
    const activeState = attempt.stateToken;
    let cancelled = false;

    const timer = window.setInterval(async () => {
      if (cancelled) return;
      if (
        attemptRef.current.attemptId !== activeAttemptId ||
        attemptRef.current.connectionVersion !== activeConnVer
      ) {
        return;
      }
      if (attemptRef.current.expiresAtMs && Date.now() >= attemptRef.current.expiresAtMs) {
        setAttempt((prev) =>
          prev.attemptId === activeAttemptId
            ? {
                ...prev,
                phase: 'expired',
                authUrl: null,
                verificationUri: null,
                error: 'Authorization session expired before completion. Start a new attempt.',
              }
            : prev
        );
        return;
      }
      try {
        const statusRes = await mgmtAdapter.getOAuthStatus(activeState);
        if (cancelled || attemptRef.current.attemptId !== activeAttemptId) return;
        const st = (statusRes.status || '').toLowerCase();
        if (st === 'ok' || st === 'completed' || st === 'success') {
          setAttempt((prev) =>
            prev.attemptId === activeAttemptId
              ? {
                  ...prev,
                  phase: 'completed',
                  authUrl: null,
                  verificationUri: null,
                  message: `Credential created and verified${statusRes.name ? `: ${statusRes.name}` : ''}.`,
                  error: null,
                }
              : prev
          );
          await refreshLive().catch(() => undefined);
          onComplete?.();
        } else if (st === 'error' || st === 'failed' || st === 'denied' || st === 'expired') {
          setAttempt((prev) =>
            prev.attemptId === activeAttemptId
              ? {
                  ...prev,
                  phase: st === 'expired' ? 'expired' : 'error',
                  authUrl: null,
                  verificationUri: null,
                  error: statusRes.error || `Authorization ${st}.`,
                }
              : prev
          );
        }
      } catch {
        // Keep polling on transient network hiccups until cancelled or expired
      }
    }, 2500);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [attempt.attemptId, attempt.connectionVersion, attempt.phase, attempt.stateToken, dataMode, mgmtAdapter, onComplete, refreshLive]);

  // Poll SIWC status when active (08.3)
  useEffect(() => {
    if (!siwcState || dataMode !== 'live') return;
    let cancelled = false;
    const timer = window.setInterval(async () => {
      if (cancelled) return;
      try {
        const res = await mgmtAdapter.getSiwcStatus(siwcState);
        if (cancelled) return;
        const st = (res.status || '').toLowerCase();
        if (st === 'ok' || st === 'completed' || st === 'success') {
          setSiwcStatus(`SIWC bind completed${res.name ? ` (${res.name})` : ''}.`);
          setSiwcState(null);
          setSiwcUrl(null);
          onComplete?.();
        } else if (st === 'error' || st === 'failed' || st === 'denied') {
          setSiwcError(res.error || `SIWC bind ${st}.`);
          setSiwcState(null);
          setSiwcUrl(null);
        }
      } catch {
        // keep polling
      }
    }, 2500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [siwcState, dataMode, mgmtAdapter, onComplete]);

  const handleStartOAuth = useCallback(
    async (providerId: string) => {
      const def = catalog.find((p) => p.id === providerId);
      setCopiedNotice(null);
      setPopupBlocked(false);
      setManualCallbackUrl('');

      // 08.6: Immediately clear old URL & advance attemptId before any network call
      const nextAttempt = reduceOAuthStartBegin(attemptRef.current, providerId, connectionVersion);
      setAttempt(nextAttempt);

      if (dataMode !== 'live' || !mgmtCaps) {
        setAttempt((cur) =>
          reduceOAuthStartError(
            cur,
            nextAttempt.attemptId,
            connectionVersion,
            'Connect a CLIProxyAPI management key to run live OAuth onboarding.'
          )
        );
        return;
      }

      // 08.2: Reject unsupported v0 providers explicitly before making any request
      if (mgmtCaps.apiVersion === 'v0' && def && !def.supportsV0) {
        setAttempt((cur) =>
          reduceOAuthStartError(
            cur,
            nextAttempt.attemptId,
            connectionVersion,
            `Provider "${def.label}" is not supported on legacy /v0/management servers. Upgrade CLIProxyAPI to v8.x.`
          )
        );
        return;
      }

      try {
        const res = await mgmtAdapter.startOAuth(providerId, {
          isWebUI: true,
          projectId: projectId.trim() || undefined,
          pluginId: def?.pluginId,
        });
        setAttempt((cur) =>
          reduceOAuthStartSuccess(cur, nextAttempt.attemptId, connectionVersion, res)
        );
      } catch (err) {
        setAttempt((cur) =>
          reduceOAuthStartError(
            cur,
            nextAttempt.attemptId,
            connectionVersion,
            err instanceof Error ? err.message : 'OAuth start failed'
          )
        );
      }
    },
    [catalog, connectionVersion, dataMode, mgmtAdapter, mgmtCaps, projectId]
  );

  const handleOpenAuthUrl = (targetUrl: string) => {
    const win = window.open(targetUrl, '_blank', 'noopener,noreferrer');
    if (!win) {
      setPopupBlocked(true);
    } else {
      setPopupBlocked(false);
    }
  };

  const handleCopyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedNotice(`${label} copied to clipboard.`);
    } catch {
      setCopiedNotice(`Select and copy the ${label.toLowerCase()} manually.`);
    }
  };

  const handleSubmitManualCallback = async () => {
    if (!attempt.provider || !manualCallbackUrl.trim()) return;
    setSubmittingCallback(true);
    try {
      const raw = manualCallbackUrl.trim();
      const payload: { provider: string; redirect_url?: string; code?: string; state?: string } = {
        provider: attempt.provider,
        ...(attempt.stateToken ? { state: attempt.stateToken } : {}),
      };
      if (/^https?:\/\//i.test(raw)) {
        payload.redirect_url = raw;
      } else {
        payload.code = raw;
      }
      await mgmtAdapter.submitOAuthCallback(payload);
      setAttempt((prev) => ({
        ...prev,
        phase: 'completed',
        authUrl: null,
        verificationUri: null,
        message: `Manual callback accepted for ${attempt.provider}. Reloading credentials…`,
        error: null,
      }));
      await refreshLive().catch(() => undefined);
      onComplete?.();
    } catch (err) {
      setAttempt((prev) => ({
        ...prev,
        error: err instanceof Error ? err.message : 'Callback submission failed',
      }));
    } finally {
      setSubmittingCallback(false);
    }
  };

  const handleCancelOAuth = async () => {
    const stateToCancel = attempt.stateToken;
    setAttempt((prev) => ({
      ...prev,
      phase: 'cancelled',
      authUrl: null,
      verificationUri: null,
      stateToken: null,
      userCode: null,
      message: 'Authorization attempt cancelled.',
      error: null,
    }));
    if (stateToCancel && mgmtCaps?.apiVersion === 'v8') {
      await mgmtAdapter.cancelOAuthSession(stateToCancel).catch(() => undefined);
    }
  };

  const handleVertexImport = async () => {
    if (!vertexFile) return;
    setVertexBusy(true);
    setVertexResult(null);
    try {
      const res = await mgmtAdapter.importVertexCredential(vertexFile, vertexFile.name, vertexLocation);
      const proj = typeof res.project_id === 'string' ? res.project_id : '';
      const loc = typeof res.location === 'string' ? res.location : vertexLocation;
      setVertexResult({
        theme: 'success',
        text: `Imported Vertex service account "${vertexFile.name}"${proj ? ` (project: ${proj}, location: ${loc})` : ''}.`,
      });
      setVertexFile(null);
      onComplete?.();
    } catch (err) {
      setVertexResult({
        theme: 'danger',
        text: err instanceof Error ? err.message : 'Vertex service-account import failed',
      });
    } finally {
      setVertexBusy(false);
    }
  };

  const handleStartSiwc = async () => {
    setSiwcBusy(true);
    setSiwcError(null);
    setSiwcStatus(null);
    setSiwcUrl(null);
    setSiwcState(null);
    try {
      const target = availableCredentials.find((c) => c.name === siwcCredName);
      const res = await mgmtAdapter.bindSiwc({
        ...(target ? { name: target.name, auth_index: target.authIndex } : {}),
      });
      if (res.url) setSiwcUrl(res.url);
      if (res.state) setSiwcState(res.state);
      setSiwcStatus(res.url ? 'SIWC bind link generated. Open it to authorize.' : 'SIWC bind pending.');
    } catch (err) {
      setSiwcError(err instanceof Error ? err.message : 'SIWC bind failed');
    } finally {
      setSiwcBusy(false);
    }
  };

  const activeLaunchUrl = attempt.authUrl || attempt.verificationUri;

  return (
    <Flex direction="column" gap="spacing-3" style={{ minWidth: 0 }}>
      <div className="cpa-seg-desktop">
        <SegmentedRadioGroup
          size="m"
          value={method}
          onUpdate={(v) => setMethod(v as OnboardingMethod)}
        >
          <SegmentedRadioGroup.Option value="oauth">Browser / Device OAuth</SegmentedRadioGroup.Option>
          <SegmentedRadioGroup.Option value="vertex_import">Vertex JSON Import</SegmentedRadioGroup.Option>
          <SegmentedRadioGroup.Option value="siwc">SIWC Bind</SegmentedRadioGroup.Option>
        </SegmentedRadioGroup>
      </div>
      <div className="cpa-seg-mobile">
        <Select
          size="m"
          width="max"
          value={[method]}
          onUpdate={(v) => setMethod((v[0] ?? 'oauth') as OnboardingMethod)}
          options={[
            { value: 'oauth', content: 'Browser / Device OAuth' },
            { value: 'vertex_import', content: 'Vertex JSON Import' },
            { value: 'siwc', content: 'SIWC Bind' },
          ]}
        />
      </div>

      {method === 'oauth' && (
        <Flex direction="column" gap="spacing-3">
          <Select
            label="Provider"
            value={[selectedProvider]}
            onUpdate={(v) => setSelectedProvider(v[0] ?? 'anthropic')}
            options={catalog.map((p) => ({
              value: p.id,
              content: `${p.label}${p.isPlugin ? ' (Plugin)' : ''}${
                mgmtCaps?.apiVersion === 'v0' && !p.supportsV0 ? ' — requires v8' : ''
              }`,
            }))}
          />
          {currentProviderDef && (
            <Text variant="caption-2" color="secondary">
              {currentProviderDef.description} · Requests <span className="cpa-mono">is_webui=true</span> for browser flows.
            </Text>
          )}
          {selectedProvider === 'antigravity' && (
            <TextInput
              label="Optional GCP Project ID"
              placeholder="e.g. my-gcp-project-id"
              value={projectId}
              onUpdate={setProjectId}
            />
          )}

          <Flex alignItems="center" gap="spacing-2" wrap="wrap">
            <Button
              view="action"
              size="m"
              loading={attempt.phase === 'starting'}
              onClick={() => void handleStartOAuth(selectedProvider)}
              data-testid="oauth-start-btn"
            >
              <Icon data={PlugConnection} size={14} />
              Start {currentProviderDef?.label ?? selectedProvider} Sign-In
            </Button>
            {(attempt.phase === 'awaiting_auth' || attempt.phase === 'polling') && (
              <Button view="outlined" size="m" onClick={() => void handleCancelOAuth()} data-testid="oauth-cancel-btn">
                <Icon data={Xmark} size={14} />
                Cancel Attempt
              </Button>
            )}
          </Flex>

          {/* Live status & next action right inside this focused dialog (08.5 + 08.6) */}
          <div aria-live="polite" data-testid="oauth-status-region">
            {attempt.error && (
              <Alert
                theme="danger"
                title={`OAuth error (${attempt.provider ?? selectedProvider})`}
                message={attempt.error}
                icon={<Icon data={TriangleExclamation} size={16} />}
              />
            )}

            {attempt.phase === 'completed' && attempt.message && (
              <Alert
                theme="success"
                title="Credential Connected"
                message={attempt.message}
                icon={<Icon data={ShieldCheck} size={16} />}
              />
            )}

            {attempt.phase === 'cancelled' && (
              <Alert theme="normal" title="Authorization Cancelled" message={attempt.message ?? ''} />
            )}

            {(attempt.phase === 'awaiting_auth' || attempt.phase === 'polling') && (
              <Flex direction="column" gap="spacing-2" className="cpa-panel">
                <Flex alignItems="center" justifyContent="space-between" gap="spacing-2" wrap="wrap">
                  <Text variant="subheader-1">Next Step — Complete Provider Authorization</Text>
                  <Label size="xs" theme="info">
                    {attempt.provider} · awaiting completion
                  </Label>
                </Flex>

                {attempt.userCode && (
                  <Alert
                    theme="info"
                    title={`Device Code: ${attempt.userCode}`}
                    message="Enter this code on the provider verification page."
                    actions={
                      <Alert.Action onClick={() => void handleCopyText(attempt.userCode!, 'Device code')}>
                        Copy Code
                      </Alert.Action>
                    }
                  />
                )}

                {activeLaunchUrl ? (
                  <Flex direction="column" gap="spacing-2">
                    <Text variant="caption-2" color="secondary" className="cpa-mono" style={{ wordBreak: 'break-all' }}>
                      {activeLaunchUrl}
                    </Text>
                    <Flex alignItems="center" gap="spacing-2" wrap="wrap">
                      <Button
                        ref={nextActionBtnRef}
                        view="action"
                        size="m"
                        onClick={() => handleOpenAuthUrl(activeLaunchUrl)}
                        data-testid="oauth-open-url-btn"
                      >
                        <Icon data={ArrowUpRightFromSquare} size={14} />
                        Open Authorization Page
                      </Button>
                      <Button
                        view="outlined"
                        size="m"
                        onClick={() => void handleCopyText(activeLaunchUrl, 'Authorization URL')}
                        data-testid="oauth-copy-url-btn"
                      >
                        <Icon data={Copy} size={14} />
                        Copy URL
                      </Button>
                    </Flex>
                  </Flex>
                ) : (
                  <Text variant="body-1" color="secondary">
                    {attempt.message || 'Waiting for provider authorization callback…'}
                  </Text>
                )}

                {popupBlocked && (
                  <Alert
                    theme="warning"
                    title="Pop-up was blocked by your browser"
                    message="Use Copy URL above and open it in a new tab without restarting the flow."
                  />
                )}
                {copiedNotice && <Text variant="caption-2" color="positive">{copiedNotice}</Text>}

                {/* Manual callback paste for remote proxy deployments where localhost callback reaches operator's browser */}
                <Flex direction="column" gap="spacing-1">
                  <Text variant="caption-2" color="secondary">
                    Remote proxy? If the redirect lands on a localhost error page in your browser, paste the full redirect URL or authorization code below:
                  </Text>
                  <Flex gap="spacing-2" alignItems="center">
                    <TextInput
                      placeholder="Paste full callback URL (http://localhost:.../callback?code=...) or code"
                      value={manualCallbackUrl}
                      onUpdate={setManualCallbackUrl}
                    />
                    <Button
                      view="outlined"
                      size="m"
                      loading={submittingCallback}
                      disabled={!manualCallbackUrl.trim()}
                      onClick={() => void handleSubmitManualCallback()}
                    >
                      Submit Callback
                    </Button>
                  </Flex>
                </Flex>
              </Flex>
            )}
          </div>
        </Flex>
      )}

      {method === 'vertex_import' && (
        <Flex direction="column" gap="spacing-3">
          <Text variant="body-1" color="secondary">
            Import a Google Cloud Vertex service-account JSON file directly into CLIProxyAPI without storing credentials in Analytics.
          </Text>
          <TextInput
            label="Default Vertex Location"
            value={vertexLocation}
            onUpdate={setVertexLocation}
            placeholder="us-central1"
          />
          <Flex alignItems="center" gap="spacing-2" wrap="wrap">
            <input
              type="file"
              accept=".json,application/json"
              aria-label="Select Vertex service account JSON file"
              onChange={(e) => {
                setVertexFile(e.target.files?.[0] ?? null);
                setVertexResult(null);
              }}
            />
            {vertexFile && (
              <Button view="flat" size="xs" onClick={() => setVertexFile(null)}>
                Clear selection
              </Button>
            )}
          </Flex>
          {vertexResult && <Alert theme={vertexResult.theme} title={vertexResult.text} />}
          <Flex gap="spacing-2">
            <Button
              view="action"
              size="m"
              loading={vertexBusy}
              disabled={!vertexFile || dataMode !== 'live' || !mgmtCaps}
              onClick={() => void handleVertexImport()}
            >
              <Icon data={CloudArrowUpIn} size={14} />
              Import Vertex Service Account
            </Button>
          </Flex>
        </Flex>
      )}

      {method === 'siwc' && (
        <Flex direction="column" gap="spacing-3">
          <Text variant="body-1" color="secondary">
            Bind a credential using CLIProxyAPI&apos;s Sign-In With Claude / SIWC endpoint (<span className="cpa-mono">POST /oauth/siwc/bind</span>).
          </Text>
          {mgmtCaps?.apiVersion === 'v0' && (
            <Alert
              theme="warning"
              title="SIWC requires CLIProxyAPI v8"
              message="Legacy /v0/management servers do not expose /oauth/siwc/bind."
            />
          )}
          <Select
            label="Target Credential (optional)"
            value={siwcCredName ? [siwcCredName] : ['']}
            onUpdate={(v) => setSiwcCredName(v[0] ?? '')}
            options={[
              { value: '', content: 'New credential binding' },
              ...availableCredentials.map((c) => ({
                value: c.name,
                content: `${c.name} (${c.providerId})`,
              })),
            ]}
          />
          {siwcError && <Alert theme="danger" title="SIWC Error" message={siwcError} />}
          {siwcStatus && <Alert theme="info" title={siwcStatus} />}
          <Flex gap="spacing-2" wrap="wrap">
            <Button
              view="action"
              size="m"
              loading={siwcBusy}
              disabled={dataMode !== 'live' || !mgmtCaps || mgmtCaps.apiVersion === 'v0'}
              onClick={() => void handleStartSiwc()}
            >
              <Icon data={Key} size={14} />
              Start SIWC Bind
            </Button>
            {siwcUrl && (
              <Button view="outlined" size="m" onClick={() => handleOpenAuthUrl(siwcUrl)}>
                <Icon data={ArrowUpRightFromSquare} size={14} />
                Open SIWC Link
              </Button>
            )}
            {siwcState && (
              <Button
                view="outlined"
                size="m"
                onClick={() => {
                  setSiwcState(null);
                  setSiwcUrl(null);
                  setSiwcStatus('SIWC polling cancelled.');
                }}
              >
                Cancel
              </Button>
            )}
          </Flex>
        </Flex>
      )}

      {onClose && (
        <Flex justifyContent="flex-end">
          <Button view="outlined" size="m" onClick={onClose}>
            Close
          </Button>
        </Flex>
      )}
    </Flex>
  );
};

export interface OAuthWizardDialogProps extends OAuthWizardBodyProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export const OAuthWizardDialog: React.FC<OAuthWizardDialogProps> = ({
  open,
  onOpenChange,
  ...bodyProps
}) => (
  <Dialog open={open} maxWidth="m" onOpenChange={onOpenChange}>
    <Dialog.Header caption="Add Upstream Provider Credential (OAuth / Import / SIWC)" />
    <Dialog.Body>
      <div className="cpa-dialog-body-stack">
        {open && <OAuthWizardBody {...bodyProps} onClose={() => onOpenChange(false)} />}
      </div>
    </Dialog.Body>
  </Dialog>
);

export const OAuthOnboardingScreen: React.FC = () => {
  const { dataMode, mgmtCaps, setRoute } = useConsole();

  if (dataMode === 'live' && !mgmtCaps) {
    return (
      <StateNotice
        kind="permission_denied"
        title="Proxy Management Disconnected"
        description="Connect a CLIProxyAPI management key in Settings to run OAuth onboarding, Vertex JSON import, or SIWC credential binding."
        actionLabel="Open Settings"
        onAction={() => setRoute('settings')}
      />
    );
  }

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
        <Flex direction="column" gap="spacing-half">
          <Text variant="header-2">OAuth Onboarding, Vertex Import &amp; SIWC</Text>
          <Text variant="body-1" color="secondary">
            Authorize upstream provider accounts with PKCE browser login, device code, manual callback, Vertex JSON import, or SIWC
          </Text>
        </Flex>
        <Button view="outlined" size="s" onClick={() => setRoute('credentials')}>
          Back to Credentials
        </Button>
      </Flex>
      <div className="cpa-panel">
        <OAuthWizardBody />
      </div>
    </Flex>
  );
};
