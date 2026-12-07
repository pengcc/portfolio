import { createRoot } from 'react-dom/client';
import { DashboardView } from './Dashboard';
import { snapshot } from './snapshot';
import { useDashboard } from './useDashboard';
import './styles.css';

function Dashboard() {
  const dashboard = useDashboard();
  return (
    <DashboardView
      state={dashboard.state}
      now={dashboard.now}
      snapshotCapturedAt={snapshot.capturedAt}
      canRefresh={dashboard.canRefresh}
      canLoadMore={dashboard.canLoadMore}
      canFilter={dashboard.canFilter}
      onRefresh={dashboard.refresh}
      onFilters={dashboard.setFilters}
      onLoadMore={dashboard.loadMore}
    />
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('Missing #root element');
createRoot(root).render(<Dashboard />);
