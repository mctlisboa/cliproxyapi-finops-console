import React, { useMemo, useState } from 'react';
import { Chart, type ChartData } from '@gravity-ui/charts';
import { Table, useTable } from '@gravity-ui/table';
import {
  getCoreRowModel,
  getSortedRowModel,
  type ColumnDef,
  type SortingState,
} from '@tanstack/react-table';
import { Alert, Button, Flex, Label, Loader, Text } from '@gravity-ui/uikit';

export interface SimpleColumn<TData> {
  id: string;
  name: string;
  accessorKey?: keyof TData & string;
  cell?: (row: TData) => React.ReactNode;
}

export interface ConsoleTableProps<TData> {
  data: TData[];
  columns: SimpleColumn<TData>[];
  initialSorting?: SortingState;
  onRowClick?: (row: TData) => void;
  emptyText?: string;
  emptyMessage?: string;
  loading?: boolean;
  size?: 's' | 'm';
  minWidth?: number;
}

export function ConsoleTable<TData>({
  data,
  columns,
  initialSorting = [],
  onRowClick,
  emptyText,
  emptyMessage,
  loading = false,
  size = 's',
  minWidth = 680,
}: ConsoleTableProps<TData>) {
  const [sorting, setSorting] = useState<SortingState>(initialSorting);

  const memoColumns = useMemo<ColumnDef<TData, unknown>[]>(() => {
    return columns.map((col) => {
      return {
        id: col.id,
        header: col.name,
        ...(col.accessorKey ? { accessorKey: col.accessorKey } : {}),
        cell: col.cell
          ? (ctx) => col.cell!(ctx.row.original)
          : col.accessorKey
          ? (ctx) => String((ctx.row.original as Record<string, unknown>)[col.accessorKey!] ?? '')
          : () => '',
      } as ColumnDef<TData, unknown>;
    });
  }, [columns]);

  const table = useTable<TData>({
    data,
    columns: memoColumns,
    state: { sorting },
    onSortingChange: setSorting,
    enableSorting: true,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
  });

  const emptyLabel = emptyMessage ?? emptyText ?? 'No records match the active filter scope.';

  if (loading) {
    return (
      <Flex alignItems="center" justifyContent="center" gap="spacing-2" style={{ padding: 'var(--g-spacing-6)' }}>
        <Loader size="s" />
        <Text variant="body-2" color="secondary">Loading telemetry records…</Text>
      </Flex>
    );
  }

  return (
    <div style={{ overflowX: 'auto', maxWidth: '100%' }}>
      <div style={{ minWidth }}>
        <Table
          table={table}
          size={size}
          verticalAlign="middle"
          attributes={{ style: { width: '100%' } }}
          onRowClick={onRowClick ? (row) => onRowClick(row.original) : undefined}
          rowClassName={onRowClick ? () => 'console-row-clickable' : undefined}
          emptyContent={
            <Flex justifyContent="center" alignItems="center" style={{ padding: 'var(--g-spacing-6)' }}>
              <Text variant="body-2" color="secondary">{emptyLabel}</Text>
            </Flex>
          }
        />
      </div>
    </div>
  );
}

export const ConsoleChart: React.FC<{
  data: ChartData;
  height?: number;
  empty?: boolean;
  loading?: boolean;
  emptyText?: string;
  ariaLabel?: string;
}> = ({
  data,
  height = 240,
  empty = false,
  loading = false,
  emptyText = 'No telemetry data in the selected range.',
  ariaLabel = 'Telemetry chart',
}) => {
  if (loading) {
    return (
      <Flex alignItems="center" justifyContent="center" gap="spacing-2" style={{ height }} role="status" aria-live="polite">
        <Loader size="s" />
        <Text variant="body-2" color="secondary">Rendering chart…</Text>
      </Flex>
    );
  }
  if (empty) {
    return (
      <Flex alignItems="center" justifyContent="center" style={{ height }}>
        <Text variant="body-2" color="secondary">{emptyText}</Text>
      </Flex>
    );
  }
  return (
    <div style={{ height, width: '100%', minWidth: 0 }} role="img" aria-label={ariaLabel} tabIndex={0}>
      <Chart data={data} />
    </div>
  );
};

export type ProvenanceKind =
  | 'provider_reported'
  | 'local_count'
  | 'estimated'
  | 'unknown'
  | 'confirmed_invoice'
  | 'configured_recurring'
  | 'metered_estimated';

export const ProvenanceLabel: React.FC<{
  kind?: ProvenanceKind;
  provenance?: ProvenanceKind;
}> = ({ kind, provenance }) => {
  const val = kind ?? provenance ?? 'unknown';
  switch (val) {
    case 'provider_reported':
      return <Label size="xs" theme="info">Provider-Reported</Label>;
    case 'local_count':
      return <Label size="xs" theme="normal">Local Count</Label>;
    case 'estimated':
      return <Label size="xs" theme="warning">Estimated</Label>;
    case 'confirmed_invoice':
      return <Label size="xs" theme="success">Confirmed</Label>;
    case 'configured_recurring':
      return <Label size="xs" theme="info">Configured Recurring</Label>;
    case 'metered_estimated':
      return <Label size="xs" theme="normal">PAYG Metered</Label>;
    default:
      return <Label size="xs" theme="unknown">Unknown</Label>;
  }
};

export const StateNotice: React.FC<{
  variant?: 'loading' | 'empty' | 'error' | 'stale' | 'partial' | 'permission_denied';
  kind?: 'loading' | 'empty' | 'error' | 'stale' | 'partial' | 'permission_denied';
  title: string;
  message?: string;
  description?: string;
  actionLabel?: string;
  onAction?: () => void;
  secondaryActionLabel?: string;
  onSecondaryAction?: () => void;
}> = ({
  variant,
  kind,
  title,
  message,
  description,
  actionLabel,
  onAction,
  secondaryActionLabel,
  onSecondaryAction,
}) => {
  const v = variant ?? kind ?? 'empty';
  const msg = message ?? description ?? '';
  if (v === 'loading') {
    return (
      <Flex alignItems="center" gap="spacing-2" style={{ padding: 'var(--g-spacing-6)' }}>
        <Loader size="m" />
        <Flex direction="column" gap="spacing-half">
          <Text variant="subheader-2">{title}</Text>
          {msg && <Text variant="body-1" color="secondary">{msg}</Text>}
        </Flex>
      </Flex>
    );
  }
  const theme =
    v === 'error' || v === 'permission_denied'
      ? 'danger'
      : v === 'stale' || v === 'partial'
      ? 'warning'
      : 'info';
  return (
    <Alert
      theme={theme}
      view="outlined"
      title={title}
      message={msg}
      actions={
        (actionLabel && onAction) || (secondaryActionLabel && onSecondaryAction) ? (
          <Flex gap="spacing-2">
            {actionLabel && onAction && (
              <Button size="s" view="outlined" onClick={onAction}>
                {actionLabel}
              </Button>
            )}
            {secondaryActionLabel && onSecondaryAction && (
              <Button size="s" view="flat" onClick={onSecondaryAction}>
                {secondaryActionLabel}
              </Button>
            )}
          </Flex>
        ) : undefined
      }
    />
  );
};
