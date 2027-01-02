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
import WorldAssetsTab from '../components/worldBuilder/WorldAssetsTab.jsx';
import WorldOverviewTab from '../components/worldBuilder/WorldOverviewTab.jsx';
import WorldRunsTab from '../components/worldBuilder/WorldRunsTab.jsx';
import { placesEdited } from '../components/worldBuilder/WorldPlacements.jsx';
import { beatsEdited } from '../components/worldBuilder/WorldSceneBeats.jsx';
import WorldSceneWorkspace from '../components/worldBuilder/WorldSceneWorkspace.jsx';
import WorldAgentNotice from '../components/worldBuilder/WorldAgentNotice.jsx';
import { useModelLifecycle } from '../hooks/useModelLifecycle';
import { useSocketEvent } from '../hooks/useSocketEvent';
import useRecordTitle from '../hooks/useRecordTitle.js';
import useUnsavedChangesGuard from '../hooks/useUnsavedChangesGuard.js';
import { useValidTab } from '../hooks/useValidTab';
import { WORLD_BUILDER_TABS, WORLD_PROJECT_EVENTS, hasUnsentBrief, overviewEdited, worldProjectPath } from '../lib/worldBuilder.js';
import { getWorldProject } from '../services/apiWorldBuilder.js';

const ICONS = { settings: SlidersHorizontal, assets: Images, scene: Mountain, direct: Clapperboard, runs: Activity };
const NO_BRIEFS = { concept: '', assemble: '', animate: '', direct: '' };
const TABS = WORLD_BUILDER_TABS.map(({ id, label }) => ({ id, label, icon: ICONS[id] }));

/** One World Project (`/world-builder/:id/:tab?`). */
export default function WorldBuilderDetail() {
  const { id } = useParams();
  return <WorldProjectPage key={id} id={id} />;
}

function WorldProjectPage({ id }) {
  const navigate = useNavigate();
  const tab = useValidTab(WORLD_BUILDER_TABS, 'assets');
  const { data: project, error, loading, refetch, updateData } = useModelLifecycle(id, getWorldProject, { events: WORLD_PROJECT_EVENTS });
  const refreshItem = ({ ingredientId }) => {
    if (project?.conceptItems?.some((ref) => ref.item?.id === ingredientId)) refetch();
  };
  useSocketEvent('catalog:primitive-changed', refreshItem);
  useSocketEvent('catalog:assets-changed', refreshItem);
  useSocketEvent('blender-model:changed', ({ id: modelId }) => {
    if (project?.concepts?.some((ref) => ref.blenderModelId === modelId)) refetch();
  });
  const [adding, setAdding] = useState({});
  const saved = (next) => updateData((current) => current?.updatedAt > next.updatedAt ? current : next, { reconcilePending: true });
  // Unsaved edits live here so they survive a tab switch: settings, places, what happens, shots, lights, items and instructions.
  const [draft, setDraft] = useState({});
  const [itemDrafts, setItemDrafts] = useState({});
  const [direction, setDirection] = useState(null);
  const [places, setPlaces] = useState(null);
  const [beats, setBeats] = useState(null);
  const [briefs, setBriefs] = useState(NO_BRIEFS);
  const briefProps = (kind) => ({ brief: briefs[kind], setBrief: (text) => setBriefs((current) => ({ ...current, [kind]: text })) });
  useRecordTitle(project?.name);
  // Leaving the world would drop these edits, so it asks first; a tab of the same world keeps them.
  const unsaved = project ? [overviewEdited(project, draft) && 'settings', placesEdited(places) && 'places', beatsEdited(beats) && 'times', direction && 'shots and lights',
    hasUnsentBrief(project, briefs) && 'instructions', Object.values(adding).some((item) => Object.values(item || {}).some(Boolean)) && 'new item',
    project.conceptItems?.some((c) => itemDrafts[c.catalogId]) && 'item details'].filter(Boolean) : [];
  const leaveGuard = useUnsavedChangesGuard(unsaved.length > 0, { scopePath: worldProjectPath(id) });
  const discardEdits = () => { setDraft({}); setDirection(null); setPlaces(null); setBeats(null); setBriefs(NO_BRIEFS); setAdding({}); setItemDrafts({}); };
  const back = <Link to="/world-builder" className="port-btn port-btn-secondary"><ArrowLeft size={14} aria-hidden="true" /> All worlds</Link>;

  if (!project) {
    if (loading) return <PageSkeleton header="bar" label="Loading World Builder" tabs={TABS.length} sidebar={false} />;
    return (
      <PageLayout header={<PageHeader icon={Boxes} title="World Builder" actions={back} />}>
        {error ? <ListLoadError what="this world" error={error} onRetry={refetch} /> : <p className="text-sm text-port-text-muted">This world no longer exists.</p>}
      </PageLayout>
    );
  }

  return (
    <PageLayout
      header={(
        <>
          <PageHeader icon={Boxes} title={project.name} subtitle="World Builder" actions={back} />
          <div className="shrink-0 px-3 py-1.5 sm:px-4"><BlenderModelReadiness quiet tool={project.tool} onReady={refetch} />
            <UnsavedChangesConfirm guard={leaveGuard} question={`Leave and discard your unsaved ${unsaved.join(' and ')}?`}
              label={`Discard unsaved changes to ${project.name}`} onDiscard={() => { discardEdits(); leaveGuard.proceed(); }} />
          </div>
        </>
      )}
      navigation={<TabPills tabs={TABS} activeTab={tab} onChange={(next) => navigate(worldProjectPath(id, next))} ariaLabel="World Builder" controlsIdPrefix="world-project-panel" />}
      isolateBody={false}
    >
      {error && <ListLoadError className="mb-3" what="the latest state. What is shown may be out of date" error={error} onRetry={refetch} />}
      <WorldAgentNotice project={project} onSaved={saved} />
      <TabPanel prefix="world-project-panel" tabId={tab} className="min-w-0">
        {tab === 'assets'
          ? <WorldAssetsTab refresh={refetch} project={project} adding={adding} setAdding={setAdding} itemDrafts={itemDrafts} setItemDrafts={setItemDrafts} {...briefProps('concept')} changeProps={briefProps} onSaved={saved} />
          : tab === 'runs'
            ? <WorldRunsTab project={project} onSaved={saved} />
            : tab === 'scene' || tab === 'direct'
              ? <WorldSceneWorkspace tab={tab} project={project} layout={briefProps('assemble')} places={{ draft: places, setDraft: setPlaces }} action={briefProps('animate')} times={{ draft: beats, setDraft: setBeats }}
                direction={direction} setDirection={setDirection} directBrief={briefProps('direct')} onSaved={saved} />
                : <WorldOverviewTab project={project} draft={draft} setDraft={setDraft} onSaved={saved}
                  onDeleted={() => { discardEdits(); navigate('/world-builder'); }} />}
      </TabPanel>
    </PageLayout>
  );
}
