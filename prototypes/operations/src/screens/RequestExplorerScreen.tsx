import React, { useMemo, useState } from 'react';
import type { ColumnDef } from '@tanstack/react-table';
import {
  Flex,
  Icon,
  Label,
  Pagination,
  Select,
  Text,
  TextInput,
} from '@gravity-ui/uikit';
import { Magnifier } from '@gravity-ui/icons';
import {
  HARNESSES,
  MODELS,
  PROJECTS,
  formatMs,
  formatNumber,
  formatTimestampShort,
  formatTokensCompact,
  formatUsdMicros,
  type UsageEvent,
} from '@cliproxy-finops/synthetic-data';
import type { OpsStore } from '../state/useOpsStore';
import { OpsTable } from '../components/OpsTable';

const PAGE_SIZE = 25;

export const RequestExplorerScreen: React.FC<{ store: OpsStore }> = ({ store }) => {
  const { snapshot, setSelectedRequest } = store;

  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'ok' | 'failed' | '429' | 'substituted' | 'unpriced' | 'unattributed'>('all');
  const [modelFilter, setModelFilter] = useState<string>('all');
  const [projectFilter, setProjectFilter] = useState<string>('all');
  const [page, setPage] = useState(1);

  const harnessMap = useMemo(() => new Map(HARNESSES.map((h) => [h.id, h.displayName])), []);
  const projectMap = useMemo(() => new Map(PROJECTS.map((p) => [p.id, p.displayName])), []);

  const matched = useMemo(() => {
    const q = query.trim().toLowerCase();
    return [...snapshot.filteredEvents]
      .reverse()
      .filter((e) => {
        if (statusFilter === 'ok' && e.failed) return false;
        if (statusFilter === 'failed' && !e.failed) return false;
        if (statusFilter === '429' && e.httpStatus !== 429) return false;
        if (statusFilter === 'substituted' && !e.isSubstituted) return false;
        if (statusFilter === 'unpriced' && e.pricingStatus !== 'unpriced_model') return false;
        if (statusFilter === 'unattributed' && e.attributionStatus !== 'unattributed') return false;
        if (modelFilter !== 'all' && e.executedModel !== modelFilter) return false;
        if (projectFilter !== 'all' && e.projectId !== projectFilter) return false;
        if (q) {
          const hay = `${e.requestId} ${e.traceId} ${e.executedModel} ${e.requestedAlias} ${e.providerId} ${e.harnessId} ${e.projectId} ${e.clientKeyHash}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
  }, [snapshot.filteredEvents, query, statusFilter, modelFilter, projectFilter]);

  const pageRows = useMemo(() => {
    const start = (page - 1) * PAGE_SIZE;
    return matched.slice(start, start + PAGE_SIZE);
  }, [matched, page]);

  const columns = useMemo<ColumnDef<UsageEvent, unknown>[]>(
    () => [
      {
        id: 'time',
        header: 'Timestamp (UTC)',
        accessorFn: (e) => e.requestedAtMs,
        cell: ({ row }) => (
          <Flex direction="column" gap="spacing-half">
            <Text variant="code-inline-1">{formatTimestampShort(row.original.requestedAtMs)}</Text>
            <Text variant="caption-2" color="secondary" className="ops-mono">{row.original.requestId}</Text>
          </Flex>
        ),
      },
      {
        id: 'status',
        header: 'Status',
        accessorFn: (e) => e.httpStatus,
        cell: ({ row }) => (
          <Flex alignItems="center" gap="spacing-1">
            <Label
              size="xs"
              theme={
                row.original.failed
                  ? row.original.httpStatus === 429
                    ? 'warning'
                    : 'danger'
                  : 'success'
              }
            >
              {row.original.httpStatus}
            </Label>
            {row.original.isSubstituted && <Label size="xs" theme="info">sub</Label>}
          </Flex>
        ),
      },
      {
        id: 'model',
        header: 'Provider / Model',
        accessorFn: (e) => e.executedModel,
        cell: ({ row }) => (
          <Flex direction="column" gap="spacing-half">
            <Text variant="code-inline-1">{row.original.executedModel}</Text>
            <Text variant="caption-2" color="secondary">
              {row.original.providerId} · req:{row.original.requestedAlias}
            </Text>
          </Flex>
        ),
      },
      {
        id: 'harness',
        header: 'Harness / Project',
        accessorFn: (e) => e.harnessId,
        cell: ({ row }) => (
          <Flex direction="column" gap="spacing-half">
            <Text variant="body-2">{harnessMap.get(row.original.harnessId) ?? row.original.harnessId}</Text>
            <Text variant="caption-2" color="secondary">
              {projectMap.get(row.original.projectId) ?? row.original.projectId}
            </Text>
          </Flex>
        ),
      },
      {
        id: 'tokens',
        header: 'Tokens',
        accessorFn: (e) => e.totalTokens,
        cell: ({ row }) => (
          <Flex direction="column" gap="spacing-half">
            <Text variant="body-2" className="ops-num">{formatTokensCompact(row.original.totalTokens)}</Text>
            <Text variant="caption-2" color="secondary" className="ops-num">
              {row.original.tokenQuality === 'missing'
                ? 'missing telemetry'
                : `cache ${formatTokensCompact(row.original.cacheReadTokens)}`}
            </Text>
          </Flex>
        ),
      },
      {
        id: 'latency',
        header: 'Latency / TTFT',
        accessorFn: (e) => e.latencyMs,
        cell: ({ row }) => (
          <Text variant="body-2" className="ops-num">
            {formatMs(row.original.latencyMs)} / {formatMs(row.original.ttftMs)}
          </Text>
        ),
      },
      {
        id: 'cost',
        header: 'API-Equiv',
        accessorFn: (e) => e.apiEquivMicros ?? -1,
        cell: ({ row }) => (
          <Text
            variant="body-2"
            color={row.original.apiEquivMicros === null ? 'warning' : 'primary'}
            className="ops-num"
          >
            {formatUsdMicros(row.original.apiEquivMicros, { decimals: 4 })}
          </Text>
        ),
      },
    ],
    [harnessMap, projectMap]
  );

  return (
    <Flex direction="column" gap="spacing-4">
      <div className="ops-panel">
        <div className="ops-panel-header">
          <Flex alignItems="center" gap="spacing-2" wrap="wrap" style={{ width: '100%' }}>
            <TextInput
              size="s"
              style={{ width: 260 }}
              placeholder="Search request ID, trace, model, key hash…"
              value={query}
              onUpdate={(v) => {
                setQuery(v);
                setPage(1);
              }}
              startContent={<Icon data={Magnifier} size={14} />}
              hasClear
            />

            <Select
              size="s"
              width={160}
              value={[statusFilter]}
              onUpdate={(vals) => {
                setStatusFilter((vals[0] as typeof statusFilter) ?? 'all');
                setPage(1);
              }}
              options={[
                { value: 'all', content: 'All Outcomes' },
                { value: 'ok', content: '200 OK Only' },
                { value: 'failed', content: 'Failed Only' },
                { value: '429', content: 'HTTP 429 Rate Limit' },
                { value: 'substituted', content: 'Model Substituted' },
                { value: 'unpriced', content: 'Unpriced Models' },
                { value: 'unattributed', content: 'Unattributed Keys' },
              ]}
            />

            <Select
              size="s"
              width={185}
              value={[modelFilter]}
              onUpdate={(vals) => {
                setModelFilter(vals[0] ?? 'all');
                setPage(1);
              }}
              options={[
                { value: 'all', content: 'All Models' },
                ...MODELS.map((m) => ({ value: m.id, content: m.id })),
              ]}
            />

            <Select
              size="s"
              width={165}
              value={[projectFilter]}
              onUpdate={(vals) => {
                setProjectFilter(vals[0] ?? 'all');
                setPage(1);
              }}
              options={[
                { value: 'all', content: 'All Projects' },
                ...PROJECTS.map((p) => ({ value: p.id, content: p.displayName })),
              ]}
            />

            <Text variant="caption-2" color="secondary" style={{ marginLeft: 'auto' }} className="ops-num">
              Showing {formatNumber(pageRows.length)} of {formatNumber(matched.length)} requests
            </Text>
          </Flex>
        </div>

        <OpsTable
          data={pageRows}
          columns={columns}
          onRowClick={(ev) => setSelectedRequest(ev)}
          minWidth={920}
        />

        <Flex justifyContent="center" style={{ padding: 'var(--g-spacing-3)' }}>
          <Pagination
            page={page}
            pageSize={PAGE_SIZE}
            total={matched.length}
            onUpdate={(p) => setPage(p)}
          />
        </Flex>
      </div>
    </Flex>
  );
};
