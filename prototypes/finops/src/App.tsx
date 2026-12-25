import React from 'react';
import { Provider } from '@gravity-ui/uikit';
import { useFinOpsStore } from './state/useFinOpsStore';
import { FinShellHeader } from './components/FinShellHeader';
import { FinRequestDrawer } from './components/FinRequestDrawer';
import { FinOverviewScreen } from './screens/FinOverviewScreen';
import {
  FinSubscriptionDetailScreen,
  FinSubscriptionsInventoryScreen,
} from './screens/FinSubscriptionsScreens';
import {
  FinHarnessDetailScreen,
  FinHarnessesInventoryScreen,
} from './screens/FinHarnessesScreens';
import {
  FinFinancialAnalyticsScreen,
  FinLiveBurnScreen,
  FinModelComparisonScreen,
  FinRequestExplorerScreen,
  FinTokenAnalyticsScreen,
} from './screens/FinAnalyticsScreens';
import {
  FinCredentialsScreen,
  FinPluginsScreen,
  FinPricingConfigScreen,
  FinProvidersScreen,
  FinSettingsScreen,
} from './screens/FinControlScreens';

export const App: React.FC = () => {
  const store = useFinOpsStore();

  const renderScreen = () => {
    switch (store.screen) {
      case 'overview':
        return <FinOverviewScreen store={store} />;
      case 'financial':
        return <FinFinancialAnalyticsScreen store={store} />;
      case 'live':
        return <FinLiveBurnScreen store={store} />;
      case 'subscriptions':
        return <FinSubscriptionsInventoryScreen store={store} />;
      case 'subscription-detail':
        return <FinSubscriptionDetailScreen store={store} />;
      case 'harnesses':
        return <FinHarnessesInventoryScreen store={store} />;
      case 'harness-detail':
        return <FinHarnessDetailScreen store={store} />;
      case 'requests':
        return <FinRequestExplorerScreen store={store} />;
      case 'tokens':
        return <FinTokenAnalyticsScreen store={store} />;
      case 'models':
        return <FinModelComparisonScreen store={store} />;
      case 'providers':
        return <FinProvidersScreen store={store} />;
      case 'credentials':
        return <FinCredentialsScreen store={store} />;
      case 'plugins':
        return <FinPluginsScreen store={store} />;
      case 'pricing':
        return <FinPricingConfigScreen store={store} />;
      case 'settings':
        return <FinSettingsScreen store={store} />;
      default:
        return <FinOverviewScreen store={store} />;
    }
  };

  return (
    <Provider theme={store.theme}>
      <div className="fin-app">
        <FinShellHeader store={store} />
        <main className="fin-workspace">{renderScreen()}</main>
        <FinRequestDrawer
          event={store.selectedRequest}
          onClose={() => store.setSelectedRequest(null)}
          onOpenSubscription={store.openSubscriptionDetail}
          onOpenHarness={store.openHarnessDetail}
        />
      </div>
    </Provider>
  );
};
