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
  ArrowDownToLine,
  ArrowsRotateLeft,
  CircleCheck,
  CircleXmark,
  CloudArrowUpIn,
  Database,
  HardDrive,
  Plus,
  TriangleExclamation,
} from '@gravity-ui/icons';
import type {
  PricingSyncRunDTO,
  RepricePreviewResponse,
} from '@cliproxy-finops/analytics-contracts';
import { ConsoleTable } from '@cliproxy-finops/ui';
import { ProviderLogo } from '../components/ProviderLogo';
import { formatCompactNumber, formatMicrosCurrency, formatMicrosUsd, formatPercent } from '@cliproxy-finops/pricing';
import type { AnalyticsProbeResult, ProxyProbeResult } from '../state/connectionDiscovery';
import { useConsole, type DataMode } from '../state/consoleStore';
import {
  buildPortableRegistryBundle,
  previewPortableRegistryImport,
  type PortableImportPreview,
} from '../utils/portability';

export { ProvidersWorkbenchScreen as ProvidersScreen } from './ProvidersWorkbenchScreen';
export { CredentialsWorkbenchScreen as CredentialsScreen, ClientApiKeysScreen } from './CredentialsWorkbenchScreen';
export { ConfigEditorScreen } from './ConfigEditorScreen';
export { LogsDiagnosticsScreen } from './LogsDiagnosticsScreen';
export { OAuthExcludedModelsScreen, OAuthModelAliasScreen } from './OAuthRulesScreen';
export { OAuthOnboardingScreen } from './OAuthWizardDialog';
export { SystemScreen } from './SystemScreen';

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
        <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2" style={{ minWidth: 0 }}>
          <div className="cpa-seg-desktop">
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
          </div>
          <div className="cpa-seg-mobile">
            <Select
              size="s"
              width="max"
              value={[filterTab]}
              onUpdate={(v) => setFilterTab((v[0] ?? 'all') as typeof filterTab)}
              options={[
                { value: 'all', content: `All (${allSchedules.length})` },
                { value: 'overrides', content: 'Overrides' },
                { value: 'fallback', content: 'Fallback Est.' },
                { value: 'stale', content: 'Stale / Legacy' },
                { value: 'unsupported', content: 'Unsupported' },
                { value: 'unpriced', content: `Unpriced (${liveUnpricedModels.length})` },
              ]}
            />
          </div>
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
              {
                id: 'prov',
                name: 'Provider',
                cell: (r) => (
                  <Flex alignItems="center" gap="spacing-2">
                    <ProviderLogo provider={r.provider_id} size={18} />
                    <span>{r.provider_id}</span>
                  </Flex>
                ),
              },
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
              {
                id: 'prov',
                name: 'Provider',
                cell: (r) => (
                  <Flex alignItems="center" gap="spacing-2">
                    <ProviderLogo provider={r.provider} size={18} />
                    <span>{r.provider}</span>
                  </Flex>
                ),
              },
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
      <Dialog open={dialogOpen} maxWidth="s" onOpenChange={(open) => !open && setDialogOpen(false)}>
        <Dialog.Header caption="Add Manual Pricing Override" />
        <Dialog.Body>
          <Flex direction="column" gap="spacing-3" className="cpa-dialog-body-stack">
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
      <Dialog open={changesOpen} maxWidth="m" onOpenChange={(open) => !open && setChangesOpen(false)}>
        <Dialog.Header caption="Pricing Catalogue Sync History & Changes" />
        <Dialog.Body>
          <Flex direction="column" gap="spacing-3" className="cpa-dialog-body-stack">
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
      <Dialog open={repriceOpen} maxWidth="s" onOpenChange={(open) => !open && setRepriceOpen(false)}>
        <Dialog.Header caption="Preview & Confirm Historical Repricing" />
        <Dialog.Body>
          <Flex direction="column" gap="spacing-3" className="cpa-dialog-body-stack">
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
    keepSessionCredentials,
    setKeepSessionCredentials,
    updateLiveConnection,
    liveHealth,
    liveSubscriptions,
    livePricing,
    analyticsClient,
    refreshLive,
  } = useConsole();
  const [proxyUrl, setProxyUrl] = useState(connection.proxyBaseUrl);
  const [mgmtKey, setMgmtKey] = useState(connection.proxyMgmtKey);
  const [analyticsUrl, setAnalyticsUrl] = useState(connection.analyticsBaseUrl);
  const [analyticsTok, setAnalyticsTok] = useState(connection.analyticsToken);
  const [rememberChoice, setRememberChoice] = useState(rememberServer);
  const [keepCredsChoice, setKeepCredsChoice] = useState(keepSessionCredentials);
  const [saving, setSaving] = useState(false);
  const [proxyProbe, setProxyProbe] = useState<ProxyProbeResult | null>(null);
  const [analyticsProbe, setAnalyticsProbe] = useState<AnalyticsProbeResult | null>(null);
  const [statusBanner, setStatusBanner] = useState<{
    theme: 'info' | 'success' | 'warning' | 'danger';
    title: string;
    message?: string;
  } | null>(null);

  // 17.3: Last SQLite snapshot metadata
  const [lastBackupInfo, setLastBackupInfo] = useState<{
    file: string;
    driver: string;
    createdAtMs?: number;
    sizeBytes?: number;
    note?: string;
  } | null>(null);

  // 17.2: Portable Subscriptions & Pricing JSON Export/Import with validation-only preview
  const [exportScope, setExportScope] = useState<'both' | 'subscriptions' | 'pricing'>('both');
  const [importPreview, setImportPreview] = useState<PortableImportPreview | null>(null);
  const [importBusy, setImportBusy] = useState(false);
  const importInputRef = useRef<HTMLInputElement | null>(null);

  const saveAbortRef = useRef<AbortController | null>(null);
  const attemptSeqRef = useRef(0);

  useEffect(() => {
    setProxyUrl(connection.proxyBaseUrl);
    setMgmtKey(connection.proxyMgmtKey);
    setAnalyticsUrl(connection.analyticsBaseUrl);
    setAnalyticsTok(connection.analyticsToken);
    setRememberChoice(rememberServer);
    setKeepCredsChoice(keepSessionCredentials);
  }, [
    connection.proxyBaseUrl,
    connection.proxyMgmtKey,
    connection.analyticsBaseUrl,
    connection.analyticsToken,
    rememberServer,
    keepSessionCredentials,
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
        { rememberUrls: rememberChoice, keepCredentialsInTab: keepCredsChoice, signal: controller.signal }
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

  const hasAnalyticsLive = dataMode === 'live' && accessMode !== 'management_only' && Boolean(liveHealth);
  const isSqliteActive = hasAnalyticsLive && liveHealth?.db_driver === 'sqlite';

  const handleBackup = async () => {
    if (!isSqliteActive) {
      setStatusBanner({
        theme: 'warning',
        title: 'SQLite online backup unavailable',
        message: !hasAnalyticsLive
          ? 'Connect an Analytics Service first.'
          : `Active database driver is "${liveHealth?.db_driver}". Use pg_dump or external replication for PostgreSQL.`,
      });
      return;
    }
    try {
      const json = await analyticsClient.triggerBackup();
      setLastBackupInfo({
        file: json.backup_file,
        driver: json.driver ?? liveHealth?.db_driver ?? 'sqlite',
        createdAtMs: json.created_at_ms ?? Date.now(),
        sizeBytes: json.size_bytes,
        note: json.persistence_note,
      });
      setStatusBanner({
        theme: 'success',
        title: `Server-local SQLite snapshot created: ${json.backup_file}`,
        message:
          json.persistence_note ??
          'Verify persistent volume mounts or off-host replication (R2/Litestream) for durability across container replacement.',
      });
    } catch (e) {
      setStatusBanner({
        theme: 'danger',
        title: `Backup request failed: ${e instanceof Error ? e.message : String(e)}`,
      });
    }
  };

  const handleExportPortableJson = async () => {
    let pricingForExport = livePricing;
    if (exportScope !== 'subscriptions' && hasAnalyticsLive) {
      try {
        const full = await analyticsClient.listPricing({ includeSuperseded: true });
        pricingForExport = full.schedules;
      } catch {
        pricingForExport = livePricing;
      }
    }
    const bundle = buildPortableRegistryBundle({
      scope: exportScope,
      subscriptions: liveSubscriptions,
      pricing: pricingForExport,
    });
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `cliproxy-finops-registry-${exportScope}-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    setStatusBanner({
      theme: 'success',
      title: `Exported versioned portable ${exportScope} bundle (zero secrets or raw events included).`,
    });
  };

  const handleSelectPortableFile = async (file: File | null) => {
    if (!file) return;
    const text = await file.text();
    const preview = previewPortableRegistryImport(text, liveSubscriptions, livePricing);
    if (preview.valid && preview.bundle && hasAnalyticsLive) {
      try {
        const serverDryRun = await analyticsClient.importPortableRegistry(preview.bundle, true);
        if (!serverDryRun.valid) {
          setImportPreview({
            ...preview,
            valid: false,
            errors: serverDryRun.errors.map(
              (e) => `${e.kind}[${e.index}]${e.id ? ` (${e.id})` : ''}${e.field ? `.${e.field}` : ''}: ${e.error}`
            ),
          });
        } else {
          setImportPreview({
            ...preview,
            warnings: [...preview.warnings, ...serverDryRun.warnings],
          });
        }
      } catch (err) {
        setImportPreview({
          ...preview,
          valid: false,
          errors: [err instanceof Error ? err.message : 'Server dry-run validation failed'],
        });
      }
    } else {
      setImportPreview(preview);
    }
    if (importInputRef.current) importInputRef.current.value = '';
  };

  const handleApplyPortableImport = async () => {
    if (!importPreview || !importPreview.valid || !importPreview.bundle || !hasAnalyticsLive) return;
    setImportBusy(true);
    try {
      // Transactional atomic backend import — zero partial commits on failure!
      const res = await analyticsClient.importPortableRegistry(importPreview.bundle, false);
      if (!res.ok) {
        setStatusBanner({
          theme: 'danger',
          title: `Transactional import rolled back (${res.errors.length} error(s) — zero records modified)`,
          message: res.errors.map((e) => `${e.kind} ${e.id ?? e.index}: ${e.error}`).join(' · '),
        });
        return;
      }
      await refreshLive();
      setStatusBanner({
        theme: 'success',
        title: `Transactional import committed: +${res.subscriptions_added} / ~${res.subscriptions_updated} subscriptions, +${res.pricing_added} new / ${res.pricing_unchanged} unchanged pricing schedules.`,
      });
      setImportPreview(null);
    } catch (err) {
      setStatusBanner({
        theme: 'danger',
        title: `Transactional import failed (rolled back): ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setImportBusy(false);
    }
  };

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex direction="column" gap="spacing-half">
        <Text variant="header-2">Settings, Backup &amp; Portability</Text>
        <Text variant="body-1" color="secondary">
          Configure CLIProxyAPI &amp; Analytics Service endpoints, manage portable registries, or trigger driver-verified SQLite snapshots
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
          <div className="cpa-seg-desktop">
            <SegmentedRadioGroup
              size="m"
              value={dataMode}
              onUpdate={(v) => handleDataModeChange(v as DataMode)}
            >
              <SegmentedRadioGroup.Option value="live">Live Backend</SegmentedRadioGroup.Option>
              <SegmentedRadioGroup.Option value="synthetic">Synthetic Preview (92d)</SegmentedRadioGroup.Option>
            </SegmentedRadioGroup>
          </div>
          <div className="cpa-seg-mobile">
            <Select
              size="m"
              width="max"
              value={[dataMode]}
              onUpdate={(v) => handleDataModeChange((v[0] ?? 'live') as DataMode)}
              options={[
                { value: 'live', content: 'Live Backend (SQLite / Proxy)' },
                { value: 'synthetic', content: 'Synthetic Preview (92d Demo)' },
              ]}
            />
          </div>
          <div className="cpa-field-stack">
            <label htmlFor="cpa-settings-proxy-url">
              <Text variant="caption-2" color="secondary">CLIProxyAPI Base URL</Text>
            </label>
            <TextInput
              id="cpa-settings-proxy-url"
              value={proxyUrl}
              onUpdate={(v) => {
                setProxyUrl(v);
                invalidatePendingValidation();
              }}
            />
          </div>
          <div className="cpa-field-stack">
            <label htmlFor="cpa-settings-mgmt-key">
              <Text variant="caption-2" color="secondary">CLIProxyAPI Management Key</Text>
            </label>
            <TextInput
              id="cpa-settings-mgmt-key"
              type="password"
              value={mgmtKey}
              onUpdate={(v) => {
                setMgmtKey(v);
                invalidatePendingValidation();
              }}
            />
          </div>
          <div className="cpa-field-stack">
            <label htmlFor="cpa-settings-analytics-url">
              <Text variant="caption-2" color="secondary">Analytics Service Base URL</Text>
            </label>
            <TextInput
              id="cpa-settings-analytics-url"
              value={analyticsUrl}
              onUpdate={(v) => {
                setAnalyticsUrl(v);
                invalidatePendingValidation();
              }}
            />
          </div>
          <div className="cpa-field-stack">
            <label htmlFor="cpa-settings-analytics-token">
              <Text variant="caption-2" color="secondary">Analytics API Token (Optional)</Text>
            </label>
            <TextInput
              id="cpa-settings-analytics-token"
              type="password"
              value={analyticsTok}
              onUpdate={(v) => {
                setAnalyticsTok(v);
                invalidatePendingValidation();
              }}
            />
          </div>
          <Flex direction="column" gap="spacing-1">
            <Checkbox
              size="m"
              checked={rememberChoice}
              onUpdate={(checked) => {
                setRememberChoice(checked);
                setRememberServer(checked);
              }}
            >
              Remember this server (URLs only in localStorage)
            </Checkbox>
            <Checkbox
              size="m"
              checked={keepCredsChoice}
              onUpdate={(checked) => {
                setKeepCredsChoice(checked);
                setKeepSessionCredentials(checked);
              }}
            >
              Keep credentials in this tab across reloads (opt-in sessionStorage)
            </Checkbox>
          </Flex>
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

        <Flex direction="column" gap="spacing-3">
          {/* 17.3: Driver-Aware Server-Local Snapshot vs External Replication */}
          <div className="cpa-panel">
            <Flex alignItems="center" gap="spacing-1">
              <Icon data={Database} size={16} />
              <Text variant="subheader-2">Database Health &amp; Server-Local Snapshot</Text>
            </Flex>
            <div className="cpa-kv-grid">
              <div className="cpa-kv-item">
                <Text variant="caption-2" color="secondary">Active Database Driver</Text>
                <Text variant="body-1" className="cpa-mono">
                  {hasAnalyticsLive ? liveHealth?.db_driver : 'Not connected'}
                </Text>
              </div>
              <div className="cpa-kv-item">
                <Text variant="caption-2" color="secondary">Stored Events</Text>
                <Text variant="body-1" className="cpa-mono">
                  {hasAnalyticsLive ? liveHealth?.total_events ?? 0 : '—'}
                </Text>
              </div>
            </div>
            <Flex direction="column" gap="spacing-1">
              <Button
                view="outlined"
                size="m"
                disabled={!isSqliteActive}
                onClick={() => void handleBackup()}
              >
                <Icon data={HardDrive} size={14} />
                Create SQLite Snapshot
              </Button>
              <Text variant="caption-2" color="secondary">
                {isSqliteActive
                  ? 'Runs a server-local SQLite online snapshot (VACUUM INTO).'
                  : !hasAnalyticsLive
                  ? 'Connect Analytics Service to inspect database driver and backup capabilities.'
                  : `SQLite snapshot disabled because active driver is "${liveHealth?.db_driver}". Use pg_dump or external managed backups.`}
              </Text>
            </Flex>
            {lastBackupInfo && (
              <Alert
                theme="info"
                title={`Last snapshot: ${lastBackupInfo.file}`}
                message={`Driver: ${lastBackupInfo.driver}${lastBackupInfo.sizeBytes ? ` · ${lastBackupInfo.sizeBytes} B` : ''}${lastBackupInfo.createdAtMs ? ` · ${new Date(lastBackupInfo.createdAtMs).toLocaleTimeString()}` : ''}. ${lastBackupInfo.note ?? 'Server-local only; verify persistent volumes or R2/Litestream replication.'}`}
              />
            )}
            <Alert
              theme="normal"
              title="Zero-Fork Rollback to Official Management Center"
              message='To revert to the upstream panel at any time, reset remote-management.panel-github-repository to "https://github.com/router-for-me/Cli-Proxy-API-Management-Center" (or unset MANAGEMENT_STATIC_PATH) and restart CLIProxyAPI.'
            />
          </div>

          {/* 17.2: Portable Versioned Registry Export & Validated Dry-Run Import */}
          <div className="cpa-panel">
            <Text variant="subheader-2">Portable Subscriptions &amp; Pricing Registries (JSON v1)</Text>
            <Text variant="caption-2" color="secondary">
              Exports versioned subscription definitions and pricing schedules without secrets, OAuth tokens, or raw usage events. Imports validate schema, IDs, and currencies before writing.
            </Text>
            <Flex gap="spacing-2" alignItems="center" wrap="wrap">
              <Select
                size="s"
                value={[exportScope]}
                onUpdate={(v) => setExportScope((v[0] ?? 'both') as 'both' | 'subscriptions' | 'pricing')}
                options={[
                  { value: 'both', content: 'Subscriptions + Pricing' },
                  { value: 'subscriptions', content: 'Subscriptions only' },
                  { value: 'pricing', content: 'Pricing schedules only' },
                ]}
              />
              <Button view="outlined" size="s" disabled={!hasAnalyticsLive} onClick={() => void handleExportPortableJson()}>
                <Icon data={ArrowDownToLine} size={14} />
                Export JSON
              </Button>
              <input
                ref={importInputRef}
                type="file"
                accept=".json,application/json"
                data-testid="portable-import-input"
                style={{ display: 'none' }}
                onChange={(e) => void handleSelectPortableFile(e.target.files?.[0] ?? null)}
              />
              <Button view="outlined" size="s" disabled={!hasAnalyticsLive} onClick={() => importInputRef.current?.click()}>
                <Icon data={CloudArrowUpIn} size={14} />
                Validate &amp; Import JSON
              </Button>
            </Flex>

            {importPreview && (
              <Flex direction="column" gap="spacing-2">
                {!importPreview.valid ? (
                  <Alert
                    theme="danger"
                    title={`Import validation failed (${importPreview.errors.length} issue(s) — zero writes performed)`}
                    message={importPreview.errors.join(' · ')}
                  />
                ) : (
                  <Alert
                    theme="info"
                    title="Dry-Run Import Preview Validated"
                    message={`Subscriptions: +${importPreview.subscriptionsToAdd.length} new, ${importPreview.subscriptionsToUpdate.length} update · Pricing: +${importPreview.pricingToAdd.length} new, ${importPreview.pricingToUpdate.length} update.${importPreview.warnings.length > 0 ? ` ${importPreview.warnings.join(' ')}` : ''}`}
                  />
                )}
                <Flex gap="spacing-2">
                  {importPreview.valid && (
                    <Button view="action" size="s" loading={importBusy} onClick={() => void handleApplyPortableImport()} data-testid="apply-portable-import-btn">
                      Apply Validated Import
                    </Button>
                  )}
                  <Button view="flat" size="s" onClick={() => setImportPreview(null)}>
                    Cancel Preview
                  </Button>
                </Flex>
              </Flex>
            )}
          </div>
        </Flex>
      </div>
    </Flex>
  );
};
