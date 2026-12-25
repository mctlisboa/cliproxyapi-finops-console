import React from 'react';
import { Chart, type ChartData } from '@gravity-ui/charts';
import { Flex, Text } from '@gravity-ui/uikit';

interface OpsChartProps {
  data: ChartData;
  height?: number;
  empty?: boolean;
  emptyText?: string;
}

export const OpsChart: React.FC<OpsChartProps> = ({
  data,
  height = 240,
  empty = false,
  emptyText = 'No telemetry data in the selected window.',
}) => {
  if (empty) {
    return (
      <Flex
        alignItems="center"
        justifyContent="center"
        style={{ height, borderRadius: 'var(--g-border-radius-s)' }}
      >
        <Text variant="body-2" color="secondary">
          {emptyText}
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
