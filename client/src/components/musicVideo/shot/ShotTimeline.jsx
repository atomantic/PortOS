import { useEditorAudio } from '../../../hooks/useEditorMonitor.js';
import { TrackHeader } from '../../videoEditor/VideoEditorWorkspace.jsx';
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import useKeyCapture from '../../../hooks/useKeyCapture.js';
import { imageThumbnailSrc, videoFramePosterFallbackSrc } from '../../../lib/imageThumbnailSrc.js';
import { scenePosterSrc } from '../../../lib/musicVideoPreview.js';
import { sceneMirrorStyle } from '../scene/SceneFrameFit.jsx';
import { formatTimecode } from '../../../lib/formatters.js';
import { buildBeatGridPoints } from '../../../lib/beatGrid.js';
import { TIMELINE_MAX_PX_PER_SEC, clampPxPerSec, fitPxPerSec, lyricSpans, rulerStepSec, rulerTicks, shotsWithCutAt, timelineCuts, timelineEnding, timelineShotAt, waveformPath } from '../../../lib/musicVideoTimeline.js';
import { filmTimeline } from '../../../../../server/lib/musicVideo/filmTimeline.js';
import { soundtrackGainLimit } from '../../../../../server/lib/film/soundtrack/cues.js';
import { AUDIO_LAYER_ROW_H, TimelineAudioLayerPanel, TimelineAudioLayerRow, TimelineClipSoundRow, timelineClipSoundShots } from './ShotTimelineAudioLayers.jsx';
import { TimelineEffectLibrary, TimelineEffectSpans, TimelineEffectsPanel, TimelineInShotEffects } from './ShotTimelineEffects.jsx';
import { TimelineRangeControls, TimelineRangeMarks } from './ShotTimelineRange.jsx';
import useTimelinePlayheadLoop from './useTimelinePlayheadLoop.js';
import useTimelinePointerInteractions from './useTimelinePointerInteractions.js';
import ShotTimelineToolbar from './ShotTimelineToolbar.jsx';
import useTimelineEffectSelection from './useTimelineEffectSelection.js';
import ShotTimelineTrackOrder, { useShotTimelineTrackOrder } from './ShotTimelineTrackOrder.jsx';

// About the width of a ruler label ("12:30") at its 10px size.
const TICK_LABEL_PX = 30;
// A clip narrower than this has no room for its number, a cue for its words.
const NUMBER_MIN_PX = 26;
const CUE_TEXT_MIN_PX = 28;
// A selectable cue's tone: a planned change, or a shot flagged for attention.
const CUE_TONES = {
  default: 'border-port-warning/40 bg-port-warning/15',
  cut: 'border-port-accent/50 bg-port-accent/15',
  warning: 'border-port-error/60 bg-port-error/15',
};
// Minimum fine-pointer hit width for selectable cues so adjacent short cues pack into non-overlapping lanes.
const CUE_MIN_TARGET_PX = 24;
// A row of selectable cues grows to a touch height on a coarse pointer; a plain text row stays compact.
const selectableRow = (row) => row.cues.some((cue) => cue.onSelect);
const selectableRowHeight = (laneCount) => (laneCount > 1
  ? {
    className: 'h-[calc(var(--cue-lanes)*1.75rem)] pointer-coarse:h-[calc(var(--cue-lanes)*3rem)]',
    style: { '--cue-lanes': laneCount },
  }
  : { className: 'h-7 pointer-coarse:h-12', style: undefined });
// A cut's handle shows only where the shots on both sides stay tappable around it.
const CUT_MIN_CLIP_PX = 56;
// Every row is labeled in a column at the left; an effects row is tall enough to tap on a touch screen.
const ROW_CLS = 'relative border-b border-port-border';
const FX_ROW_H = 'h-7 pointer-coarse:h-12';
const RULER_ROW_H = 'h-7 pointer-coarse:h-12';
// When range handles are present, two 24px vertical lanes keep In and Out independently hittable even when coincident.
const RULER_RANGE_ROW_H = 'h-12';

function layoutCueRow(row, pxPerSec, widthPx, songStartSec) {
  if (!selectableRow(row)) {
    return {
      laneCount: 1,
      items: row.cues.map((cue) => ({
        cue,
        left: (songStartSec + cue.startSec) * pxPerSec,
        width: Math.max(2, (cue.endSec - cue.startSec) * pxPerSec),
        lane: 0,
      })),
    };
  }
  const items = row.cues.map((cue, order) => {
    const width = Math.max(2, (cue.endSec - cue.startSec) * pxPerSec);
    const hitWidth = cue.onSelect ? Math.max(CUE_MIN_TARGET_PX, width) : width;
    const rawLeft = (songStartSec + cue.startSec) * pxPerSec;
    const left = cue.onSelect && widthPx > 0 ? Math.max(0, Math.min(rawLeft, widthPx - hitWidth)) : rawLeft;
    return { cue, order, left, width, hitWidth, lane: 0 };
  });
  const ordered = [...items].sort((a, b) => a.left - b.left || a.order - b.order);
  const laneEnds = [];
  for (const item of ordered) {
    let lane = laneEnds.findIndex((end) => end <= item.left + 1e-3);
    if (lane === -1) {
      lane = laneEnds.length;
      laneEnds.push(0);
    }
    item.lane = lane;
    laneEnds[lane] = item.left + item.hitWidth;
  }
  return { laneCount: Math.max(1, laneEnds.length), items };
}
// The excerpt route accepts song times through 36,000s.
const MAX_EXCERPT_SEC = 36000;
// A ruler label: minutes and seconds, with tenths only when the labels are closer than a second apart.
const tickLabel = (t, stepSec) => {
  const m = Math.floor(t / 60);
  const sec = t - m * 60;
  return `${m}:${stepSec < 1 ? sec.toFixed(1).padStart(4, '0') : String(Math.round(sec)).padStart(2, '0')}`;
};
// A picture path inside a CSS url("…"): only the characters that would end the string are escaped.
const round2 = (n) => Math.round(n * 100) / 100;
const roundMs = (t) => Math.round(t * 1000) / 1000;
// A filmstrip tile loads the shot's 512px WebP derivative lazily and falls back to the original if that fails.
function ShotTileImage({ src, style }) {
  const thumb = imageThumbnailSrc(src);
  const fallback = thumb ? src : videoFramePosterFallbackSrc(src);
  return (
    <img src={thumb || src} alt="" loading="lazy" decoding="async" draggable={false} style={style}
      onError={fallback ? (event) => { if (event.currentTarget.getAttribute('src') !== fallback) event.currentTarget.src = fallback; } : undefined}
      className="pointer-events-none absolute inset-0 h-full w-full object-cover object-left" />
  );
}

// Selection and looping use film time. Only an entirely song-backed range may reach the song edit APIs.
function timelineRange(project, timeline, range) {
  const { songStartSec, songDurationSec, durationSec } = timeline;
  const songDuration = project.audioAnalysis?.durationSec;
  const songLimit = Math.min(MAX_EXCERPT_SEC, Number.isFinite(songDuration) && songDuration > 0 ? songDuration : songDurationSec);
  const rangeLimit = roundMs(durationSec);
  const validRange = range?.start != null && range.start >= 0 && range.end > range.start && range.end <= rangeLimit;
  const songRange = validRange && range.start >= songStartSec && range.end <= roundMs(songStartSec + songLimit)
    ? { start: roundMs(range.start - songStartSec), end: roundMs(range.end - songStartSec) } : null;
  const rangeMessage = !rangeLimit ? 'Time shots to select a range.'
    : range?.start == null || range?.end == null ? 'Set both range points at the playhead.'
      : !validRange ? 'Set In before Out and keep both points on the timeline.'
        : !songRange ? 'Only ranges within the song can be rendered as drafts or removed.' : null;
  return { validRange, rangeLimit, rangeMessage, songRange };
}

function timelineEffectRows({ effectLanes, pxPerSec, shotName, effectsShot, selectedFx, selectEffects, selectEffect, onEditShot, snapPoints }) {
  const spanRow = (kind) => (
    <TimelineEffectSpans lanes={effectLanes.lanes} kind={kind} pxPerSec={pxPerSec} shotName={shotName}
      selectedId={effectsShot?.sceneId ?? null} onSelect={selectEffects} />
  );
  // An effect kind the video never uses keeps no row; in-shot effects always have one, to tap and add to.
  return effectLanes ? [
    effectLanes.has.transitions && { id: 'transitions', label: 'Transitions', content: spanRow('transitions') },
    effectLanes.has.cut && { id: 'cut', label: 'Cut effects', content: spanRow('cut') },
    effectLanes.has.image && { id: 'image', label: 'Image effects', content: spanRow('image') },
    { id: 'in-shot', label: 'In-shot effects', content: (
      <TimelineInShotEffects lanes={effectLanes.lanes} pxPerSec={pxPerSec} shotName={shotName} selectedId={effectsShot?.sceneId ?? null}
        selectedEffect={selectedFx} onSelect={selectEffects} onSelectEffect={selectEffect} onEditShot={onEditShot} snapPoints={snapPoints} />
    ) },
  ].filter(Boolean) : [];
}

/**
 * The shots on a timeline, the way an editing application lays them out: a
 * time ruler, a track of clips (each shot's picture as a filmstrip, as wide as
 * it runs), the lyric lines under them, and a playhead that follows the
 * preview player.
 *
 * Scripted projects supply their own sections and cue tracks on the same
 * seconds clock. Each track has a label and timed text cues. A cue with
 * `onSelect` is a button named by its `label` (its short `text` shows when it
 * fits), so a narrow timeline still names it; `tone` is 'cut' or 'warning'.
 *
 * `songClock()` answers `{ t, playing } | null`, the player's time on the film;
 * it is read every frame and the playhead is moved without a render, so
 * playback costs this component nothing. `onSeek(t)` moves the player (tap or
 * drag the ruler); `onOpenShot(scene)` opens a clip. `shotName(scene)` names a
 * shot; `posters` (a Map by scene id) overrides a shot's picture.
 *
 * Zoom runs from the whole film in view to a frame per 10 px: the buttons, or
 * a pinch on a trackpad (Ctrl/⌘ + wheel), zoom around the playhead when it is
 * in view, else around the pointer or the middle.
 *
 * With `onMoveCut(sceneId, edge, t)` the cuts between shots can be dragged
 * (zoomed in far enough to grab one): the cut lands on a frame, pulled onto a
 * nearby beat, section edge or lyric line, and the shot across it grows or
 * shrinks to meet it; arrow keys nudge a focused cut a frame. It answers a
 * promise, and the dragged position holds until it settles. With
 * `onReorder(fromIndex, toIndex)` (film order) the open shot can be moved
 * earlier or later with the toolbar buttons, or any clip dragged onto another
 * with a mouse; a touch drag pans the view instead.
 *
 * Every row is named in a column at the left. With `effectOptions`
 * (`shotEffects`' own options: `{ layered, planned, cameras }`) the effects sit
 * under the clips, one row per kind (transitions over cuts, cut effects, image
 * effects, in-shot effects), and tapping an effect or a shot's in-shot lane
 * opens that shot's effect controls under the timeline.
 * `onEditShot(sceneId, patch)` saves them, lets an in-shot effect be dragged
 * along its shot or trimmed at either end, and adds one at the playhead from
 * the toolbar. `onPreview(t, play)` moves the player to `t` and plays (true) or
 * pauses (false) there: the toolbar's play button and the space bar use it.
 * Tapping an in-shot effect selects it and cues the player just before it,
 * without starting playback; once playing, with Loop on, playback that passes
 * it jumps back, so a style swap is seen on the next pass.
 *
 * With `onSplitShot(sceneId, atSec)` the toolbar's scissors cut the shot under
 * the playhead in two there (on a frame). `shotActions` (`[{ id, label, icon, title, disabled, onSelect }]`, the OverflowMenu item shape)
 * adds the page's own buttons for its selected shot beside the scissors. The song's loudness, when analyzed,
 * draws as a waveform row at the bottom.
 *
 * Each audio layer (`project.audioLayers`: a file placed over the song, mixed
 * into the preview and the render) has a row under the song's waveform. With
 * `onAddAudioLayer(file, startSec)` the toolbar adds one in song seconds; with
 * `onEditAudioLayers(layers)` (the whole list, in order) a layer is dragged
 * along its row to move it, and tapping it opens its level, mute and remove
 * controls under the timeline. `audioLayerTools` (`{ onSplit, onDuplicate, onIsolate, onUseOriginal, isolation }`,
 * each taking the layer id, plus the song time for a split or duplicate) adds split, duplicate and voice isolation there.
 *
 * With `onRangeChange` an In/Out range is set at the playhead or from its shots; `rangeRemoval`
 * (`{ disabled, onRemoved(result, preview) }`) lets that range be cut out of the song and the edit.
 *
 * With `libraryEl` (a side panel the page gives) an effects library fills it,
 * whose styles add at the playhead, and a selected effect's controls take its
 * place there until closed; without it the controls show under the timeline.
 */
export default function ShotTimeline({ project, activeSceneId, songClock, onSeek, onOpenShot, onNavigateShot = null, shotName, posters, playheadPicture = null, onMoveCut, onReorder, effectOptions, onEditShot, onOpenEffects = null, onPreview, onSplitShot, shotActions = null, libraryEl, onAddAudioLayer, onEditAudioLayers, audioLayerTools = null, boardUndo = null, onUndoBoardEdit = null, undoingBoard = false, range, onRangeChange, rangeRemoval = null, excerpts, draftUnavailable, sections = project.audioAnalysis?.sections || [], sectionLabel = 'Sections', cueTracks = [], fitLabel, flush = false, soundtrack = false, monitorRows = [], editHistory = null }) {
  // Stepping prev/next on the timeline moves the playhead instead of auto-opening a shot editor drawer.
  const navigateShot = onNavigateShot ? (shot) => onNavigateShot(shot.scene)
    : onSeek ? (shot) => onSeek(shot.startSec) : onOpenShot && ((shot) => onOpenShot(shot.scene));
  const editor = useEditorAudio();
  const recording = editor?.voice.capturing;
  const timeline = useMemo(() => filmTimeline(project), [project]);
  const { shots: savedShots, off, songDurationSec } = timeline;
  const { tail, endingSec } = useMemo(() => timelineEnding(project), [project]);
  const { validRange, rangeLimit, rangeMessage, songRange } = timelineRange(project, timeline, range);
  // The shot at the playhead becomes the range, or joins it where the two touch, so a run of shots can be selected.
  const selectShotRange = () => {
    const shot = timelineShotAt(savedShots, timeRef.current);
    if (!shot || timeRef.current >= shot.endSec) return;
    const [start, end] = [roundMs(shot.startSec), Math.min(rangeLimit, roundMs(shot.endSec))];
    const joins = validRange && start <= range.end + 0.01 && end >= range.start - 0.01;
    onRangeChange({ ...range, start: joins ? Math.min(range.start, start) : start, end: joins ? Math.max(range.end, end) : end });
  };
  const setRangePoint = (edge, t) => onRangeChange({ ...range, [edge]: Math.min(rangeLimit, Math.max(0, roundMs(t))) });
  // A cut being dragged, or one let go and still saving, shows where it will land.
  const [cutDrag, setCutDrag] = useState(null);
  const cuts = useMemo(() => (onMoveCut ? timelineCuts(savedShots, timeline.durationSec) : []), [onMoveCut, savedShots, timeline.durationSec]);
  const draggedCut = cutDrag ? cuts.find((cut) => cut.id === cutDrag.id) || null : null;
  const shots = useMemo(() => shotsWithCutAt(savedShots, draggedCut, cutDrag?.t), [savedShots, draggedCut, cutDrag?.t]);
  // The last opening cut moves the entire song, including its overlays. Keep the zoom fixed while dragging.
  const songStartSec = draggedCut?.movesSong ? cutDrag.t : timeline.songStartSec;
  const durationSec = draggedCut?.movesSong ? roundMs(songStartSec + songDurationSec) : timeline.durationSec || 1;
  const totalSec = roundMs(durationSec + endingSec);
  const songPoints = useMemo(() => [
    ...buildBeatGridPoints(project.audioAnalysis).map((point) => point.t),
    ...(project.lyricCues || []).map((cue) => cue?.startSec).filter((t) => typeof t === 'number'),
  ], [project.audioAnalysis, project.lyricCues]);
  const snapPoints = useMemo(() => songPoints.map((t) => songStartSec + t), [songPoints, songStartSec]);
  const cues = useMemo(() => lyricSpans(project.lyricCues), [project.lyricCues]);
  const wave = useMemo(() => waveformPath(project.audioAnalysis?.features?.envelopes), [project.audioAnalysis]);
  const textRows = cues.length ? [{ label: 'Lyrics', cues }, ...cueTracks] : cueTracks;
  const hasSong = !!wave || (editor && !soundtrack);
  const audioLayers = useMemo(() => (Array.isArray(project.audioLayers) ? project.audioLayers : []), [project.audioLayers]);
  // Film supplies resolved score positions, including any shot anchor. Its layers are already in film seconds.
  const musicCues = soundtrack ? audioLayers.filter((layer) => layer.role === 'score' && layer.startSec < durationSec)
    : songStartSec > 0 ? [{ id: 'song', startSec: songStartSec }] : [];
  const [audioLayerId, setAudioLayerId] = useState(null);
  const recordedId = editor?.voice.savedLayerId;
  useEffect(() => { if (recordedId) setAudioLayerId(recordedId); }, [recordedId]);
  const selectedLayer = audioLayers.find((layer) => layer.id === audioLayerId) || null;
  const [addingLayer, setAddingLayer] = useState(false);

  const scrollerRef = useRef(null);
  // A null zoom tracks the available width as the dock changes size.
  const [viewWidth, setViewWidth] = useState(0);
  const [zoom, setZoom] = useState(null);
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return undefined;
    setViewWidth(scroller.clientWidth);
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => setViewWidth(scroller.clientWidth));
    observer.observe(scroller);
    return () => observer.disconnect();
  }, []);
  const fit = fitPxPerSec(viewWidth || 320, timeline.durationSec + endingSec);
  const pxPerSec = zoom == null ? fit : clampPxPerSec(zoom, fit);
  const songStartPx = songStartSec * pxPerSec;
  const tailPx = endingSec * pxPerSec;
  const widthPx = Math.max(viewWidth - tailPx, Math.ceil(durationSec * pxPerSec));

  // What the frame loop reads: kept in a ref so the loop is started once.
  const live = useRef({});
  live.current = { pxPerSec, songStartSec, shots, splitShots: savedShots, songClock, durationSec, recording, range: validRange && !recording ? range : null, onPreview };
  const playhead = useTimelinePlayheadLoop({ live, scrollerRef });
  const { playheadRef, rulerRef, onScreenId, playing, previewMessage, pointMessage, loopRef, timeRef } = playhead;
  const clipSoundRow = useMemo(() => timelineClipSoundShots(shots), [shots]);
  const editLayer = (id, patch) => onEditAudioLayers(audioLayers.map((layer) => (layer.id === id ? { ...layer, ...patch } : layer)));
  const removeLayer = (id) => {
    setAudioLayerId(null);
    return onEditAudioLayers(audioLayers.filter((layer) => layer.id !== id));
  };
  const addLayer = (file) => {
    if (!file || !onAddAudioLayer || timeRef.current < songStartSec) return undefined;
    setAddingLayer(true);
    return Promise.resolve(onAddAudioLayer(file, roundMs(timeRef.current - songStartSec)))
      .then((layer) => { if (layer?.id) setAudioLayerId(layer.id); })
      .catch(() => {})
      .finally(() => setAddingLayer(false));
  };

  // Zoom around a fixed moment in the picture.
  const zoomAnchor = useRef(null);
  const zoomTo = useCallback((next, anchorClientX = null) => {
    const scroller = scrollerRef.current;
    const { pxPerSec: px } = live.current;
    if (scroller) {
      const playheadX = timeRef.current * px - scroller.scrollLeft;
      const playheadInView = playheadX >= 0 && playheadX <= scroller.clientWidth;
      const offset = anchorClientX != null ? anchorClientX - scroller.getBoundingClientRect().left
        : playheadInView ? playheadX : scroller.clientWidth / 2;
      zoomAnchor.current = { t: (scroller.scrollLeft + offset) / px, offset };
    }
    setZoom(next);
  }, []);
  useLayoutEffect(() => {
    const anchor = zoomAnchor.current;
    zoomAnchor.current = null;
    if (anchor && scrollerRef.current) scrollerRef.current.scrollLeft = Math.max(0, anchor.t * pxPerSec - anchor.offset);
  }, [pxPerSec]);
  const zoomBy = (factor, anchorClientX) => {
    const next = clampPxPerSec(live.current.pxPerSec * factor, fit);
    // Back at the fit zoom the timeline tracks the view's width again.
    zoomTo(next <= fit * 1.001 ? null : next, anchorClientX);
  };
  const zoomByRef = useRef(zoomBy);
  zoomByRef.current = zoomBy;
  // A trackpad pinch arrives as Ctrl + wheel; the listener is native because React's wheel is passive.
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return undefined;
    const onWheel = (event) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      zoomByRef.current(Math.exp(-event.deltaY * 0.01), event.clientX);
    };
    scroller.addEventListener('wheel', onWheel, { passive: false });
    return () => scroller.removeEventListener('wheel', onWheel);
  }, []);

  const { onRulerDown, onRulerMove, onRulerUp, onCutDown, onCutMove, onCutUp, nudgeCut, reorder,
    suppressClick, onClipDown, onClipMove, onClipUp } = useTimelinePointerInteractions({
    scrollerRef, live, timeRef, onSeek, cutDrag, setCutDrag, onMoveCut, snapPoints,
    savedShots, onReorder,
  });
  const activeIndex = savedShots.findIndex((shot) => shot.sceneId === activeSceneId);
  // Navigation follows the viewed shot, not the shot selected for editing.
  // In a gap, browse the nearest shot on either side of the playhead.
  const viewedIndex = savedShots.findIndex((shot) => shot.sceneId === onScreenId);
  const previousShot = viewedIndex >= 0 ? savedShots[viewedIndex - 1]
    : savedShots.findLast((shot) => shot.endSec <= timeRef.current);
  const nextShot = viewedIndex >= 0 ? savedShots[viewedIndex + 1]
    : savedShots.find((shot) => shot.startSec >= timeRef.current);
  const effects = useTimelineEffectSelection({
    savedShots, shots, onScreenId, onPreview, playing, onEditShot, timeRef, effectOptions, durationSec, loopRef, libraryEl, onOpenEffects,
  });
  const { effectsShot, selectedFx, fxGlitch, playheadShot, addEffect, preview, selectEffects,
    selectEffect, setEffectsOfId, setSelectedFx, effectLanes } = effects;
  const nameOf = (shot) => (shotName ? shotName(shot.scene) : `Shot ${shot.number}`);
  // The range takes precedence over an armed effect loop while the preview covers it.
  const togglePlay = () => {
    if (!onPreview) return;
    const t = timeRef.current;
    if (playing) { onPreview(roundMs(t), false); return; }
    if (validRange && range.loop && !previewMessage && !pointMessage) {
      onPreview(t < range.start || t >= range.end ? range.start : roundMs(t), true, true);
      return;
    }
    const loop = loopRef.current;
    onPreview(roundMs(loop && (t < loop.start || t >= loop.end) ? loop.start : t), true);
  };
  useKeyCapture({
    enabled: !!onPreview && !recording,
    onKeyDown: (event) => {
      if (event.code !== 'Space' || event.metaKey || event.ctrlKey || event.altKey) return false;
      if (!event.repeat) togglePlay();
      return true;
    },
  });
  const effectRows = timelineEffectRows({ effectLanes, pxPerSec, shotName, effectsShot, selectedFx, selectEffects, selectEffect, onEditShot, snapPoints });
  const stepSec = rulerStepSec(pxPerSec);
  const ticks = useMemo(() => rulerTicks(durationSec, stepSec), [durationSec, stepSec]);
  const atFit = pxPerSec <= fit * 1.001;
  const atMax = pxPerSec >= TIMELINE_MAX_PX_PER_SEC;

  // The same ordered descriptors render both halves of every track; the
  // playhead, ruler and horizontal positions are independent of stack order.
  const cueNameCounts = new Map();
  const defaultRows = [
    ...(sections.length || songStartSec > 0 ? [{
      id: 'sections', label: sectionLabel, height: 'h-4', content: (
        <div className={`${ROW_CLS} h-4`} aria-hidden="true">
          {songStartSec > 0 && (
            <span className="absolute inset-y-0 left-0 truncate px-1 text-[10px] leading-4 text-port-text-muted"
              style={{ width: songStartPx }}>Pre-music</span>
          )}
          {sections.map((section, i) => (
            <span key={`${section.startSec}-${i}`} className="absolute inset-y-0 border-l border-port-border/70 text-[10px] leading-4 text-port-text-muted"
              style={{ left: (songStartSec + section.startSec) * pxPerSec, width: Math.max(2, (section.endSec - section.startSec) * pxPerSec) }}>
              {/* The name stays in view while any of its section is. */}
              <span className="sticky left-0 inline-block max-w-full truncate px-1 align-top">{section.label}</span>
            </span>
          ))}
        </div>
      ),
    }] : []),
    { id: 'shots', label: 'Shots', height: 'h-14', content: (
      <div role="group" aria-label="Shots" className={`${ROW_CLS} h-14`}>
        {tail.map((block) => (
          <span key={block.kind} data-band="ending" role="img" aria-label={`${block.label}, ${formatTimecode(block.startSec)} to ${formatTimecode(block.endSec)} after the song`}
            title={`${block.label} · after the song · ${(block.endSec - block.startSec).toFixed(2)}s`}
            className="absolute inset-y-1 overflow-hidden rounded-sm border border-dashed border-port-border bg-port-card/60 px-1 text-[10px] leading-4 text-port-text-muted"
            style={{ left: (durationSec + block.startSec) * pxPerSec, width: Math.max(2, (block.endSec - block.startSec) * pxPerSec) }}>
            {(block.endSec - block.startSec) * pxPerSec >= NUMBER_MIN_PX ? block.label : null}
          </span>
        ))}
        {shots.map((shot, index) => {
          const width = Math.max(2, (shot.endSec - shot.startSec) * pxPerSec);
          const moving = reorder?.from === index;
          const target = reorder && reorder.to === index && !moving;
          const poster = posters?.get(shot.sceneId) ?? scenePosterSrc(shot.scene, project.scenes);
          // A shot's own picture is flipped when mirrored; an override (a Blender poster) is already the film's frame.
          const mirror = posters?.get(shot.sceneId) ? undefined : sceneMirrorStyle(shot.scene);
          const active = shot.sceneId === activeSceneId;
          return (
            <button key={shot.sceneId} type="button" data-scene-id={shot.sceneId}
              onClick={() => { if (!suppressClick.current) onOpenShot?.(shot.scene); }}
              onPointerDown={(event) => onClipDown(event, index)} onPointerMove={onClipMove}
              onPointerUp={onClipUp} onPointerCancel={(event) => onClipUp(event, true)}
              aria-pressed={active} aria-current={shot.sceneId === onScreenId ? 'true' : undefined}
              aria-label={`Open ${shotName ? shotName(shot.scene) : `shot ${shot.number}`}, ${formatTimecode(shot.startSec)} to ${formatTimecode(shot.endSec)}`}
              title={`${shotName ? shotName(shot.scene) : `Shot ${shot.number}`} · ${(shot.endSec - shot.startSec).toFixed(2)}s`}
              className={`absolute inset-y-1 overflow-hidden rounded-sm border bg-port-card text-left ${moving ? 'z-30 opacity-70' : ''} ${target ? 'ring-2 ring-port-warning' : ''} ${active ? 'z-10 border-port-accent ring-2 ring-port-accent' : shot.sceneId === onScreenId ? 'border-port-text' : shot.scene.shotSheet?.checked ? 'border-port-success' : 'border-port-border'}`}
              style={{ left: shot.startSec * pxPerSec, width, transform: moving ? `translateX(${reorder.dx}px)` : undefined }}>
              {poster && <ShotTileImage key={poster} src={poster} style={mirror} />}
              {width >= NUMBER_MIN_PX && (
                <span className="port-media-overlay-strong absolute left-0.5 top-0.5 rounded px-1 text-[10px] font-medium leading-4 tabular-nums">{shot.number}</span>
              )}
            </button>
          );
        })}
        {cuts.map((cut) => {
          const shot = shots[cut.index];
          const across = shots[cut.index + (cut.edge === 'end' ? 1 : -1)];
          // Too tight to grab without covering the clips beside it: zoom in to move this cut.
          if (cutDrag?.id !== cut.id && [shot, across].some((side) => side && (side.endSec - side.startSec) * pxPerSec < CUT_MIN_CLIP_PX)) return null;
          const t = cut.edge === 'end' ? shot.endSec : shot.startSec;
          const dragging = cutDrag?.id === cut.id;
          const name = shotName ? shotName(shot.scene) : `shot ${shot.number}`;
          return (
            <div key={cut.id} role="slider" tabIndex={0} aria-orientation="horizontal"
              aria-label={cut.edge === 'end' ? `Cut after ${name}` : `Start of ${name}`}
              aria-valuemin={round2(cut.minSec)} aria-valuemax={round2(cut.maxSec)} aria-valuenow={round2(t)} aria-valuetext={formatTimecode(t)}
              title={cut.movesSong ? 'Drag to move the song start and all shots on the song' : 'Drag to move this cut'}
              onPointerDown={(event) => onCutDown(event, cut)} onPointerMove={onCutMove}
              onPointerUp={onCutUp} onPointerCancel={(event) => onCutUp(event, true)}
              onKeyDown={(event) => nudgeCut(event, cut)}
              className="group absolute inset-y-0 z-20 flex w-6 -translate-x-1/2 cursor-ew-resize touch-none select-none justify-center focus:outline-hidden pointer-coarse:w-8"
              style={{ left: t * pxPerSec }}>
              <span className={`my-1 w-1 rounded-full ${dragging ? (cutDrag.snapped ? 'bg-port-success' : 'bg-port-accent') : 'bg-port-text/50 group-hover:bg-port-accent group-focus-visible:bg-port-accent'}`} />
            </div>
          );
        })}
      </div>
    ) },
    ...effectRows.map(row => ({
      id: 'effect:' + row.id, label: row.label, height: FX_ROW_H,
      content: <div role="group" aria-label={row.label} className={`${ROW_CLS} ${FX_ROW_H}`}>{row.content}</div>,
    })),
    ...textRows.map(row => {
      const name = row.id || row.label;
      const occurrence = cueNameCounts.get(name) || 0;
      cueNameCounts.set(name, occurrence + 1);
      const isSelectable = selectableRow(row);
      const { laneCount, items } = layoutCueRow(row, pxPerSec, widthPx, songStartSec);
      const rowHeight = isSelectable ? selectableRowHeight(laneCount) : { className: 'h-5', style: undefined };
      const laneItemCls = laneCount > 1
        ? 'top-[calc(var(--cue-lane)*1.75rem+0.125rem)] h-6 pointer-coarse:top-[calc(var(--cue-lane)*3rem+0.125rem)] pointer-coarse:h-11'
        : 'inset-y-0.5';
      return { id: `cue:${name}:${occurrence}`, label: row.label, height: rowHeight.className, heightStyle: rowHeight.style, content: (
        // A row whose cues can be selected is a labelled group of buttons; a plain text row stays hidden from assistive tech.
        <div key={row.label} className={`${ROW_CLS} ${rowHeight.className}`} style={rowHeight.style} {...(isSelectable ? { role: 'group', 'aria-label': row.label } : { 'aria-hidden': true })}>
          {items.map(({ cue, left, width, lane }) => {
            const itemStyle = laneCount > 1 ? { left, width, '--cue-lane': lane } : { left, width };
            if (cue.onSelect) {
              return (
                <button key={cue.id} type="button" title={cue.label ?? cue.text} aria-label={cue.label ?? cue.text} onClick={cue.onSelect}
                  className={`absolute ${laneItemCls} min-h-6 min-w-6 pointer-coarse:min-h-11 overflow-hidden truncate rounded-sm border px-1 text-left text-[10px] leading-4 text-port-text focus:outline-hidden focus-visible:ring-2 focus-visible:ring-port-accent ${CUE_TONES[cue.tone] ?? CUE_TONES.default}`}
                  style={itemStyle}>
                  {width >= CUE_TEXT_MIN_PX ? cue.text : null}
                </button>
              );
            }
            return (
              <span key={cue.id} title={cue.text}
                className={`absolute ${laneItemCls} overflow-hidden truncate rounded-sm border border-port-warning/40 bg-port-warning/15 px-1 text-[10px] leading-4 text-port-text`}
                style={itemStyle}>
                {width >= CUE_TEXT_MIN_PX ? cue.text : null}
              </span>
            );
          })}
        </div>
      ) };
    }),
    ...(hasSong ? [{
      id: 'song', label: 'Song', height: AUDIO_LAYER_ROW_H, monitorKey: 'song',
      content: wave ? (
        <svg aria-hidden="true" data-testid="shot-timeline-waveform" className={`${ROW_CLS} block ${AUDIO_LAYER_ROW_H} text-port-accent/60`} style={{ marginLeft: songStartPx }} width={songDurationSec * pxPerSec}
          viewBox={`0 0 ${songDurationSec} 1`} preserveAspectRatio="none">
          <path d={wave} fill="currentColor" />
        </svg>
      ) : <div className={`${ROW_CLS} ${AUDIO_LAYER_ROW_H}`} />,
    }] : []),
    ...audioLayers.map(layer => ({
      id: 'layer:' + layer.id, label: layer.label || 'Audio', height: AUDIO_LAYER_ROW_H, monitorKey: 'layer:' + layer.id, layer,
      content: (
        <div key={layer.id} role="group" aria-label={`Audio layer: ${layer.label || 'Audio'}`} className={`${ROW_CLS} ${AUDIO_LAYER_ROW_H}`}>
          <TimelineAudioLayerRow layer={layer} pxPerSec={pxPerSec} durationSec={songDurationSec} songStartSec={songStartSec} snapPoints={songPoints}
            selected={layer.id === audioLayerId} onSelect={(id, toggle = true) => setAudioLayerId((current) => (toggle && current === id ? null : id))}
            onMove={onEditAudioLayers ? (id, startSec) => editLayer(id, { startSec }) : null}
            onTrim={onEditAudioLayers && !soundtrack ? (id, patch) => editLayer(id, patch) : null} />
        </div>
      ),
    })),
    ...(clipSoundRow.length ? [{
      id: 'clips', label: 'Clip sound', height: AUDIO_LAYER_ROW_H, monitorKey: 'clips', content: (
        <div role="group" aria-label="Clip sound" className={`${ROW_CLS} ${AUDIO_LAYER_ROW_H}`}>
          <TimelineClipSoundRow shots={clipSoundRow} pxPerSec={pxPerSec} shotName={shotName} activeSceneId={activeSceneId} onOpen={onOpenShot} />
        </div>
      ),
    }] : []),
    ...monitorRows.map(row => ({
      id: 'monitor:' + row.id, label: row.label, height: AUDIO_LAYER_ROW_H, monitorKey: row.id,
      content: <div className={`${ROW_CLS} ${AUDIO_LAYER_ROW_H} flex items-center px-2 text-xs text-port-text-muted truncate`}>{row.detail}</div>,
    })),
  ];
  const stack = useShotTimelineTrackOrder(soundtrack ? 'film' : 'music-video', project.id, defaultRows);
  const rulerRowH = onRangeChange ? RULER_RANGE_ROW_H : RULER_ROW_H;
  const rowLabels = [{ id: 'time', label: 'Time', height: rulerRowH }, ...stack.rows];

  const tracks = (
    <div role="group" aria-label="Timeline tracks" inert={recording || undefined} className="min-h-[min(4rem,50%)] flex-1 overflow-y-auto border-t border-port-border">
      <div className="flex min-w-0 bg-port-bg">
      {/* Each row's name, beside the row; it stays put while the rows scroll. */}
      <div className={'shrink-0 border-r border-port-border bg-port-card ' + (editor && rowLabels.some(row => row.monitorKey) ? 'w-24 sm:w-48 pointer-coarse:sm:w-52' : 'w-[4.5rem] sm:w-24')}>
        {rowLabels.map(({ id, label, height, heightStyle, monitorKey, layer }) => (
          <div aria-hidden={!(monitorKey && editor)} data-timeline-track-label={id} key={id} className={`${ROW_CLS} ${height} flex items-center px-1.5 text-[10px] font-medium leading-3 text-port-text-muted`} style={heightStyle}>
            {monitorKey && editor ? <TrackHeader name={label} trackKey={monitorKey} layer={layer}
              onMute={layer && onEditAudioLayers ? () => editLayer(layer.id, { muted: !layer.muted }) : null}
              onRemove={layer && onEditAudioLayers ? () => removeLayer(layer.id) : null}
              onEdit={layer && onEditAudioLayers ? () => setAudioLayerId(layer.id) : null} />
              : <span className="line-clamp-2 [overflow-wrap:anywhere]">{label}</span>}
          </div>
        ))}
      </div>
      <div ref={scrollerRef} data-testid="shot-timeline-scroller" className="relative min-w-0 flex-1 overflow-x-auto overscroll-x-contain">
        {/* Clipped across: a label or handle hanging past the song's end would otherwise scroll a fitted timeline. */}
        <div className="relative overflow-x-clip" style={{ width: `${widthPx + tailPx}px` }}>
         <div className="relative" style={{ width: `${widthPx}px` }}>
          {/* The ruler scrubs (touch-none); the tracks under it pan the view. */}
          <div className="relative">
            <div ref={rulerRef} role="slider" tabIndex={0} aria-label="Seek" aria-valuemin={0} aria-valuemax={Math.round(durationSec)} aria-valuenow={0}
              className={`${ROW_CLS} ${rulerRowH} cursor-pointer touch-none select-none`}
              onPointerDown={onRulerDown} onPointerMove={onRulerMove} onPointerUp={onRulerUp} onPointerCancel={onRulerUp}
              onKeyDown={(event) => {
                const dir = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
                if (!dir) return;
                event.preventDefault();
                const t = Math.min(Math.max(0, timeRef.current + dir * (event.shiftKey ? 1 : 1 / 24)), durationSec);
                timeRef.current = t;
                onSeek?.(roundMs(t));
              }}>
              {/* A label with no room before the end is left off rather than cut in half. */}
              {ticks.filter((t) => t * pxPerSec + TICK_LABEL_PX <= widthPx).map((t) => (
                <span key={t} className="pointer-events-none absolute inset-y-0 flex items-center border-l border-port-border pl-1 text-[10px] tabular-nums text-port-text-muted" style={{ left: t * pxPerSec }}>
                  {tickLabel(t, stepSec)}
                </span>
              ))}
              {musicCues.map(({ id, startSec }) => startSec > 0 && startSec < durationSec && (
                <span key={id} data-music-cue={id} aria-hidden="true" className="pointer-events-none absolute inset-y-0 border-l-2 border-port-accent"
                  style={{ left: startSec * pxPerSec }} />
              ))}
              {endingSec > 0 && (
                <span data-testid="shot-timeline-total" className="pointer-events-none absolute inset-y-0 z-10 flex items-center whitespace-nowrap bg-port-card/80 px-1 text-[10px] font-medium tabular-nums text-port-text"
                  style={{ left: (durationSec + endingSec) * pxPerSec, transform: 'translateX(-100%)' }}>
                  Total {tickLabel(totalSec, 1)}
                </span>
              )}
            </div>
            {onRangeChange && <TimelineRangeMarks range={range} valid={validRange} limit={rangeLimit} pxPerSec={pxPerSec} onChange={setRangePoint} />}
          </div>
          {stack.rows.map(row => <Fragment key={row.id}>{row.content}</Fragment>)}
          <div ref={playheadRef} data-testid="shot-timeline-playhead" aria-hidden="true" className="pointer-events-none absolute inset-y-0 left-0 z-20 w-px bg-port-error" />
         </div>
        </div>
      </div>
      </div>
      {selectedLayer && onEditAudioLayers && (
        <TimelineAudioLayerPanel showVoiceEnhance={!soundtrack} maxVolume={soundtrack ? soundtrackGainLimit(selectedLayer.role) : undefined} key={selectedLayer.id} layer={selectedLayer}
          voice={soundtrack && selectedLayer.role === 'voiceover' ? editor?.voice : null}
          songStartSec={songStartSec} beforeSong={playhead.beforeSong} playheadSec={() => timeRef.current - songStartSec}
          onChange={(patch) => editLayer(selectedLayer.id, patch)}
          tools={audioLayerTools} onRemove={() => removeLayer(selectedLayer.id)} onClose={() => setAudioLayerId(null)} />
      )}
      {(() => {
        const picture = (shot) => {
          if (!shot) return null;
          if (playheadPicture && shot.sceneId === onScreenId) return playheadPicture;
          return posters?.get(shot.sceneId) ?? scenePosterSrc(shot.scene, project.scenes);
        };
        if (effectsShot) {
          const panel = (
            <TimelineEffectsPanel scene={effectsShot.scene} name={nameOf(effectsShot)} options={effectOptions}
              isLast={project.scenes[project.scenes.length - 1]?.sceneId === effectsShot.sceneId}
              onChange={onEditShot ? (patch) => onEditShot(effectsShot.sceneId, patch) : null}
              selectedIndex={selectedFx?.sceneId === effectsShot.sceneId && fxGlitch ? selectedFx.index : null} onPreview={preview} onPreviewGlitches={effects.previewGlitches}
              picture={picture(effectsShot)} inPanel={!!libraryEl}
              onClose={() => { setEffectsOfId(null); setSelectedFx(null); }} />
          );
          return libraryEl ? createPortal(panel, libraryEl) : panel;
        }
        return libraryEl && effectOptions ? createPortal(
          <TimelineEffectLibrary
            effectCount={effects.playheadGlitches.length}
            onAdd={onEditShot && playheadShot ? (style) => addEffect(style) : null}
            onManage={playheadShot ? () => selectEffects(playheadShot.sceneId, false) : null}
            shotName={playheadShot ? nameOf(playheadShot) : null}
            picture={picture(playheadShot)}
          />,
          libraryEl,
        ) : null;
      })()}
      {off.length > 0 && (
        <div role="group" aria-label="Shots off the timeline" className="flex min-w-0 flex-wrap items-center gap-1 border-t border-port-border px-2 py-1 text-xs">
          <span className="text-port-text-muted">Untimed shots</span>
          {off.map((scene, i) => (
            <button key={scene.sceneId} type="button" onClick={() => onOpenShot?.(scene)} aria-pressed={scene.sceneId === activeSceneId}
              className={`min-h-[44px] rounded border px-2 pointer-fine:sm:min-h-[28px] ${scene.sceneId === activeSceneId ? 'border-port-accent text-port-accent' : 'border-port-border text-port-text'}`}>
              {shotName ? shotName(scene) : `Shot ${i + 1}`}
            </button>
          ))}
        </div>
      )}
    </div>
  );

  return (
    <section aria-label="Timeline" className={`absolute inset-0 flex min-w-0 flex-col ${flush ? 'bg-transparent' : 'rounded-lg border border-port-border bg-port-card'}`}>
      {/* Keep room for tracks even when the controls wrap in a short dock. */}
      <div className="@container min-h-0 overflow-y-auto">
        <ShotTimelineToolbar recording={recording} fitLabel={fitLabel ?? (songStartSec > 0 ? 'Fit the whole video' : undefined)} playhead={playhead}
          musicStartSec={musicCues.length === 1 ? musicCues[0].startSec : null} effects={effects} durationSec={durationSec} cutDrag={cutDrag} draggedCut={draggedCut}
          onTogglePlay={onPreview && togglePlay} onReorder={onReorder} activeIndex={activeIndex} savedShots={savedShots}
          onNavigateShot={navigateShot} previousShot={previousShot} nextShot={nextShot}
          currentShotNumber={savedShots[viewedIndex]?.number} onArrangeTracks={stack.rows.length > 1 ? stack.open : null}
          onSplitShot={onSplitShot} shotActions={shotActions} effectOptions={effectOptions} onEditShot={onEditShot} onAddAudioLayer={onAddAudioLayer}
          boardUndo={boardUndo} onUndoBoardEdit={onUndoBoardEdit} undoingBoard={undoingBoard} editHistory={editHistory}
          addingLayer={addingLayer || !!editor?.voice.take} addLayer={addLayer} zoomBy={zoomBy} zoomTo={zoomTo} atFit={atFit} atMax={atMax} />
        {onRangeChange && <div inert={recording || undefined}><TimelineRangeControls range={range} songRange={songRange} valid={validRange} limit={rangeLimit} rangeMessage={rangeMessage}
          previewMessage={previewMessage} pointMessage={pointMessage}
          onSetPoint={(edge) => { if (!songClock?.()?.unknownSongOffset) setRangePoint(edge, timeRef.current); }}
          onSelectShot={() => { if (!songClock?.()?.unknownSongOffset) selectShotRange(); }} removal={rangeRemoval}
          onChange={onRangeChange} excerpts={excerpts} draftUnavailable={draftUnavailable} projectId={project.id} /></div>}
      </div>
      {tracks}
      <ShotTimelineTrackOrder stack={stack} recording={recording} />
    </section>
  );
}
