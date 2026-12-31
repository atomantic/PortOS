import { getPageNavTabs } from '../../../server/lib/navManifest.js';
import { buildPageNavTabs } from '../lib/pageNavTabs.js';
import { Link, Navigate, useParams } from '../lib/router/index.js';
import { BookOpen, Bot, Braces, RadioTower } from '../components/icons';
import PageHeader from '../components/PageHeader';
import RouteTabsHeader from '../components/ui/RouteTabsHeader';
import TabbedSectionOutlet from '../components/TabbedSectionOutlet';
import { TabPanel } from '../components/ui/TabPills';
import { getApiCatalog } from '../services/apiSystem.js';
import AgentToolsView from '../components/apiExplorer/AgentToolsView';
import CatalogView from '../components/apiExplorer/CatalogView';
import EventCatalogView from '../components/apiExplorer/EventCatalogView';
import RestReferenceView from '../components/apiExplorer/RestReferenceView';
import useCatalogFetch from '../components/apiExplorer/useCatalogFetch';

const TABS = buildPageNavTabs(
  getPageNavTabs('api-explorer'),
  {
    catalog: { icon: BookOpen },
    rest: { icon: Braces },
    events: { icon: RadioTower },
    tools: { icon: Bot },
  },
  'API Explorer',
);

const VALID_TABS = new Set(TABS.map((tab) => tab.id));

export default function ApiExplorer() {
  const { tab = 'catalog' } = useParams();
  const needsCatalog = tab === 'catalog' || tab === 'rest';
  const {
    data: apiCatalog,
    error: apiCatalogError,
    retrying: apiCatalogRetrying,
    retry: retryCatalog,
  } = useCatalogFetch(() => getApiCatalog({ silent: true }), {
    enabled: needsCatalog,
    retainInFlight: true,
    fallbackError: 'Could not load API catalog.',
  });

  if (!VALID_TABS.has(tab)) return <Navigate to="/api-reference/catalog" replace />;

  // RouteTabsHeader passes no `controlsIdPrefix` (route tabs navigate, they
  // don't reveal a sibling panel already in the DOM — see its own comment), so
  // the panel names itself with its own heading rather than an `aria-labelledby`
  // borrowed from a tab id that doesn't exist (#7420).
  const activeTabLabel = TABS.find((t) => t.id === tab)?.label;

  return (
    <div className="h-full min-h-0 flex flex-col bg-port-bg">
      <PageHeader
        icon={Braces}
        title="API Explorer"
        subtitle="PortOS HTTP, event, and semantic agent contracts"
        actions={<Link to="/settings/api-access" className="inline-flex min-h-[44px] pointer-coarse:min-h-11 sm:min-h-0 items-center text-xs text-port-accent hover:underline">API access settings</Link>}
      />
      <RouteTabsHeader tabs={TABS} activeTab={tab} ariaLabel="API Explorer sections" />
      <TabPanel tabId={tab} isolate={false} aria-labelledby="api-explorer-panel-heading" className="min-h-0 flex-1 overflow-auto">
        <h2 id="api-explorer-panel-heading" className="sr-only">{activeTabLabel}</h2>
        <TabbedSectionOutlet label={activeTabLabel || tab} resetKey={tab}>
          {tab === 'catalog' && (
            <CatalogView
              catalog={apiCatalog}
              error={apiCatalogError}
              onRetry={retryCatalog}
              retrying={apiCatalogRetrying}
            />
          )}
          {tab === 'rest' && (
            <RestReferenceView
              catalog={apiCatalog}
              catalogError={apiCatalogError}
              onRetryCatalog={retryCatalog}
              retryingCatalog={apiCatalogRetrying}
            />
          )}
          {tab === 'events' && <EventCatalogView />}
          {tab === 'tools' && <AgentToolsView />}
        </TabbedSectionOutlet>
      </TabPanel>
    </div>
  );
}
