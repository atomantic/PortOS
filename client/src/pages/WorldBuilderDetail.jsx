import { useState } from 'react';
import { Link, useNavigate, useParams } from '../lib/router/index.js';
import { Activity, ArrowLeft, Boxes, Clapperboard, Images, Mountain, SlidersHorizontal } from '../components/icons';
import BlenderModelReadiness from '../components/blenderModels/BlenderModelReadiness.jsx';
import PageHeader from '../components/PageHeader';
import PageLayout from '../components/PageLayout';
import ListLoadError from '../components/ui/ListLoadError';
import PageSkeleton from '../components/ui/PageSkeleton';
import TabPills, { TabPanel } from '../components/ui/TabPills';
import UnsavedChangesConfirm from '../components/ui/UnsavedChangesConfirm';
import WorldConceptsTab from '../components/worldBuilder/WorldConceptsTab.jsx';
import WorldOverviewTab from '../components/worldBuilder/WorldOverviewTab.jsx';
import WorldRunsTab from '../components/worldBuilder/WorldRunsTab.jsx';
import WorldSceneTab from '../components/worldBuilder/WorldSceneTab.jsx';
import WorldDirectTab from '../components/worldBuilder/WorldDirectTab.jsx';
import WorldAgentNotice from '../components/worldBuilder/WorldAgentNotice.jsx';
import { useModelLifecycle } from '../hooks/useModelLifecycle';
import useRecordTitle from '../hooks/useRecordTitle.js';
import useUnsavedChangesGuard from '../hooks/useUnsavedChangesGuard.js';
import { useValidTab } from '../hooks/useValidTab';
import { WORLD_BUILDER_TABS, WORLD_PROJECT_EVENTS, hasUnsentBrief, overviewEdited, worldProjectPath } from '../lib/worldBuilder.js';
import { getWorldProject } from '../services/apiWorldBuilder.js';

const ICONS = { overview: SlidersHorizontal, concepts: Images, scene: Mountain, direct: Clapperboard, runs: Activity };
const NO_BRIEFS = { concept: '', animate: '', direct: '' };
const TABS = WORLD_BUILDER_TABS.map(({ id, label }) => ({ id, label, icon: ICONS[id] }));

/** One World Project (`/world-builder/:id/:tab?`). */
export default function WorldBuilderDetail() {
  const { id } = useParams();
  return <WorldProjectPage key={id} id={id} />;
}

function WorldProjectPage({ id }) {
  const navigate = useNavigate();
  const tab = useValidTab(WORLD_BUILDER_TABS, 'overview');
  const { data: project, error, loading, refetch, updateData } = useModelLifecycle(id, getWorldProject, { events: WORLD_PROJECT_EVENTS });
  // Unsaved edits live here so they survive a tab switch: Overview's fields, Direct's shots and lights, and each agent brief.
  const [draft, setDraft] = useState({});
  const [direction, setDirection] = useState(null);
  const [briefs, setBriefs] = useState(NO_BRIEFS);
  const briefProps = (kind) => ({ brief: briefs[kind], setBrief: (text) => setBriefs((current) => ({ ...current, [kind]: text })) });
  useRecordTitle(project?.name);
  // Leaving the world would drop these edits, so it asks first; a tab of the same world keeps them.
  const unsaved = project ? [overviewEdited(project, draft) && 'Overview fields', direction && 'shots and lights',
    hasUnsentBrief(project, briefs) && 'agent briefs'].filter(Boolean) : [];
  const leaveGuard = useUnsavedChangesGuard(unsaved.length > 0, { scopePath: worldProjectPath(id) });
  const discardEdits = () => { setDraft({}); setDirection(null); setBriefs(NO_BRIEFS); };
  const back = <Link to="/world-builder" className="port-btn port-btn-secondary"><ArrowLeft size={14} aria-hidden="true" /> All projects</Link>;

  if (!project) {
    if (loading) return <PageSkeleton header="bar" label="Loading World Project" tabs={TABS.length} sidebar={false} />;
    return (
      <PageLayout header={<PageHeader icon={Boxes} title="World Project" actions={back} />}>
        {error ? <ListLoadError what="this project" error={error} onRetry={refetch} /> : <p className="text-sm text-port-text-muted">This project no longer exists.</p>}
      </PageLayout>
    );
  }

  return (
    <PageLayout
      header={(
        <>
          <PageHeader icon={Boxes} title={project.name} subtitle="World Builder" actions={back} />
          <div className="shrink-0 px-3 py-1.5 sm:px-4"><BlenderModelReadiness tool={project.tool} />
            <UnsavedChangesConfirm guard={leaveGuard} question={`Leave and discard your unsaved ${unsaved.join(' and ')}?`}
              label={`Discard unsaved changes to ${project.name}`} onDiscard={() => { discardEdits(); leaveGuard.proceed(); }} />
          </div>
        </>
      )}
      navigation={<TabPills tabs={TABS} activeTab={tab} onChange={(next) => navigate(worldProjectPath(id, next))} mobileCompact ariaLabel="World Project" controlsIdPrefix="world-project-panel" />}
      isolateBody={false}
    >
      {error && <ListLoadError className="mb-3" what="the latest state. What is shown may be out of date" error={error} onRetry={refetch} />}
      <WorldAgentNotice project={project} onSaved={updateData} />
      <TabPanel prefix="world-project-panel" tabId={tab} className="min-w-0">
        {tab === 'concepts'
          ? <WorldConceptsTab project={project} {...briefProps('concept')} onSaved={updateData} />
          : tab === 'runs'
            ? <WorldRunsTab project={project} onSaved={updateData} />
            : tab === 'scene'
              ? <WorldSceneTab project={project} {...briefProps('animate')} onSaved={updateData} />
              : tab === 'direct'
                ? <WorldDirectTab project={project} draft={direction} setDraft={setDirection} {...briefProps('direct')} onSaved={updateData} />
                : <WorldOverviewTab project={project} draft={draft} setDraft={setDraft} onSaved={updateData}
                  onDeleted={() => { discardEdits(); navigate('/world-builder'); }} />}
      </TabPanel>
    </PageLayout>
  );
}
