import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Checkbox,
  Dialog,
  Flex,
  Icon,
  Label,
  Select,
  Text,
  TextInput,
} from '@gravity-ui/uikit';
import {
  ArrowDownToLine,
  ArrowsRotateLeft,
  CloudArrowUpIn,
  Copy,
  Eye,
  EyeSlash,
  Key,
  Link,
  Pencil,
  PlugConnection,
  Plus,
  ShieldCheck,
  TrashBin,
  TriangleExclamation,
  Xmark,
} from '@gravity-ui/icons';
import type { AccountLinkPreviewResponse, ClientIdentityDTO } from '@cliproxy-finops/analytics-contracts';
import { ConsoleTable, StateNotice } from '@cliproxy-finops/ui';
import { ProviderLogo } from '../components/ProviderLogo';
import { formatCompactNumber, formatMicrosUsd } from '@cliproxy-finops/pricing';
import { useConsole } from '../state/consoleStore';
import { extractCooldowns, maskSecretKey } from '../utils/routingBoard';
import { OAuthWizardDialog } from './OAuthWizardDialog';

interface CredentialRow {
  rowKey: string;
  name: string;
  authIndex: string;
  authId: string;
  accountId: string;
  label: string;
  providerId: string;
  authType: string;
  disabled: boolean;
  unavailable: boolean;
  runtimeOnly: boolean;
  healthStatus: 'active' | 'disabled' | 'cooldown' | 'unavailable' | 'recovery_needed';
  healthDetail: string;
  cooldownCount: number;
  priority: number | null;
  weight: number | null;
  prefix: string;
  proxyUrl: string;
  excludedModels: string[];
  raw: Record<string, unknown>;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function extractAccessApiKeys(rawConfig: unknown): string[] {
  if (!isRecord(rawConfig)) return [];
  const v8 = isRecord(rawConfig.access) ? rawConfig.access['api-keys'] : undefined;
  const arr = Array.isArray(v8) ? v8 : Array.isArray(rawConfig['api-keys']) ? rawConfig['api-keys'] : [];
  return arr.filter((k): k is string => typeof k === 'string' && k.trim().length > 0);
}

function normalizeCredentialRow(f: Record<string, unknown>, idx: number, nowMs: number): CredentialRow {
  const name = String(f.name ?? f.id ?? '').trim();
  const authIndex = String(f.auth_index ?? f.authIndex ?? '').trim();
  const authId = String(f.auth_id ?? f.authId ?? f.id ?? '').trim();
  const accountId = String(f.account_id ?? f.accountId ?? f.chatgpt_account_id ?? '').trim();
  const label = String(f.label ?? f.email ?? f.name ?? f.id ?? 'credential').trim();
  const providerId = String(f.provider ?? f.type ?? 'unknown').trim().toLowerCase();
  const authType = String(f.auth_type ?? f.type ?? 'oauth').trim();
  const disabled = f.disabled === true;
  const unavailable = f.unavailable === true;
  const runtimeOnly = f.runtime_only === true || f.runtimeOnly === true;
  const statusMsg = String(f.status_message ?? f.statusMessage ?? '').trim();
  const recoveryNeeded =
    f.needs_recovery === true ||
    f.recovery_required === true ||
    /re-?auth|expired|invalid_grant|sign.?in required/i.test(statusMsg);

  const cd = extractCooldowns(f, nowMs);
  const activeCooldowns = cd.entries.filter((c) => c.untilMs > nowMs);

  let healthStatus: CredentialRow['healthStatus'] = 'active';
  let healthDetail = statusMsg || 'Healthy';
  if (disabled) {
    healthStatus = 'disabled';
    healthDetail = statusMsg || 'Disabled by operator';
  } else if (recoveryNeeded) {
    healthStatus = 'recovery_needed';
    healthDetail = statusMsg || 'Sign-in recovery required';
  } else if (unavailable) {
    healthStatus = 'unavailable';
    healthDetail = statusMsg || 'Unavailable';
  } else if (activeCooldowns.length > 0) {
    healthStatus = 'cooldown';
    healthDetail =
      activeCooldowns[0].reason ||
      `${activeCooldowns.length} active cooldown(s)`;
  }

  return {
    rowKey: authIndex ? `${name}::${authIndex}` : `${name}::${idx}`,
    name,
    authIndex,
    authId,
    accountId,
    label,
    providerId,
    authType,
    disabled,
    unavailable,
    runtimeOnly,
    healthStatus,
    healthDetail,
    cooldownCount: activeCooldowns.length,
    priority: typeof f.priority === 'number' ? f.priority : null,
    weight: typeof f.weight === 'number' ? f.weight : null,
    prefix: String(f.prefix ?? '').trim(),
    proxyUrl: String(f.proxy_url ?? f['proxy-url'] ?? '').trim(),
    excludedModels: Array.isArray(f.excluded_models ?? f.excludedModels)
      ? ((f.excluded_models ?? f.excludedModels) as unknown[]).map((x) => String(x).trim()).filter(Boolean)
      : [],
    raw: f,
  };
}

/**
 * 05.1–05.4, 08.4–08.6, 11.1–11.3:
 * Redesigned Credentials, OAuth & Client Keys Screen.
 * - Prominent "+ Add credential" button beside the page title (above the fold with 0, 14, or 50 accounts!).
 * - Dedicated OAuth Wizard Dialog keeping URL, Open, Copy, Callback, and Errors in the same dialog.
 * - Full credential health (active/disabled/cooldown/unavailable/recovery), auth_index targeting,
 *   upload/download/delete with confirmation, targeted refresh/verify/cooldown reset, and policy drawer.
 */
export const CredentialsWorkbenchScreen: React.FC = () => {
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
    connectionVersion,
    refreshLive,
    setRoute,
  } = useConsole();

  const hasAnalytics = accessMode !== 'management_only';
  const hasManagement = accessMode !== 'analytics_only';

  const [oauthDialogOpen, setOauthDialogOpen] = useState(false);
  const [liveCreds, setLiveCreds] = useState<CredentialRow[]>([]);
  const [credsLoading, setCredsLoading] = useState(false);
  const [credsError, setCredsError] = useState<string | null>(null);
  const [providerFilter, setProviderFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());

  const [notice, setNotice] = useState<{ theme: 'success' | 'info' | 'warning' | 'danger'; text: string } | null>(null);
  const [uploadReport, setUploadReport] = useState<Array<{ name: string; ok: boolean; detail: string }> | null>(null);
  const uploadInputRef = useRef<HTMLInputElement | null>(null);

  // Confirm dialogs for sensitive download & deletion (05.2)
  const [downloadConfirmCred, setDownloadConfirmCred] = useState<CredentialRow | null>(null);
  const [deleteConfirmCreds, setDeleteConfirmCreds] = useState<CredentialRow[] | null>(null);
  const [mutationBusy, setMutationBusy] = useState(false);

  // Credential details & policy editor drawer (05.4)
  const [inspectedCred, setInspectedCred] = useState<CredentialRow | null>(null);
  const [credModels, setCredModels] = useState<string[] | null>(null);
  const [credModelsLoading, setCredModelsLoading] = useState(false);
  const [credModelsError, setCredModelsError] = useState<string | null>(null);
  const [editPrefix, setEditPrefix] = useState('');
  const [editProxyUrl, setEditProxyUrl] = useState('');
  const [editPriority, setEditPriority] = useState('');
  const [editWeight, setEditWeight] = useState('');
  const [editAccountId, setEditAccountId] = useState('');
  const [editExcludedText, setEditExcludedText] = useState('');
  const [savingPolicy, setSavingPolicy] = useState(false);

  // Account-to-Subscription linking dialog
  const [linkModalAcct, setLinkModalAcct] = useState<{ id: string; label: string; providerId: string } | null>(null);
  const [linkSubId, setLinkSubId] = useState('');
  const [linkEffectiveMode, setLinkEffectiveMode] = useState<'first_activity' | 'now' | 'subscription_activation' | 'custom'>('first_activity');
  const [linkCustomDate, setLinkCustomDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [linkBackfill, setLinkBackfill] = useState(true);
  const [linkPreview, setLinkPreview] = useState<AccountLinkPreviewResponse | null>(null);
  const [linkError, setLinkError] = useState<string | null>(null);

  // Analytics HMAC Attribution bind/edit dialog (11.2 + 11.3 — ZERO fabricated defaults!)
  const [bindDialogOpen, setBindDialogOpen] = useState(false);
  const [editingIdentity, setEditingIdentity] = useState<ClientIdentityDTO | null>(null);
  const [rawKey, setRawKey] = useState('');
  const [keyLabel, setKeyLabel] = useState('');
  const [harnessId, setHarnessId] = useState('');
  const [projectId, setProjectId] = useState('');
  const [agentId, setAgentId] = useState('');
  const [team, setTeam] = useState('');
  const [environment, setEnvironment] = useState('');
  const [costCentre, setCostCentre] = useState('');
  const [bindError, setBindError] = useState<string | null>(null);

  const loadProxyCreds = useCallback(async () => {
    if (dataMode !== 'live') {
      const synth: CredentialRow[] = syntheticCatalog.accounts.map((a, idx) => ({
        rowKey: `synth-${idx}`,
        name: `${a.providerId}-${idx + 1}.json`,
        authIndex: `idx-${idx + 1}`,
        authId: a.id,
        accountId: a.id,
        label: a.label,
        providerId: a.providerId,
        authType: String(a.authType),
        disabled: a.status === 'disabled',
        unavailable: false,
        runtimeOnly: false,
        healthStatus: a.status === 'disabled' ? 'disabled' : 'active',
        healthDetail: a.status === 'disabled' ? 'Disabled' : 'Healthy',
        cooldownCount: 0,
        priority: 0,
        weight: 1,
        prefix: '',
        proxyUrl: '',
        excludedModels: [],
        raw: {},
      }));
      setLiveCreds(synth);
      setCredsError(null);
      return;
    }
    if (!mgmtCaps) {
      setLiveCreds([]);
      setCredsError(null);
      return;
    }
    setCredsLoading(true);
    setCredsError(null);
    try {
      const res = await mgmtAdapter.listCredentials();
      const files = res.files ?? [];
      const now = Date.now();
      setLiveCreds(files.map((f, idx) => normalizeCredentialRow(f, idx, now)));
    } catch (err) {
      setLiveCreds([]);
      setCredsError(err instanceof Error ? err.message : 'Failed to fetch credentials from CLIProxyAPI');
    } finally {
      setCredsLoading(false);
    }
  }, [dataMode, mgmtAdapter, mgmtCaps, syntheticCatalog.accounts]);

  useEffect(() => {
    setSelectedKeys(new Set());
    setInspectedCred(null);
    void loadProxyCreds();
  }, [loadProxyCreds, connectionVersion]);

  const openCredentialDetails = useCallback(
    async (cred: CredentialRow) => {
      setInspectedCred(cred);
      setEditPrefix(cred.prefix);
      setEditProxyUrl(cred.proxyUrl);
      setEditPriority(cred.priority !== null ? String(cred.priority) : '');
      setEditWeight(cred.weight !== null ? String(cred.weight) : '');
      setEditAccountId(cred.accountId);
      setEditExcludedText(cred.excludedModels.join(', '));
      setCredModels(null);
      setCredModelsError(null);
      if (dataMode === 'live' && mgmtCaps && cred.name) {
        setCredModelsLoading(true);
        try {
          const res = await mgmtAdapter.getCredentialModels(cred.name);
          setCredModels((res.models ?? []).map((m) => String(m.id ?? '').trim()).filter(Boolean));
        } catch (err) {
          setCredModelsError(err instanceof Error ? err.message : 'Unable to fetch credential models');
        } finally {
          setCredModelsLoading(false);
        }
      }
    },
    [dataMode, mgmtAdapter, mgmtCaps]
  );

  // Detect duplicate filenames requiring auth_index disambiguation (05.1)
  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of liveCreds) {
      counts.set(c.name, (counts.get(c.name) ?? 0) + 1);
    }
    return new Set(Array.from(counts.entries()).filter(([, n]) => n > 1).map(([k]) => k));
  }, [liveCreds]);

  const isAmbiguousTarget = (cred: CredentialRow) => duplicateNames.has(cred.name) && !cred.authIndex;

  const filteredCreds = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return liveCreds.filter((c) => {
      if (providerFilter !== 'all' && c.providerId !== providerFilter) return false;
      if (statusFilter !== 'all' && c.healthStatus !== statusFilter) return false;
      if (q) {
        const hay = `${c.name} ${c.label} ${c.providerId} ${c.authIndex} ${c.accountId} ${c.healthDetail}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [liveCreds, providerFilter, statusFilter, searchQuery]);

  const providerOptions = useMemo(() => {
    const provs = Array.from(new Set(liveCreds.map((c) => c.providerId))).sort();
    return [{ value: 'all', content: 'All providers' }, ...provs.map((p) => ({ value: p, content: p }))];
  }, [liveCreds]);

  const handleToggleCred = async (cred: CredentialRow) => {
    if (isAmbiguousTarget(cred)) {
      setNotice({
        theme: 'danger',
        text: `Blocked toggle on "${cred.name}": duplicate filename without auth_index cannot be unambiguously targeted.`,
      });
      return;
    }
    try {
      await mgmtAdapter.patchCredentialStatus(cred.name, !cred.disabled, cred.authIndex || undefined);
      setNotice({
        theme: 'success',
        text: `Credential "${cred.name}" ${cred.disabled ? 'enabled' : 'disabled'} via Management API.`,
      });
      await loadProxyCreds();
    } catch (e) {
      setNotice({
        theme: 'danger',
        text: `Failed to update "${cred.name}": ${e instanceof Error ? e.message : String(e)}`,
      });
    }
  };

  const handleRefreshSingle = async (cred: CredentialRow) => {
    if (isAmbiguousTarget(cred)) {
      setNotice({ theme: 'danger', text: `Blocked refresh on "${cred.name}": missing auth_index for duplicate name.` });
      return;
    }
    setMutationBusy(true);
    try {
      await mgmtAdapter.refreshCredentials({ name: cred.name, authIndex: cred.authIndex || undefined });
      setNotice({ theme: 'success', text: `Token refresh requested for "${cred.name}".` });
      await loadProxyCreds();
    } catch (err) {
      setNotice({ theme: 'danger', text: `Refresh failed for "${cred.name}": ${err instanceof Error ? err.message : String(err)}` });
    } finally {
      setMutationBusy(false);
    }
  };

  const handleRefreshAll = async () => {
    setMutationBusy(true);
    try {
      await mgmtAdapter.refreshCredentials({ all: true });
      setNotice({ theme: 'success', text: 'Requested token refresh for all eligible credentials (all=true).' });
      await loadProxyCreds();
    } catch (err) {
      setNotice({ theme: 'danger', text: `Refresh all failed: ${err instanceof Error ? err.message : String(err)}` });
    } finally {
      setMutationBusy(false);
    }
  };

  const handleVerifySingle = async (cred: CredentialRow) => {
    setMutationBusy(true);
    try {
      await mgmtAdapter.verifyCredential(cred.name, cred.authIndex || undefined);
      setNotice({ theme: 'success', text: `Verification passed for "${cred.name}" (without mutating token).` });
      await loadProxyCreds();
    } catch (err) {
      setNotice({ theme: 'danger', text: `Verify failed for "${cred.name}": ${err instanceof Error ? err.message : String(err)}` });
    } finally {
      setMutationBusy(false);
    }
  };

  const handleResetCooldown = async (cred: CredentialRow) => {
    setMutationBusy(true);
    try {
      await mgmtAdapter.resetCooldown({
        name: cred.name,
        ...(cred.authIndex ? { auth_index: cred.authIndex } : {}),
      });
      setNotice({ theme: 'success', text: `Cooldown reset requested for "${cred.name}".` });
      await loadProxyCreds();
    } catch (err) {
      setNotice({ theme: 'danger', text: `Cooldown reset failed: ${err instanceof Error ? err.message : String(err)}` });
    } finally {
      setMutationBusy(false);
    }
  };

  const handleRecovery = async (cred: CredentialRow) => {
    setMutationBusy(true);
    try {
      await mgmtAdapter.triggerCredentialRecovery(cred.name, cred.authIndex || undefined);
      setNotice({ theme: 'info', text: `Sign-in recovery initiated for "${cred.name}".` });
      await loadProxyCreds();
    } catch (err) {
      setNotice({ theme: 'danger', text: `Recovery failed: ${err instanceof Error ? err.message : String(err)}` });
    } finally {
      setMutationBusy(false);
    }
  };

  const handleUploadFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setMutationBusy(true);
    const results: Array<{ name: string; ok: boolean; detail: string }> = [];
    for (const file of Array.from(files)) {
      try {
        const text = await file.text();
        try {
          JSON.parse(text);
        } catch {
          results.push({ name: file.name, ok: false, detail: 'Malformed JSON file (rejected before upload)' });
          continue;
        }
        await mgmtAdapter.uploadCredential(file.name, file);
        results.push({ name: file.name, ok: true, detail: 'Uploaded' });
      } catch (err) {
        results.push({ name: file.name, ok: false, detail: err instanceof Error ? err.message : 'Upload failed' });
      }
    }
    setUploadReport(results);
    setMutationBusy(false);
    if (uploadInputRef.current) uploadInputRef.current.value = '';
    await loadProxyCreds();
  };

  const handleConfirmDownload = async () => {
    if (!downloadConfirmCred) return;
    setMutationBusy(true);
    try {
      const text = await mgmtAdapter.downloadCredentialText(downloadConfirmCred.name);
      const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = downloadConfirmCred.name;
      a.click();
      URL.revokeObjectURL(url);
      setNotice({ theme: 'info', text: `Downloaded sensitive credential file "${downloadConfirmCred.name}".` });
    } catch (err) {
      setNotice({ theme: 'danger', text: `Download failed: ${err instanceof Error ? err.message : String(err)}` });
    } finally {
      setMutationBusy(false);
      setDownloadConfirmCred(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteConfirmCreds || deleteConfirmCreds.length === 0) return;
    setMutationBusy(true);
    const failed: string[] = [];
    let okCount = 0;
    for (const cred of deleteConfirmCreds) {
      if (isAmbiguousTarget(cred)) {
        failed.push(`${cred.name} (ambiguous target without auth_index)`);
        continue;
      }
      try {
        await mgmtAdapter.deleteCredential(cred.name, cred.authIndex || undefined);
        okCount++;
      } catch (err) {
        failed.push(`${cred.name}: ${err instanceof Error ? err.message : 'delete failed'}`);
      }
    }
    setDeleteConfirmCreds(null);
    setSelectedKeys(new Set());
    setMutationBusy(false);
    setNotice({
      theme: failed.length > 0 ? 'warning' : 'success',
      text: `Deleted ${okCount} credential(s)${failed.length > 0 ? `; ${failed.length} failed (${failed.join('; ')})` : ''}.`,
    });
    await loadProxyCreds();
  };

  const handleSavePolicy = async () => {
    if (!inspectedCred) return;
    setSavingPolicy(true);
    try {
      const fields: Record<string, unknown> = {};
      if (editPrefix.trim() !== inspectedCred.prefix) fields.prefix = editPrefix.trim();
      if (editProxyUrl.trim() !== inspectedCred.proxyUrl) fields['proxy-url'] = editProxyUrl.trim();
      if (editAccountId.trim() !== inspectedCred.accountId) fields.account_id = editAccountId.trim();
      const nextPrio = editPriority.trim() === '' ? null : Number.parseInt(editPriority.trim(), 10);
      if (nextPrio !== inspectedCred.priority && (nextPrio === null || Number.isInteger(nextPrio))) {
        fields.priority = nextPrio;
      }
      const nextWeight = editWeight.trim() === '' ? null : Number.parseInt(editWeight.trim(), 10);
      if (nextWeight !== inspectedCred.weight && (nextWeight === null || (Number.isInteger(nextWeight) && nextWeight >= 0))) {
        fields.weight = nextWeight;
      }
      const nextExcl = editExcludedText
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (JSON.stringify(nextExcl) !== JSON.stringify(inspectedCred.excludedModels)) {
        fields.excluded_models = nextExcl;
      }
      if (Object.keys(fields).length > 0) {
        await mgmtAdapter.patchCredentialFields(
          inspectedCred.name,
          fields,
          inspectedCred.authIndex || undefined
        );
        setNotice({ theme: 'success', text: `Updated policy fields on "${inspectedCred.name}".` });
        await loadProxyCreds();
      }
      setInspectedCred(null);
    } catch (err) {
      setNotice({ theme: 'danger', text: `Policy update failed: ${err instanceof Error ? err.message : String(err)}` });
    } finally {
      setSavingPolicy(false);
    }
  };

  // Unambiguous Analytics upstream account matching for a credential row (05.4)
  const findObservedAccountForCred = useCallback(
    (cred: CredentialRow) => {
      const prov = cred.providerId.toLowerCase();
      const sameProv = liveUpstreamAccounts.filter((a) => a.provider_id.toLowerCase() === prov);
      const checks: Array<(a: (typeof sameProv)[number]) => boolean> = [];
      if (cred.authId) checks.push((a) => a.auth_id === cred.authId);
      if (cred.authIndex) checks.push((a) => a.auth_index === cred.authIndex);
      if (cred.name) checks.push((a) => a.account_label === cred.name);
      for (const pred of checks) {
        const matches = sameProv.filter(pred);
        if (matches.length === 1) return { status: 'matched' as const, account: matches[0] };
        if (matches.length > 1) return { status: 'ambiguous' as const, account: null };
      }
      return { status: 'unobserved' as const, account: null };
    },
    [liveUpstreamAccounts]
  );

  // Account-to-Subscription link preview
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
      if (dm) customMs = Date.UTC(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]));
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
      setNotice({
        theme: 'success',
        text:
          `Linked account "${linkModalAcct.label}" to subscription "${linkSubId}"` +
          (res.backfilled_events > 0 ? ` (backfilled ${res.backfilled_events} previously unlinked events).` : '.'),
      });
      setLinkModalAcct(null);
    } catch (err) {
      setLinkError(err instanceof Error ? err.message : 'Failed to link account to subscription');
    }
  };

  // Open Bind / Edit Analytics Attribution dialog with ZERO fabricated defaults (11.2 + 11.3)
  const openBindDialog = (existing?: ClientIdentityDTO) => {
    setBindError(null);
    if (existing) {
      setEditingIdentity(existing);
      setRawKey('');
      setKeyLabel(existing.key_label);
      setHarnessId(existing.harness_id);
      setProjectId(existing.project_id);
      setAgentId(existing.agent_id);
      setTeam(existing.team);
      setEnvironment(existing.environment);
      setCostCentre(existing.cost_centre);
    } else {
      setEditingIdentity(null);
      setRawKey('');
      setKeyLabel('');
      setHarnessId('');
      setProjectId('');
      setAgentId('');
      setTeam('');
      setEnvironment('');
      setCostCentre('');
    }
    setBindDialogOpen(true);
  };

  const handleSaveClientIdentity = async () => {
    setBindError(null);
    if (!keyLabel.trim()) {
      setBindError('Operator label is required.');
      return;
    }
    if (!editingIdentity && !rawKey.trim()) {
      setBindError('Client API key is required for a new binding.');
      return;
    }
    try {
      if (dataMode === 'live') {
        const hash = editingIdentity
          ? editingIdentity.client_key_hash
          : (await analyticsClient.hashClientKey(rawKey.trim())).client_key_hash;
        const existingByHash = liveIdentities.find((i) => i.client_key_hash === hash);
        const targetId = editingIdentity?.id ?? existingByHash?.id ?? `ci-${Date.now().toString(36)}`;
        await analyticsClient.upsertClientIdentity({
          id: targetId,
          identity_group_id:
            editingIdentity?.identity_group_id ??
            existingByHash?.identity_group_id ??
            `grp-${harnessId.trim() || 'unassigned'}-${projectId.trim() || 'unassigned'}`,
          client_key_hash: hash,
          key_label: keyLabel.trim(),
          harness_id: harnessId.trim(),
          project_id: projectId.trim(),
          agent_id: agentId.trim(),
          team: team.trim(),
          environment: environment.trim(),
          cost_centre: costCentre.trim(),
          status: 'active',
        });
        await refreshLive();
        setNotice({
          theme: 'success',
          text: editingIdentity || existingByHash
            ? `Updated analytics attribution for "${keyLabel.trim()}" without creating a duplicate identity.`
            : 'Client key hashed server-side via HMAC-SHA256 and bound. Plaintext discarded.',
        });
      }
      setBindDialogOpen(false);
    } catch (err) {
      setBindError(err instanceof Error ? err.message : 'Failed to save client key attribution');
    }
  };

  const handleDeleteIdentity = async (id: string, labelText: string) => {
    try {
      await analyticsClient.deleteClientIdentity(id);
      await refreshLive();
      setNotice({
        theme: 'info',
        text: `Removed analytics attribution "${labelText}". Note: this does NOT revoke the proxy client API key — manage access keys in Client API Keys.`,
      });
    } catch (err) {
      setNotice({ theme: 'danger', text: err instanceof Error ? err.message : 'Failed to remove attribution' });
    }
  };

  const identities: ClientIdentityDTO[] =
    dataMode === 'live'
      ? liveIdentities
      : syntheticCatalog.identities.map((i) => ({
          id: i.id,
          identity_group_id: i.identityGroupId,
          client_key_hash: i.clientKeyHash,
          key_label: i.keyLabel,
          harness_id: i.harnessId,
          project_id: i.projectId,
          agent_id: i.agentId,
          team: i.team,
          environment: i.environment,
          cost_centre: i.costCentre,
          status: i.status,
        }));

  const selectedRows = useMemo(
    () => liveCreds.filter((c) => selectedKeys.has(c.rowKey)),
    [liveCreds, selectedKeys]
  );

  return (
    <Flex direction="column" gap="spacing-3">
      {/* 08.4: Prominent "+ Add credential" directly beside page title — ALWAYS visible above the fold! */}
      <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
        <Flex direction="column" gap="spacing-half">
          <Text variant="header-2">Credentials, OAuth &amp; Account Links</Text>
          <Text variant="body-1" color="secondary">
            Manage upstream OAuth/API credentials, OAuth model rules, and subscription attribution
          </Text>
        </Flex>
        <Flex alignItems="center" gap="spacing-2" wrap="wrap">
          {hasManagement ? (
            <Button
              view="action"
              size="m"
              disabled={dataMode === 'live' && !mgmtCaps}
              onClick={() => setOauthDialogOpen(true)}
              data-testid="add-credential-btn"
            >
              <Icon data={Plus} size={14} />
              Add credential
            </Button>
          ) : (
            <Label size="s" theme="info">
              Connect Proxy Management to add upstream credentials
            </Label>
          )}
          {hasManagement && (
            <>
              <Button view="outlined" size="m" onClick={() => setRoute('oauth-excluded')}>
                OAuth Exclusions
              </Button>
              <Button view="outlined" size="m" onClick={() => setRoute('oauth-model-alias')}>
                Model Aliases
              </Button>
              <Button view="outlined" size="m" onClick={() => setRoute('api-keys')}>
                <Icon data={Key} size={14} />
                Proxy Client Keys
              </Button>
            </>
          )}
        </Flex>
      </Flex>

      {notice && <Alert theme={notice.theme} title={notice.text} />}

      {uploadReport && (
        <Alert
          theme={uploadReport.some((r) => !r.ok) ? 'warning' : 'success'}
          title={`Upload complete (${uploadReport.filter((r) => r.ok).length}/${uploadReport.length} succeeded)`}
          message={uploadReport.map((r) => `${r.name}: ${r.ok ? 'OK' : r.detail}`).join(' · ')}
          actions={<Alert.Action onClick={() => setUploadReport(null)}>Dismiss</Alert.Action>}
        />
      )}

      {/* 08.4 + 05.1–05.4: Upstream Credential Files FIRST so onboarding & operations are always immediately accessible */}
      {hasManagement && (
        <div className="cpa-panel" data-testid="upstream-credentials-panel">
          <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
            <Flex direction="column" gap="spacing-half">
              <Text variant="subheader-2">Upstream OAuth &amp; API Credential Files ({liveCreds.length})</Text>
              <Text variant="caption-2" color="secondary">
                Live CLIProxyAPI credentials · Token refresh/verify actions may contact upstream providers
              </Text>
            </Flex>
            {dataMode === 'live' && mgmtCaps && (
              <Flex alignItems="center" gap="spacing-2" wrap="wrap">
                <input
                  ref={uploadInputRef}
                  type="file"
                  multiple
                  accept=".json,application/json"
                  style={{ display: 'none' }}
                  onChange={(e) => void handleUploadFiles(e.target.files)}
                />
                <Button view="outlined" size="s" loading={mutationBusy} onClick={() => uploadInputRef.current?.click()}>
                  <Icon data={CloudArrowUpIn} size={14} />
                  Upload JSON
                </Button>
                <Button view="outlined" size="s" loading={mutationBusy} onClick={() => void handleRefreshAll()}>
                  <Icon data={ArrowsRotateLeft} size={14} />
                  Refresh All
                </Button>
                <Button view="outlined" size="s" loading={credsLoading} onClick={() => void loadProxyCreds()}>
                  Reload
                </Button>
              </Flex>
            )}
          </Flex>

          {/* 05.1: Provider/status search & selection toolbar */}
          <Flex alignItems="center" gap="spacing-2" wrap="wrap">
            <div style={{ minWidth: 200, flex: '1 1 200px' }}>
              <TextInput
                size="s"
                placeholder="Search credential name, email, auth_index…"
                value={searchQuery}
                onUpdate={setSearchQuery}
                hasClear
              />
            </div>
            <Select
              size="s"
              value={[providerFilter]}
              onUpdate={(v) => setProviderFilter(v[0] ?? 'all')}
              options={providerOptions}
            />
            <Select
              size="s"
              value={[statusFilter]}
              onUpdate={(v) => setStatusFilter(v[0] ?? 'all')}
              options={[
                { value: 'all', content: 'All health states' },
                { value: 'active', content: 'Active' },
                { value: 'cooldown', content: 'Cooldown' },
                { value: 'recovery_needed', content: 'Sign-in required' },
                { value: 'unavailable', content: 'Unavailable' },
                { value: 'disabled', content: 'Disabled' },
              ]}
            />
            {selectedRows.length > 0 && (
              <Button
                view="outlined-danger"
                size="s"
                onClick={() => setDeleteConfirmCreds(selectedRows)}
              >
                <Icon data={TrashBin} size={12} />
                Delete Selected ({selectedRows.length})
              </Button>
            )}
          </Flex>

          {dataMode === 'live' && !mgmtCaps ? (
            <StateNotice
              kind="permission_denied"
              title="Proxy Management Disconnected"
              description="Connect a CLIProxyAPI management key in Settings to inspect and manage upstream credential files."
              actionLabel="Open Settings"
              onAction={() => setRoute('settings')}
            />
          ) : credsError ? (
            <Alert
              theme="danger"
              title="Failed to load credentials from CLIProxyAPI"
              message={credsError}
              actions={<Alert.Action onClick={() => void loadProxyCreds()}>Retry</Alert.Action>}
            />
          ) : (
            <ConsoleTable
              data={filteredCreds}
              loading={credsLoading && liveCreds.length === 0}
              emptyMessage={
                liveCreds.length === 0
                  ? 'No upstream credential files found. Click "Add credential" above to connect a provider.'
                  : 'No credentials match the current filter.'
              }
              columns={[
                {
                  id: 'sel',
                  name: '',
                  cell: (r) => (
                    <Checkbox
                      checked={selectedKeys.has(r.rowKey)}
                      onUpdate={(checked) => {
                        setSelectedKeys((prev) => {
                          const next = new Set(prev);
                          if (checked) next.add(r.rowKey);
                          else next.delete(r.rowKey);
                          return next;
                        });
                      }}
                    />
                  ),
                },
                {
                  id: 'label',
                  name: 'Credential',
                  cell: (r) => (
                    <Flex alignItems="center" gap="spacing-2" style={{ minWidth: 0 }}>
                      <ProviderLogo provider={r.providerId} size={20} />
                      <Flex direction="column" style={{ minWidth: 0 }}>
                        <Flex alignItems="center" gap="spacing-1" wrap="wrap">
                          <Text variant="body-1">{r.label}</Text>
                          <Label size="xs" theme="info">{r.providerId}</Label>
                          {r.runtimeOnly && <Label size="xs" theme="normal">Runtime-only</Label>}
                        </Flex>
                        <Text variant="caption-2" color="secondary" className="cpa-mono" ellipsis>
                          {r.name}
                          {r.authIndex ? ` · idx:${r.authIndex}` : ''}
                        </Text>
                      </Flex>
                    </Flex>
                  ),
                },
                {
                  id: 'health',
                  name: 'Health',
                  cell: (r) => (
                    <Flex direction="column" gap="spacing-half">
                      <Label
                        size="xs"
                        theme={
                          r.healthStatus === 'active'
                            ? 'success'
                            : r.healthStatus === 'cooldown'
                            ? 'warning'
                            : r.healthStatus === 'disabled'
                            ? 'normal'
                            : 'danger'
                        }
                      >
                        {r.healthStatus.replace(/_/g, ' ')}
                      </Label>
                      {r.healthDetail && r.healthDetail !== 'Healthy' && (
                        <Text variant="caption-2" color="secondary">{r.healthDetail}</Text>
                      )}
                    </Flex>
                  ),
                },
                {
                  id: 'actions',
                  name: 'Operations',
                  cell: (r) => (
                    <Flex alignItems="center" gap="spacing-1" wrap="wrap">
                      <Button view="outlined" size="xs" onClick={() => void openCredentialDetails(r)}>
                        <Icon data={Eye} size={12} />
                        Details
                      </Button>
                      {dataMode === 'live' && mgmtCaps && (
                        <>
                          <Button view="outlined" size="xs" onClick={() => void handleToggleCred(r)}>
                            {r.disabled ? 'Enable' : 'Disable'}
                          </Button>
                          <Button view="outlined" size="xs" onClick={() => void handleRefreshSingle(r)}>
                            Refresh
                          </Button>
                          <Button
                            view="outlined"
                            size="xs"
                            disabled={mgmtCaps.apiVersion !== 'v8'}
                            title={
                              mgmtCaps.apiVersion !== 'v8'
                                ? 'Verify requires CLIProxyAPI v8 (never triggers refresh on v0)'
                                : 'Verify credential without refreshing token'
                            }
                            onClick={() => void handleVerifySingle(r)}
                          >
                            Verify
                          </Button>
                          {r.healthStatus === 'cooldown' && (
                            <Button view="outlined" size="xs" onClick={() => void handleResetCooldown(r)}>
                              Reset Cooldown
                            </Button>
                          )}
                          {r.healthStatus === 'recovery_needed' && mgmtCaps.apiVersion === 'v8' && (
                            <Button view="outlined-warning" size="xs" onClick={() => void handleRecovery(r)}>
                              Recover
                            </Button>
                          )}
                          <Button view="flat" size="xs" onClick={() => setDownloadConfirmCred(r)} aria-label={`Download ${r.name}`}>
                            <Icon data={ArrowDownToLine} size={12} />
                          </Button>
                          {!r.runtimeOnly && (
                            <Button
                              view="flat-danger"
                              size="xs"
                              onClick={() => setDeleteConfirmCreds([r])}
                              aria-label={`Delete ${r.name}`}
                            >
                              <Icon data={TrashBin} size={12} />
                            </Button>
                          )}
                        </>
                      )}
                    </Flex>
                  ),
                },
              ]}
            />
          )}
        </div>
      )}

      {/* Analytics Multi-Seat Subscription Attribution */}
      {dataMode === 'live' && hasAnalytics && (
        <div className="cpa-panel">
          <Flex direction="column" gap="spacing-half">
            <Text variant="subheader-2">Upstream Accounts → Subscription Assignment (Analytics Attribution)</Text>
            <Text variant="caption-2" color="secondary">
              Assign observed upstream accounts (AuthID / AuthIndex) to paid subscriptions. Separate from adding provider credentials above.
            </Text>
          </Flex>
          <ConsoleTable
            data={liveUpstreamAccounts}
            emptyMessage="No upstream accounts observed yet. Ingest telemetry events with AuthID/AuthIndex to register accounts automatically."
            columns={[
              {
                id: 'label',
                name: 'Account Label',
                cell: (r) => (
                  <Flex alignItems="center" gap="spacing-2" style={{ minWidth: 0 }}>
                    <ProviderLogo provider={r.provider_id} size={18} />
                    <Text variant="body-1" ellipsis>{r.account_label}</Text>
                  </Flex>
                ),
              },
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

      {/* Analytics Client Key HMAC Attribution Registry (11.2 + 11.3) */}
      {hasAnalytics && (
        <div className="cpa-panel">
          <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
            <Flex direction="column" gap="spacing-half">
              <Text variant="subheader-2">Client Key HMAC Attribution Registry (Analytics Metadata Only)</Text>
              <Text variant="caption-2" color="secondary">
                Maps client API key HMAC digests to Harness, Project, Team, Environment, Agent &amp; Cost Centre. Does not create or revoke proxy access keys.
              </Text>
            </Flex>
            <Button view="outlined" size="s" onClick={() => openBindDialog()}>
              <Icon data={Plus} size={14} />
              Bind Analytics Attribution
            </Button>
          </Flex>
          <ConsoleTable
            data={identities}
            emptyMessage="No client key attribution rules configured."
            columns={[
              { id: 'label', name: 'Key Label', accessorKey: 'key_label' },
              { id: 'hash', name: 'HMAC Digest', cell: (r) => <span className="cpa-mono">{r.client_key_hash.slice(0, 12)}…</span> },
              { id: 'harness', name: 'Harness', cell: (r) => r.harness_id || <Text color="secondary">Unassigned</Text> },
              { id: 'proj', name: 'Project', cell: (r) => r.project_id || <Text color="secondary">Unassigned</Text> },
              {
                id: 'org',
                name: 'Team / Env / Cost Centre',
                cell: (r) => (
                  <Text variant="caption-2" color="secondary">
                    {[r.team || '—', r.environment || '—', r.cost_centre || '—'].join(' · ')}
                  </Text>
                ),
              },
              {
                id: 'actions',
                name: 'Actions',
                cell: (r) => (
                  <Flex gap="spacing-1">
                    <Button view="outlined" size="xs" onClick={() => openBindDialog(r)}>
                      <Icon data={Pencil} size={12} />
                      Edit
                    </Button>
                    {dataMode === 'live' && (
                      <Button view="flat-danger" size="xs" onClick={() => void handleDeleteIdentity(r.id, r.key_label)}>
                        <Icon data={TrashBin} size={12} />
                        Unbind
                      </Button>
                    )}
                  </Flex>
                ),
              },
            ]}
          />
        </div>
      )}

      {/* OAuth / Vertex / SIWC Onboarding Dialog (08.1–08.6) */}
      <OAuthWizardDialog
        open={oauthDialogOpen}
        onOpenChange={setOauthDialogOpen}
        availableCredentials={liveCreds.map((c) => ({
          name: c.name,
          authIndex: c.authIndex || undefined,
          providerId: c.providerId,
        }))}
        onComplete={() => {
          void loadProxyCreds();
          void refreshLive();
        }}
      />

      {/* Sensitive Credential Download Confirmation (05.2) */}
      <Dialog open={Boolean(downloadConfirmCred)} onOpenChange={(o) => !o && setDownloadConfirmCred(null)}>
        <Dialog.Header caption="Confirm Sensitive Credential Export" />
        <Dialog.Body>
          <Flex direction="column" gap="spacing-2" style={{ maxWidth: 460 }}>
            <Alert
              theme="warning"
              title="This file contains live provider authentication secrets"
              message={`Downloading "${downloadConfirmCred?.name ?? ''}" writes raw OAuth tokens or API credentials to your local machine. Never commit or share this file.`}
              icon={<Icon data={TriangleExclamation} size={16} />}
            />
          </Flex>
        </Dialog.Body>
        <Dialog.Footer
          onClickButtonCancel={() => setDownloadConfirmCred(null)}
          onClickButtonApply={() => void handleConfirmDownload()}
          propsButtonApply={{ loading: mutationBusy }}
          textButtonCancel="Cancel"
          textButtonApply="Download Credential File"
        />
      </Dialog>

      {/* Credential Deletion Confirmation (05.2) */}
      <Dialog open={Boolean(deleteConfirmCreds)} onOpenChange={(o) => !o && setDeleteConfirmCreds(null)}>
        <Dialog.Header caption="Confirm Credential Deletion" />
        <Dialog.Body>
          <Flex direction="column" gap="spacing-2" style={{ maxWidth: 460 }}>
            <Text variant="body-1">
              Permanently remove {deleteConfirmCreds?.length ?? 0} credential file(s) from CLIProxyAPI?
            </Text>
            {(deleteConfirmCreds ?? []).map((c) => (
              <Text key={c.rowKey} variant="caption-2" className="cpa-mono">
                • {c.name} ({c.providerId})
              </Text>
            ))}
          </Flex>
        </Dialog.Body>
        <Dialog.Footer
          onClickButtonCancel={() => setDeleteConfirmCreds(null)}
          onClickButtonApply={() => void handleConfirmDelete()}
          propsButtonApply={{ loading: mutationBusy, view: 'outlined-danger' }}
          textButtonCancel="Cancel"
          textButtonApply="Delete Permanently"
        />
      </Dialog>

      {/* Credential Details, Models & Policy Drawer (05.4) */}
      {inspectedCred && (
        <div
          className="cpa-drawer-overlay"
          role="dialog"
          aria-modal="true"
          aria-label={`Credential details: ${inspectedCred.name}`}
          onClick={(e) => {
            if (e.target === e.currentTarget) setInspectedCred(null);
          }}
        >
          <div className="cpa-drawer">
            <div className="cpa-drawer-header">
              <Flex direction="column" gap="spacing-half">
                <Text variant="subheader-2">{inspectedCred.label}</Text>
                <Text variant="caption-2" color="secondary" className="cpa-mono">
                  {inspectedCred.name} · {inspectedCred.providerId}
                  {inspectedCred.authIndex ? ` · idx:${inspectedCred.authIndex}` : ''}
                </Text>
              </Flex>
              <Button view="flat" size="s" aria-label="Close details" onClick={() => setInspectedCred(null)}>
                <Icon data={Xmark} size={16} />
              </Button>
            </div>
            <div className="cpa-drawer-body">
              {/* Direct Subscription Link Action from Credential Drawer (05.4) */}
              {hasAnalytics && dataMode === 'live' && (() => {
                const match = findObservedAccountForCred(inspectedCred);
                if (match.status === 'matched' && match.account) {
                  const acct = match.account;
                  return (
                    <Alert
                      theme="info"
                      title={
                        acct.active_subscription_id
                          ? `Linked to subscription: ${acct.active_subscription_id}`
                          : 'Observed in Analytics (unassigned)'
                      }
                      message={`Exact match on account "${acct.account_label}".`}
                      actions={
                        <Alert.Action
                          onClick={() => {
                            const firstMatch = liveSubscriptions.find(
                              (s) => s.provider_id.toLowerCase() === acct.provider_id.toLowerCase()
                            );
                            setLinkModalAcct({ id: acct.id, label: acct.account_label, providerId: acct.provider_id });
                            setLinkSubId(acct.active_subscription_id || firstMatch?.id || '');
                            setLinkEffectiveMode(acct.active_subscription_id ? 'now' : 'first_activity');
                            setLinkBackfill(!acct.active_subscription_id);
                          }}
                        >
                          {acct.active_subscription_id ? 'Reassign Subscription' : 'Link Subscription'}
                        </Alert.Action>
                      }
                    />
                  );
                }
                return (
                  <Alert
                    theme="normal"
                    title={
                      match.status === 'ambiguous'
                        ? 'Ambiguous Analytics Account Match'
                        : 'Not yet observed in Analytics'
                    }
                    message={
                      match.status === 'ambiguous'
                        ? 'Multiple observed accounts matched this credential metadata; link from the Upstream Accounts table by exact AuthID.'
                        : 'This idle credential has not generated observed traffic or persisted quota snapshots yet.'
                    }
                  />
                );
              })()}

              {/* Available Models for this Credential */}
              <Flex direction="column" gap="spacing-1">
                <Text variant="subheader-1">Credential Model Catalog</Text>
                {credModelsLoading ? (
                  <Text variant="caption-2" color="secondary">Loading /credentials/models…</Text>
                ) : credModelsError ? (
                  <Alert theme="warning" title="Model lookup unavailable" message={credModelsError} />
                ) : credModels && credModels.length > 0 ? (
                  <Flex gap="spacing-1" wrap="wrap">
                    {credModels.map((m) => (
                      <Label key={m} size="xs" theme="info" className="cpa-mono">{m}</Label>
                    ))}
                  </Flex>
                ) : (
                  <Text variant="caption-2" color="secondary">No models returned for this credential.</Text>
                )}
              </Flex>

              {/* Policy Editor (retains untouched fields on PATCH /credentials/fields) */}
              <Flex direction="column" gap="spacing-2">
                <Text variant="subheader-1">Per-Credential Policy &amp; Routing Fields</Text>
                <TextInput label="Account ID" value={editAccountId} onUpdate={setEditAccountId} disabled={inspectedCred.runtimeOnly} />
                <Flex gap="spacing-2">
                  <TextInput label="Priority" type="number" value={editPriority} onUpdate={setEditPriority} disabled={inspectedCred.runtimeOnly} />
                  <TextInput label="Weight" type="number" value={editWeight} onUpdate={setEditWeight} disabled={inspectedCred.runtimeOnly} />
                </Flex>
                <TextInput label="Model Prefix" value={editPrefix} onUpdate={setEditPrefix} disabled={inspectedCred.runtimeOnly} />
                <TextInput label="Proxy URL" value={editProxyUrl} onUpdate={setEditProxyUrl} disabled={inspectedCred.runtimeOnly} />
                <TextInput
                  label="Excluded Models (comma-separated)"
                  value={editExcludedText}
                  onUpdate={setEditExcludedText}
                  disabled={inspectedCred.runtimeOnly}
                />
                {inspectedCred.runtimeOnly && (
                  <Text variant="caption-2" color="secondary">
                    Runtime-only credentials cannot be modified on disk via PATCH /credentials/fields.
                  </Text>
                )}
                {dataMode === 'live' && mgmtCaps && !inspectedCred.runtimeOnly && (
                  <Flex gap="spacing-2">
                    <Button view="action" size="m" loading={savingPolicy} onClick={() => void handleSavePolicy()}>
                      Save Policy Fields
                    </Button>
                    <Button view="outlined" size="m" onClick={() => setInspectedCred(null)}>
                      Cancel
                    </Button>
                  </Flex>
                )}
              </Flex>
            </div>
          </div>
        </div>
      )}

      {/* Account-to-Subscription Link Dialog */}
      <Dialog open={Boolean(linkModalAcct)} maxWidth="s" onOpenChange={(open) => !open && setLinkModalAcct(null)}>
        <Dialog.Header caption={`Assign Account to Subscription — ${linkModalAcct?.label ?? ''}`} />
        <Dialog.Body>
          <Flex direction="column" gap="spacing-3" className="cpa-dialog-body-stack">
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

      {/* Bind / Edit Client Key HMAC Attribution Dialog (11.2 + 11.3: NO fabricated defaults!) */}
      <Dialog open={bindDialogOpen} maxWidth="s" onOpenChange={(open) => !open && setBindDialogOpen(false)}>
        <Dialog.Header caption={editingIdentity ? `Edit Attribution — ${editingIdentity.key_label}` : 'Bind Client API Key Attribution (HMAC)'} />
        <Dialog.Body>
          <Flex direction="column" gap="spacing-2" className="cpa-dialog-body-stack">
            {bindError && <Alert theme="danger" title={bindError} />}
            <Alert
              theme="info"
              title="Analytics Metadata Only — Zero Plaintext Stored"
              message="Leaving optional dimensions blank keeps them explicitly unassigned instead of inventing fictional team/cost-centre values. A single shared client key cannot distinguish multiple tools on its own."
            />
            <TextInput label="Operator Label" placeholder="e.g. Claude Code — Backend Laptop" value={keyLabel} onUpdate={setKeyLabel} />
            {!editingIdentity && (
              <TextInput label="Client API Key (Hashed Server-Side)" type="password" value={rawKey} onUpdate={setRawKey} />
            )}
            <TextInput label="Coding Harness (optional)" placeholder="e.g. claude-code, codex-cli, opencode, cursor" value={harnessId} onUpdate={setHarnessId} />
            <TextInput label="Project ID (optional)" placeholder="Leave blank if unassigned" value={projectId} onUpdate={setProjectId} />
            <Flex gap="spacing-2">
              <TextInput label="Team (optional)" placeholder="Unassigned" value={team} onUpdate={setTeam} />
              <TextInput label="Environment (optional)" placeholder="e.g. production, staging" value={environment} onUpdate={setEnvironment} />
            </Flex>
            <Flex gap="spacing-2">
              <TextInput label="Agent ID (optional)" placeholder="Unassigned" value={agentId} onUpdate={setAgentId} />
              <TextInput label="Cost Centre (optional)" placeholder="Unassigned" value={costCentre} onUpdate={setCostCentre} />
            </Flex>
          </Flex>
        </Dialog.Body>
        <Dialog.Footer
          onClickButtonCancel={() => setBindDialogOpen(false)}
          onClickButtonApply={() => void handleSaveClientIdentity()}
          textButtonCancel="Cancel"
          textButtonApply={editingIdentity ? 'Save Attribution' : 'Hash & Bind'}
        />
      </Dialog>
    </Flex>
  );
};

/**
 * 11.1: Dedicated Proxy Client API Keys Management Screen (`#/api-keys`).
 * Works in Management-only mode without Analytics! Manages `/config/access/api-keys` (or v0 `/api-keys`).
 */
export const ClientApiKeysScreen: React.FC = () => {
  const { dataMode, mgmtAdapter, mgmtCaps, connectionVersion, setRoute } = useConsole();
  const [keys, setKeys] = useState<string[]>([]);
  const [revealed, setRevealed] = useState<Set<number>>(new Set());
  const [newKey, setNewKey] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [revokeIdx, setRevokeIdx] = useState<number | null>(null);

  const loadKeys = useCallback(async () => {
    if (dataMode !== 'live') {
      setKeys(['sk-cpa-demo-alpha-1111', 'sk-cpa-demo-beta-2222']);
      return;
    }
    if (!mgmtCaps) return;
    setLoading(true);
    setError(null);
    try {
      const cfg = await mgmtAdapter.getConfig();
      setKeys(extractAccessApiKeys(cfg));
      setRevealed(new Set());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load proxy client API keys');
    } finally {
      setLoading(false);
    }
  }, [dataMode, mgmtAdapter, mgmtCaps]);

  useEffect(() => {
    void loadKeys();
  }, [loadKeys, connectionVersion]);

  const generateRandomKey = () => {
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    setNewKey(`sk-cpa-${hex}`);
  };

  const commitKeys = async (nextKeys: string[], successMsg: string) => {
    if (dataMode !== 'live') {
      setKeys(nextKeys);
      setNotice(successMsg);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await mgmtAdapter.putAccessApiKeys(nextKeys);
      await loadKeys();
      setNotice(successMsg);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update proxy client API keys');
    } finally {
      setSaving(false);
    }
  };

  const handleAddKey = async () => {
    const trimmed = newKey.trim();
    if (!trimmed) {
      setError('Enter or generate a client API key.');
      return;
    }
    if (keys.includes(trimmed)) {
      setError('Duplicate client API key rejected.');
      return;
    }
    await commitKeys([...keys, trimmed], 'Added client API key to CLIProxyAPI access list and verified reload.');
    setNewKey('');
  };

  const handleRotateKey = async (idx: number) => {
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    const replacement = `sk-cpa-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
    const next = keys.map((k, i) => (i === idx ? replacement : k));
    await commitKeys(next, `Rotated key #${idx + 1}. Reveal and copy the new key immediately.`);
  };

  const handleConfirmRevoke = async () => {
    if (revokeIdx === null) return;
    const next = keys.filter((_, i) => i !== revokeIdx);
    setRevokeIdx(null);
    await commitKeys(next, 'Revoked client API key from CLIProxyAPI access list.');
  };

  if (dataMode === 'live' && !mgmtCaps) {
    return (
      <StateNotice
        kind="permission_denied"
        title="Proxy Management Disconnected"
        description="Connect a CLIProxyAPI management key in Settings to manage proxy client access API keys."
        actionLabel="Open Settings"
        onAction={() => setRoute('settings')}
      />
    );
  }

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
        <Flex direction="column" gap="spacing-half">
          <Text variant="header-2">Proxy Client Access API Keys</Text>
          <Text variant="body-1" color="secondary">
            Manage CLIProxyAPI client authentication keys (<span className="cpa-mono">PUT /config/access/api-keys</span>) — works independently of Analytics
          </Text>
        </Flex>
        <Flex gap="spacing-2">
          <Button view="outlined" size="s" onClick={() => setRoute('credentials')}>
            Credentials &amp; Analytics Attribution
          </Button>
          <Button view="outlined" size="s" loading={loading} onClick={() => void loadKeys()}>
            <Icon data={ArrowsRotateLeft} size={14} />
            Reload
          </Button>
        </Flex>
      </Flex>

      {error && <Alert theme="danger" title="Access Key Error" message={error} />}
      {notice && <Alert theme="success" title={notice} />}

      <div className="cpa-panel">
        <Flex gap="spacing-2" alignItems="center" wrap="wrap">
          <div style={{ flex: '1 1 280px' }}>
            <TextInput
              label="New Client Access Key"
              placeholder="Enter key or click Generate"
              value={newKey}
              onUpdate={setNewKey}
            />
          </div>
          <Button view="outlined" size="m" onClick={generateRandomKey}>
            Generate Key
          </Button>
          <Button view="action" size="m" loading={saving} disabled={!newKey.trim()} onClick={() => void handleAddKey()}>
            <Icon data={Plus} size={14} />
            Add Access Key
          </Button>
        </Flex>

        <ConsoleTable
          data={keys.map((value, idx) => ({ idx, value }))}
          emptyMessage="No client access API keys configured on this proxy."
          columns={[
            { id: 'num', name: '#', cell: (r) => <span className="cpa-mono">{r.idx + 1}</span> },
            {
              id: 'key',
              name: 'Client Access Key',
              cell: (r) => (
                <span className="cpa-mono">
                  {revealed.has(r.idx) ? r.value : maskSecretKey(r.value)}
                </span>
              ),
            },
            {
              id: 'actions',
              name: 'Lifecycle Actions',
              cell: (r) => (
                <Flex gap="spacing-1" wrap="wrap">
                  <Button
                    view="outlined"
                    size="xs"
                    onClick={() =>
                      setRevealed((prev) => {
                        const next = new Set(prev);
                        if (next.has(r.idx)) next.delete(r.idx);
                        else next.add(r.idx);
                        return next;
                      })
                    }
                  >
                    <Icon data={revealed.has(r.idx) ? EyeSlash : Eye} size={12} />
                    {revealed.has(r.idx) ? 'Hide' : 'Reveal'}
                  </Button>
                  <Button
                    view="outlined"
                    size="xs"
                    onClick={() => void navigator.clipboard?.writeText(r.value)}
                  >
                    <Icon data={Copy} size={12} />
                    Copy
                  </Button>
                  <Button view="outlined" size="xs" loading={saving} onClick={() => void handleRotateKey(r.idx)}>
                    Rotate
                  </Button>
                  <Button view="flat-danger" size="xs" onClick={() => setRevokeIdx(r.idx)}>
                    <Icon data={TrashBin} size={12} />
                    Revoke
                  </Button>
                </Flex>
              ),
            },
          ]}
        />
      </div>

      <Dialog open={revokeIdx !== null} onOpenChange={(o) => !o && setRevokeIdx(null)}>
        <Dialog.Header caption="Confirm Proxy Key Revocation" />
        <Dialog.Body>
          <Text variant="body-1">
            Revoking key #{(revokeIdx ?? 0) + 1} immediately blocks clients using that key from calling CLIProxyAPI. Sibling keys remain untouched.
          </Text>
        </Dialog.Body>
        <Dialog.Footer
          onClickButtonCancel={() => setRevokeIdx(null)}
          onClickButtonApply={() => void handleConfirmRevoke()}
          propsButtonApply={{ loading: saving, view: 'outlined-danger' }}
          textButtonCancel="Cancel"
          textButtonApply="Revoke Key"
        />
      </Dialog>
    </Flex>
  );
};
