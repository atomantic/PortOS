import TabPills, { tabButtonId, tabPanelId } from '../components/ui/TabPills';
import TabbedSectionOutlet from '../components/TabbedSectionOutlet';
import { useEffect, useCallback, useId } from 'react';
import ListLoadError from '../components/ui/ListLoadError';
import useListResource from '../hooks/useListResource';
import { useParams, useNavigate, Link } from '../lib/router/index.js';
import { Wand2, ArrowLeft } from '../components/icons';
import toast from '../components/ui/Toast';
import { getFeatureAgent } from '../services/apiAgents.js';
import { getApps } from '../services/apiApps.js';
import { useSocketResource } from '../hooks/useSocketResource';
import { TABS } from '../components/feature-agents/constants';
import { useValidTab } from '../hooks/useValidTab';
import useFeatureAgentActions, { SHORT_TOASTS } from '../components/feature-agents/useFeatureAgentActions';
import OverviewTab from '../components/feature-agents/OverviewTab';
import ConfigTab from '../components/feature-agents/ConfigTab';
import PageHeader from '../components/PageHeader';
import RunsTab from '../components/feature-agents/RunsTab';
import OutputTab from '../components/feature-agents/OutputTab';
import GitTab from '../components/feature-agents/GitTab';
import PageSkeleton from '../components/ui/PageSkeleton';
import LoadFailedState from '../components/ui/LoadFailedState';
import useRecordTitle from '../hooks/useRecordTitle.js';
import RenderPracticeOffer from '../components/meatspace/post/RenderPracticeOffer.jsx';

const AGENT_EVENTS = ['cos:feature-agent:status', 'cos:feature-agent:run-complete'];

const fetchApps = async () => ((await getApps({ silent: true, view: 'nav' })) || []).filter(app => !app.archived);

// A late action or save response may patch only the record it was requested for,
// and never revive a record that is already null (deleted or not found).
const patchAgentRecord = (prev, targetId, patch) => (prev && prev.id === targetId ? { ...prev, ...patch } : prev);

const fetchAgentRecord = id => getFeatureAgent(id, { silent: true }).catch(err => {
  if (err?.status === 404) return null;
  throw err;
});

export default function FeatureAgentDetail() {
  const tabPrefix = useId();
  const { id } = useParams();
  const navigate = useNavigate();
  const isCreate = !id;
  const activeTab = useValidTab(TABS, 'overview');

  // Only a 404 means the agent is gone (null data); any other failed first read keeps a Retry.
  const matchesAgent = useCallback(payload => payload?.id === id, [id]);
  const { data: agent, loading: agentLoading, error: loadError, refetch, updateData: setAgent } = useSocketResource(
    () => fetchAgentRecord(id),
    { events: AGENT_EVENTS, resourceKey: id, matchesEvent: matchesAgent, enabled: !isCreate }
  );
  const loading = !isCreate && agentLoading;
  useRecordTitle(agent && agent.id === id ? agent.name : undefined);
  const { items: apps, error: appsError, retry: retryApps } = useListResource(fetchApps);

  // A failed background refresh keeps the record on screen and says so.
  useEffect(() => {
    if (loadError && agent) toast.error(`Couldn’t refresh feature agent: ${loadError.message || 'Request failed'}`);
  }, [loadError]);

  const applyAgent = useCallback((targetId, patch) => setAgent(prev => patchAgentRecord(prev, targetId, patch)), [setAgent]);
  const actions = useFeatureAgentActions(applyAgent, SHORT_TOASTS);

  const handleSave = useCallback((saved) => {
    if (isCreate) {
      navigate(`/feature-agents/${saved.id}/overview`);
    } else {
      setAgent(prev => patchAgentRecord(prev, saved?.id, saved));
    }
  }, [isCreate, navigate, setAgent]);

  if (loading) {
    return (
      <PageSkeleton
        header="bar"
        label="Loading agent"
        fullHeight
        padded
        bodyClassName="p-6"
        titleWidthClass="w-56"
        showSubtitle
        subtitleOnMobile
        showAction={false}
        tabs={isCreate ? 0 : TABS.length}
        cards={3}
        sidebar={false}
      />
    );
  }

  if (!isCreate && !agent && loadError) {
    return (
      <div className="flex flex-col h-full items-center justify-center">
        <LoadFailedState title="Couldn’t load this feature agent" hint={loadError.message} onRetry={refetch} />
        <Link to="/feature-agents" className="text-port-accent text-sm hover:underline">Back to list</Link>
      </div>
    );
  }

  if (!isCreate && !agent) {
    return (
      <div className="flex flex-col h-full items-center justify-center">
        <p className="text-port-text-muted">Feature agent not found</p>
        <Link to="/feature-agents" className="text-port-accent text-sm mt-2 hover:underline">Back to list</Link>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full">
      {/* Header */}
      <PageHeader
        leading={
          <Link to="/feature-agents" aria-label="Back to feature agents" className="inline-flex items-center justify-center pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-1.5 text-port-text-muted hover:text-port-text hover:bg-port-border/50 rounded-lg transition-colors">
            <ArrowLeft size={18} />
          </Link>
        }
        icon={Wand2}
        title={isCreate ? 'Create Feature Agent' : agent.name}
        subtitle={!isCreate ? `${agent.id} · ${agent.appId}` : undefined}
        actions={!isCreate && agent?.currentAgentId ? <RenderPracticeOffer /> : null}
      />
      {!isCreate && (
        <TabPills tabs={TABS} activeTab={activeTab} onChange={(tab) => navigate(`/feature-agents/${id}/${tab}`)}
          ariaLabel="Feature agent sections" controlsIdPrefix={tabPrefix} className="shrink-0 min-w-0" />
      )}

      {/* Content */}
      <div className="flex-1 overflow-auto p-6" {...(!isCreate && {
        role: 'tabpanel',
        id: tabPanelId(tabPrefix, activeTab),
        'aria-labelledby': tabButtonId(tabPrefix, activeTab),
      })}>
        <TabbedSectionOutlet
          label={isCreate ? 'Config' : (TABS.find((t) => t.id === activeTab)?.label || activeTab)}
          resetKey={isCreate ? 'create' : `${id ?? ''}:${activeTab}`}
        >
          {appsError && (isCreate || activeTab === 'config') && (
            <ListLoadError what="managed apps" error={appsError} onRetry={retryApps} className="mb-4" />
          )}
          {(isCreate || activeTab === 'config') && (
            <ConfigTab agent={agent} isCreate={isCreate} apps={apps} onSave={handleSave} />
          )}
          {!isCreate && activeTab === 'overview' && (
            <OverviewTab agent={agent} {...actions} />
          )}
          {!isCreate && activeTab === 'runs' && <RunsTab agent={agent} />}
          {!isCreate && activeTab === 'output' && <OutputTab agent={agent} />}
          {!isCreate && activeTab === 'git' && <GitTab agent={agent} />}
        </TabbedSectionOutlet>
      </div>
    </div>
  );
}
