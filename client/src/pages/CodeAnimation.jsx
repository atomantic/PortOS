import { getPageNavTabs } from '../../../server/lib/navManifest.js';
import { buildPageNavTabs } from '../lib/pageNavTabs.js';
import AlbumTrackPicker from '../components/music/AlbumTrackPicker';
import DefaultModelWidget from '../components/models/DefaultModelWidget';
import useDefaultModel from '../hooks/useDefaultModel';
import PageLayout from '../components/PageLayout';
import { Suspense, useEffect, useState } from 'react';
import { FileCode2, Film, Images } from '../components/icons';
import { Navigate, useLocation, useParams, useSearchParams } from '../lib/router/index.js';
import PageHeader from '../components/PageHeader';
import RouteTabsHeader from '../components/ui/RouteTabsHeader';
import PageSkeleton from '../components/ui/PageSkeleton';
import { lazyWithReload } from '../lib/lazyWithReload';
import { useStyleSourceLists } from '../components/media/UniverseMoodBoardPicker';
import { uuidv4 } from '../lib/uuid';
import { safeListStorageKeys, safeReadJsonStorage, safeRemoveStorage, safeWriteJsonStorage } from '../lib/safeStorage';
import AsciiImageLoop from '../components/codeAnimation/AsciiImageLoop';
import BenchmarkTaskPanel from '../components/codeAnimation/BenchmarkTaskPanel';
import BriefInputSection from '../components/codeAnimation/BriefInputSection';
import ReferenceAssetsSection from '../components/codeAnimation/ReferenceAssetsSection';
import GenerationOutputSection from '../components/codeAnimation/GenerationOutputSection';
import useCodeAnimationRunner from '../components/codeAnimation/useCodeAnimationRunner';
import { DRAFT_KEY, isPristineDraft } from '../components/codeAnimation/codeAnimationDraft';

const TABS = buildPageNavTabs(getPageNavTabs('code-animation'), { run: { icon: FileCode2 }, gallery: { icon: Images }, production: { icon: Film } }, 'Code Animation');

const ProductionProjects = lazyWithReload(() => import('../components/codeAnimation/ProductionProjects'));
const CodeAnimationGallery = lazyWithReload(() => import('../components/codeAnimation/CodeAnimationGallery'));

function FastCodeAnimation() {
  const [searchParams] = useSearchParams();
  const routeParams = useParams();
  const jobId = routeParams.jobId || searchParams.get('job') || '';
  const styleLists = useStyleSourceLists();
  const [trackPickerOpen, setTrackPickerOpen] = useState(false);
  const defaultModel = useDefaultModel();
  // Code Animation has no AI Assignment: it runs on exactly what the chip names.
  const selection = { providerId: defaultModel.providerId, model: defaultModel.model, effort: defaultModel.effort };
  const { draft, update, updateFormat, onStyleGrammarChange, options, limits, assets, writer, output } =
    useCodeAnimationRunner({ jobId, draftId: routeParams.draftId, selection });
  const { playableTracks, trackResource, handlePickTrack } = assets;

  return (
    <div className="mx-auto max-w-7xl space-y-4">
      <AsciiImageLoop references={draft.referenceImages} />
      <div className="flex flex-wrap items-center gap-2 text-xs text-gray-500">
        <span>Runs on</span>
        <div className="min-w-0 max-w-full sm:max-w-md"><DefaultModelWidget /></div>
      </div>
      {searchParams.has('gif') && <p className="rounded border border-port-border bg-port-card p-3 text-sm text-port-text">For a GIF, have the code provider design a silent loop of up to 8 seconds with a smooth join. Export frame-exact MP4, then choose Make a GIF below the result.</p>}
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <div className="space-y-4">
          <BenchmarkTaskPanel providerId={selection.providerId} model={selection.model} effort={selection.effort} />
          <BriefInputSection
            draft={draft}
            update={update}
            limits={limits}
            options={options}
            updateFormat={updateFormat}
            styleLists={styleLists}
            onStyleGrammarChange={onStyleGrammarChange}
            writer={writer}
          />
          <ReferenceAssetsSection
            draft={draft}
            limits={limits}
            update={update}
            assets={assets}
            onPickTrack={() => setTrackPickerOpen(true)}
          />
        </div>

        <GenerationOutputSection draft={draft} options={options} output={output} boards={styleLists.boards} />
      </div>
      <AlbumTrackPicker
        open={trackPickerOpen}
        tracks={playableTracks}
        loadState={trackResource.state}
        loadError={trackResource.error}
        onRetry={trackResource.retry}
        onClose={() => setTrackPickerOpen(false)}
        onAdd={([selected]) => {
          if (selected) handlePickTrack(selected);
        }}
        single
        title="Pick soundtrack track"
      />
    </div>
  );
}


// Route-mounted lanes keep inactive galleries and provider calls idle.
function NewCodeAnimation() {
  const { search } = useLocation();
  const [id, setId] = useState(() => new URLSearchParams(search).has('gif') ? uuidv4() : null);
  useEffect(() => {
    if (new URLSearchParams(search).has('gif')) {
      const key = `${DRAFT_KEY}.${id}`;
      if (!safeReadJsonStorage(key, null)) {
        safeWriteJsonStorage(key, {
          format: { durationSeconds: 4, resolution: '720p', fps: 24 },
          styleNotes: 'Make a silent loop. Design the motion and camera so the last frame leads naturally into the first.',
        });
      }
      return;
    }
    // Carry the pre-UUID draft forward without sharing it with future projects.
    const legacy = safeReadJsonStorage(DRAFT_KEY, null);
    if (legacy) {
      const legacyId = uuidv4();
      const key = `${DRAFT_KEY}.${legacyId}`;
      safeWriteJsonStorage(key, legacy);
      if (safeReadJsonStorage(key, null)) {
        safeRemoveStorage(DRAFT_KEY);
        setId(legacyId);
        return;
      }
    }
    const prefix = `${DRAFT_KEY}.`;
    const pristine = [];
    for (const key of safeListStorageKeys()) {
      if (!key?.startsWith(prefix)) continue;
      const stored = safeReadJsonStorage(key, null);
      if (isPristineDraft(stored)) pristine.push({ key, id: key.slice(prefix.length) });
    }
    if (pristine.length) {
      const [first, ...duplicates] = pristine;
      for (const duplicate of duplicates) safeRemoveStorage(duplicate.key);
      setId(first.id);
      return;
    }
    setId(uuidv4());
  }, [search]);
  if (!id) return null;
  return <Navigate to={`/code-animation/drafts/${id}${search}`} replace />;
}

export default function CodeAnimation() {
  const { pathname, search, hash } = useLocation();
  // The bare hub path (sidebar row, old links such as `?job=` and `?gif=1`) opens Run.
  if (pathname === '/code-animation' || pathname === '/code-animation/') return <Navigate to={`/code-animation/run${search}${hash}`} replace />;
  const mode = pathname.startsWith('/code-animation/production')
    ? 'production'
    : pathname === '/code-animation/gallery' || pathname.startsWith('/code-animation/gallery/') ? 'gallery' : 'run';
  return (
    <PageLayout
      header={<PageHeader
        icon={FileCode2}
        title="Code Animation"
        subtitle="Render a still image as an ASCII loop, or use a model to code, preview and export an animated film."
      />}
      navigation={<RouteTabsHeader
        ariaLabel="Animation mode"
        activeTab={mode}
        tabs={TABS}
      />}
    >
      <div className="mx-auto max-w-7xl">
        <Suspense fallback={<PageSkeleton header="none" label="Loading animation workspace" cards={3} sidebar={false} />}>
          {mode === 'production' ? <ProductionProjects /> : mode === 'gallery' ? <CodeAnimationGallery /> : pathname === '/code-animation/run' && !new URLSearchParams(search).get('job') ? <NewCodeAnimation /> : <FastCodeAnimation />}
        </Suspense>
      </div>
    </PageLayout>
  );
}
