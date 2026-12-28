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
  Magnifier,
  Pause,
  Play,
  TrashBin,
} from '@gravity-ui/icons';
import { ConsoleTable, StateNotice } from '@cliproxy-finops/ui';
import { useConsole } from '../state/consoleStore';
import { mergeIncrementalLogLines } from '../utils/parityHelpers';

const MAX_BUFFER_LINES = 2000;

interface ErrorLogEntry {
  name: string;
  size?: number;
  modified?: number;
}

/**
 * 15.1 & 15.2: Logs & Error Diagnostics Screen.
 * - Incremental `after`-cursor log tail with bounded ring buffer, deduplication,
 *   pause/resume, auto-scroll, text/method/status/path filters, filtered download,
 *   confirmed Clear (`DELETE /observability/logs`), and distinct disabled vs empty vs access-error states (15.1).
 * - Error files browser (`GET /observability/logs/errors`), bounded preview & download
 *   (`GET /observability/logs/errors/:name`), and exact Request-ID lookup
 *   (`GET /observability/logs/requests/:id`) linked from Request Explorer (15.2).
 */
export const LogsDiagnosticsScreen: React.FC = () => {
  const {
    dataMode,
    mgmtAdapter,
    mgmtCaps,
    connectionVersion,
    selectedLogRequestId,
    clearSelectedLogRequestId,
    setRoute,
  } = useConsole();

  const [tab, setTab] = useState<'tail' | 'errors' | 'request'>(() =>
    selectedLogRequestId ? 'request' : 'tail'
  );

  // Incremental log tail state (15.1)
  const [lines, setLines] = useState<string[]>([]);
  const [afterCursor, setAfterCursor] = useState<number>(0);
  const [paused, setPaused] = useState<boolean>(false);
  const [autoScroll, setAutoScroll] = useState<boolean>(true);
  const [loggingDisabled, setLoggingDisabled] = useState<boolean>(false);
  const [tailLoading, setTailLoading] = useState<boolean>(false);
  const [tailError, setTailError] = useState<string | null>(null);
  const [filterText, setFilterText] = useState('');
  const [methodFilter, setMethodFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const [clearing, setClearing] = useState(false);

  // Error files state (15.2)
  const [errorFiles, setErrorFiles] = useState<ErrorLogEntry[]>([]);
  const [errorFilesLoading, setErrorFilesLoading] = useState(false);
  const [errorFilesErr, setErrorFilesErr] = useState<string | null>(null);
  const [selectedErrorName, setSelectedErrorName] = useState<string | null>(null);
  const [selectedErrorContent, setSelectedErrorContent] = useState<string | null>(null);
  const [selectedErrorTruncated, setSelectedErrorTruncated] = useState(false);
  const [errorContentLoading, setErrorContentLoading] = useState(false);

  // Request-ID lookup state (15.2)
  const [requestIdInput, setRequestIdInput] = useState(selectedLogRequestId ?? '');
  const [requestLogContent, setRequestLogContent] = useState<string | null>(null);
  const [requestLogLoading, setRequestLogLoading] = useState(false);
  const [requestLogError, setRequestLogError] = useState<string | null>(null);

  const logBoxRef = useRef<HTMLPreElement | null>(null);
  const cursorRef = useRef(afterCursor);
  cursorRef.current = afterCursor;

  const fetchNextLogs = useCallback(
    async (reset = false) => {
      if (dataMode !== 'live' || !mgmtCaps) return;
      setTailLoading(true);
      setTailError(null);
      try {
        const prevCursor = reset ? 0 : cursorRef.current;
        const res = await mgmtAdapter.getLogs(prevCursor > 0 ? prevCursor : undefined);
        if (res.disabled === true) {
          setLoggingDisabled(true);
          return;
        }
        setLoggingDisabled(false);
        const incoming = Array.isArray(res.lines) ? res.lines : [];
        const latestTsRaw = res['latest-timestamp'] ?? res.latest_timestamp;
        const nextCursor =
          typeof latestTsRaw === 'number' && Number.isFinite(latestTsRaw) && latestTsRaw > 0
            ? latestTsRaw
            : undefined;
        if (nextCursor !== undefined) {
          setAfterCursor(nextCursor);
        }
        if (reset) {
          setLines(incoming.slice(-MAX_BUFFER_LINES));
        } else if (incoming.length > 0) {
          setLines((prev) =>
            mergeIncrementalLogLines(prev, incoming, {
              previousCursor: prevCursor,
              nextCursor,
              maxLines: MAX_BUFFER_LINES,
            })
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to fetch proxy logs';
        if (/logging.?to.?file|disabled/i.test(msg)) {
          setLoggingDisabled(true);
        } else {
          // Preserve existing buffered lines on transient error!
          setTailError(msg);
        }
      } finally {
        setTailLoading(false);
      }
    },
    [dataMode, mgmtAdapter, mgmtCaps]
  );

  // Initial fetch & reset on server change
  useEffect(() => {
    setLines([]);
    setAfterCursor(0);
    setTailError(null);
    setLoggingDisabled(false);
    setErrorFiles([]);
    setSelectedErrorName(null);
    setSelectedErrorContent(null);
    if (dataMode === 'live' && mgmtCaps) {
      void fetchNextLogs(true);
    }
  }, [connectionVersion, dataMode, mgmtCaps, fetchNextLogs]);

  // Periodic incremental tail while active & unpaused
  useEffect(() => {
    if (dataMode !== 'live' || !mgmtCaps || paused || tab !== 'tail' || loggingDisabled) return;
    const timer = window.setInterval(() => {
      void fetchNextLogs(false);
    }, 4000);
    return () => window.clearInterval(timer);
  }, [dataMode, mgmtCaps, paused, tab, loggingDisabled, fetchNextLogs]);

  useEffect(() => {
    if (autoScroll && logBoxRef.current) {
      logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
    }
  }, [lines, autoScroll]);

  const loadErrorFiles = useCallback(async () => {
    if (dataMode !== 'live' || !mgmtCaps) return;
    setErrorFilesLoading(true);
    setErrorFilesErr(null);
    try {
      const res = await mgmtAdapter.listErrorLogs();
      setErrorFiles(res.files ?? []);
    } catch (err) {
      setErrorFilesErr(err instanceof Error ? err.message : 'Failed to list error log files');
    } finally {
      setErrorFilesLoading(false);
    }
  }, [dataMode, mgmtAdapter, mgmtCaps]);

  useEffect(() => {
    if (tab === 'errors' && dataMode === 'live' && mgmtCaps) {
      void loadErrorFiles();
    }
  }, [tab, dataMode, mgmtCaps, loadErrorFiles]);

  const handleLookupRequestLog = useCallback(
    async (reqId: string) => {
      const clean = reqId.trim();
      if (!clean || dataMode !== 'live' || !mgmtCaps) return;
      setRequestLogLoading(true);
      setRequestLogError(null);
      setRequestLogContent(null);
      try {
        const text = await mgmtAdapter.getRequestLog(clean);
        setRequestLogContent(text.length > 200_000 ? `${text.slice(0, 200_000)}\n\n... [truncated for browser preview]` : text);
      } catch (err) {
        setRequestLogError(
          err instanceof Error
            ? err.message
            : 'Request log not found (ensure observability.logs.request-log is enabled on the matching proxy).'
        );
      } finally {
        setRequestLogLoading(false);
      }
    },
    [dataMode, mgmtAdapter, mgmtCaps]
  );

  // Honor deep link from Request Explorer (`#/logs?request_id=...`)
  useEffect(() => {
    if (selectedLogRequestId) {
      setTab('request');
      setRequestIdInput(selectedLogRequestId);
      if (dataMode === 'live' && mgmtCaps) {
        void handleLookupRequestLog(selectedLogRequestId);
      }
      clearSelectedLogRequestId();
    }
  }, [selectedLogRequestId, dataMode, mgmtCaps, handleLookupRequestLog, clearSelectedLogRequestId]);

  const handlePreviewErrorFile = async (name: string) => {
    setSelectedErrorName(name);
    setErrorContentLoading(true);
    setSelectedErrorContent(null);
    setSelectedErrorTruncated(false);
    try {
      const text = await mgmtAdapter.getErrorLog(name);
      if (text.length > 150_000) {
        setSelectedErrorContent(text.slice(0, 150_000));
        setSelectedErrorTruncated(true);
      } else {
        setSelectedErrorContent(text);
      }
    } catch (err) {
      setSelectedErrorContent(`Error loading "${name}": ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setErrorContentLoading(false);
    }
  };

  const handleDownloadErrorFile = async (name: string) => {
    try {
      const text = await mgmtAdapter.getErrorLog(name);
      const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setErrorFilesErr(err instanceof Error ? err.message : 'Download failed');
    }
  };

  const filteredLines = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    return lines.filter((line) => {
      if (q && !line.toLowerCase().includes(q)) return false;
      if (methodFilter !== 'all' && !line.includes(` ${methodFilter} `) && !line.includes(`"${methodFilter}`)) {
        return false;
      }
      if (statusFilter === '2xx' && !/\b2\d\d\b/.test(line)) return false;
      if (statusFilter === '4xx' && !/\b4\d\d\b/.test(line)) return false;
      if (statusFilter === '5xx' && !/\b5\d\d\b/.test(line)) return false;
      return true;
    });
  }, [lines, filterText, methodFilter, statusFilter]);

  const handleExportFiltered = () => {
    const blob = new Blob([filteredLines.join('\n')], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `cliproxyapi-logs-filtered-${new Date().toISOString().replace(/[:.]/g, '-')}.log`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleConfirmClearLogs = async () => {
    setClearing(true);
    try {
      await mgmtAdapter.clearLogs();
      setLines([]);
      setAfterCursor(0);
      setClearConfirmOpen(false);
    } catch (err) {
      setTailError(err instanceof Error ? err.message : 'Failed to clear logs');
    } finally {
      setClearing(false);
    }
  };

  if (dataMode === 'live' && !mgmtCaps) {
    return (
      <StateNotice
        kind="permission_denied"
        title="Proxy Management Disconnected"
        description="Connect a CLIProxyAPI management key in Settings to inspect live proxy logs, error files, and per-request diagnostic logs."
        actionLabel="Open Settings"
        onAction={() => setRoute('settings')}
      />
    );
  }

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
        <Flex direction="column" gap="spacing-half">
          <Text variant="header-2">Logs &amp; Error Diagnostics</Text>
          <Text variant="body-1" color="secondary">
            Incremental log tail (<span className="cpa-mono">after</span> cursor), error log files, and exact request-ID forensic lookup
          </Text>
        </Flex>
        <SegmentedRadioGroup size="s" value={tab} onUpdate={(v) => setTab(v as 'tail' | 'errors' | 'request')}>
          <SegmentedRadioGroup.Option value="tail">Live Tail ({filteredLines.length})</SegmentedRadioGroup.Option>
          <SegmentedRadioGroup.Option value="errors">Error Files ({errorFiles.length})</SegmentedRadioGroup.Option>
          <SegmentedRadioGroup.Option value="request">Request-ID Lookup</SegmentedRadioGroup.Option>
        </SegmentedRadioGroup>
      </Flex>

      {mgmtCaps?.v0DeprecationWarning && (
        <Alert
          theme="warning"
          title="Legacy /v0/management API Detected"
          message="Upstream CLIProxyAPI retires /v0/management on January 1, 2027. Upgrade CLIProxyAPI to v8.x for /v8/management support."
        />
      )}

      {tab === 'tail' && (
        <div className="cpa-panel">
          <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
            <Flex alignItems="center" gap="spacing-2" wrap="wrap" style={{ flex: '1 1 320px' }}>
              <div style={{ minWidth: 200, flex: '1 1 200px' }}>
                <TextInput
                  size="s"
                  placeholder="Filter logs by text, path, or request ID…"
                  value={filterText}
                  onUpdate={setFilterText}
                  hasClear
                />
              </div>
              <Select
                size="s"
                value={[methodFilter]}
                onUpdate={(v) => setMethodFilter(v[0] ?? 'all')}
                options={[
                  { value: 'all', content: 'All methods' },
                  { value: 'POST', content: 'POST' },
                  { value: 'GET', content: 'GET' },
                  { value: 'PUT', content: 'PUT' },
                  { value: 'DELETE', content: 'DELETE' },
                ]}
              />
              <Select
                size="s"
                value={[statusFilter]}
                onUpdate={(v) => setStatusFilter(v[0] ?? 'all')}
                options={[
                  { value: 'all', content: 'All statuses' },
                  { value: '2xx', content: '2xx' },
                  { value: '4xx', content: '4xx' },
                  { value: '5xx', content: '5xx' },
                ]}
              />
            </Flex>
            <Flex alignItems="center" gap="spacing-2" wrap="wrap">
              <Switch checked={autoScroll} onUpdate={setAutoScroll}>Auto-scroll</Switch>
              <Button view="outlined" size="s" onClick={() => setPaused((p) => !p)}>
                <Icon data={paused ? Play : Pause} size={12} />
                {paused ? 'Resume' : 'Pause'}
              </Button>
              <Button view="outlined" size="s" loading={tailLoading} onClick={() => void fetchNextLogs(false)}>
                <Icon data={ArrowsRotateLeft} size={12} />
                Poll Now
              </Button>
              <Button view="outlined" size="s" disabled={filteredLines.length === 0} onClick={handleExportFiltered}>
                <Icon data={ArrowDownToLine} size={12} />
                Export Filtered
              </Button>
              <Button view="outlined-danger" size="s" onClick={() => setClearConfirmOpen(true)}>
                <Icon data={TrashBin} size={12} />
                Clear Logs
              </Button>
            </Flex>
          </Flex>

          {loggingDisabled && (
            <Alert
              theme="info"
              title="File logging is currently disabled on CLIProxyAPI"
              message="Enable observability.logs.logging-to-file in Config to stream server logs here."
              actions={<Alert.Action onClick={() => setRoute('config')}>Open Config</Alert.Action>}
            />
          )}
          {tailError && (
            <Alert
              theme="warning"
              title="Transient log fetch error (buffered lines preserved)"
              message={tailError}
            />
          )}

          <pre
            ref={logBoxRef}
            className="cpa-code-editor"
            style={{ minHeight: 320, maxHeight: 520, overflow: 'auto', margin: 0 }}
          >
            {filteredLines.length > 0
              ? filteredLines.join('\n')
              : loggingDisabled
              ? 'Logging disabled on proxy.'
              : 'No log lines buffered yet.'}
          </pre>
        </div>
      )}

      {tab === 'errors' && (
        <div className="cpa-panel">
          <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
            <Text variant="subheader-2">Upstream Error Log Files</Text>
            <Button view="outlined" size="s" loading={errorFilesLoading} onClick={() => void loadErrorFiles()}>
              <Icon data={ArrowsRotateLeft} size={12} />
              Refresh List
            </Button>
          </Flex>
          {errorFilesErr && <Alert theme="danger" title="Error files unavailable" message={errorFilesErr} />}
          <ConsoleTable
            data={errorFiles}
            loading={errorFilesLoading && errorFiles.length === 0}
            emptyMessage="No error log files recorded (requires request-log or error logging enabled)."
            columns={[
              { id: 'name', name: 'File Name', cell: (r) => <span className="cpa-mono">{r.name}</span> },
              {
                id: 'size',
                name: 'Size',
                cell: (r) => <span className="cpa-mono">{r.size != null ? `${r.size} B` : '—'}</span>,
              },
              {
                id: 'actions',
                name: 'Actions',
                cell: (r) => (
                  <Flex gap="spacing-1">
                    <Button view="outlined" size="xs" onClick={() => void handlePreviewErrorFile(r.name)}>
                      Preview
                    </Button>
                    <Button view="outlined" size="xs" onClick={() => void handleDownloadErrorFile(r.name)}>
                      <Icon data={ArrowDownToLine} size={12} />
                      Download
                    </Button>
                  </Flex>
                ),
              },
            ]}
          />
          {selectedErrorName && (
            <Flex direction="column" gap="spacing-2">
              <Flex alignItems="center" justifyContent="space-between">
                <Text variant="subheader-1" className="cpa-mono">
                  Preview: {selectedErrorName}
                </Text>
                {selectedErrorTruncated && <Label size="xs" theme="warning">Truncated at 150 KB — use Download for full file</Label>}
              </Flex>
              <pre className="cpa-code-editor" style={{ maxHeight: 360, overflow: 'auto', margin: 0 }}>
                {errorContentLoading ? 'Loading error log…' : selectedErrorContent ?? ''}
              </pre>
            </Flex>
          )}
        </div>
      )}

      {tab === 'request' && (
        <div className="cpa-panel">
          <Text variant="subheader-2">Exact Request-ID Diagnostic Lookup</Text>
          <Text variant="caption-2" color="secondary">
            Fetches raw proxy diagnostic log for a specific request ID on demand (<span className="cpa-mono">GET /observability/logs/requests/:id</span>). Available only when <span className="cpa-mono">observability.logs.request-log</span> is enabled on the connected proxy.
          </Text>
          <Flex gap="spacing-2" alignItems="center" wrap="wrap">
            <div style={{ flex: '1 1 300px' }}>
              <TextInput
                placeholder="Enter exact request ID…"
                value={requestIdInput}
                onUpdate={setRequestIdInput}
              />
            </div>
            <Button
              view="action"
              size="m"
              loading={requestLogLoading}
              disabled={!requestIdInput.trim()}
              onClick={() => void handleLookupRequestLog(requestIdInput)}
            >
              <Icon data={Magnifier} size={14} />
              Fetch Request Log
            </Button>
          </Flex>
          {requestLogError && <Alert theme="warning" title="Request log unavailable" message={requestLogError} />}
          {requestLogContent !== null && (
            <pre className="cpa-code-editor" style={{ maxHeight: 420, overflow: 'auto', margin: 0 }}>
              {requestLogContent}
            </pre>
          )}
        </div>
      )}

      <Dialog open={clearConfirmOpen} onOpenChange={setClearConfirmOpen}>
        <Dialog.Header caption="Confirm Clear Proxy Logs" />
        <Dialog.Body>
          <Text variant="body-1">
            Delete buffered server logs on CLIProxyAPI (<span className="cpa-mono">DELETE /observability/logs</span>)? Cancelling performs zero writes.
          </Text>
        </Dialog.Body>
        <Dialog.Footer
          onClickButtonCancel={() => setClearConfirmOpen(false)}
          onClickButtonApply={() => void handleConfirmClearLogs()}
          propsButtonApply={{ loading: clearing, view: 'outlined-danger' }}
          textButtonCancel="Cancel"
          textButtonApply="Clear Server Logs"
        />
      </Dialog>
    </Flex>
  );
};
