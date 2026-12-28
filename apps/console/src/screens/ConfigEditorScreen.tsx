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
  Switch,
  Text,
  TextInput,
} from '@gravity-ui/uikit';
import {
  ArrowDownToLine,
  ArrowsRotateLeft,
  Check,
  CloudArrowUpIn,
  Copy,
  ShieldExclamation,
  TrashBin,
  TriangleExclamation,
} from '@gravity-ui/icons';
import { ManagementApiError } from '@cliproxy-finops/api-client';
import { useConsole } from '../state/consoleStore';
import {
  computeAlignedLineDiff,
  hasRedactedSecretPlaceholders,
  patchYamlDocumentPreservingComments,
  redactYamlSecrets,
  validateYamlDocumentStream,
} from '../utils/yamlConfig';

type EditorMode = 'source' | 'visual' | 'path';

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function formatShortRevision(etag: string): string {
  const clean = etag.replace(/^W\//i, '').replace(/^"+|"+$/g, '');
  if (clean.length <= 16) return clean;
  return `${clean.slice(0, 8)}…${clean.slice(-6)}`;
}

function readNested(root: Record<string, unknown> | null, path: string[]): unknown {
  let cur: unknown = root;
  for (const seg of path) {
    if (!isRecord(cur)) return undefined;
    cur = cur[seg];
  }
  return cur;
}

/**
 * 14.1, 14.2, 14.3, 17.1:
 * Safe Visual + Searchable Source Configuration Editor.
 * - Captures ETag on GET /config.yaml and sends If-Match on PUT /config.yaml (14.1).
 * - Handles HTTP 412 by preserving user draft and showing live server diff (14.1).
 * - Full YAML 1.2 document-stream validation via `yaml.parseAllDocuments()` + LCS aligned hunk diff + BOM/CRLF preservation (14.2).
 * - Shared draft across Visual Form (Server, TLS/Proxy, Routing, Logging/Observability, Streaming/Concurrency) + Searchable Source + Generic `/config/*path` read/put/patch/delete (14.3).
 * - Default Sanitized Share Export (redacting all nested secrets, headers, proxy credentials, plugin secrets) + explicitly confirmed Full Unredacted Backup + placeholder import rejection (17.1).
 */
export const ConfigEditorScreen: React.FC = () => {
  const { mgmtAdapter, mgmtCaps, connectionVersion } = useConsole();

  const [mode, setMode] = useState<EditorMode>('source');
  const [yamlText, setYamlText] = useState('');
  const [originalYaml, setOriginalYaml] = useState('');
  const [observedEtag, setObservedEtag] = useState<string | null>(null);
  const [hasBom, setHasBom] = useState(false);
  const [lineEnding, setLineEnding] = useState<'\r\n' | '\n'>('\n');
  const [lastBackupYaml, setLastBackupYaml] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);

  const [searchQuery, setSearchQuery] = useState('');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [dirtyReloadConfirmOpen, setDirtyReloadConfirmOpen] = useState(false);
  const [sensitiveExportConfirmOpen, setSensitiveExportConfirmOpen] = useState(false);
  const [deletePathConfirmOpen, setDeletePathConfirmOpen] = useState(false);

  const [validationErr, setValidationErr] = useState<string | null>(null);
  const [conflictErr, setConflictErr] = useState<string | null>(null);
  const [conflictServerYaml, setConflictServerYaml] = useState<string | null>(null);
  const [pathRevisionDrift, setPathRevisionDrift] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ theme: 'info' | 'success' | 'danger' | 'warning'; text: string } | null>(null);
  const [etagCopied, setEtagCopied] = useState(false);

  // Generic `/config/*path` workbench state (14.3)
  const [configPathInput, setConfigPathInput] = useState('routing/strategy');
  const [configPathValue, setConfigPathValue] = useState('');
  const [configPathResult, setConfigPathResult] = useState<string | null>(null);
  const [configPathBusy, setConfigPathBusy] = useState(false);

  const importFileRef = useRef<HTMLInputElement | null>(null);

  const loadYAML = useCallback(async () => {
    setLoading(true);
    setConflictErr(null);
    setConflictServerYaml(null);
    setPathRevisionDrift(null);
    setValidationErr(null);
    try {
      const meta = await mgmtAdapter.getConfigYamlWithMeta();
      setYamlText(meta.yaml);
      setOriginalYaml(meta.yaml);
      setObservedEtag(meta.etag);
      setHasBom(meta.hasBom);
      setLineEnding(meta.lineEnding);
      setLoaded(true);
      setNotice({
        theme: 'info',
        text: `Loaded live config.yaml${meta.etag ? ` (rev ${formatShortRevision(meta.etag)})` : ''}${meta.hasBom ? ' · UTF-8 BOM preserved' : ''}.`,
      });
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

  useEffect(() => {
    if (!mgmtCaps) {
      setLoaded(false);
      setYamlText('');
      setOriginalYaml('');
      setObservedEtag(null);
      return;
    }
    void loadYAML();
  }, [mgmtCaps, loadYAML, connectionVersion]);

  const isDirty = loaded && yamlText !== originalYaml;

  // Warn browser before closing tab with unsaved YAML edits (14.2)
  useEffect(() => {
    if (!isDirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [isDirty]);

  const yamlValidation = useMemo(
    () => (yamlText.trim() ? validateYamlDocumentStream(yamlText) : { valid: false, error: null, documentCount: 0, parsedPrimary: null }),
    [yamlText]
  );

  const parsedDoc = yamlValidation.valid ? yamlValidation.parsedPrimary : null;

  const alignedDiff = useMemo(
    () => computeAlignedLineDiff(conflictServerYaml ?? originalYaml, yamlText),
    [conflictServerYaml, originalYaml, yamlText]
  );
  const changedDiffLines = useMemo(() => alignedDiff.filter((d) => d.kind !== 'same'), [alignedDiff]);

  const searchMatches = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return [];
    const lines = yamlText.split(/\r?\n/);
    const hits: Array<{ line: number; text: string }> = [];
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].toLowerCase().includes(q)) {
        hits.push({ line: i + 1, text: lines[i] });
        if (hits.length >= 25) break;
      }
    }
    return hits;
  }, [yamlText, searchQuery]);

  const applyVisualUpdate = (path: string[], value: unknown, deleteKey = false) => {
    try {
      const next = patchYamlDocumentPreservingComments(yamlText, [{ path, value, deleteKey }]);
      setYamlText(next);
      setValidationErr(null);
    } catch (err) {
      setValidationErr(err instanceof Error ? err.message : 'Unable to patch YAML document');
    }
  };

  const handleRequestReload = () => {
    if (isDirty) {
      setDirtyReloadConfirmOpen(true);
    } else {
      void loadYAML();
    }
  };

  const handleRequestSave = () => {
    setConflictErr(null);
    setConflictServerYaml(null);
    if (hasRedactedSecretPlaceholders(yamlText)) {
      setValidationErr(
        'Draft contains [REDACTED] secret placeholders. Replace placeholders with real values before saving so sanitized exports never overwrite live secrets.'
      );
      return;
    }
    const res = validateYamlDocumentStream(yamlText);
    if (!res.valid) {
      setValidationErr(res.error ?? 'Invalid YAML syntax.');
      return;
    }
    setValidationErr(null);
    setConfirmOpen(true);
  };

  const handleConfirmSave = async () => {
    setSaving(true);
    setConflictErr(null);
    try {
      let effectiveEtag = observedEtag;
      let protectionLabel = 'If-Match conditional write';

      // P1 #7: When the server omitted ETag on GET /config.yaml, run an explicit
      // pre-save revision check before writing so concurrent edits are never silently overwritten.
      if (!effectiveEtag) {
        protectionLabel = 'pre-save revision check';
        let latestMeta: Awaited<ReturnType<typeof mgmtAdapter.getConfigYamlWithMeta>>;
        try {
          latestMeta = await mgmtAdapter.getConfigYamlWithMeta();
        } catch (checkErr) {
          setConflictErr(
            `Pre-save revision check failed (ETag unavailable; save blocked and draft preserved): ${
              checkErr instanceof Error ? checkErr.message : String(checkErr)
            }`
          );
          return;
        }
        if (latestMeta.yaml !== originalYaml) {
          setConflictServerYaml(latestMeta.yaml);
          if (latestMeta.etag) {
            setObservedEtag(latestMeta.etag);
          }
          setConflictErr(
            'Concurrent change detected (pre-save revision check): config.yaml changed on CLIProxyAPI after you loaded it. Your draft has been preserved below — review the diff against the latest server revision before retrying or reloading.'
          );
          return;
        }
        if (latestMeta.etag) {
          effectiveEtag = latestMeta.etag;
          setObservedEtag(latestMeta.etag);
          protectionLabel = 'If-Match conditional write';
        }
      }

      setLastBackupYaml(originalYaml);
      await mgmtAdapter.putConfigYaml(yamlText, {
        ifMatch: effectiveEtag,
        hasBom,
        lineEnding,
      });
      // 14.1: Always re-fetch committed revision & ETag from server after save!
      const committed = await mgmtAdapter.getConfigYamlWithMeta();
      setYamlText(committed.yaml);
      setOriginalYaml(committed.yaml);
      setObservedEtag(committed.etag);
      setHasBom(committed.hasBom);
      setLineEnding(committed.lineEnding);
      setConflictServerYaml(null);
      setPathRevisionDrift(null);
      setConfirmOpen(false);
      setNotice({
        theme: 'success',
        text: `Saved config.yaml (${protectionLabel}) and reloaded committed revision${committed.etag ? ` (ETag: ${committed.etag})` : ''}.`,
      });
    } catch (e) {
      if (e instanceof ManagementApiError && e.status === 412) {
        // 14.1: Retain user's draft intact and fetch the latest server revision for diffing!
        const fresh = await mgmtAdapter.getConfigYamlWithMeta().catch(() => null);
        if (fresh) {
          setConflictServerYaml(fresh.yaml);
          setObservedEtag(fresh.etag);
        }
        setConflictErr(
          'HTTP 412 Precondition Failed: config.yaml changed on CLIProxyAPI after you loaded it. Your draft has been preserved below — review the diff against the new server revision before retrying.'
        );
      } else {
        setConflictErr(e instanceof Error ? e.message : 'Unable to save config.yaml (draft preserved)');
      }
    } finally {
      setSaving(false);
    }
  };

  // 17.1: Default export is SANITIZED (safe to share)
  const handleDownloadSanitized = () => {
    const content = originalYaml || yamlText;
    if (!content) return;
    try {
      const sanitized = redactYamlSecrets(content);
      const blob = new Blob([sanitized], { type: 'text/yaml;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `cliproxyapi-config-sanitized-${new Date().toISOString().replace(/[:.]/g, '-')}.yaml`;
      a.click();
      URL.revokeObjectURL(url);
      setNotice({
        theme: 'success',
        text: 'Downloaded sanitized share-safe YAML (all API keys, secret keys, headers, proxy credentials, and plugin secrets redacted).',
      });
    } catch (err) {
      setNotice({
        theme: 'danger',
        text: `Unable to redact malformed YAML: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  };

  // 17.1: Full unredacted disaster-recovery copy requires explicit confirmation
  const handleConfirmDownloadFull = () => {
    const content = originalYaml || yamlText;
    if (!content) return;
    const blob = new Blob([content], { type: 'text/yaml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `cliproxyapi-config-SENSITIVE-FULL-${new Date().toISOString().replace(/[:.]/g, '-')}.yaml`;
    a.click();
    URL.revokeObjectURL(url);
    setSensitiveExportConfirmOpen(false);
    setNotice({
      theme: 'warning',
      text: 'Downloaded full unredacted config.yaml backup. Store securely and never share publicly.',
    });
  };

  // 17.2: Stage YAML file import into editor draft with validation & placeholder guard
  const handleImportYamlFile = async (file: File | null) => {
    if (!file) return;
    const text = await file.text();
    if (hasRedactedSecretPlaceholders(text)) {
      setValidationErr(
        `Imported file "${file.name}" contains [REDACTED] secret placeholders and cannot be applied directly without replacing secrets.`
      );
      return;
    }
    const check = validateYamlDocumentStream(text);
    if (!check.valid) {
      setValidationErr(`Imported YAML "${file.name}" failed validation: ${check.error}`);
      return;
    }
    setYamlText(text);
    setValidationErr(null);
    setNotice({
      theme: 'info',
      text: `Staged "${file.name}" into editor draft. Review the diff and click "Review Diff & Save" to apply.`,
    });
    if (importFileRef.current) importFileRef.current.value = '';
  };

  // 14.3 + P1 #6: Generic `/config/*path` operations — never wipe an unsaved YAML draft
  // and always require explicit confirmation before DELETE.
  const syncAfterPathMutation = async (op: 'PUT' | 'PATCH' | 'DELETE', cleanPath: string) => {
    if (!isDirty) {
      await loadYAML();
      return;
    }
    const fresh = await mgmtAdapter.getConfigYamlWithMeta().catch(() => null);
    if (fresh) {
      setConflictServerYaml(fresh.yaml);
      setObservedEtag(fresh.etag);
    }
    setPathRevisionDrift(
      `${op} /config/${cleanPath} updated the server configuration while you have unsaved edits in your YAML draft. Your local draft has been preserved.`
    );
  };

  const handlePathOp = async (op: 'GET' | 'PUT' | 'PATCH' | 'DELETE') => {
    const cleanPath = configPathInput.trim().replace(/^\/+/, '');
    if (!cleanPath) return;
    setConfigPathBusy(true);
    setConfigPathResult(null);
    try {
      if (op === 'GET') {
        const res = await mgmtAdapter.getConfigPath(cleanPath);
        setConfigPathValue(JSON.stringify(res.value, null, 2));
        setConfigPathResult(`GET /config/${cleanPath} succeeded${res.etag ? ` (ETag: ${res.etag})` : ''}.`);
      } else if (op === 'DELETE') {
        await mgmtAdapter.deleteConfigPath(cleanPath, { ifMatch: observedEtag ?? undefined });
        setConfigPathResult(`DELETE /config/${cleanPath} succeeded.`);
        await syncAfterPathMutation('DELETE', cleanPath);
      } else {
        const parsed = JSON.parse(configPathValue);
        if (op === 'PUT') {
          await mgmtAdapter.putConfigPath(cleanPath, parsed, { ifMatch: observedEtag ?? undefined });
        } else {
          await mgmtAdapter.patchConfigPath(cleanPath, parsed, { ifMatch: observedEtag ?? undefined });
        }
        setConfigPathResult(`${op} /config/${cleanPath} succeeded.`);
        await syncAfterPathMutation(op, cleanPath);
      }
    } catch (err) {
      setConfigPathResult(`Error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setConfigPathBusy(false);
    }
  };

  const portVal = String(readNested(parsedDoc, ['port']) ?? '');
  const hostVal = String(readNested(parsedDoc, ['host']) ?? '');
  const debugVal = readNested(parsedDoc, ['debug']) === true;
  const proxyUrlVal = String(readNested(parsedDoc, ['proxy-url']) ?? readNested(parsedDoc, ['network', 'proxy-url']) ?? '');
  const tlsEnabledVal = readNested(parsedDoc, ['tls', 'enable']) === true;
  const requestLogVal =
    readNested(parsedDoc, ['observability', 'logs', 'request-log']) === true ||
    readNested(parsedDoc, ['request-log']) === true;
  const loggingToFileVal =
    readNested(parsedDoc, ['observability', 'logs', 'logging-to-file']) === true ||
    readNested(parsedDoc, ['logging-to-file']) === true;
  const strategyVal = String(
    readNested(parsedDoc, ['routing', 'strategy']) ?? readNested(parsedDoc, ['routing-strategy']) ?? 'round-robin'
  );
  const affinityVal = readNested(parsedDoc, ['routing', 'session-affinity']) === true;
  const retryVal = String(
    readNested(parsedDoc, ['routing', 'retry', 'request-retry']) ?? readNested(parsedDoc, ['request-retry']) ?? '0'
  );
  const keepaliveVal = String(readNested(parsedDoc, ['streaming', 'keepalive-seconds']) ?? '');

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
        <Flex direction="column" gap="spacing-half">
          <Text variant="header-2">CLIProxyAPI Configuration (Visual &amp; Raw YAML)</Text>
          <Text variant="body-1" color="secondary">
            Conditional-write protected (<span className="cpa-mono">If-Match</span>) · Full YAML 1.2 validation · Sanitized share export by default
          </Text>
        </Flex>
        <Flex gap="spacing-2" wrap="wrap">
          <input
            ref={importFileRef}
            type="file"
            accept=".yaml,.yml,text/yaml"
            style={{ display: 'none' }}
            onChange={(e) => void handleImportYamlFile(e.target.files?.[0] ?? null)}
          />
          <Button view="outlined" size="s" disabled={!mgmtCaps || loading} onClick={handleRequestReload}>
            <Icon data={ArrowsRotateLeft} size={14} />
            {loading ? 'Loading...' : 'Reload'}
          </Button>
          <Button view="outlined" size="s" disabled={!loaded} onClick={() => importFileRef.current?.click()}>
            <Icon data={CloudArrowUpIn} size={14} />
            Import YAML
          </Button>
          <Button view="outlined" size="s" disabled={!loaded} onClick={handleDownloadSanitized} data-testid="export-sanitized-yaml-btn">
            <Icon data={ArrowDownToLine} size={14} />
            Export Sanitized
          </Button>
          <Button
            view="outlined-warning"
            size="s"
            disabled={!loaded}
            onClick={() => setSensitiveExportConfirmOpen(true)}
            data-testid="export-full-yaml-btn"
          >
            <Icon data={ShieldExclamation} size={14} />
            Full Backup (Sensitive)
          </Button>
          {lastBackupYaml && (
            <Button
              view="outlined"
              size="s"
              onClick={() => {
                setYamlText(lastBackupYaml);
                setNotice({ theme: 'warning', text: 'Restored pre-save draft into editor. Review diff to apply rollback.' });
              }}
            >
              Restore Pre-Save
            </Button>
          )}
          <Button view="action" size="s" disabled={!mgmtCaps || !loaded || !isDirty} onClick={handleRequestSave} data-testid="review-save-yaml-btn">
            <Icon data={Check} size={14} />
            Review Diff &amp; Save
          </Button>
        </Flex>
      </Flex>

      {!mgmtCaps && (
        <Alert
          theme="warning"
          title="CLIProxyAPI Management API Not Connected"
          message="Sign in with a valid CLIProxyAPI Management Key in Settings to load and safely edit config.yaml."
        />
      )}

      {notice && (
        <div className="cpa-wrap-anywhere">
          <Alert theme={notice.theme} title={notice.text} />
        </div>
      )}
      {pathRevisionDrift && (
        <Alert
          theme="warning"
          title="Server configuration changed via Config Path — unsaved YAML draft preserved"
          message={pathRevisionDrift}
          actions={
            <>
              <Alert.Action onClick={() => setPathRevisionDrift(null)}>Keep Unsaved Draft</Alert.Action>
              <Alert.Action onClick={() => void loadYAML()}>Discard Draft &amp; Reload Server YAML</Alert.Action>
            </>
          }
        />
      )}
      {validationErr && <Alert theme="danger" title="YAML Validation Error" message={validationErr} />}
      {loaded && !yamlValidation.valid && yamlValidation.error && (
        <Alert
          theme="warning"
          title="Raw YAML contains syntax issues — visual mode locked until resolved"
          message={yamlValidation.error}
        />
      )}

      <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2" style={{ minWidth: 0 }}>
        <div className="cpa-seg-desktop">
          <SegmentedRadioGroup size="m" value={mode} onUpdate={(v) => setMode(v as EditorMode)}>
            <SegmentedRadioGroup.Option value="source">Searchable Source</SegmentedRadioGroup.Option>
            <SegmentedRadioGroup.Option value="visual" disabled={!parsedDoc}>
              Visual Editor {!parsedDoc && loaded ? '(fix YAML first)' : ''}
            </SegmentedRadioGroup.Option>
            <SegmentedRadioGroup.Option value="path" disabled={mgmtCaps?.apiVersion !== 'v8'}>
              Config Paths (v8)
            </SegmentedRadioGroup.Option>
          </SegmentedRadioGroup>
        </div>
        <div className="cpa-seg-mobile">
          <Select
            size="m"
            width="max"
            value={[mode]}
            onUpdate={(v) => setMode((v[0] ?? 'source') as EditorMode)}
            options={[
              { value: 'source', content: 'Searchable Source' },
              {
                value: 'visual',
                content: `Visual Editor${!parsedDoc && loaded ? ' (fix YAML first)' : ''}`,
                disabled: !parsedDoc,
              },
              {
                value: 'path',
                content: 'Config Paths (v8)',
                disabled: mgmtCaps?.apiVersion !== 'v8',
              },
            ]}
          />
        </div>
        <Flex alignItems="center" gap="spacing-1" wrap="wrap" style={{ minWidth: 0 }}>
          {observedEtag && (
            <Flex alignItems="center" gap="spacing-1" style={{ minWidth: 0 }}>
              <Label size="xs" theme="info" className="cpa-mono" title={observedEtag}>
                Rev: {formatShortRevision(observedEtag)}
              </Label>
              <Button
                view="flat"
                size="xs"
                aria-label="Copy full ETag revision"
                title={`Copy full ETag: ${observedEtag}`}
                onClick={() => {
                  void navigator.clipboard?.writeText(observedEtag);
                  setEtagCopied(true);
                  window.setTimeout(() => setEtagCopied(false), 1800);
                }}
              >
                <Icon data={etagCopied ? Check : Copy} size={12} />
                {etagCopied ? 'Copied' : 'Copy'}
              </Button>
            </Flex>
          )}
          {yamlValidation.documentCount > 1 && (
            <Label size="xs" theme="info">{yamlValidation.documentCount} YAML docs preserved</Label>
          )}
          {isDirty && <Label size="xs" theme="warning">Unsaved changes ({changedDiffLines.length} lines)</Label>}
        </Flex>
      </Flex>

      {mode === 'source' && (
        <div className="cpa-panel">
          <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
            <div style={{ minWidth: 260, flex: '1 1 260px' }}>
              <TextInput
                size="s"
                placeholder="Search config keys or values in source…"
                value={searchQuery}
                onUpdate={setSearchQuery}
                hasClear
              />
            </div>
            {searchQuery.trim() && (
              <Text variant="caption-2" color="secondary">
                {searchMatches.length} matching line(s)
              </Text>
            )}
          </Flex>
          {searchMatches.length > 0 && (
            <Flex gap="spacing-1" wrap="wrap">
              {searchMatches.slice(0, 10).map((m) => (
                <Label key={m.line} size="xs" theme="info" className="cpa-mono">
                  L{m.line}: {m.text.trim().slice(0, 36)}
                </Label>
              ))}
            </Flex>
          )}
          <textarea
            className="cpa-code-editor"
            value={yamlText}
            disabled={!loaded}
            placeholder={
              mgmtCaps
                ? 'Loading live config.yaml from CLIProxyAPI...'
                : 'Connect CLIProxyAPI Management API to load live config.yaml.'
            }
            onChange={(e) => {
              setYamlText(e.target.value);
              setValidationErr(null);
            }}
            spellCheck={false}
          />
        </div>
      )}

      {mode === 'visual' && parsedDoc && (
        <div className="cpa-grid-even">
          <div className="cpa-panel">
            <Text variant="subheader-2">Server, Network &amp; TLS</Text>
            <TextInput
              label="Listen Host"
              value={hostVal}
              placeholder="0.0.0.0"
              onUpdate={(v) => applyVisualUpdate(['host'], v, !v.trim())}
            />
            <TextInput
              label="Listen Port"
              type="number"
              value={portVal}
              onUpdate={(v) => applyVisualUpdate(['port'], Number.parseInt(v, 10) || 8317)}
            />
            <TextInput
              label="Upstream Proxy URL"
              value={proxyUrlVal}
              placeholder="http://127.0.0.1:7890"
              onUpdate={(v) => applyVisualUpdate(['proxy-url'], v, !v.trim())}
            />
            <Switch
              checked={tlsEnabledVal}
              onUpdate={(checked) => applyVisualUpdate(['tls', 'enable'], checked)}
            >
              TLS Enabled
            </Switch>
            <Switch
              checked={debugVal}
              onUpdate={(checked) => applyVisualUpdate(['debug'], checked)}
            >
              Debug Mode
            </Switch>
          </div>

          <div className="cpa-panel">
            <Text variant="subheader-2">Routing, Logging &amp; Streaming</Text>
            <Select
              label="Routing Strategy"
              value={[strategyVal]}
              onUpdate={(v) => applyVisualUpdate(['routing', 'strategy'], v[0] ?? 'round-robin')}
              options={[
                { value: 'round-robin', content: 'round-robin' },
                { value: 'weighted-round-robin', content: 'weighted-round-robin' },
                { value: 'fill-first', content: 'fill-first' },
              ]}
            />
            <Switch
              checked={affinityVal}
              onUpdate={(checked) => applyVisualUpdate(['routing', 'session-affinity'], checked)}
            >
              Session Affinity
            </Switch>
            <TextInput
              label="Request Retry Count"
              type="number"
              value={retryVal}
              onUpdate={(v) => applyVisualUpdate(['routing', 'retry', 'request-retry'], Math.max(0, Number.parseInt(v, 10) || 0))}
            />
            <Switch
              checked={loggingToFileVal}
              onUpdate={(checked) => applyVisualUpdate(['observability', 'logs', 'logging-to-file'], checked)}
            >
              Logging to File (observability.logs.logging-to-file)
            </Switch>
            <Switch
              checked={requestLogVal}
              onUpdate={(checked) => applyVisualUpdate(['observability', 'logs', 'request-log'], checked)}
            >
              Per-Request Error/Debug Logs (observability.logs.request-log)
            </Switch>
            <div className="cpa-field-stack">
              <Text variant="caption-2" color="secondary">Streaming Keepalive Seconds</Text>
              <TextInput
                type="number"
                value={keepaliveVal}
                placeholder="default"
                aria-label="Streaming Keepalive Seconds"
                onUpdate={(v) =>
                  applyVisualUpdate(
                    ['streaming', 'keepalive-seconds'],
                    v.trim() === '' ? undefined : Number.parseInt(v, 10),
                    v.trim() === ''
                  )
                }
              />
            </div>
            <Text variant="caption-2" color="secondary">
              Visual edits patch the shared YAML AST directly — comments, unknown plugin sections, and multi-document tails remain untouched.
            </Text>
          </div>
        </div>
      )}

      {mode === 'path' && (
        <div className="cpa-panel">
          <Text variant="subheader-2">Generic Config Path Operations (v8 <span className="cpa-mono">/config/*path</span>)</Text>
          <TextInput
            label="Config Path"
            placeholder="e.g. routing/strategy or observability/logs/request-log"
            value={configPathInput}
            onUpdate={setConfigPathInput}
          />
          <Flex direction="column" gap="spacing-1">
            <Text variant="caption-2" color="secondary">JSON Value (for PUT / PATCH)</Text>
            <textarea
              className="cpa-code-editor"
              style={{ minHeight: 110 }}
              value={configPathValue}
              onChange={(e) => setConfigPathValue(e.target.value)}
            />
          </Flex>
          <Flex gap="spacing-2" wrap="wrap">
            <Button view="outlined" size="s" loading={configPathBusy} onClick={() => void handlePathOp('GET')}>
              GET Path
            </Button>
            <Button view="action" size="s" loading={configPathBusy} onClick={() => void handlePathOp('PUT')}>
              PUT Value
            </Button>
            <Button view="outlined" size="s" loading={configPathBusy} onClick={() => void handlePathOp('PATCH')}>
              PATCH Value
            </Button>
            <Button
              view="outlined-danger"
              size="s"
              disabled={!configPathInput.trim()}
              loading={configPathBusy}
              onClick={() => setDeletePathConfirmOpen(true)}
              data-testid="delete-config-path-btn"
            >
              <Icon data={TrashBin} size={14} />
              DELETE Path
            </Button>
          </Flex>
          {configPathResult && <Alert theme={configPathResult.startsWith('Error:') ? 'danger' : 'info'} title={configPathResult} />}
        </div>
      )}

      {/* Save & Aligned Hunk Diff Confirmation Dialog (14.1 + 14.2) */}
      <Dialog open={confirmOpen} maxWidth="m" onOpenChange={(open) => !open && setConfirmOpen(false)}>
        <Dialog.Header caption="Confirm CLIProxyAPI Configuration Changes" />
        <Dialog.Body>
          <Flex direction="column" gap="spacing-2" className="cpa-dialog-body-stack">
            {conflictErr && (
              <Alert
                theme="danger"
                title="Write Blocked — Draft Preserved"
                message={conflictErr}
                icon={<Icon data={TriangleExclamation} size={16} />}
                actions={
                  conflictServerYaml !== null ? (
                    <>
                      <Alert.Action
                        onClick={() => {
                          setOriginalYaml(conflictServerYaml);
                          setConflictServerYaml(null);
                          setConflictErr(null);
                        }}
                      >
                        Use Latest Server Baseline
                      </Alert.Action>
                      <Alert.Action
                        onClick={() => {
                          setConfirmOpen(false);
                          void loadYAML();
                        }}
                      >
                        Discard Draft &amp; Reload
                      </Alert.Action>
                    </>
                  ) : undefined
                }
              />
            )}
            <Text variant="body-1">
              Review the {changedDiffLines.length} aligned diff line(s) below before saving (
              <span className="cpa-mono">
                {observedEtag ? `If-Match: ${observedEtag}` : 'pre-save revision check (ETag unavailable)'}
              </span>
              ):
            </Text>
            <pre
              className="cpa-code-editor"
              style={{ maxHeight: 280, minHeight: 120, overflow: 'auto', margin: 0, fontSize: 12 }}
            >
              {changedDiffLines
                .slice(0, 140)
                .map((d) => `${d.kind === 'add' ? '+' : '-'} L${d.newLine ?? d.oldLine ?? ''} ${d.line}`)
                .join('\n')}
            </pre>
          </Flex>
        </Dialog.Body>
        <Dialog.Footer
          onClickButtonCancel={() => setConfirmOpen(false)}
          onClickButtonApply={() => void handleConfirmSave()}
          propsButtonApply={{ loading: saving }}
          textButtonCancel="Cancel"
          textButtonApply={saving ? 'Saving...' : 'Confirm & Save YAML'}
        />
      </Dialog>

      {/* Dirty Reload Confirmation (14.2) */}
      <Dialog open={dirtyReloadConfirmOpen} onOpenChange={setDirtyReloadConfirmOpen}>
        <Dialog.Header caption="Discard Unsaved Configuration Draft?" />
        <Dialog.Body>
          <Text variant="body-1">
            You have {changedDiffLines.length} unsaved change(s). Reloading live config.yaml will discard your local edits.
          </Text>
        </Dialog.Body>
        <Dialog.Footer
          onClickButtonCancel={() => setDirtyReloadConfirmOpen(false)}
          onClickButtonApply={() => {
            setDirtyReloadConfirmOpen(false);
            void loadYAML();
          }}
          textButtonCancel="Keep Editing"
          textButtonApply="Discard & Reload"
        />
      </Dialog>

      {/* Confirm DELETE /config/*path (P1 #6) */}
      <Dialog open={deletePathConfirmOpen} onOpenChange={setDeletePathConfirmOpen}>
        <Dialog.Header caption="Confirm Delete Config Path" />
        <Dialog.Body>
          <Flex direction="column" gap="spacing-2">
            <Text variant="body-1">
              Delete <span className="cpa-mono">/config/{configPathInput.trim().replace(/^\/+/, '')}</span> from the live CLIProxyAPI configuration? Cancelling performs zero writes.
            </Text>
            {isDirty && (
              <Alert
                theme="warning"
                title="Unsaved YAML draft will be preserved"
                message="You have unsaved edits in the YAML editor. Deleting this path will not wipe your local draft."
              />
            )}
          </Flex>
        </Dialog.Body>
        <Dialog.Footer
          onClickButtonCancel={() => setDeletePathConfirmOpen(false)}
          onClickButtonApply={() => {
            setDeletePathConfirmOpen(false);
            void handlePathOp('DELETE');
          }}
          propsButtonApply={{ view: 'outlined-danger', loading: configPathBusy }}
          textButtonCancel="Cancel"
          textButtonApply="Confirm Delete Path"
        />
      </Dialog>

      {/* Sensitive Unredacted Export Confirmation (17.1) */}
      <Dialog open={sensitiveExportConfirmOpen} onOpenChange={setSensitiveExportConfirmOpen}>
        <Dialog.Header caption="Confirm Full Unredacted Configuration Backup" />
        <Dialog.Body>
          <Alert
            theme="warning"
            title="Contains Live Secrets"
            message="This disaster-recovery export writes exact unredacted bytes including API keys, management secret hashes, proxy credentials, and plugin secrets. Use 'Export Sanitized' for sharing or support."
            icon={<Icon data={ShieldExclamation} size={16} />}
          />
        </Dialog.Body>
        <Dialog.Footer
          onClickButtonCancel={() => setSensitiveExportConfirmOpen(false)}
          onClickButtonApply={handleConfirmDownloadFull}
          textButtonCancel="Cancel"
          textButtonApply="Download Full Unredacted Backup"
        />
      </Dialog>
    </Flex>
  );
};
