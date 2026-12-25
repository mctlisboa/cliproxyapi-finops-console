import React, { useMemo, useState } from 'react';
import { Table, useTable } from '@gravity-ui/table';
import {
  getCoreRowModel,
  getSortedRowModel,
  type ColumnDef,
  type SortingState,
} from '@tanstack/react-table';
import { Flex, Text } from '@gravity-ui/uikit';

interface OpsTableProps<TData> {
  data: TData[];
  columns: ColumnDef<TData, unknown>[];
  initialSorting?: SortingState;
  onRowClick?: (row: TData) => void;
  emptyText?: string;
  size?: 's' | 'm';
  minWidth?: number;
}

export function OpsTable<TData>({
  data,
  columns,
  initialSorting = [],
  onRowClick,
  emptyText = 'No records match the active filters.',
  size = 's',
  minWidth = 760,
}: OpsTableProps<TData>) {
  const [sorting, setSorting] = useState<SortingState>(initialSorting);

  const memoColumns = useMemo(() => columns, [columns]);

  const table = useTable<TData>({
    data,
    columns: memoColumns,
    state: { sorting },
    onSortingChange: setSorting,
    enableSorting: true,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
  });

  return (
    <div className="ops-table-scroll">
      <div style={{ minWidth }}>
        <Table
          table={table}
          size={size}
          verticalAlign="middle"
          attributes={{ style: { width: '100%' } }}
          onRowClick={onRowClick ? (row) => onRowClick(row.original) : undefined}
          rowClassName={onRowClick ? () => 'ops-table-row-clickable' : undefined}
          emptyContent={
            <Flex justifyContent="center" alignItems="center" style={{ padding: 'var(--g-spacing-6)' }}>
              <Text variant="body-2" color="secondary">
                {emptyText}
              </Text>
            </Flex>
          }
        />
      </div>
    </div>
  );
}
