import useCatalogCastSetsCheckin from '../../../hooks/useCatalogCastSetsCheckin.js';
import { Suspense, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import useContainerWidth from '../../../hooks/useContainerWidth.js';
import useFilmPlayheadFrame, { useFilmClock, usePlayheadScene } from '../../../hooks/useFilmPlayheadFrame.js';
import { Aperture, Film, MonitorPlay, Sparkles, Zap } from '../../icons';
import Drawer from '../../Drawer';
import useDockLayout from '../../../hooks/useDockLayout.js';
import { createDockPane, createDockSplit, findPaneForPanel } from '../../../lib/dockLayout.js';
import DockLayoutMenu from '../../ui/dock/DockLayoutMenu.jsx';
import VideoEditorWorkspace from '../../videoEditor/VideoEditorWorkspace.jsx';
import { useEditorMonitor } from '../../../hooks/useEditorMonitor.js';
import useVideoAudioTrackLimit from '../../../hooks/useVideoAudioTrackLimit.js';
import { audioTrackLimitMessage } from '../../../../../server/lib/video/videoTimelineConstraints.js';
import ShotTimeline from '../shot/ShotTimeline.jsx';
import EditorFilmLookPanel from './EditorFilmLookPanel.jsx';
import EditorShotInspectorPanel from './EditorShotInspectorPanel.jsx';
import { lazyWithReload } from '../../../lib/lazyWithReload.js';
import { blenderShotPosters, shotNamer, useLinkedStoryboard } from '../shot/shotCardHelpers.js';
import { filmTimeline } from '../../../../../server/lib/musicVideo/filmTimeline.js';
import { round3 } from '../../../../../server/lib/primitives/roundNumber.js';
import { reorderedSceneIds } from '../../../lib/musicVideoTimeline.js';
import { scenePosterSrc } from '../../../lib/musicVideoPreview.js';
import { plannedTransitions } from '../../../../../server/lib/musicVideo/musicVideoCutEffects.js';
import { hasMusicVideoFilmLook } from '../../../../../server/lib/musicVideo/musicVideoFilmLook.js';
import { isLayeredComposition } from '../../../lib/musicVideoLayers.js';
import { projectHasAudio } from '../../../lib/musicVideoStages.js';
import { scenePlayableClipId } from '../../../../../server/lib/musicVideo/musicVideoSourceTake.js';
import { songScenes } from '../../../../../server/lib/musicVideo/musicVideoColdOpen.js';
import { MUSIC_VIDEO_SCROLL_ID, watchMusicVideoScroller } from '../MusicVideoLayout.jsx';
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
const tools = pane('tools', ['effects', 'shot', 'look'], 'effects');
const stage = pane('picture', ['stage'], 'stage');
const timelinePane = pane('tracks', ['timeline'], 'timeline');
const studio = split('studio', 'col', [
  split('upper', 'row', [tools, stage], [0.3, 0.7]), timelinePane,
], [0.54, 0.46]);
const presets = [
  { id: 'studio', label: 'Studio', layout: studio },
  { id: 'mix', label: 'Audio editing', layout: split('mix', 'col', [
    pane('monitor', ['stage', 'shot', 'effects', 'look'], 'stage'), timelinePane,
  ], [0.42, 0.58]) },
];
const compact = split('compact', 'col', [stage, pane('lower', ['timeline', 'shot', 'look'], 'timeline')], [0.47, 0.53]);
const panelIds = ['stage', 'timeline', 'effects', 'shot', 'look'];

// What a PATCH of `audioLayers` may carry: the server keeps each layer's file and length.
// An untrimmed edge is sent as null, which clears a trim the layer had.
const layerPatch = ({ id, startSec, volume, voiceEnhance, muted, label, inSec, outSec }) => ({ id, startSec, volume, muted, label, inSec: inSec ?? null, outSec: outSec ?? null, ...(voiceEnhance != null ? { voiceEnhance } : {}) });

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
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    let handle = 0;
    // The Music Video page scrolls in its own area (the whole page on a phone), not in `main`.
    const header = (el.closest(`#${MUSIC_VIDEO_SCROLL_ID}`) || el.closest('main'))?.querySelector('header');
    const stop = watchMusicVideoScroller(el, header, (scroller) => {
      const top = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
      const padBottom = Number.parseFloat(getComputedStyle(scroller).paddingBottom) || 0;
      const fit = Math.max(0, Math.floor(scroller.clientHeight - top - padBottom));
      setHeight(fit);
      cancelAnimationFrame(handle);
      handle = requestAnimationFrame(() => {
        const over = scroller.scrollHeight - scroller.clientHeight;
        if (over > 0 && over < fit / 2) setHeight(fit - over);
      });
    });
    return () => { stop(); cancelAnimationFrame(handle); };
  }, [el]);
  return height;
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
  const effectOptions = useMemo(() => ({ layered, planned: plannedTransitions(storyboardRows), cameras: project.cameras, renderMode: project.composition?.mode ?? 'concat' }),
    [layered, storyboardRows, project.cameras, project.composition?.mode]);
  const [stageRef, stageWidth] = useContainerWidth();
  const wideStage = stageWidth >= WIDE_EDITOR_WIDTH;
  const dock = useDockLayout({
    workspaceId: wideStage ? 'music-video-editor' : 'music-video-editor-compact',
    defaultLayout: wideStage ? studio : compact,
    presets: wideStage ? presets : [],
    panelIds: wideStage ? panelIds : ['stage', 'timeline', 'shot', 'look'],
  });
  const monitor = useEditorMonitor(project.id, ['song', 'clips', ...(project.audioLayers || []).map(l => 'layer:' + l.id)]);
  const [libraryEl, setLibraryEl] = useState(null);
  const [previewCell, setPreviewCell] = useState(null);
  const [screenEl, setScreenEl] = useState(null);
  const screenHeight = useScreenFill(screenEl);
  const posters = useMemo(() => blenderShotPosters(project, board.blender), [project, board.blender]);
  const lookOpen = findPaneForPanel(dock.layout, 'look')?.activeTab === 'look';
  const shotOpen = findPaneForPanel(dock.layout, 'shot')?.activeTab === 'shot';
  const { shots, songStartSec, durationSec } = useMemo(() => filmTimeline(project), [project]);
  const filmClock = useFilmClock(board.songClock, songStartSec);
  const songTime = (t) => songStartSec ? round3(t - songStartSec) : t;
  // Opening edit endpoints accept film time, while song edits keep their native song time.
  const editTime = (id, t) => shots.find((shot) => shot.sceneId === id)?.scene.preMusic ? t : songTime(t);
  const playheadHit = usePlayheadScene(scenes, filmClock, activeSceneId, wideStage || lookOpen || shotOpen);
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
    songClock: filmClock,
    active: wideStage || lookOpen,
    captureWhilePlaying: lookOpen,
    revision: playheadScene?.sceneId || '',
  });
  const openEffectsTab = () => dock.focusPanel('effects');
  const lookActive = hasMusicVideoFilmLook(project);
  // Audio layers over the song: shown at once, saved in order with the board's other project saves.
  const [uploading, setUploading] = useState(false);
  const audioLimit = useVideoAudioTrackLimit();
  const blocked = board.locked || uploading ? 'Waiting for project changes to save…'
    : !board.replaceProject || !board.seekInSong || !projectHasAudio(project) ? 'Attach a song to record audio.'
      : audioLimit != null && project.audioLayers?.length >= audioLimit ? audioTrackLimitMessage(audioLimit) : '';
  const editAudioLayers = (audioLayers) => {
    board.editProjectLocal({ audioLayers });
    return board.saveProjectFields({ audioLayers: audioLayers.map(layerPatch) });
  };
  const addAudioLayer = (file, startSec) => {
    setUploading(true);
    return uploadMusicVideoAudioLayer(project.id, file, { startSec, silent: true })
      .then(({ project: updated, layer }) => {
        board.replaceProject(updated);
        toast.success(`Added ${layer.label} at ${(startSec + songStartSec).toFixed(2)}s — drag it along its row to move it`);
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
  const navigateShot = (scene) => {
    board.seekToScene?.(scene);
  };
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
    const ids = reorderedSceneIds(scenes, shots, fromIndex, toIndex);
    if (ids) board.reorderShots(ids, shots[fromIndex].scene);
  };
  const rangeRemoved = ({ project: updated, cut }, { removedSec }) => {
    board.setEditorRange(null);
    board.replaceProject(updated);
    toast.success(`Removed ${removedSec.toFixed(1)} s.${cut ? ` The previous edit is saved as the cut “${cut.label}”.` : ''}`);
  };
  const timeline = (
    <ShotTimeline project={project} activeSceneId={activeSceneId} songClock={filmClock} shotName={shotName}
      posters={posters} playheadPicture={playheadFrameSrc}
      onSeek={board.seekInSong && ((t) => board.seekInSong(songTime(t)))} onOpenShot={openShot} onNavigateShot={navigateShot}
      onMoveCut={board.locked ? null : (sceneId, edge, t) => (edge === 'end' ? board.onMoveSceneEnd(sceneId, editTime(sceneId, t)) : board.onMoveSceneStart(sceneId, editTime(sceneId, t)))}
      onReorder={board.locked || orderOwned ? null : reorder}
      effectOptions={effectOptions} onEditShot={board.locked ? null : editShot}
      onOpenEffects={wideStage ? openEffectsTab : null}
      onSplitShot={board.locked || orderOwned || !board.onSplitScene ? null : (sceneId, atSec) => board.onSplitScene(sceneId, null, editTime(sceneId, atSec))}
      onPreview={(t, play, songOnly) => board.seekInSong?.(songTime(t), { play, pause: !play, songOnly: t >= songStartSec && songOnly })}
      range={board.editorRange} onRangeChange={board.setEditorRange}
      rangeRemoval={board.replaceProject && projectHasAudio(project) ? { disabled: board.locked || uploading, onRemoved: rangeRemoved } : null}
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
  const shotInspectorPanel = (
    <EditorShotInspectorPanel
      key={playheadScene?.sceneId || 'none'}
      project={project}
      scene={playheadScene}
      shotName={shotName}
      locked={board.locked}
      onOpenShot={openShot}
      onEditShot={board.locked ? null : editShot}
      onSelectTake={board.takes?.selectTake || null}
    />
  );
  const panels = [
    { id: 'stage', title: 'Preview', icon: MonitorPlay, padless: true, content: (
      <div ref={setPreviewCell} className="mv-editor-preview min-h-0 min-w-0 flex-1 overflow-auto">
        {board.previewDock}
      </div>
    ) },
    { id: 'timeline', title: 'Timeline', icon: Film, padless: true, content: timeline },
    ...(wideStage ? [{ id: 'effects', title: 'Effects', icon: Zap, padless: true, content:
      <section ref={setLibraryEl} aria-label="Effects" className="min-h-0 flex-1 overflow-y-auto" /> }] : []),
    { id: 'shot', title: 'Shot', icon: Sparkles, content: shotOpen ? shotInspectorPanel : null },
    { id: 'look', title: 'Film Look', icon: Aperture, badge: lookActive ? 'On' : null, content: lookOpen ? filmLookPanel : null },
  ];
  const layoutMenu = (
    <DockLayoutMenu label="Editor layout" buttonText="Layout" panels={panels} presets={wideStage ? presets : []}
      activePresetId={dock.activePresetId} onApplyPreset={dock.applyPreset} onFocusPanel={dock.showPanel} onResetLayout={dock.resetLayout} />
  );
  return (
    <div ref={stageRef} className="min-w-0">
      <div ref={setScreenEl} style={screenHeight ? { height: screenHeight } : undefined}
        className="flex h-[calc(var(--mv-scroll-h,100dvh)-var(--mv-header-h,9rem)-3rem)] min-h-[32rem] min-w-0 flex-col gap-1">
        {board.editorMenuEl ? createPortal(layoutMenu, board.editorMenuEl) : <div className="flex justify-end">{layoutMenu}</div>}
        <VideoEditorWorkspace key={project.id} monitor={monitor} recording={{
          blocked, read: filmClock, duration: durationSec, minStartSec: songStartSec,
          add: (file, t) => addAudioLayer(file, songTime(t)), prepare: () => dock.focusPanel('stage'),
          seek: (t, play) => board.seekInSong(songTime(t), { play, pause: !play, songOnly: true }),
        }} layout={dock.layout} onLayoutChange={dock.setLayout} panelRequest={dock.panelRequest} panels={panels}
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
