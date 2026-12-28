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
import { ArrowsRotateLeft, Check, Plus, TrashBin } from '@gravity-ui/icons';
import { ConsoleTable, StateNotice } from '@cliproxy-finops/ui';
import { useConsole } from '../state/consoleStore';

const OAUTH_CHANNELS = [
  'claude',
  'codex',
  'antigravity',
  'gemini-cli',
  'kimi',
  'kimi-ai',
  'xai',
  'devin',
  'meta',
  'copilot',
  'google-ultra',
] as const;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export function extractOAuthExcludedMap(rawConfig: unknown): Record<string, string[]> {
  if (!isRecord(rawConfig)) return {};
  const nested = isRecord(rawConfig.oauth) ? rawConfig.oauth['excluded-models'] : undefined;
  const source = isRecord(nested) ? nested : isRecord(rawConfig['oauth-excluded-models']) ? rawConfig['oauth-excluded-models'] : {};
  const out: Record<string, string[]> = {};
  for (const [provider, val] of Object.entries(source)) {
    if (Array.isArray(val)) {
      out[provider] = val.map((x) => String(x).trim()).filter(Boolean);
    }
  }
  return out;
}

export interface OAuthAliasRule {
  name: string;
  alias: string;
  fork: boolean;
}

export function extractOAuthAliasMap(rawConfig: unknown): Record<string, OAuthAliasRule[]> {
  if (!isRecord(rawConfig)) return {};
  const nested = isRecord(rawConfig.oauth) ? rawConfig.oauth['model-alias'] : undefined;
  const source = isRecord(nested) ? nested : isRecord(rawConfig['oauth-model-alias']) ? rawConfig['oauth-model-alias'] : {};
  const out: Record<string, OAuthAliasRule[]> = {};
  for (const [channel, val] of Object.entries(source)) {
    if (!Array.isArray(val)) continue;
    out[channel] = val
      .filter(isRecord)
      .map((item) => ({
        name: String(item.name ?? '').trim(),
        alias: String(item.alias ?? '').trim(),
        fork: item.fork === true,
      }))
      .filter((r) => Boolean(r.name && r.alias));
  }
  return out;
}

/**
 * 06.1: Global OAuth Excluded Models Editor (`#/auth-files/oauth-excluded`).
 */
export const OAuthExcludedModelsScreen: React.FC = () => {
  const { dataMode, mgmtAdapter, mgmtCaps, connectionVersion, setRoute } = useConsole();
  const [originalMap, setOriginalMap] = useState<Record<string, string[]>>({});
  const [draftMap, setDraftMap] = useState<Record<string, string[]>>({});
  const [selectedProvider, setSelectedProvider] = useState<string>('claude');
  const [customProvider, setCustomProvider] = useState('');
  const [newPattern, setNewPattern] = useState('');
  const [channelModels, setChannelModels] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadConfig = useCallback(async () => {
    if (dataMode !== 'live') {
      const demo = { claude: ['claude-3-haiku-*'], codex: ['gpt-3.5-*'] };
      setOriginalMap(demo);
      setDraftMap(demo);
      return;
    }
    if (!mgmtCaps) return;
    setLoading(true);
    setError(null);
    try {
      const cfg = await mgmtAdapter.getConfig();
      const map = extractOAuthExcludedMap(cfg);
      setOriginalMap(map);
      setDraftMap(map);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load OAuth excluded models');
    } finally {
      setLoading(false);
    }
  }, [dataMode, mgmtAdapter, mgmtCaps]);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig, connectionVersion]);

  useEffect(() => {
    if (dataMode !== 'live' || !mgmtCaps || !selectedProvider) {
      setChannelModels([]);
      return;
    }
    let cancelled = false;
    mgmtAdapter
      .getChannelModels(selectedProvider)
      .then((res) => {
        if (!cancelled) {
          setChannelModels((res.models ?? []).map((m) => String(m.id ?? '').trim()).filter(Boolean));
        }
      })
      .catch(() => {
        if (!cancelled) setChannelModels([]);
      });
    return () => {
      cancelled = true;
    };
  }, [dataMode, mgmtAdapter, mgmtCaps, selectedProvider]);

  const providers = useMemo(
    () => Array.from(new Set([...OAUTH_CHANNELS, ...Object.keys(draftMap)])).sort(),
    [draftMap]
  );

  const currentRules = draftMap[selectedProvider] ?? [];
  const isDirty = JSON.stringify(draftMap) !== JSON.stringify(originalMap);

  const handleAddPattern = (patternRaw?: string) => {
    const pat = (patternRaw ?? newPattern).trim();
    if (!pat) return;
    setError(null);
    if (currentRules.some((r) => r.toLowerCase() === pat.toLowerCase())) {
      setError(`Exclusion rule "${pat}" already exists for ${selectedProvider}.`);
      return;
    }
    setDraftMap((prev) => ({
      ...prev,
      [selectedProvider]: [...(prev[selectedProvider] ?? []), pat],
    }));
    if (!patternRaw) setNewPattern('');
  };

  const handleRemovePattern = (pat: string) => {
    setDraftMap((prev) => {
      const nextList = (prev[selectedProvider] ?? []).filter((x) => x !== pat);
      return { ...prev, [selectedProvider]: nextList };
    });
  };

  const handleDeleteProvider = (prov: string) => {
    setDraftMap((prev) => {
      const next = { ...prev };
      delete next[prov];
      return next;
    });
  };

  const handleSave = async () => {
    if (dataMode !== 'live') {
      setOriginalMap(draftMap);
      setConfirmOpen(false);
      setNotice('Saved OAuth excluded models in demo preview.');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await mgmtAdapter.putOAuthExcludedModels(draftMap);
      await loadConfig();
      setConfirmOpen(false);
      setNotice('Saved global OAuth excluded models and verified reload.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save OAuth excluded models');
    } finally {
      setSaving(false);
    }
  };

  if (dataMode === 'live' && !mgmtCaps) {
    return (
      <StateNotice
        kind="permission_denied"
        title="Proxy Management Disconnected"
        description="Connect a CLIProxyAPI management key in Settings to edit global OAuth excluded models."
        actionLabel="Open Settings"
        onAction={() => setRoute('settings')}
      />
    );
  }

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
        <Flex direction="column" gap="spacing-half">
          <Text variant="header-2">OAuth Excluded Models (Global Policy)</Text>
          <Text variant="body-1" color="secondary">
            Channel-wide exclusion rules (<span className="cpa-mono">PUT /config/oauth/excluded-models</span>) — distinct from per-credential overrides
          </Text>
        </Flex>
        <Flex gap="spacing-2" wrap="wrap">
          <Button view="outlined" size="s" onClick={() => setRoute('credentials')}>
            Credentials
          </Button>
          <Button view="outlined" size="s" onClick={() => setRoute('oauth-model-alias')}>
            OAuth Model Aliases
          </Button>
          <Button view="outlined" size="s" loading={loading} onClick={() => void loadConfig()}>
            <Icon data={ArrowsRotateLeft} size={14} />
            Reload
          </Button>
          {isDirty && (
            <>
              <Button view="flat" size="s" onClick={() => setDraftMap(originalMap)}>
                Reset Draft
              </Button>
              <Button view="action" size="s" onClick={() => setConfirmOpen(true)}>
                <Icon data={Check} size={14} />
                Preview &amp; Save
              </Button>
            </>
          )}
        </Flex>
      </Flex>

      {error && <Alert theme="danger" title="Validation / Save Error" message={error} />}
      {notice && <Alert theme="success" title={notice} />}

      <div className="cpa-panel">
        <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
          <Flex alignItems="center" gap="spacing-2" wrap="wrap">
            <Select
              label="Provider Channel"
              value={[selectedProvider]}
              onUpdate={(v) => setSelectedProvider(v[0] ?? 'claude')}
              options={providers.map((p) => ({
                value: p,
                content: `${p}${(draftMap[p]?.length ?? 0) > 0 ? ` (${draftMap[p].length})` : ''}`,
              }))}
            />
            <TextInput
              placeholder="Add custom channel..."
              value={customProvider}
              onUpdate={setCustomProvider}
            />
            <Button
              view="outlined"
              size="m"
              disabled={!customProvider.trim()}
              onClick={() => {
                const c = customProvider.trim().toLowerCase();
                if (!c) return;
                setDraftMap((prev) => ({ ...prev, [c]: prev[c] ?? [] }));
                setSelectedProvider(c);
                setCustomProvider('');
              }}
            >
              Add Channel
            </Button>
          </Flex>
          {selectedProvider in draftMap && (
            <Button view="outlined-danger" size="s" onClick={() => handleDeleteProvider(selectedProvider)}>
              <Icon data={TrashBin} size={14} />
              Remove Channel Entry
            </Button>
          )}
        </Flex>

        <Flex gap="spacing-2" alignItems="center" wrap="wrap">
          <div style={{ flex: '1 1 280px' }}>
            <TextInput
              label="Model ID or Wildcard Pattern"
              placeholder="e.g. claude-3-haiku-* or exact model ID"
              value={newPattern}
              onUpdate={setNewPattern}
            />
          </div>
          <Button view="action" size="m" disabled={!newPattern.trim()} onClick={() => handleAddPattern()}>
            <Icon data={Plus} size={14} />
            Add Rule
          </Button>
        </Flex>

        {channelModels.length > 0 && (
          <Flex direction="column" gap="spacing-1">
            <Text variant="caption-2" color="secondary">
              Channel catalog quick-exclude ({channelModels.length} models):
            </Text>
            <Flex gap="spacing-1" wrap="wrap">
              {channelModels.slice(0, 24).map((m) => {
                const excluded = currentRules.includes(m);
                return (
                  <Button
                    key={m}
                    size="xs"
                    view={excluded ? 'outlined-danger' : 'outlined'}
                    onClick={() => (excluded ? handleRemovePattern(m) : handleAddPattern(m))}
                  >
                    {excluded ? `✕ ${m}` : `+ ${m}`}
                  </Button>
                );
              })}
            </Flex>
          </Flex>
        )}

        <ConsoleTable
          data={currentRules.map((rule) => ({ rule }))}
          emptyMessage={`No excluded models configured for "${selectedProvider}".`}
          columns={[
            { id: 'rule', name: 'Excluded Pattern', cell: (r) => <span className="cpa-mono">{r.rule}</span> },
            {
              id: 'kind',
              name: 'Match Type',
              cell: (r) => (
                <Label size="xs" theme={r.rule.includes('*') ? 'warning' : 'info'}>
                  {r.rule.includes('*') ? 'Wildcard' : 'Exact'}
                </Label>
              ),
            },
            {
              id: 'actions',
              name: 'Action',
              cell: (r) => (
                <Button view="flat-danger" size="xs" onClick={() => handleRemovePattern(r.rule)}>
                  <Icon data={TrashBin} size={12} />
                  Remove
                </Button>
              ),
            },
          ]}
        />
      </div>

      <Dialog open={confirmOpen} maxWidth="s" onOpenChange={setConfirmOpen}>
        <Dialog.Header caption="Confirm OAuth Excluded Models Save" />
        <Dialog.Body>
          <Flex direction="column" gap="spacing-2" className="cpa-dialog-body-stack">
            <Text variant="body-1">
              Review the exact OAuth exclusion map to write to CLIProxyAPI (unrelated providers preserved):
            </Text>
            <pre className="cpa-code-editor" style={{ maxHeight: 260, overflow: 'auto', margin: 0, fontSize: 12 }}>
              {JSON.stringify(draftMap, null, 2)}
            </pre>
          </Flex>
        </Dialog.Body>
        <Dialog.Footer
          onClickButtonCancel={() => setConfirmOpen(false)}
          onClickButtonApply={() => void handleSave()}
          propsButtonApply={{ loading: saving }}
          textButtonCancel="Cancel"
          textButtonApply="Save Exclusions"
        />
      </Dialog>
    </Flex>
  );
};

/**
 * 07.1: OAuth Model Alias Editor (`#/auth-files/oauth-model-alias`).
 */
export const OAuthModelAliasScreen: React.FC = () => {
  const { dataMode, mgmtAdapter, mgmtCaps, connectionVersion, setRoute } = useConsole();
  const [originalMap, setOriginalMap] = useState<Record<string, OAuthAliasRule[]>>({});
  const [draftMap, setDraftMap] = useState<Record<string, OAuthAliasRule[]>>({});
  const [selectedChannel, setSelectedChannel] = useState<string>('claude');
  const [channelModels, setChannelModels] = useState<string[]>([]);
  const [upstreamName, setUpstreamName] = useState('');
  const [aliasName, setAliasName] = useState('');
  const [forkFlag, setForkFlag] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadConfig = useCallback(async () => {
    if (dataMode !== 'live') {
      const demo: Record<string, OAuthAliasRule[]> = {
        claude: [{ name: 'claude-sonnet-4-6', alias: 'sonnet-latest', fork: true }],
      };
      setOriginalMap(demo);
      setDraftMap(demo);
      return;
    }
    if (!mgmtCaps) return;
    setLoading(true);
    setError(null);
    try {
      const cfg = await mgmtAdapter.getConfig();
      const map = extractOAuthAliasMap(cfg);
      setOriginalMap(map);
      setDraftMap(map);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load OAuth model aliases');
    } finally {
      setLoading(false);
    }
  }, [dataMode, mgmtAdapter, mgmtCaps]);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig, connectionVersion]);

  useEffect(() => {
    if (dataMode !== 'live' || !mgmtCaps || !selectedChannel) {
      setChannelModels([]);
      return;
    }
    let cancelled = false;
    mgmtAdapter
      .getChannelModels(selectedChannel)
      .then((res) => {
        if (!cancelled) {
          setChannelModels((res.models ?? []).map((m) => String(m.id ?? '').trim()).filter(Boolean));
        }
      })
      .catch(() => {
        if (!cancelled) setChannelModels([]);
      });
    return () => {
      cancelled = true;
    };
  }, [dataMode, mgmtAdapter, mgmtCaps, selectedChannel]);

  const channels = useMemo(
    () => Array.from(new Set([...OAUTH_CHANNELS, ...Object.keys(draftMap)])).sort(),
    [draftMap]
  );

  const currentRules = draftMap[selectedChannel] ?? [];
  const isDirty = JSON.stringify(draftMap) !== JSON.stringify(originalMap);

  const handleAddRule = () => {
    const n = upstreamName.trim();
    const a = aliasName.trim();
    if (!n || !a) {
      setError('Both upstream model name and requested alias are required.');
      return;
    }
    if (currentRules.some((r) => r.alias.toLowerCase() === a.toLowerCase())) {
      setError(`Alias "${a}" already exists in channel "${selectedChannel}".`);
      return;
    }
    setError(null);
    setDraftMap((prev) => ({
      ...prev,
      [selectedChannel]: [...(prev[selectedChannel] ?? []), { name: n, alias: a, fork: forkFlag }],
    }));
    setUpstreamName('');
    setAliasName('');
    setForkFlag(false);
  };

  const handleToggleFork = (idx: number, nextFork: boolean) => {
    setDraftMap((prev) => {
      const list = [...(prev[selectedChannel] ?? [])];
      if (list[idx]) list[idx] = { ...list[idx], fork: nextFork };
      return { ...prev, [selectedChannel]: list };
    });
  };

  const handleDeleteRule = (idx: number) => {
    setDraftMap((prev) => {
      const list = (prev[selectedChannel] ?? []).filter((_, i) => i !== idx);
      return { ...prev, [selectedChannel]: list };
    });
  };

  const handleSave = async () => {
    if (dataMode !== 'live') {
      setOriginalMap(draftMap);
      setConfirmOpen(false);
      setNotice('Saved OAuth model aliases in demo preview.');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await mgmtAdapter.putOAuthModelAlias(draftMap);
      await loadConfig();
      setConfirmOpen(false);
      setNotice('Saved OAuth model aliases and reloaded live config.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save OAuth model aliases');
    } finally {
      setSaving(false);
    }
  };

  if (dataMode === 'live' && !mgmtCaps) {
    return (
      <StateNotice
        kind="permission_denied"
        title="Proxy Management Disconnected"
        description="Connect a CLIProxyAPI management key in Settings to edit OAuth model aliases."
        actionLabel="Open Settings"
        onAction={() => setRoute('settings')}
      />
    );
  }

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
        <Flex direction="column" gap="spacing-half">
          <Text variant="header-2">OAuth Model Aliases</Text>
          <Text variant="body-1" color="secondary">
            Map requested client aliases to upstream OAuth channel models (<span className="cpa-mono">PUT /config/oauth/model-alias</span>) with optional fork exposure
          </Text>
        </Flex>
        <Flex gap="spacing-2" wrap="wrap">
          <Button view="outlined" size="s" onClick={() => setRoute('credentials')}>
            Credentials
          </Button>
          <Button view="outlined" size="s" onClick={() => setRoute('oauth-excluded')}>
            OAuth Excluded Models
          </Button>
          <Button view="outlined" size="s" loading={loading} onClick={() => void loadConfig()}>
            <Icon data={ArrowsRotateLeft} size={14} />
            Reload
          </Button>
          {isDirty && (
            <>
              <Button view="flat" size="s" onClick={() => setDraftMap(originalMap)}>
                Reset Draft
              </Button>
              <Button view="action" size="s" onClick={() => setConfirmOpen(true)}>
                <Icon data={Check} size={14} />
                Preview &amp; Save
              </Button>
            </>
          )}
        </Flex>
      </Flex>

      {error && <Alert theme="danger" title="Alias Validation / Save Error" message={error} />}
      {notice && <Alert theme="success" title={notice} />}

      <div className="cpa-panel">
        <Select
          label="OAuth Channel"
          value={[selectedChannel]}
          onUpdate={(v) => setSelectedChannel(v[0] ?? 'claude')}
          options={channels.map((c) => ({
            value: c,
            content: `${c}${(draftMap[c]?.length ?? 0) > 0 ? ` (${draftMap[c].length})` : ''}`,
          }))}
        />

        <Flex gap="spacing-2" alignItems="center" wrap="wrap">
          <div style={{ flex: '1 1 220px' }}>
            <TextInput
              label="Upstream Model Name"
              placeholder="e.g. claude-sonnet-4-6"
              value={upstreamName}
              onUpdate={setUpstreamName}
            />
          </div>
          <div style={{ flex: '1 1 220px' }}>
            <TextInput
              label="Exposed Alias"
              placeholder="e.g. sonnet-fast"
              value={aliasName}
              onUpdate={setAliasName}
            />
          </div>
          <Switch checked={forkFlag} onUpdate={setForkFlag}>
            Fork (keep original model visible too)
          </Switch>
          <Button view="action" size="m" onClick={handleAddRule}>
            <Icon data={Plus} size={14} />
            Add Alias
          </Button>
        </Flex>

        {upstreamName.trim() && channelModels.length > 0 && !channelModels.includes(upstreamName.trim()) && (
          <Alert
            theme="warning"
            title="Unknown upstream model in channel catalog"
            message={`"${upstreamName.trim()}" was not found in the live ${selectedChannel} channel catalog (${channelModels.length} models). Verify spelling before saving.`}
          />
        )}

        <ConsoleTable
          data={currentRules.map((r, idx) => ({ ...r, idx }))}
          emptyMessage={`No model aliases configured for channel "${selectedChannel}".`}
          columns={[
            { id: 'alias', name: 'Requested Alias', cell: (r) => <span className="cpa-mono">{r.alias}</span> },
            { id: 'name', name: 'Upstream Model', cell: (r) => <span className="cpa-mono">{r.name}</span> },
            {
              id: 'exposure',
              name: 'Model Exposure Preview',
              cell: (r) => (
                <Label size="xs" theme={r.fork ? 'info' : 'warning'}>
                  {r.fork ? `Exposes both "${r.name}" and "${r.alias}"` : `Replaces "${r.name}" with "${r.alias}"`}
                </Label>
              ),
            },
            {
              id: 'fork',
              name: 'Fork',
              cell: (r) => (
                <Switch checked={r.fork} onUpdate={(v) => handleToggleFork(r.idx, v)} />
              ),
            },
            {
              id: 'del',
              name: 'Action',
              cell: (r) => (
                <Button view="flat-danger" size="xs" onClick={() => handleDeleteRule(r.idx)}>
                  <Icon data={TrashBin} size={12} />
                  Delete
                </Button>
              ),
            },
          ]}
        />
      </div>

      <Dialog open={confirmOpen} maxWidth="s" onOpenChange={setConfirmOpen}>
        <Dialog.Header caption="Confirm OAuth Model Aliases Save" />
        <Dialog.Body>
          <Flex direction="column" gap="spacing-2" className="cpa-dialog-body-stack">
            <Text variant="body-1">
              Review the channel alias map before saving (unrelated channels are preserved):
            </Text>
            <pre className="cpa-code-editor" style={{ maxHeight: 260, overflow: 'auto', margin: 0, fontSize: 12 }}>
              {JSON.stringify(draftMap, null, 2)}
            </pre>
          </Flex>
        </Dialog.Body>
        <Dialog.Footer
          onClickButtonCancel={() => setConfirmOpen(false)}
          onClickButtonApply={() => void handleSave()}
          propsButtonApply={{ loading: saving }}
          textButtonCancel="Cancel"
          textButtonApply="Save Aliases"
        />
      </Dialog>
    </Flex>
  );
};
