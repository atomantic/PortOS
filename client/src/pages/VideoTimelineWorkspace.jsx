import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Pause, Play, Volume2, VolumeX } from '../components/icons';
import { BedAudio } from '../components/media/VideoTimelineLanes';
import TimelineEffectsFrame from '../components/media/TimelineEffectsFrame.jsx';
import TimelineStagePicture, { TimelinePlayerStatus } from '../components/media/TimelineStagePicture.jsx';
import WaveformToggle from '../components/media/waveform/WaveformToggle.jsx';
import VideoTimelineTracks from '../components/media/VideoTimelineTracks';
import toast from '../components/ui/Toast';
import { clamp, formatTimecode } from '../lib/formatters';
import { plainCutNote, timelineEffectsPlan } from '../lib/timelineEffectsPlan.js';
import {
  assetUrl, bedAssetId, clampOverlayPlace, cutClip, fadeMultiplier, findSegmentAt, historySourceDuration, overlayOpacityAt, renderOnlyEffects, segmentDuration, segmentStarts, timelineFps,
} from '../lib/videoTimelineModel';
import { matchFrame } from '../lib/videoTimelineSource.js';
import { MAX_SEGMENTS } from '../../../server/lib/video/videoTimelineConstraints.js';
import { fitPxPerSec } from '../lib/musicVideoTimeline.js';
import useContainerWidth from '../hooks/useContainerWidth.js';
import useKeyCapture from '../hooks/useKeyCapture.js';
import { useLocalStorageBool } from '../hooks/useLocalStorageBool.js';
import usePointerDrag from '../hooks/usePointerDrag.js';
import { useTimelinePlayback } from './useTimelinePlayback';

// The three edits of the clip in the preview. `what` names the edit on the Undo button.
const CUT_EDITS = [
  { edit: 'start', label: 'Start here', what: 'start change', shortcut: 'q', title: 'The clip begins at this picture (Q)' },
  { edit: 'split', label: 'Split', what: 'split', shortcut: 's', title: 'Two clips that meet at this picture (S)' },
  { edit: 'end', label: 'End here', what: 'end change', shortcut: 'w', title: 'The clip ends at this picture (W)' },
];

// The frame keys of Film's stepper, and the arrows. Each value counts steps.
const FRAME_KEYS = { ArrowLeft: -1, ArrowRight: 1, ',': -1, '.': 1 };
const CUT_KEYS = { ArrowUp: -1, ArrowDown: 1 };
// A range input or slider holds the arrows (and , .) but no letters. Text and number fields never reach the page: the shared guard drops them.
const ARROW_OWNERS = 'input, [role="slider"]';
const KEY_OWNERS = '[role="menu"], [role="listbox"]';

function evaluateCut(edit, segment, within, segmentCount, metaFor, fps) {
  if (!segment) return { reason: 'Add a clip first.' };
  if (edit === 'split' && segmentCount >= MAX_SEGMENTS) {
    return { reason: `Video lane limit reached (${MAX_SEGMENTS}). Remove a clip first.` };
  }
  const meta = segment.type === 'clip' ? metaFor(segment.clipId) : null;
  return cutClip(segment, within, edit, {
    fps,
    sourceDur: historySourceDuration(meta),
    sourceFps: meta?.fps,
  });
}

// An overlay's picture over the preview. Only the selected one takes the pointer: a drag moves it.
const OverlayPicture = memo(function OverlayPicture({ overlay, src, opacity, selected, onMove, overlayRefs }) {
  const imgRef = useRef(null);
  useEffect(() => {
    const map = overlayRefs.current;
    if (imgRef.current) map.set(overlay._key, imgRef.current);
    return () => { map.delete(overlay._key); };
  }, [overlayRefs, overlay._key]);
  const { value, handlers } = usePointerDrag({
    resolve: ({ dx, dy, frame }) => ({
      x: clampOverlayPlace((overlay.x || 0) + dx / frame.width),
      y: clampOverlayPlace((overlay.y || 0) + dy / frame.height),
    }),
    onDrop: (place) => onMove(overlay._key, place),
  });
  const { x, y } = value ?? overlay;
  return (
    <img
      ref={imgRef}
      src={src}
      alt=""
      draggable={false}
      data-testid="overlay-preview"
      style={{ left: `${(x || 0) * 100}%`, top: `${(y || 0) * 100}%`, width: `${(overlay.width || 0.25) * 100}%`, opacity }}
      className={`absolute max-w-none ${selected ? 'cursor-move touch-none outline-2 outline-dashed outline-port-accent' : 'pointer-events-none'}`}
      {...(selected ? handlers : {})}
    />
  );
});

export default function VideoTimelineWorkspace({
  visible, lanes, playSegments, playTracks, total, canvasAspect, storedFps, playheadRef, playersRef, reportBedDuration,
  metaFor, imageFor, selection, setSelection, patchLane, removeFromLane, moveSegment, cutSegment,
  isSegmentMissing, isOverlayMissing, isBedMissing, bedName, bedDurationFor, finishing, onMatchFrame,
}) {
  const { segments, overlays, audio } = lanes;
  const [laneRef, lanesWidth] = useContainerWidth();
  // The slider goes down to the whole cut in view. 0 stands for that end, so the cut stays in view when the window or its length changes.
  const [zoom, setZoom] = useState(60);
  const minZoom = Math.min(20, lanesWidth ? fitPxPerSec(lanesWidth, total) : 20);
  const pxPerSec = Math.max(minZoom, zoom);

  const sliderRef = useRef(null);
  const timecodeRef = useRef(null);
  const fadeScrimRef = useRef(null);
  const playheadLineRef = useRef(null);
  const rulerRef = useRef(null);
  const scrollFollowRef = useRef(null);
  const scrubRef = useRef(null);
  const overlayRefs = useRef(new Map());
  const cutButtonRefs = useRef(new Map());
  const onFrameRef = useRef(null);

  const fps = useMemo(() => timelineFps(playSegments, metaFor, storedFps), [playSegments, metaFor, storedFps]);
  const [effectsOn, setEffectsOn] = useLocalStorageBool('portos-timeline-effects', true);
  const effects = useMemo(
    () => (effectsOn ? timelineEffectsPlan(playSegments, { finishing, metaFor, fps }) : null),
    [effectsOn, playSegments, finishing, metaFor, fps],
  );
  const selectedOverlay = useMemo(
    () => (selection?.lane === 'overlay' ? overlays.find((item) => item._key === selection.key) ?? null : null),
    [selection, overlays],
  );

  const {
    t, playing, muted, seek, togglePlaying, toggleMuted,
    videoRef, bedRegistry, activeSegment, activeIndex, nextSegment, placeLoadedVideo, activeWithin, activeStart, status,
  } = useTimelinePlayback({
    playSegments, playTracks, clipVolume: audio.clipVolume, total, metaFor, playheadRef, visible, onFrameRef, selectedOverlay,
  });

  // Update playhead line, range slider, timecode, ruler ARIA, cut buttons, fade scrim,
  // overlay opacities, and lane auto-scroll directly through DOM refs during playback
  // without triggering React re-renders.
  const syncFrameDom = useCallback((sec, segInfo, seg, autoScroll) => {
    const clampedSec = Math.min(sec, total);
    if (playheadLineRef.current) {
      playheadLineRef.current.style.transform = `translateX(${clampedSec * pxPerSec}px)`;
    }
    if (sliderRef.current) {
      sliderRef.current.value = String(clampedSec);
    }
    if (timecodeRef.current) {
      timecodeRef.current.textContent = formatTimecode(sec);
    }
    if (rulerRef.current) {
      rulerRef.current.setAttribute('aria-valuenow', String(clampedSec));
      rulerRef.current.setAttribute('aria-valuetext', formatTimecode(clampedSec));
    }
    for (const entry of CUT_EDITS) {
      const btn = cutButtonRefs.current.get(entry.edit);
      if (!btn) continue;
      const { reason } = evaluateCut(entry.edit, seg, segInfo.within, segments.length, metaFor, fps);
      if (reason) {
        if (btn.getAttribute('aria-disabled') !== 'true') btn.setAttribute('aria-disabled', 'true');
      } else if (btn.hasAttribute('aria-disabled')) {
        btn.removeAttribute('aria-disabled');
      }
      const nextTitle = reason || entry.title;
      if (btn.title !== nextTitle) btn.title = nextTitle;
    }
    if (fadeScrimRef.current) {
      const scrim = seg
        ? 1 - fadeMultiplier(seg.fadeInSec || 0, seg.fadeOutSec || 0, segmentDuration(seg), segInfo.within)
        : 0;
      fadeScrimRef.current.style.opacity = String(scrim);
    }
    for (const overlay of overlays) {
      const el = overlayRefs.current.get(overlay._key);
      if (el) el.style.opacity = String(overlayOpacityAt(overlay, sec, total));
    }
    if (autoScroll) scrollFollowRef.current?.(clampedSec);
  }, [total, pxPerSec, overlays, segments.length, metaFor, fps]);

  useLayoutEffect(() => {
    onFrameRef.current = (sec, segInfo, seg) => syncFrameDom(sec, segInfo, seg, true);
  }, [syncFrameDom]);

  useLayoutEffect(() => {
    if (!visible) return;
    const sec = playing ? playheadRef.current : t;
    const segInfo = playing ? findSegmentAt(playSegments, sec) : { index: -1, within: activeWithin, startAtProj: activeStart };
    const seg = playing ? (segInfo.index >= 0 ? playSegments[segInfo.index] : null) : activeSegment;
    syncFrameDom(sec, segInfo, seg, false);
  }, [visible, t, playing, total, pxPerSec, playSegments, activeSegment, activeWithin, activeStart, playheadRef, syncFrameDom]);

  useEffect(() => {
    playersRef.current.stopCut = () => { if (playing) togglePlaying(); };
    playersRef.current.showAt = (sec) => { if (!playing) seek(clamp(sec, 0, total)); };
  }, [playing, togglePlaying, seek, total, playersRef]);
  useEffect(() => { if (playing) { playersRef.current.stopLibrary?.(); playersRef.current.stopFit?.(); } }, [playing, playersRef]);

  useKeyCapture({
    enabled: visible,
    onKeyDown: (event) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return false;
      // The source monitor has its own keys while the keyboard is in it.
      if (event.target.closest?.('[data-source-monitor]')) return false;
      // While a slider of the clip's effects has the focus, a letter must not cut the clip and Delete must not remove it.
      if (event.code !== 'Space' && event.target.closest?.('[data-clip-effects] input')) return false;
      if (event.key === 'Delete' || event.key === 'Backspace') {
        const focusedKey = event.target.closest?.('[data-entry-key]')?.dataset.entryKey;
        // Tab reaches a block without selecting it. The key must not remove another one than the ring shows.
        if (!selection || (focusedKey && focusedKey !== selection.key)) return false;
        if (event.repeat) return true;
        removeFromLane(selection.lane, selection.key);
        return true;
      }
      if (segments.length === 0) return false;
      if (event.code === 'Space') {
        if (!event.repeat) togglePlaying();
        return true;
      }
      return editAtPlayhead(event);
    },
  });

  // Step a frame, jump to a cut or edit the clip under the playhead. True claims the key.
  const editAtPlayhead = (event) => {
    const { key, shiftKey, target } = event;
    const frames = FRAME_KEYS[key];
    const cutStep = CUT_KEYS[key];
    const cut = CUT_EDITS.find((entry) => entry.shortcut === key.toLowerCase());
    if (!frames && !cutStep && !cut) return false;
    if (shiftKey && !frames) return false;
    if (target.closest?.(KEY_OWNERS) || document.querySelector('[role="menu"]')) return false;
    if (!cut && target.closest?.(ARROW_OWNERS)) return false;
    // A clip picked up with Space moves with the arrows.
    if (target.closest?.('[aria-roledescription="sortable"][aria-pressed="true"]')) return false;
    // A menu button opens with Up and Down.
    if (cutStep && target.closest?.('[aria-haspopup]')) return false;
    if (cut) {
      if (!event.repeat) applyCut(cut);
      return true;
    }
    const at = clamp(playheadRef.current, 0, total);
    if (frames) {
      seek(clamp(at + frames * (shiftKey ? 1 : 1 / fps), 0, total));
      return true;
    }
    const points = [...segmentStarts(playSegments), total];
    const next = cutStep > 0 ? points.find((point) => point > at + 0.001) : points.findLast((point) => point < at - 0.001);
    if (next !== undefined) seek(next);
    return true;
  };

  // A clip the user picks is shown in the preview, unless the film is playing or already stands in that clip.
  // An overlay or song added or changed in place is shown too when the playhead is outside it (added at the end, it starts at 0:00).
  useEffect(() => {
    if (!selection?.show || playing) return;
    if (selection.inPlace && (selection.lane === 'overlay' || selection.lane === 'audio')) {
      const entry = (selection.lane === 'overlay' ? overlays : audio.tracks).find((item) => item._key === selection.key);
      const at = playheadRef.current;
      if (entry && (at < entry.startSec || at >= entry.startSec + entry.durationSec)) seek(entry.startSec);
      return;
    }
    if (activeSegment?._key === selection.key) return;
    const index = playSegments.findIndex((segment) => segment._key === selection.key);
    if (index >= 0) seek(segmentStarts(playSegments)[index]);
  }, [selection]);

  const handleOverlayMove = useCallback(
    (key, place) => patchLane('overlay', key, () => place, 'position change'),
    [patchLane],
  );

  // The same linear ramp ffmpeg's `fade` applies, rendered as a black scrim so
  // the preview shows the cut the export will make.
  const activeFadeScrim = activeSegment
    ? 1 - fadeMultiplier(
      activeSegment.fadeInSec || 0,
      activeSegment.fadeOutSec || 0,
      segmentDuration(activeSegment),
      activeWithin,
    )
    : 0;
  const hasActiveFade = Boolean(activeSegment && ((activeSegment.fadeInSec || 0) > 0 || (activeSegment.fadeOutSec || 0) > 0));

  if (!visible) return null;

  const playheadSec = Math.min(t, total);

  // What the picture above leaves out: every effect while they are off, else the cuts that the render plays plain too.
  const renderOnly = effects ? [] : renderOnlyEffects(segments, finishing);
  const leftOut = effects ? plainCutNote(effects.plainCuts)
    : renderOnly.length > 0 && `Only the render shows the ${new Intl.ListFormat('en').format(renderOnly)}.`;

  const cuts = CUT_EDITS.map((entry) => ({
    ...entry,
    ...evaluateCut(entry.edit, activeSegment, activeWithin, segments.length, metaFor, fps),
  }));
  const applyCut = ({ edit, what }) => {
    const liveT = clamp(playheadRef.current, 0, total);
    const { index: liveIndex, within: liveWithin, startAtProj: liveStart } = findSegmentAt(playSegments, liveT);
    const liveSegment = liveIndex >= 0 ? playSegments[liveIndex] : null;
    const liveCut = evaluateCut(edit, liveSegment, liveWithin, segments.length, metaFor, fps);
    // A touch screen shows no tooltip, so a press says why the button is off.
    if (liveCut.reason) {
      toast(liveCut.reason);
      return;
    }
    // Stops playback. "Start here" follows the picture to the clip's new start; a split stays in the second part.
    const splitAt = edit === 'split' ? liveStart + segmentDuration(liveCut.clips[0]) : 0;
    cutSegment(liveSegment._key, liveCut.clips, what, () => seek(edit === 'start' ? liveStart : Math.max(liveT, splitAt)));
  };
  const openMatchedFrame = () => {
    const liveT = clamp(playheadRef.current, 0, total);
    const { index, within } = findSegmentAt(playSegments, liveT);
    const segment = playSegments[index];
    const match = matchFrame(segment, within, segment?.type === 'clip' ? metaFor(segment.clipId) : null);
    if (match.reason) {
      toast(match.reason);
      return;
    }
    seek(liveT); // Stops playback on this picture.
    onMatchFrame(match.clip, { atSec: match.sourceSec, matchedSec: liveT });
  };

  return (
    <div className="space-y-3 min-w-0">
      {/* The preview adopts the CANONICAL render canvas, not a fixed 16:9
          box — overlay x/y/width are normalized against that canvas, so a
          portrait or square project would otherwise place them somewhere
          the export does not. */}
      <div
        className="always-dark mx-auto w-(--timeline-preview-width) bg-black rounded-lg overflow-hidden relative"
        style={{
          aspectRatio: canvasAspect,
          '--timeline-preview-width': `min(100%, calc(max(180px, 40dvh) * ${canvasAspect}))`,
        }}
      >
        <TimelineEffectsFrame
          plan={effects}
          playheadRef={playheadRef}
          t={t}
          playing={playing}
          aspect={canvasAspect}
          picture={(
            <>
              <TimelineStagePicture
                segments={playSegments}
                activeIndex={activeIndex}
                nextSegment={nextSegment}
                metaFor={metaFor}
                videoRef={videoRef}
                playheadRef={playheadRef}
                t={t}
                playing={playing}
                onActiveMetadata={placeLoadedVideo}
              />
              {activeSegment && isSegmentMissing(activeSegment) && (
                <div className="absolute inset-0 flex items-center justify-center text-port-text-muted text-sm">
                  Source missing
                </div>
              )}
              {/* The segment fade scrim sits UNDER the overlay lane, matching the
                  export: ffmpeg fades each segment before concat and composites
                  overlays afterwards, so a fade dims the base video and leaves
                  the overlay at its own opacity. */}
              {(activeFadeScrim > 0 || (playing && hasActiveFade)) && (
                <div
                  ref={fadeScrimRef}
                  data-testid="fade-scrim"
                  data-picture-fade
                  aria-hidden="true"
                  style={{ opacity: activeFadeScrim }}
                  className="absolute inset-0 bg-black pointer-events-none"
                />
              )}
            </>
          )}
        >
          {/* Overlay lane, composited exactly as ffmpeg will: normalized
              position/width against the canvas, alpha from the same ramp.
              Every overlay stays MOUNTED and rides its opacity to zero —
              unmounting at the window edge would re-decode the image on each
              boundary crossing while scrubbing. */}
          {overlays.map((overlay) => {
            const src = assetUrl(overlay.assetKind, overlay.assetFile);
            const opacity = overlayOpacityAt(overlay, t, total);
            return src && (
              <OverlayPicture
                key={overlay._key}
                overlay={overlay}
                src={src}
                opacity={opacity}
                selected={opacity > 0 && selection?.lane === 'overlay' && selection.key === overlay._key}
                onMove={handleOverlayMove}
                overlayRefs={overlayRefs}
              />
            );
          })}
        </TimelineEffectsFrame>
        {segments.length === 0 && (
          <div className="absolute inset-0 flex items-center justify-center text-port-text-muted text-sm">
            Add clips to start
          </div>
        )}
        <TimelinePlayerStatus>{status}</TimelinePlayerStatus>
      </div>

      {leftOut && <p className="text-xs text-port-text-muted">{leftOut}</p>}

      {/* Bed playback elements. Hidden — the timeline lane is the UI. */}
      {audio.tracks.map((track) => (
        <BedAudio
          key={track._key}
          trackKey={track._key}
          assetId={bedAssetId(track)}
          src={assetUrl(track.assetKind, track.assetFile)}
          registry={bedRegistry}
          onDuration={reportBedDuration}
        />
      ))}

      <div className="flex flex-wrap items-center gap-2 text-xs text-port-text-muted">
        <button
          type="button"
          onClick={togglePlaying}
          disabled={segments.length === 0}
          className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-2 bg-port-card border border-port-border rounded-md hover:border-port-accent disabled:opacity-40"
          title={playing ? 'Pause (Space)' : 'Play (Space)'} aria-label={playing ? 'Pause' : 'Play'}
        >
          {playing ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
        </button>
        <button
          type="button"
          onClick={toggleMuted}
          className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-2 bg-port-card border border-port-border rounded-md hover:border-port-accent"
          title={muted ? 'Unmute' : 'Mute'} aria-label={muted ? 'Unmute' : 'Mute'}
        >
          {muted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
        </button>
        {cuts.map((cut) => (
          <button
            key={cut.edit}
            ref={(el) => {
              if (el) cutButtonRefs.current.set(cut.edit, el);
              else cutButtonRefs.current.delete(cut.edit);
            }}
            type="button"
            onClick={() => applyCut(cut)}
            aria-disabled={cut.reason ? true : undefined}
            title={cut.reason || cut.title}
            aria-keyshortcuts={cut.shortcut}
            className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 px-2 py-2 bg-port-card border border-port-border rounded-md text-port-text whitespace-nowrap hover:border-port-accent aria-disabled:opacity-40 aria-disabled:cursor-not-allowed"
          >
            {cut.label}
          </button>
        ))}
        <button
          type="button"
          onClick={openMatchedFrame}
          disabled={segments.length === 0}
          title="Opens the take behind this picture in the source monitor, at the same frame"
          className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 px-2 py-2 bg-port-card border border-port-border rounded-md text-port-text whitespace-nowrap hover:border-port-accent disabled:opacity-40"
        >
          Match Frame
        </button>
        <input
          ref={sliderRef}
          type="range"
          aria-label="Playhead position"
          min={0}
          max={Math.max(0.01, total)}
          step={1 / fps}
          defaultValue={playheadSec}
          onChange={(e) => seek(Number(e.target.value))}
          className="min-w-0 flex-1 basis-40"
          disabled={segments.length === 0}
        />
        <span
          className="font-mono text-[11px] tabular-nums whitespace-nowrap"
          title="Left and Right (or , and .) step a frame, with Shift a second. Up and Down go to the previous or next cut."
        >
          <span ref={timecodeRef}>{formatTimecode(t)}</span> / {formatTimecode(total)}
        </span>
        <label htmlFor="timeline-zoom" className="flex items-center gap-1 ml-auto sm:ml-2">
          <span>zoom</span>
          <input
            id="timeline-zoom"
            type="range"
            min={minZoom}
            max={400}
            step="any"
            value={pxPerSec}
            aria-valuetext={String(Math.round(pxPerSec))}
            onChange={(e) => { const next = Number(e.target.value); setZoom(next <= minZoom ? 0 : next); }}
            className="w-20"
          />
        </label>
        <label title="Looks, transitions, wipes, glitches and text in this player. The render always has them."
          className="flex items-center gap-1 whitespace-nowrap pointer-coarse:min-h-11">
          <input type="checkbox" checked={effectsOn} onChange={(event) => setEffectsOn(event.target.checked)} className="accent-port-accent" />
          Effects
        </label>
        <WaveformToggle />
      </div>

      <VideoTimelineTracks
        playSegments={playSegments}
        overlays={overlays}
        playTracks={playTracks}
        clipVolume={audio.clipVolume}
        selection={selection}
        setSelection={setSelection}
        patchLane={patchLane}
        playheadRef={playheadRef}
        playheadLineRef={playheadLineRef}
        rulerRef={rulerRef}
        scrollFollowRef={scrollFollowRef}
        scrubRef={scrubRef}
        removeFromLane={removeFromLane}
        moveSegment={moveSegment}
        metaFor={metaFor}
        imageFor={imageFor}
        isSegmentMissing={isSegmentMissing}
        isOverlayMissing={isOverlayMissing}
        isBedMissing={isBedMissing}
        bedName={bedName}
        bedDurationFor={bedDurationFor}
        total={total}
        pxPerSec={pxPerSec}
        playheadSec={playheadSec}
        playing={playing}
        activeStartSec={activeStart}
        activeDurationSec={segmentDuration(activeSegment)}
        laneRef={laneRef}
        fps={fps}
        seek={seek}
      />
    </div>
  );
}
