import { useMemo, useCallback } from 'react';
import { useMatch, useNavigate } from '../lib/router/index.js';
import PageHeader from '../components/PageHeader';
import PageLayout from '../components/PageLayout';
import { Activity, Cpu, Save } from '../components/icons';
import ProcessesTab from '../components/apps/tabs/ProcessesTab';
import toast from '../components/ui/Toast';
import { getApps } from '../services/apiApps.js';
import { saveRuntimeStartupList } from '../services/apiLocalLlm.js';
import { useAsyncAction } from '../hooks/useAsyncAction.js';
import useListResource from '../hooks/useListResource.js';
import ListLoadError from '../components/ui/ListLoadError';
import EmptyState from '../components/EmptyState';
import TabPills, { tabButtonId } from '../components/ui/TabPills';
import { buildPageNavTabs } from '../lib/pageNavTabs.js';
import { getPageNavTabs } from '../../../server/lib/navManifest.js';
import AgentsPage from './AgentsPage';

const TABS = buildPageNavTabs(getPageNavTabs('processes'), {
  pm2: { icon: Activity },
  agents: { icon: Cpu },
}, 'Processes');

export function ProcessesPage() {
  const navigate = useNavigate();
  const agents = useMatch('/devtools/processes/agents');
  const activeTab = agents ? 'agents' : 'pm2';
  const [savePm2List, saving] = useAsyncAction(async () => {
    await saveRuntimeStartupList({ silent: true });
    toast.success('PM2 process list saved');
  });
  return (
    <PageLayout
      header={(
        <PageHeader
          icon={Activity}
          title="Processes"
          actions={agents ? null : (
            <button
              type="button"
              onClick={savePm2List}
              disabled={saving}
              className="port-btn port-btn-primary sm:px-4 flex gap-2 sm:text-base"
            >
              <Save size={16} className={saving ? 'animate-pulse' : ''} />
              {saving ? 'Saving...' : 'PM2 Save'}
            </button>
          )}
        />
      )}
      navigation={(
        <TabPills
          tabs={TABS}
          activeTab={activeTab}
          onChange={(id) => navigate(TABS.find((tab) => tab.id === id).to)}
          ariaLabel="Process views"
          controlsIdPrefix="processes-panel"
          mobileCompact
          className="shrink-0 px-3 sm:px-4"
        />
      )}
      bodyKey={activeTab}
      bodyProps={{
        role: 'tabpanel',
        id: `processes-panel-${activeTab}`,
        'aria-labelledby': tabButtonId('processes-panel', activeTab),
      }}
    >
      {agents ? <AgentsPage /> : <Pm2Processes />}
    </PageLayout>
  );
}

function Pm2Processes() {
  const fetchApps = useCallback(async () => {
    const list = await getApps({ silent: true });
    return Array.isArray(list) ? list : [];
  }, []);
  const appsResource = useListResource(fetchApps);
  const { items: apps, state: appsState, error: appsError, retry: retryApps } = appsResource;

  const managedProcessNames = useMemo(() => {
    const names = new Set();
    apps.forEach(app => {
      (app.pm2ProcessNames || []).forEach(name => names.add(name));
    });
    return names;
  }, [apps]);

  const isPortOSManaged = useCallback((procName) => {
    if (procName.startsWith('portos-')) return true;
    return managedProcessNames.has(procName);
  }, [managedProcessNames]);

  return (
    <div className="space-y-6">
      {appsState === 'error' && (
        <ListLoadError what="managed apps" error={appsError} onRetry={retryApps} />
      )}
      {appsState === 'ready' && apps.length === 0 && (
        <div className="bg-port-card border border-port-border rounded-lg">
          <EmptyState
            icon={Activity}
            headingLevel={2}
            title="No managed apps configured."
            message="Add an app in Apps to track and manage its PM2 processes here."
            messageClassName="max-w-md"
            actionLabel="Manage Apps"
            actionTo="/apps"
          />
        </div>
      )}
      <ProcessesTab filterFn={isPortOSManaged} />
    </div>
  );
}

export default ProcessesPage;
