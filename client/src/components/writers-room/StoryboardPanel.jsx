import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from '../../lib/router/index.js';
import {
  Clapperboard, Loader2, Users, MapPin as MapPinIcon,
  ListTree, SlidersHorizontal, Package,
} from '../icons';
import ListLoadError from '../ui/ListLoadError';
import toast from '../ui/Toast';
import {
  listWritersRoomAnalyses,
  getWritersRoomAnalysis,
} from '../../services/apiWritersRoom';
import { getSettings, patchSettingsSlice } from '../../services/apiSystem';
import { listImageModels, listImageStylePresets } from '../../services/apiImageVideo';
import { deriveAvailableBackends } from '../../lib/imageGenBackends';
import useListResource from '../../hooks/useListResource';
import useMounted from '../../hooks/useMounted';
import MediaSettingsDrawer from '../settings/MediaSettingsDrawer';
import TabPills, { TabPanel } from '../ui/TabPills';
import StoryboardBibleTab from './StoryboardBibleTab';
import StoryboardScenesTab from './StoryboardScenesTab';
import StoryboardBoardsTab from './StoryboardBoardsTab';
import StoryboardConfigTab from './StoryboardConfigTab';
import { WR_IMAGE_DEFAULTS, readWrImageSettings, EMPTY_IMAGE_STYLE } from '../../lib/wrImageDefaults';
import { buildCharByKey, buildPlaceByKey } from '../../lib/scenePrompt';

export const STORYBOARD_TAB = {
  CHARACTERS: 'characters',
  WORLD: 'world',
  OBJECTS: 'objects',
  SCENES: 'scenes',
  BOARDS: 'boards',
  CONFIG: 'config',
};
const TAB = STORYBOARD_TAB;
export const STORYBOARD_TAB_VALUES = Object.values(TAB);

const RUN_LABEL = {
  characters: 'Refreshing characters',
  places: 'Refreshing world',
  objects: 'Refreshing objects',
  script: 'Running Adapt',
  evaluate: 'Editorial pass',
  format: 'Format pass',
};

const fetchImageModels = () => listImageModels({ silent: true });
const fetchStylePresets = () => listImageStylePresets({ silent: true });

// Memoized (#3387): this is a heavy sibling of the WorkEditor prose textarea
// with no dependency on the body text, so a per-keystroke `setBody` in the
// parent would otherwise re-render the whole storyboard tree. The memo boundary
// only pays off while every prop stays referentially stable across keystrokes —
// WorkEditor wraps its handlers in useCallback and reads `body` through a ref
// for exactly that reason, and `WorkEditor.perf.test.jsx` guards the invariant.
function StoryboardPanel({
  work,
  characters = [],
  places = [],
  onJumpToScene,
  onDebug,
  onRunAdapt,
  onRunCharacters,
  onRunPlaces,
  onRunFullPipeline,
  runningAdapt = false,
  runningKind = null,
  readingTheme = 'dark',
  activeSceneId = null,
  onStyleChange,
  onCharactersChange,
  onPlacesChange,
  onScenesChange,
  onLiveRenderContextChange,
  registerSceneImageMerge,
  objects = [],
  // Per-kind read state ('loading' | 'ready' | 'error') for the three bible
  // arrays, plus a targeted retry. An empty array is only "no records" when
  // its status is 'ready'.
  bibleStatus = null,
  onRetryBible = null,
  onObjectsChange,
  onRunObjects,
  hotRef = null,
  onSceneHover,
  onSceneRenderStart,
  tab,
  onTabChange,
  dirty = false,
}) {
  const setTab = onTabChange;
  const [searchParams, setSearchParams] = useSearchParams();
  const settingsOpen = searchParams.get('settings') === 'imagegen';
  const openImageGenSettings = useCallback(() => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set('settings', 'imagegen');
      return next;
    });
  }, [setSearchParams]);
  const closeImageGenSettings = useCallback(() => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete('settings');
      return next;
    });
  }, [setSearchParams]);
  const [latestScript, setLatestScript] = useState(null);
  const [latestFailure, setLatestFailure] = useState(null);
  const [loading, setLoading] = useState(false);
  const [imageCfg, setImageCfg] = useState(WR_IMAGE_DEFAULTS);
  const modelList = useListResource(fetchImageModels);
  const presetList = useListResource(fetchStylePresets);
  const models = modelList.items;
  const stylePresets = presetList.items;
  const [loadError, setLoadError] = useState(null);
  const [sysSettings, setSysSettings] = useState(null);
  const mountedRef = useMounted();
  // All three backends emit started/progress/completed via imageGenEvents →
  // socket.io, so the storyboard supports Local, Codex, and External SD-API.
  const availableBackends = useMemo(
    () => deriveAvailableBackends(sysSettings),
    [sysSettings],
  );

  const imageStyle = work.imageStyle || EMPTY_IMAGE_STYLE;
  const activeDraft = (work.drafts || []).find((d) => d.id === work.activeDraftVersionId);

  const applyFreshSettings = useCallback((s) => {
    setSysSettings(s);
    setImageCfg(readWrImageSettings(s, deriveAvailableBackends(s)));
  }, []);

  // Re-runnable so the Settings drawer can refresh availableBackends/imageCfg
  // when it closes — without this, enabling Codex in the drawer wouldn't
  // surface the chip until the user reloaded the page.
  const reloadSysSettings = useCallback(async () => {
    const s = await getSettings({ silent: true }).catch(() => ({}));
    if (!mountedRef.current) return;
    applyFreshSettings(s);
  }, [mountedRef, applyFreshSettings]);

  useEffect(() => {
    let cancelled = false;
    getSettings({ silent: true }).catch(() => ({})).then((s) => {
      if (cancelled) return;
      applyFreshSettings(s);
    });
    return () => { cancelled = true; };
  }, [applyFreshSettings]);

  // When the user closes the Image Gen settings drawer, settings may have
  // changed (e.g. they enabled Codex) — reload so the chip strip reflects
  // the new state without a page refresh. Mirrors the pattern in ImageGen.jsx.
  const wasSettingsOpenRef = useRef(false);
  useEffect(() => {
    if (wasSettingsOpenRef.current && !settingsOpen) {
      reloadSysSettings();
    }
    wasSettingsOpenRef.current = settingsOpen;
  }, [settingsOpen, reloadSysSettings]);

  const loadLatestScript = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    // A failed read is an error with Retry — never the "no storyboard yet" an
    // empty list would render.
    const failed = (err) => {
      if (mountedRef.current) {
        setLoadError(err instanceof Error ? err : new Error('Request failed'));
        setLoading(false);
      }
      return null;
    };
    const list = await listWritersRoomAnalyses(work.id, { silent: true }).catch(failed);
    if (!list || !mountedRef.current) return;
    // listAnalyses is sorted createdAt desc, so the first match per status is
    // also the most-recent one. Track failures only when newer than the latest
    // success — a stale failure under a newer success is just history.
    const scripts = list.filter((a) => a.kind === 'script');
    const latestRun = scripts[0] || null;
    const latestSucceeded = scripts.find((a) => a.status === 'succeeded') || null;
    const failureIsNewer = latestRun?.status === 'failed'
      && (!latestSucceeded || (latestRun.createdAt || '') > (latestSucceeded.createdAt || ''));
    setLatestFailure(failureIsNewer ? latestRun : null);
    if (!latestSucceeded) {
      setLatestScript(null);
      setLoading(false);
      return;
    }
    // listAnalyses returns metadata only — fetch the full snapshot for scenes + sceneImages.
    const full = await getWritersRoomAnalysis(work.id, latestSucceeded.id, { silent: true }).catch(failed);
    if (!full || !mountedRef.current) return;
    setLatestScript(full);
    setLoading(false);
  }, [work.id]);

  useEffect(() => {
    setLatestScript(null);
    setLatestFailure(null);
    loadLatestScript();
  }, [loadLatestScript]);

  // Refetch when Adapt completes — parent toggles runningAdapt true→false.
  // Also flag this as a freshly-finished Adapt so the next latestScript
  // load triggers an auto-queue of every missing image render.
  const prevRunning = useRef(runningAdapt);
  const justFinishedAdaptRef = useRef(false);
  useEffect(() => {
    if (prevRunning.current && !runningAdapt) {
      justFinishedAdaptRef.current = true;
      loadLatestScript();
    }
    prevRunning.current = runningAdapt;
  }, [runningAdapt, loadLatestScript]);

  // Refs to each SceneCard's imperative API so we can call .generate() on
  // every card without each card needing to know whether it's auto-queued.
  // Map keyed by sceneId — replaced wholesale on each script load.
  const sceneRefs = useRef({});

  // Auto-queue every missing image when latestScript updates *because* of a
  // just-finished Adapt run. requestAnimationFrame defers until the cards
  // have actually mounted with the new scenes — useImperativeHandle has to
  // commit before .canGenerate()/.generate() exist on the refs.
  useEffect(() => {
    if (!latestScript || !justFinishedAdaptRef.current) return;
    justFinishedAdaptRef.current = false;
    const handle = requestAnimationFrame(() => {
      let queued = 0;
      for (const sceneId in sceneRefs.current) {
        const h = sceneRefs.current[sceneId];
        if (h?.canGenerate?.()) {
          h.generate();
          queued += 1;
        }
      }
      if (queued > 0) toast.success(`Queued ${queued} scene render${queued === 1 ? '' : 's'}`);
    });
    return () => cancelAnimationFrame(handle);
  }, [latestScript]);

  // refresh-characters/settings stay on whichever tab the user is on (they
  // have their own per-tab spinner); only Adapt yanks them to Boards so the
  // newly-built storyboard is what they see when it finishes.
  useEffect(() => {
    if (runningKind === 'script') setTab(TAB.BOARDS);
    // setTab intentionally omitted — caller may not memoize it, and the
    // effect should only fire on runningKind transitions.
  }, [runningKind]);

  const persistCfg = useCallback(async (next) => {
    setImageCfg(next);
    await patchSettingsSlice('writersRoom', { imageGen: next }, { silent: true })
      .catch((err) => toast.error(`Settings save failed: ${err.message}`));
  }, []);

  const charByKey = useMemo(() => buildCharByKey(characters), [characters]);
  const placeByKey = useMemo(() => buildPlaceByKey(places), [places]);
  const scenesCount = useMemo(
    () => (activeDraft?.segmentIndex || []).filter((s) => s.kind === 'scene').length,
    [activeDraft?.segmentIndex]
  );
  const activeHash = activeDraft?.contentHash || null;
  const isStale = !!latestScript?.sourceContentHash && !!activeHash && latestScript.sourceContentHash !== activeHash;
  const scenes = latestScript?.result?.scenes || [];
  const sceneImages = latestScript?.sceneImages || {};

  // Surface the scene list up to WorkEditor (for ProseReader anchors). Fires
  // every time latestScript changes, including the initial null load.
  useEffect(() => {
    onScenesChange?.(scenes);
    // We intentionally key on latestScript identity rather than scenes (which
    // is recreated each render) — array identity changes coincide with the
    // analysis snapshot changing.
  }, [latestScript]);

  // Surface everything the Phase 5 live render preview needs to render the
  // scene under the cursor: the scenes + their owning analysis id (for the
  // scene-image attach), the bible lookup maps, and the active image config /
  // world style. The panel reuses SceneCard's exact prompt + render path, so it
  // needs the same inputs. Keyed on the analysis snapshot identity (scenes /
  // charByKey / placeByKey are all derived from it or from the bible props).
  useEffect(() => {
    onLiveRenderContextChange?.({
      analysisId: latestScript?.id || null,
      scenes,
      charByKey,
      placeByKey,
      imageCfg,
      imageStyle,
    });
  }, [latestScript, charByKey, placeByKey, imageCfg, imageStyle]);

  // Expose an imperative "merge a freshly-attached sceneImages map" up to
  // WorkEditor so the live render preview's completion updates the boards
  // reactively (no refetch) — only when the attach targeted the analysis we're
  // currently showing (a stale attach against a since-replaced analysis is
  // dropped). The merged-in snapshot supersedes the prior sceneImages.
  const mergeSceneImages = useCallback((analysis) => {
    if (!analysis?.id || !analysis.sceneImages) return;
    setLatestScript((prev) => (
      prev && prev.id === analysis.id
        ? { ...prev, sceneImages: { ...prev.sceneImages, ...analysis.sceneImages } }
        : prev
    ));
  }, []);
  useEffect(() => {
    if (!registerSceneImageMerge) return undefined;
    registerSceneImageMerge(mergeSceneImages);
    return () => registerSceneImageMerge(null);
  }, [registerSceneImageMerge, mergeSceneImages]);

  const catalogErrors = (
    <>
      {modelList.state === 'error' && (
        <ListLoadError className="mx-3 mt-3" what="the local model catalog" error={modelList.error} onRetry={modelList.retry} />
      )}
      {presetList.state === 'error' && (
        <ListLoadError className="mx-3 mt-3" what="style presets" error={presetList.error} onRetry={presetList.retry} />
      )}
    </>
  );

  return (
    <div className="flex flex-col h-full">
      <TabPills
        ariaLabel="Storyboard sections"
        controlsIdPrefix="writers-room-storyboard-panel"
        size="xs"
        stretch
        activeTab={tab}
        onChange={setTab}
        runningKind={runningKind}
        tabs={[
          { id: TAB.CHARACTERS, label: 'Characters', icon: Users, count: characters.length, runningKind: 'characters' },
          { id: TAB.WORLD, label: 'World', icon: MapPinIcon, count: places.length, runningKind: 'places' },
          { id: TAB.OBJECTS, label: 'Objects', icon: Package, count: objects.length, runningKind: 'objects' },
          { id: TAB.SCENES, label: 'Scenes', icon: ListTree, count: scenesCount },
          { id: TAB.BOARDS, label: 'Boards', icon: Clapperboard, count: scenes.length, runningKind: 'script' },
          { id: TAB.CONFIG, label: 'Config', icon: SlidersHorizontal },
        ]}
      />

      {runningKind && (
        <div role="status" className="px-3 py-1.5 border-b border-port-border bg-port-accent/10 text-[11px] text-port-accent flex items-center gap-2 shrink-0">
          <Loader2 size={11} aria-hidden="true" className="animate-spin" />
          <span>{RUN_LABEL[runningKind] || runningKind}…</span>
        </div>
      )}

      <TabPanel prefix="writers-room-storyboard-panel" tabId={tab} className="flex-1 overflow-y-auto">
        {tab === TAB.CHARACTERS && (
          <StoryboardBibleTab
            kind="characters"
            workId={work.id}
            items={characters}
            loadStatus={bibleStatus?.characters}
            onRetry={onRetryBible && (() => onRetryBible('characters'))}
            onItemsChange={onCharactersChange}
            onRefresh={onRunCharacters}
            running={runningKind === 'characters'}
            anyRunning={!!runningKind}
            dirty={dirty}
            readingTheme={readingTheme}
            hotRefId={hotRef?.kind === 'char' ? hotRef.refId : null}
            segments={activeDraft?.segmentIndex || null}
          />
        )}
        {tab === TAB.WORLD && (
          <StoryboardBibleTab
            kind="world"
            workId={work.id}
            items={places}
            loadStatus={bibleStatus?.places}
            onRetry={onRetryBible && (() => onRetryBible('places'))}
            onItemsChange={onPlacesChange}
            onRefresh={onRunPlaces}
            running={runningKind === 'places'}
            anyRunning={!!runningKind}
            dirty={dirty}
            readingTheme={readingTheme}
            hotRefId={hotRef?.kind === 'place' ? hotRef.refId : null}
          />
        )}
        {tab === TAB.OBJECTS && (
          <StoryboardBibleTab
            kind="objects"
            workId={work.id}
            items={objects}
            loadStatus={bibleStatus?.objects}
            onRetry={onRetryBible && (() => onRetryBible('objects'))}
            onItemsChange={onObjectsChange}
            onRefresh={onRunObjects}
            running={runningKind === 'objects'}
            anyRunning={!!runningKind}
            dirty={dirty}
            readingTheme={readingTheme}
            hotRefId={hotRef?.kind === 'object' ? hotRef.refId : null}
          />
        )}
        {tab === TAB.SCENES && (
          <StoryboardScenesTab activeDraft={activeDraft} onJumpToScene={onJumpToScene} />
        )}
        {tab === TAB.BOARDS && catalogErrors}
        {tab === TAB.BOARDS && loadError && (
          <ListLoadError className="mx-3 mt-3" what="the storyboard" error={loadError} onRetry={loadLatestScript} />
        )}
        {tab === TAB.BOARDS && !(loadError && !latestScript) && (
          <StoryboardBoardsTab
            work={work}
            scenes={scenes}
            sceneImages={sceneImages}
            latestScript={latestScript}
            latestFailure={latestFailure}
            loading={loading}
            isStale={isStale}
            imageCfg={imageCfg}
            imageStyle={imageStyle}
            stylePresets={stylePresets}
            charByKey={charByKey}
            placeByKey={placeByKey}
            charactersCount={characters.length}
            placesCount={places.length}
            sceneRefs={sceneRefs}
            onJumpToScene={onJumpToScene}
            onDebug={onDebug}
            onRunAdapt={onRunAdapt}
            onRunCharacters={onRunCharacters}
            onRunPlaces={onRunPlaces}
            onRunFullPipeline={onRunFullPipeline}
            runningAdapt={runningAdapt}
            runningKind={runningKind}
            readingTheme={readingTheme}
            activeSceneId={activeSceneId}
            onOpenConfig={() => setTab(TAB.CONFIG)}
            hotRef={hotRef}
            onSceneHover={onSceneHover}
            onSceneRenderStart={onSceneRenderStart}
            onSceneImageAttached={mergeSceneImages}
            dirty={dirty}
          />
        )}
        {tab === TAB.CONFIG && catalogErrors}
        {tab === TAB.CONFIG && (
          <StoryboardConfigTab
            key={work.id}
            imageCfg={imageCfg}
            models={models}
            availableBackends={availableBackends}
            onCfgChange={persistCfg}
            stylePresets={stylePresets}
            imageStyle={imageStyle}
            onStyleChange={onStyleChange}
            onOpenImageGenSettings={openImageGenSettings}
          />
        )}
      </TabPanel>

      <MediaSettingsDrawer open={settingsOpen} onClose={closeImageGenSettings} title="Image Gen Settings" />
    </div>
  );
}

export default memo(StoryboardPanel);
