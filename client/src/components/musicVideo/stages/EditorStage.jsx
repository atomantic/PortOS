import useCatalogCastSetsCheckin from '../../../hooks/useCatalogCastSetsCheckin.js';
import { Suspense, useCallback, useEffect, useId, useMemo, useState } from 'react';
import useContainerWidth from '../../../hooks/useContainerWidth.js';
import useFilmPlayheadFrame, { usePlayheadScene } from '../../../hooks/useFilmPlayheadFrame.js';
import { Aperture, ChevronDown, ChevronUp, Zap } from '../../icons';
import Drawer from '../../Drawer';
import TabPills, { TabPanel } from '../../ui/TabPills.jsx';
import ShotTimeline from '../shot/ShotTimeline.jsx';
import EditorFilmLookPanel from './EditorFilmLookPanel.jsx';
import { lazyWithReload } from '../../../lib/lazyWithReload.js';
import { blenderShotPosters, shotNamer, useLinkedStoryboard } from '../shot/shotCardHelpers.js';
import { reorderedSceneIds, timelineShots } from '../../../lib/musicVideoTimeline.js';
import { scenePosterSrc } from '../../../lib/musicVideoPreview.js';
import { plannedTransitions } from '../../../../../server/lib/musicVideo/musicVideoCutEffects.js';
import { hasMusicVideoFilmLook } from '../../../../../server/lib/musicVideo/musicVideoFilmLook.js';
import { isLayeredComposition } from '../../../lib/musicVideoLayers.js';
import { projectHasAudio } from '../../../lib/musicVideoStages.js';
import { scenePlayableClipId } from '../../../../../server/lib/musicVideo/musicVideoSourceTake.js';
import { songScenes } from '../../../../../server/lib/musicVideo/musicVideoColdOpen.js';
import { MUSIC_VIDEO_SCROLL_ID } from '../MusicVideoLayout.jsx';
import toast from '../../ui/Toast';
import useBoardUndoShortcut from '../../../hooks/useBoardUndoShortcut.js';
import {
  duplicateMusicVideoAudioLayer, restoreMusicVideoAudioLayerOriginal, splitMusicVideoAudioLayer, uploadMusicVideoAudioLayer,
} from '../../../services/apiMusicVideo.js';
import useMusicVideoLayerIsolation from '../hooks/useMusicVideoLayerIsolation.js';

const ShotCardHost = lazyWithReload(() => import('../shot/ShotCardHost.jsx'));

const WIDE_EDITOR_WIDTH = 900;

// What a PATCH of `audioLayers` may carry: the server keeps each layer's file and length.
// An untrimmed edge is sent as null, which clears a trim the layer had.
const layerPatch = ({ id, startSec, volume, muted, label, inSec, outSec }) => ({ id, startSec, volume, muted, label, inSec: inSec ?? null, outSec: outSec ?? null });

/**
 * The height that takes `el` from where it sits to the bottom of the page's
 * scroll area, so the docked timeline is on screen
 * without scrolling whatever the headers above it wrap to. Null until measured.
 * Whatever the page still adds below it (a wrapper's padding or gap) is read
 * back from the scroll area's overflow and taken off, so the page never scrolls.
 */
function useScreenFill(el) {
  const [height, setHeight] = useState(null);
  useEffect(() => {
    // The Music Video page scrolls in its own padded area under its title bar, not in `main`.
    const scroller = el?.closest(`#${MUSIC_VIDEO_SCROLL_ID}`) || el?.closest('main');
    if (!el || !scroller || typeof ResizeObserver === 'undefined') return undefined;
    let handle = 0;
    const apply = () => {
      const top = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
      const padBottom = Number.parseFloat(getComputedStyle(scroller).paddingBottom) || 0;
      const fit = Math.max(0, Math.floor(scroller.clientHeight - top - padBottom));
      setHeight(fit);
      cancelAnimationFrame(handle);
      handle = requestAnimationFrame(() => {
        const over = scroller.scrollHeight - scroller.clientHeight;
        if (over > 0 && over < fit / 2) setHeight(fit - over);
      });
    };
    apply();
    const observer = new ResizeObserver(apply);
    // A width change is what rewraps the headers above, and it resizes the scroll area too.
    observer.observe(scroller);
    return () => { observer.disconnect(); cancelAnimationFrame(handle); };
  }, [el]);
  return height;
}

/**
 * The widest the preview card in `cell` may be for all of it, its controls
 * included, to fit the cell's height: the card's height less its picture's is
 * its controls, and the picture keeps its own shape. Null until measured.
 */
function usePreviewFit(cell) {
  const [maxWidth, setMaxWidth] = useState(null);
  useEffect(() => {
    if (!cell || typeof ResizeObserver === 'undefined') return undefined;
    const apply = () => {
      const card = cell.firstElementChild;
      // Each player marks the box its picture fills (`data-preview-picture`).
      const picture = card?.querySelector('[data-preview-picture]');
      if (!card || !picture?.offsetHeight || !picture.offsetWidth) return;
      const chrome = card.offsetHeight - picture.offsetHeight;
      const shape = picture.offsetWidth / picture.offsetHeight;
      const width = Math.floor((cell.clientHeight - chrome) * shape + (card.offsetWidth - picture.offsetWidth));
      // A pixel either way is the controls rewrapping; settling on it would loop.
      setMaxWidth((current) => (current != null && Math.abs(current - width) <= 2 ? current : width));
    };
    apply();
    const observer = new ResizeObserver(apply);
    observer.observe(cell);
    if (cell.firstElementChild) observer.observe(cell.firstElementChild);
    return () => observer.disconnect();
  }, [cell]);
  return maxWidth;
}

/**
 * On wide stages the effects library (or a selected effect's settings) sits
 * beside the fitted preview, with the timeline docked across the bottom.
 * On narrower stages they stack:
 * preview, then the timeline with an effect's settings under it. A tapped shot
 * opens its card in the same slide-in drawer the Shots board uses.
 *
 * It is another view of the Shots board, not a second copy of it: the player
 * is the workspace's preview (`board.previewDock`), the card is the board's own
 * (`ShotCardHost`), and the open shot is the route (`…/editor/scene/:sceneId`).
 */
export default function EditorStage({ board }) {
  const { project, activeSceneId, onToggleSceneExpand } = board;
  const catalog = useCatalogCastSetsCheckin(project, board.applyCatalogCheckin, board.applyShotReferenceRepair, { active: Boolean(activeSceneId) });
  const [storyboard, setStoryboard] = useLinkedStoryboard(project.storyboardId);
  const { shotName } = shotNamer(project);
  const scenes = project.scenes || [];
  // What the Shots board's effect badges read, so the timeline's effects track shows the same effects.
  const storyboardRows = project.productionReview?.draft?.storyboard;
  const layered = isLayeredComposition(project);
  const effectOptions = useMemo(() => ({ layered, planned: plannedTransitions(storyboardRows), cameras: project.cameras }),
    [layered, storyboardRows, project.cameras]);
  const [stageRef, stageWidth] = useContainerWidth();
  const wideStage = stageWidth >= WIDE_EDITOR_WIDTH;
  const toolsPrefix = useId();
  const [sideTab, setSideTab] = useState('effects');
  const [narrowLookOpen, setNarrowLookOpen] = useState(false);
  const [libraryEl, setLibraryEl] = useState(null);
  const [previewCell, setPreviewCell] = useState(null);
  const previewWidth = usePreviewFit(wideStage ? previewCell : null);
  const [screenEl, setScreenEl] = useState(null);
  const screenHeight = useScreenFill(wideStage ? screenEl : null);
  const posters = useMemo(() => blenderShotPosters(project, board.blender), [project, board.blender]);
  const lookOpen = wideStage ? sideTab === 'look' : narrowLookOpen;
  const playheadHit = usePlayheadScene(scenes, board.songClock, activeSceneId, wideStage || narrowLookOpen);
  const playheadScene = playheadHit?.scene || null;
  const playheadFallbackSrc = useMemo(() => {
    if (playheadScene) {
      const src = posters.get(playheadScene.sceneId) ?? scenePosterSrc(playheadScene, scenes);
      if (src) return src;
    }
    for (const scene of scenes) {
      const src = posters.get(scene.sceneId) ?? scenePosterSrc(scene, scenes);
      if (src) return src;
    }
    return null;
  }, [playheadScene, posters, scenes]);
  const playheadFrameSrc = useFilmPlayheadFrame({
    container: previewCell,
    fallbackSrc: playheadFallbackSrc,
    songClock: board.songClock,
    active: wideStage || narrowLookOpen,
    captureWhilePlaying: lookOpen,
    revision: playheadScene?.sceneId || '',
  });
  const openEffectsTab = useCallback(() => setSideTab('effects'), []);
  const lookActive = hasMusicVideoFilmLook(project);
  // Audio layers over the song: shown at once, saved in order with the board's other project saves.
  const editAudioLayers = (audioLayers) => {
    board.editProjectLocal({ audioLayers });
    return board.saveProjectFields({ audioLayers: audioLayers.map(layerPatch) });
  };
  const addAudioLayer = (file, startSec) => uploadMusicVideoAudioLayer(project.id, file, { startSec, silent: true })
    .then(({ project: updated, layer }) => {
      board.replaceProject(updated);
      toast.success(`Added ${layer.label} at ${startSec.toFixed(2)}s — drag it along its row to move it`);
      return layer;
    })
    .catch((err) => { toast.error(err?.message || 'Failed to add the audio layer'); throw err; });
  // Split, duplicate and use-original answer a board edit result, folded in by the board's edit path
  // (own-write origin, Undo toast). Board Undo reverses them.
  const layerEdit = (label, failure, send) => board.onAudioLayerEdit(
    (projectId, options) => send(projectId, { silent: true, ...options }), label, failure);
  useBoardUndoShortcut({ locked: board.locked, boardUndo: board.boardUndo, undoing: board.undoingBoard, onUndo: board.onUndoBoardEdit });
  const isolation = useMusicVideoLayerIsolation({ onIsolated: board.replaceProject });
  const audioLayerTools = board.replaceProject && board.onAudioLayerEdit && !board.locked ? {
    onSplit: (layerId, atSec) => layerEdit('Split audio layer', 'Failed to split the audio layer',
      (projectId, options) => splitMusicVideoAudioLayer(projectId, layerId, atSec, options)),
    onDuplicate: (layerId, atSec) => layerEdit('Duplicated audio layer', 'Failed to duplicate the audio layer',
      (projectId, options) => duplicateMusicVideoAudioLayer(projectId, layerId, atSec, options)),
    onUseOriginal: (layerId) => layerEdit('Switched to the original audio', 'Failed to switch back to the original audio',
      (projectId, options) => restoreMusicVideoAudioLayerOriginal(projectId, layerId, options)),
    onIsolate: (layerId) => isolation.start({ projectId: project.id, layerId }),
    isolation,
  } : null;
  const editShot = (sceneId, patch) => { board.editSceneLocal(sceneId, patch); return board.saveScene(sceneId, patch); };
  const openShot = (scene) => {
    board.seekToScene?.(scene);
    onToggleSceneExpand?.(scene.sceneId, true);
  };
  if (!scenes.length) {
    return (
      <div className="space-y-2 text-sm text-port-text-muted">
        <p>No shots to edit yet.</p>
        <button type="button" onClick={() => board.goToStage('board')} className="min-h-[44px] rounded border border-port-border px-3 text-port-text hover:border-port-accent pointer-fine:sm:min-h-[32px]">
          Plan shots on Storyboard
        </button>
      </div>
    );
  }
  const activeScene = scenes.find((scene) => scene.sceneId === activeSceneId) || null;
  const closeShot = () => onToggleSceneExpand?.(activeSceneId, false);
  const mode = project.composition?.mode;
  const excerpts = board.excerpts;
  const draftUnavailable = !excerpts?.startExcerpt ? 'Draft rendering is unavailable.'
    : !projectHasAudio(project) ? 'Attach a song to render a draft.'
      : (!mode || mode === 'concat') && !songScenes(project).some((scene) => scenePlayableClipId(scene, scenes))
        ? 'Generate a song shot clip to render a draft.' : null;
  // A Blender film's or a composition document's shots take their order from that source, not the board.
  const orderOwned = mode === 'blender' || (mode === 'document' && project.productionReview?.draft?.storyboardSource === 'document');
  const reorder = (fromIndex, toIndex) => {
    const { shots } = timelineShots(project);
    const ids = reorderedSceneIds(scenes, shots, fromIndex, toIndex);
    if (ids) board.reorderShots(ids, shots[fromIndex].scene);
  };
  const timeline = (
    <ShotTimeline project={project} activeSceneId={activeSceneId} songClock={board.songClock} shotName={shotName}
      posters={posters} playheadPicture={playheadFrameSrc}
      onSeek={board.seekInSong} onOpenShot={openShot}
      onMoveCut={board.locked ? null : (sceneId, edge, t) => (edge === 'end' ? board.onMoveSceneEnd(sceneId, t) : board.onMoveSceneStart(sceneId, t))}
      onReorder={board.locked || orderOwned ? null : reorder}
      effectOptions={effectOptions} onEditShot={board.locked ? null : editShot}
      onOpenEffects={wideStage ? openEffectsTab : null}
      onSplitShot={board.locked || orderOwned || !board.onSplitScene ? null : (sceneId, atSec) => board.onSplitScene(sceneId, null, atSec)}
      onPreview={(t, play, songOnly) => board.seekInSong?.(t, { play, pause: !play, songOnly })}
      range={board.editorRange} onRangeChange={board.setEditorRange}
      excerpts={excerpts} draftUnavailable={draftUnavailable}
      libraryEl={wideStage ? libraryEl : null}
      onAddAudioLayer={board.replaceProject ? addAudioLayer : null}
      onEditAudioLayers={board.saveProjectFields ? editAudioLayers : null}
      audioLayerTools={audioLayerTools}
      boardUndo={board.boardUndo} onUndoBoardEdit={board.locked ? null : board.onUndoBoardEdit} undoingBoard={board.undoingBoard} />
  );
  const filmLookPanel = (
    <EditorFilmLookPanel
      project={project}
      playheadScene={playheadScene}
      playheadFrameSrc={playheadFrameSrc}
      posters={posters}
      shotName={shotName}
      locked={board.locked}
      onEditLocal={board.editProjectLocal}
      onSave={board.saveProjectFields}
      onEditShot={board.locked ? null : editShot}
    />
  );
  const panelCls = 'min-h-0 rounded-lg border border-port-border bg-port-card';
  const sideTabs = [
    { id: 'effects', label: 'Effects', icon: Zap },
    {
      id: 'look',
      label: 'Film Look',
      icon: Aperture,
      trailing: lookActive ? <span className="rounded bg-port-accent/20 px-1 py-px text-[10px] text-port-accent">On</span> : null,
    },
  ];
  return (
    <div ref={stageRef} className="min-w-0">
      <div ref={setScreenEl} style={wideStage && screenHeight ? { height: screenHeight } : undefined}
        className={wideStage
          ? 'grid h-[calc(var(--mv-scroll-h,100dvh)-var(--mv-header-h,9rem)-3rem)] min-h-[32rem] grid-rows-[minmax(0,1fr)_auto] gap-3'
          : 'space-y-3'}>
        <div className={wideStage ? 'flex min-h-0 min-w-0 gap-3' : undefined}>
          {wideStage && (
            <div className={`${panelCls} flex w-[clamp(16rem,28%,24rem)] shrink-0 flex-col overflow-hidden`}>
              <TabPills
                tabs={sideTabs}
                activeTab={sideTab}
                onChange={setSideTab}
                variant="underline"
                size="sm"
                stretch
                ariaLabel="Editor tools"
                controlsIdPrefix={toolsPrefix}
                className="shrink-0"
              />
              <TabPanel prefix={toolsPrefix} tabId={sideTab} className="flex min-h-0 flex-1 flex-col overflow-hidden">
                <section ref={setLibraryEl} aria-label="Effects" hidden={sideTab !== 'effects'} className="min-h-0 flex-1 overflow-y-auto" />
                {sideTab === 'look' && <div className="min-h-0 flex-1 overflow-y-auto p-2.5">{filmLookPanel}</div>}
              </TabPanel>
            </div>
          )}
          <div ref={setPreviewCell} className={wideStage ? 'flex min-h-0 min-w-0 flex-1 items-start justify-center overflow-y-auto' : undefined}>
            <div className="w-full min-w-0" style={wideStage && previewWidth > 0 ? { maxWidth: previewWidth } : undefined}>{board.previewDock}</div>
          </div>
        </div>
        {!wideStage && (
          <div className={panelCls}>
            <button
              type="button"
              aria-expanded={narrowLookOpen}
              onClick={() => setNarrowLookOpen((open) => !open)}
              className="flex min-h-[44px] w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-xs font-medium text-port-text pointer-fine:sm:min-h-[34px]"
            >
              <span className="inline-flex items-center gap-1.5">
                <Aperture size={14} className="text-port-accent" aria-hidden="true" />
                Film Look
                {lookActive && <span className="rounded bg-port-accent/20 px-1.5 py-px text-[10px] text-port-accent">On</span>}
              </span>
              {narrowLookOpen ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
            </button>
            {narrowLookOpen && <div className="border-t border-port-border p-2.5">{filmLookPanel}</div>}
          </div>
        )}
        <div className={wideStage ? 'max-h-[45dvh] min-h-0 overflow-y-auto' : undefined}>{timeline}</div>
      </div>
      {/* The shot draws its own header (thumbnail, timing, previous / next, close). */}
      <Drawer open={!!activeScene} size="xl" onClose={closeShot} title={activeScene ? shotName(activeScene) : 'Shot'}
        closeLabel="Close shot" showHeader={false}>
        {activeScene && (
          <Suspense fallback={null}>
            <ShotCardHost catalog={catalog} board={board} sceneId={activeScene.sceneId} storyboard={storyboard} onStoryboard={setStoryboard}
              onClose={closeShot} onOpenShot={openShot} />
          </Suspense>
        )}
      </Drawer>
    </div>
  );
}
