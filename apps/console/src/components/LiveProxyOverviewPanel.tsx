import React, { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Flex, Icon, Label, Text } from '@gravity-ui/uikit';
import { ArrowsRotateLeft, BranchesRight, Key, Server } from '@gravity-ui/icons';
import { ConsoleTable } from '@cliproxy-finops/ui';
import { useConsole } from '../state/consoleStore';
import { extractConfiguredProviderGroups } from '../utils/providerConfig';
import { extractCooldowns, maskSecretKey, readRoutingSettings } from '../utils/routingBoard';

interface LiveProxyCountersState {
  configLoaded: boolean;
  providerGroupCount: number;
  credentialTotal: number;
  credentialActive: number;
  credentialCooldown: number;
  credentialDisabled: number;
  routingStrategy: string;
  sessionAffinity: boolean;
  configError: string | null;
  usageLoading: boolean;
  usageError: string | null;
  usageFetchedAtMs: number | null;
  apiKeyUsageRows: Array<{ maskedKey: string; requests: number; failed: number; tokens: number }>;
  inFlightLoading: boolean;
  inFlightError: string | null;
  inFlightUnsupported: boolean;
  inFlightFetchedAtMs: number | null;
  inFlightCount: number;
  inFlightItems: Array<{ requestId: string; provider: string; model: string; elapsedMs: number }>;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * 02.1 + 02.2: Independent live proxy state & counters panel.
 * Reads `/config`, `/credentials`, `/observability/usage/api-keys`, and
 * `/observability/requests/in-flight` with independent loading/error states,
 * masked key identifiers, and distinct timestamps — works in BOTH Management-only
 * mode (as the full overview) and Full access mode (separate from stored Analytics!).
 */
export const LiveProxyOverviewPanel: React.FC<{ standalone?: boolean }> = ({ standalone = false }) => {
  const { dataMode, mgmtAdapter, mgmtCaps, connectionVersion, setRoute } = useConsole();
  const [state, setState] = useState<LiveProxyCountersState>({
    configLoaded: false,
    providerGroupCount: 0,
    credentialTotal: 0,
    credentialActive: 0,
    credentialCooldown: 0,
    credentialDisabled: 0,
    routingStrategy: 'round-robin',
    sessionAffinity: false,
    configError: null,
    usageLoading: false,
    usageError: null,
    usageFetchedAtMs: null,
    apiKeyUsageRows: [],
    inFlightLoading: false,
    inFlightError: null,
    inFlightUnsupported: false,
    inFlightFetchedAtMs: null,
    inFlightCount: 0,
    inFlightItems: [],
  });

  const refreshLiveProxy = useCallback(async () => {
    if (dataMode !== 'live' || !mgmtCaps) return;
    setState((prev) => ({
      ...prev,
      usageLoading: true,
      inFlightLoading: true,
      configError: null,
      usageError: null,
      inFlightError: null,
    }));

    // 1. Config + Credentials (independent from usage/in-flight failures)
    const cfgCredPromise = Promise.all([
      mgmtAdapter.getConfig(),
      mgmtAdapter.listCredentials(),
    ])
      .then(([cfg, credsRes]) => {
        const groups = extractConfiguredProviderGroups(cfg);
        const routing = readRoutingSettings(cfg);
        const files = credsRes.files ?? [];
        const now = Date.now();
        let active = 0;
        let cooldown = 0;
        let disabled = 0;
        for (const f of files) {
          if (f.disabled === true) {
            disabled++;
          } else {
            const cd = extractCooldowns(f, now);
            if (cd.entries.some((e) => e.untilMs > now)) cooldown++;
            else active++;
          }
        }
        setState((prev) => ({
          ...prev,
          configLoaded: true,
          providerGroupCount: groups.length,
          credentialTotal: files.length,
          credentialActive: active,
          credentialCooldown: cooldown,
          credentialDisabled: disabled,
          routingStrategy: routing.strategy,
          sessionAffinity: routing.sessionAffinity,
          configError: null,
        }));
      })
      .catch((err) => {
        setState((prev) => ({
          ...prev,
          configError: err instanceof Error ? err.message : 'Unable to read proxy config/credentials',
        }));
      });

    // 2. Live API-key usage counters (masked keys, independent error state)
    const usagePromise = mgmtAdapter
      .getApiKeyUsage()
      .then((raw) => {
        const rows: Array<{ maskedKey: string; requests: number; failed: number; tokens: number }> = [];
        const list = Array.isArray(raw.keys)
          ? raw.keys
          : Array.isArray(raw.api_keys)
          ? raw.api_keys
          : isRecord(raw.usage)
          ? Object.entries(raw.usage).map(([k, v]) => ({ key: k, ...(isRecord(v) ? v : {}) }))
          : [];
        for (const item of list) {
          if (!isRecord(item)) continue;
          const rawKey = String(item.api_key ?? item.key ?? item.id ?? 'key');
          rows.push({
            maskedKey: maskSecretKey(rawKey) || '••••',
            requests: Number(item.requests ?? item.total_requests ?? 0) || 0,
            failed: Number(item.failed ?? item.failed_requests ?? 0) || 0,
            tokens: Number(item.tokens ?? item.total_tokens ?? 0) || 0,
          });
        }
        setState((prev) => ({
          ...prev,
          usageLoading: false,
          usageError: null,
          usageFetchedAtMs: Date.now(),
          apiKeyUsageRows: rows,
        }));
      })
      .catch((err) => {
        setState((prev) => ({
          ...prev,
          usageLoading: false,
          usageError: err instanceof Error ? err.message : 'Unable to fetch proxy API-key usage',
        }));
      });

    // 3. Live in-flight requests (v8 only; never misrepresents legacy /usage as in-flight!)
    const inFlightPromise =
      mgmtCaps.apiVersion === 'v0'
        ? Promise.resolve().then(() => {
            setState((prev) => ({
              ...prev,
              inFlightLoading: false,
              inFlightUnsupported: true,
              inFlightError: null,
              inFlightCount: 0,
              inFlightItems: [],
            }));
          })
        : mgmtAdapter
            .getInFlightRequests()
            .then((raw) => {
              const reqs = Array.isArray(raw.requests)
                ? raw.requests
                : Array.isArray(raw.in_flight)
                ? raw.in_flight
                : [];
              const items = reqs.filter(isRecord).map((r, idx) => ({
                requestId: String(r.request_id ?? r.id ?? `req-${idx + 1}`),
                provider: String(r.provider ?? r.provider_id ?? '—'),
                model: String(r.model ?? '—'),
                elapsedMs: Number(r.elapsed_ms ?? r.duration_ms ?? 0) || 0,
              }));
              const count =
                typeof raw.count === 'number'
                  ? raw.count
                  : typeof raw.in_flight_count === 'number'
                  ? raw.in_flight_count
                  : items.length;
              setState((prev) => ({
                ...prev,
                inFlightLoading: false,
                inFlightUnsupported: false,
                inFlightError: null,
                inFlightFetchedAtMs: Date.now(),
                inFlightCount: count,
                inFlightItems: items,
              }));
            })
            .catch((err) => {
              setState((prev) => ({
                ...prev,
                inFlightLoading: false,
                inFlightError: err instanceof Error ? err.message : 'Unable to fetch in-flight requests',
              }));
            });

    await Promise.all([cfgCredPromise, usagePromise, inFlightPromise]);
  }, [dataMode, mgmtAdapter, mgmtCaps]);

  useEffect(() => {
    void refreshLiveProxy();
  }, [refreshLiveProxy, connectionVersion]);

  if (dataMode !== 'live' || !mgmtCaps) return null;

  return (
    <Flex direction="column" gap="spacing-3" data-testid="live-proxy-overview-panel">
      {standalone && (
        <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
          <Flex direction="column" gap="spacing-half">
            <Text variant="header-2">CLIProxyAPI Management Overview</Text>
            <Text variant="body-1" color="secondary">
              Live proxy state, configured providers, credential health, in-flight traffic, and API-key counters (Analytics Service offline — historical costs are hidden rather than shown as $0)
            </Text>
          </Flex>
          <Button view="outlined" size="s" onClick={() => void refreshLiveProxy()}>
            <Icon data={ArrowsRotateLeft} size={14} />
            Refresh Live Proxy
          </Button>
        </Flex>
      )}

      {state.configError && <Alert theme="warning" title="Proxy config/credential read warning" message={state.configError} />}

      <div className="cpa-metric-strip">
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">CONFIGURED PROVIDER GROUPS</Text>
          <Text variant="header-2" className="cpa-num">{state.providerGroupCount}</Text>
          <Button view="flat" size="xs" onClick={() => setRoute('providers')}>
            <Icon data={Server} size={12} />
            Manage Providers
          </Button>
        </div>
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">UPSTREAM CREDENTIALS</Text>
          <Text variant="header-2" className="cpa-num">{state.credentialTotal}</Text>
          <Text variant="caption-2" color="secondary">
            {state.credentialActive} active · {state.credentialCooldown} cooldown · {state.credentialDisabled} disabled
          </Text>
        </div>
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">ROUTING POLICY</Text>
          <Text variant="subheader-2" className="cpa-mono">{state.routingStrategy}</Text>
          <Button view="flat" size="xs" onClick={() => setRoute('routing')}>
            <Icon data={BranchesRight} size={12} />
            Affinity: {state.sessionAffinity ? 'On' : 'Off'}
          </Button>
        </div>
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">LIVE IN-FLIGHT REQUESTS</Text>
          <Text variant="header-2" className="cpa-num">
            {state.inFlightUnsupported ? 'v8 only' : state.inFlightError ? 'Error' : state.inFlightCount}
          </Text>
          <Text variant="caption-2" color="secondary">
            {state.inFlightFetchedAtMs
              ? `Live proxy @ ${new Date(state.inFlightFetchedAtMs).toLocaleTimeString()}`
              : state.inFlightUnsupported
              ? 'Not available on /v0/management'
              : 'Real-time before ingestion'}
          </Text>
        </div>
      </div>

      <div className="cpa-grid-even">
        <div className="cpa-panel">
          <Flex alignItems="center" justifyContent="space-between" gap="spacing-2">
            <Flex alignItems="center" gap="spacing-1">
              <Icon data={Key} size={15} />
              <Text variant="subheader-2">Live Proxy API-Key Counters</Text>
            </Flex>
            <Flex alignItems="center" gap="spacing-1">
              {state.usageFetchedAtMs && (
                <Label size="xs" theme="info">
                  Proxy @ {new Date(state.usageFetchedAtMs).toLocaleTimeString()}
                </Label>
              )}
              {!standalone && (
                <Button view="flat" size="xs" loading={state.usageLoading} onClick={() => void refreshLiveProxy()}>
                  <Icon data={ArrowsRotateLeft} size={12} />
                </Button>
              )}
            </Flex>
          </Flex>
          {state.usageError ? (
            <Alert theme="warning" title="Live API-key usage unavailable" message={state.usageError} />
          ) : (
            <ConsoleTable
              data={state.apiKeyUsageRows}
              loading={state.usageLoading && state.apiKeyUsageRows.length === 0}
              emptyMessage="No live API-key traffic counters reported yet since proxy startup."
              columns={[
                { id: 'k', name: 'Client Key (Masked)', cell: (r) => <span className="cpa-mono">{r.maskedKey}</span> },
                { id: 'req', name: 'Requests', cell: (r) => <span className="cpa-mono">{r.requests}</span> },
                { id: 'err', name: 'Failed', cell: (r) => <span className="cpa-mono">{r.failed}</span> },
                { id: 'tok', name: 'Tokens', cell: (r) => <span className="cpa-mono">{r.tokens}</span> },
              ]}
            />
          )}
        </div>

        <div className="cpa-panel">
          <Flex alignItems="center" justifyContent="space-between" gap="spacing-2">
            <Text variant="subheader-2">In-Flight Requests (Pre-Ingestion)</Text>
            {state.inFlightFetchedAtMs && (
              <Label size="xs" theme="success">
                {state.inFlightCount} active · {new Date(state.inFlightFetchedAtMs).toLocaleTimeString()}
              </Label>
            )}
          </Flex>
          {state.inFlightUnsupported ? (
            <Alert
              theme="info"
              title="In-flight endpoint requires CLIProxyAPI v8"
              message="Legacy /v0/management servers do not expose /observability/requests/in-flight."
            />
          ) : state.inFlightError ? (
            <Alert theme="warning" title="In-flight feed unavailable" message={state.inFlightError} />
          ) : (
            <ConsoleTable
              data={state.inFlightItems}
              loading={state.inFlightLoading && state.inFlightItems.length === 0}
              emptyMessage="No requests currently in flight."
              columns={[
                { id: 'id', name: 'Request ID', cell: (r) => <span className="cpa-mono">{r.requestId.slice(0, 14)}</span> },
                { id: 'prov', name: 'Provider', accessorKey: 'provider' },
                { id: 'mod', name: 'Model', cell: (r) => <span className="cpa-mono">{r.model}</span> },
                { id: 'ms', name: 'Elapsed', cell: (r) => <span className="cpa-mono">{r.elapsedMs}ms</span> },
              ]}
            />
          )}
        </div>
      </div>
    </Flex>
  );
};
