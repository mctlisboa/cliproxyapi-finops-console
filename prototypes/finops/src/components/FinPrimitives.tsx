import React, { useMemo, useState } from 'react';
import { Chart, type ChartData } from '@gravity-ui/charts';
import { Table, useTable } from '@gravity-ui/table';
import {
  getCoreRowModel,
  getSortedRowModel,
  type ColumnDef,
  type SortingState,
} from '@tanstack/react-table';
import { Flex, Text } from '@gravity-ui/uikit';

export const FinChart: React.FC<{ data: ChartData; height?: number; empty?: boolean }> = ({
  data,
  height = 250,
  empty = false,
}) => {
  if (empty) {
    return (
      <Flex alignItems="center" justifyContent="center" style={{ height }}>
        <Text variant="body-2" color="secondary">
          No financial telemetry in the selected window.
        </Text>
      </Flex>
    );
  }
  return (
    <div style={{ height, width: '100%', minWidth: 0 }}>
      <Chart data={data} />
    </div>
  );
};

interface FinTableProps<TData> {
  data: TData[];
  columns: ColumnDef<TData, unknown>[];
  initialSorting?: SortingState;
  onRowClick?: (row: TData) => void;
  minWidth?: number;
  size?: 's' | 'm';
}

export function FinTable<TData>({
  data,
  columns,
  initialSorting = [],
  onRowClick,
  minWidth = 760,
  size = 'm',
}: FinTableProps<TData>) {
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
    <div className="fin-table-scroll">
      <div style={{ minWidth }}>
        <Table
          table={table}
          size={size}
          verticalAlign="middle"
          attributes={{ style: { width: '100%' } }}
          onRowClick={onRowClick ? (row) => onRowClick(row.original) : undefined}
          rowClassName={onRowClick ? () => 'fin-row-click' : undefined}
          emptyContent={
            <Flex justifyContent="center" alignItems="center" style={{ padding: 'var(--g-spacing-6)' }}>
              <Text variant="body-2" color="secondary">
                No matching records.
              </Text>
            </Flex>
          }
        />
      </div>
    </div>
  );
}
