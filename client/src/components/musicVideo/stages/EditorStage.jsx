import useCatalogCastSetsCheckin from '../../../hooks/useCatalogCastSetsCheckin.js';
import { Suspense, useEffect, useMemo, useState } from 'react';
import useContainerWidth from '../../../hooks/useContainerWidth.js';
import useFilmPlayheadFrame, { usePlayheadScene } from '../../../hooks/useFilmPlayheadFrame.js';
import { Aperture, Film, MonitorPlay, Zap } from '../../icons';
import Drawer from '../../Drawer';
import useDockLayout from '../../../hooks/useDockLayout.js';
import { createDockPane, createDockSplit, findPaneForPanel } from '../../../lib/dockLayout.js';
import DockLayoutMenu from '../../ui/dock/DockLayoutMenu.jsx';
import VideoEditorWorkspace from '../../videoEditor/VideoEditorWorkspace.jsx';
import { useEditorMonitor } from '../../../hooks/useEditorMonitor.js';
import { MUSIC_VIDEO_AUDIO_LAYER_LIMIT } from '../../../../../server/lib/musicVideo/musicVideoLimits.js';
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

const pane = createDockPane;
const split = createDockSplit;
const tools = pane('tools', ['effects', 'look'], 'effects');
const stage = pane('picture', ['stage'], 'stage');
const timelinePane = pane('tracks', ['timeline'], 'timeline');
const studio = split('studio', 'col', [
  split('upper', 'row', [tools, stage], [0.3, 0.7]), timelinePane,
], [0.54, 0.46]);
const presets = [
  { id: 'studio', label: 'Studio', layout: studio },
  { id: 'mix', label: 'Audio editing', layout: split('mix', 'col', [
    pane('monitor', ['stage', 'effects', 'look'], 'stage'), timelinePane,
  ], [0.42, 0.58]) },
];
const compact = split('compact', 'col', [stage, pane('lower', ['timeline', 'look'], 'timeline')], [0.47, 0.53]);
const panelIds = ['stage', 'timeline', 'effects', 'look'];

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

// The workspace keeps the board's player and shot drawer alive across pane moves.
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
  const dock = useDockLayout({
    workspaceId: wideStage ? 'music-video-editor' : 'music-video-editor-compact',
    defaultLayout: wideStage ? studio : compact,
    presets: wideStage ? presets : [],
    panelIds: wideStage ? panelIds : ['stage', 'timeline', 'look'],
  });
  const monitor = useEditorMonitor(project.id, ['song', 'clips', ...(project.audioLayers || []).map(l => 'layer:' + l.id)]);
  const [libraryEl, setLibraryEl] = useState(null);
  const [previewCell, setPreviewCell] = useState(null);
  const previewWidth = usePreviewFit(wideStage ? previewCell : null);
  const [screenEl, setScreenEl] = useState(null);
  const screenHeight = useScreenFill(screenEl);
  const posters = useMemo(() => blenderShotPosters(project, board.blender), [project, board.blender]);
  const lookOpen = findPaneForPanel(dock.layout, 'look')?.activeTab === 'look';
  const playheadHit = usePlayheadScene(scenes, board.songClock, activeSceneId, wideStage || lookOpen);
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
    active: wideStage || lookOpen,
    captureWhilePlaying: lookOpen,
    revision: playheadScene?.sceneId || '',
  });
  const openEffectsTab = () => dock.focusPanel('effects');
  const lookActive = hasMusicVideoFilmLook(project);
  // Audio layers over the song: shown at once, saved in order with the board's other project saves.
  const [uploading, setUploading] = useState(false);
  const blocked = board.locked || uploading ? 'Waiting for project changes to save…'
    : !board.replaceProject || !board.seekInSong || !projectHasAudio(project) ? 'Attach a song to record audio.'
      : project.audioLayers?.length >= MUSIC_VIDEO_AUDIO_LAYER_LIMIT ? 'Remove a layer before adding another track.' : '';
  const editAudioLayers = (audioLayers) => {
    board.editProjectLocal({ audioLayers });
    return board.saveProjectFields({ audioLayers: audioLayers.map(layerPatch) });
  };
  const addAudioLayer = (file, startSec) => {
    setUploading(true);
    return uploadMusicVideoAudioLayer(project.id, file, { startSec, silent: true })
      .then(({ project: updated, layer }) => {
        board.replaceProject(updated);
        toast.success(`Added ${layer.label} at ${startSec.toFixed(2)}s — drag it along its row to move it`);
        return layer;
      })
      .catch((err) => { toast.error(err?.message || 'Failed to add the audio layer'); throw err; })
      .finally(() => setUploading(false));
  };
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
      onAddAudioLayer={blocked ? null : addAudioLayer}
      onEditAudioLayers={board.saveProjectFields && !uploading ? editAudioLayers : null}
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
  const panels = [
    { id: 'stage', title: 'Preview', icon: MonitorPlay, padless: true, content: (
      <div ref={setPreviewCell} className="flex min-h-0 min-w-0 flex-1 items-start justify-center overflow-auto">
        <div className="w-full min-w-0" style={previewWidth > 0 ? { maxWidth: previewWidth } : undefined}>{board.previewDock}</div>
      </div>
    ) },
    { id: 'timeline', title: 'Timeline', icon: Film, padless: true, content: <div className="min-h-0 flex-1 overflow-auto">{timeline}</div> },
    ...(wideStage ? [{ id: 'effects', title: 'Effects', icon: Zap, padless: true, content:
      <section ref={setLibraryEl} aria-label="Effects" className="min-h-0 flex-1 overflow-y-auto" /> }] : []),
    { id: 'look', title: 'Film Look', icon: Aperture, badge: lookActive ? 'On' : null, content: lookOpen ? filmLookPanel : null },
  ];
  return (
    <div ref={stageRef} className="min-w-0">
      <div ref={setScreenEl} style={screenHeight ? { height: screenHeight } : undefined}
        className="flex h-[calc(var(--mv-scroll-h,100dvh)-var(--mv-header-h,9rem)-3rem)] min-h-[32rem] min-w-0 flex-col gap-1">
        <div className="flex shrink-0 items-center justify-end">
          <DockLayoutMenu label="Editor layout" buttonText="Layout" panels={panels} presets={wideStage ? presets : []}
            activePresetId={dock.activePresetId} onApplyPreset={dock.applyPreset} onFocusPanel={dock.focusPanel} onResetLayout={dock.resetLayout} />
        </div>
        <VideoEditorWorkspace key={project.id} monitor={monitor} recording={{
          blocked, read: board.songClock, duration: project.audioAnalysis?.durationSec,
          add: addAudioLayer, prepare: () => dock.focusPanel('stage'),
          seek: (t, play) => board.seekInSong(t, { play, pause: !play, songOnly: true }),
        }} layout={dock.layout} onLayoutChange={dock.setLayout} panels={panels}
          ariaLabel="Music video editor workspace" className="min-h-0 flex-1" mobileBreakpoint={0} flush />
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
