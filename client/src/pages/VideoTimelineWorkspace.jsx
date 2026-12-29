import { useEffect, useState } from 'react';
import { Pause, Play, Volume2, VolumeX } from '../components/icons';
import { BedAudio } from '../components/media/VideoTimelineLanes';
import VideoTimelineTracks from '../components/media/VideoTimelineTracks';
import toast from '../components/ui/Toast';
import { formatTimecode } from '../lib/formatters';
import { pictureCropStyle } from '../lib/videoFrame.js';
import {
  assetUrl, bedAssetId, clampOverlayPlace, cutClip, fadeMultiplier, historySourceDuration, overlayOpacityAt, segmentDuration, segmentStarts, timelineFps,
} from '../lib/videoTimelineModel';
import { MAX_SEGMENTS } from '../../../server/lib/video/videoTimelineConstraints.js';
import { fitPxPerSec } from '../lib/musicVideoTimeline.js';
import useContainerWidth from '../hooks/useContainerWidth.js';
import useKeyCapture from '../hooks/useKeyCapture.js';
import usePointerDrag from '../hooks/usePointerDrag.js';
import { useTimelinePlayback } from './useTimelinePlayback';

// The three edits of the clip in the preview. `what` names the edit on the Undo button.
const CUT_EDITS = [
  { edit: 'start', label: 'Start here', what: 'start change', title: 'The clip begins at this picture' },
  { edit: 'split', label: 'Split', what: 'split', title: 'Two clips that meet at this picture' },
  { edit: 'end', label: 'End here', what: 'end change', title: 'The clip ends at this picture' },
];

// An overlay's picture over the preview. Only the selected one takes the pointer: a drag moves it.
function OverlayPicture({ overlay, src, opacity, selected, onMove }) {
  const { value, handlers } = usePointerDrag({
    resolve: ({ dx, dy, frame }) => ({
      x: clampOverlayPlace((overlay.x || 0) + dx / frame.width),
      y: clampOverlayPlace((overlay.y || 0) + dy / frame.height),
    }),
    onDrop: onMove,
  });
  const { x, y } = value ?? overlay;
  return (
    <img
      src={src}
      alt=""
      draggable={false}
      data-testid="overlay-preview"
      style={{ left: `${(x || 0) * 100}%`, top: `${(y || 0) * 100}%`, width: `${(overlay.width || 0.25) * 100}%`, opacity }}
      className={`absolute max-w-none ${selected ? 'cursor-move touch-none outline-2 outline-dashed outline-port-accent' : 'pointer-events-none'}`}
      {...(selected ? handlers : {})}
    />
  );
}

export default function VideoTimelineWorkspace({
  visible, lanes, playSegments, playTracks, total, canvasAspect, playheadRef, playersRef, reportBedDuration,
  metaFor, imageFor, selection, setSelection, patchLane, removeFromLane, moveSegment, cutSegment,
  isSegmentMissing, isOverlayMissing, isBedMissing, bedName, renderOnly = [],
}) {
  const { segments, overlays, audio } = lanes;
  const [laneRef, lanesWidth] = useContainerWidth();
  // The slider goes down to the whole cut in view. 0 stands for that end, so the cut stays in view when the window or its length changes.
  const [zoom, setZoom] = useState(60);
  const minZoom = Math.min(20, lanesWidth ? fitPxPerSec(lanesWidth, total) : 20);
  const pxPerSec = Math.max(minZoom, zoom);

  const {
    t, playing, muted, seek, togglePlaying, toggleMuted,
    videoRef, bedRegistry, activeSegment, playable, activeWithin, activeStart,
  } = useTimelinePlayback({
    playSegments, playTracks, clipVolume: audio.clipVolume, total, metaFor, playheadRef, visible,
  });

  useEffect(() => { playersRef.current.stopCut = () => { if (playing) togglePlaying(); }; });
  useEffect(() => { if (playing) playersRef.current.stopLibrary?.(); }, [playing, playersRef]);

  useKeyCapture({
    enabled: visible,
    onKeyDown: (event) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return false;
      if (event.key === 'Delete' || event.key === 'Backspace') {
        const focusedKey = event.target.closest?.('[data-entry-key]')?.dataset.entryKey;
        // Tab reaches a block without selecting it. The key must not remove another one than the ring shows.
        if (!selection || (focusedKey && focusedKey !== selection.key)) return false;
        if (event.repeat) return true;
        removeFromLane(selection.lane, selection.key);
        return true;
      }
      if (event.code !== 'Space' || segments.length === 0) return false;
      if (!event.repeat) togglePlaying();
      return true;
    },
  });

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

  const cropStyle = pictureCropStyle(activeSegment?.crop, activeSegment?.mirror);
  const activeStillSrc = activeSegment?.type === 'still'
    ? assetUrl(activeSegment.assetKind, activeSegment.assetFile)
    : null;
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

  if (!visible) return null;

  const playheadSec = Math.min(t, total);

  const activeMeta = activeSegment?.type === 'clip' ? metaFor(activeSegment.clipId) : null;
  const cutSource = {
    fps: timelineFps(playSegments, metaFor),
    sourceDur: historySourceDuration(activeMeta),
    sourceFps: activeMeta?.fps,
  };
  const cuts = CUT_EDITS.map((entry) => {
    if (!activeSegment) return { ...entry, reason: 'Add a clip first.' };
    if (entry.edit === 'split' && segments.length >= MAX_SEGMENTS) {
      return { ...entry, reason: `Video lane limit reached (${MAX_SEGMENTS}). Remove a clip first.` };
    }
    return { ...entry, ...cutClip(activeSegment, activeWithin, entry.edit, cutSource) };
  });
  const applyCut = ({ edit, what, clips, reason }) => {
    // A touch screen shows no tooltip, so a press says why the button is off.
    if (reason) {
      toast(reason);
      return;
    }
    // Stops playback. "Start here" follows the picture to the clip's new start; a split stays in the second part.
    const splitAt = edit === 'split' ? activeStart + segmentDuration(clips[0]) : 0;
    seek(edit === 'start' ? activeStart : Math.max(t, splitAt));
    cutSegment(activeSegment._key, clips, what);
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
        <video
          ref={videoRef}
          style={cropStyle}
          className={`absolute inset-0 w-full h-full ${playable ? '' : 'invisible'} ${activeSegment?.mirror ? '-scale-x-100' : ''}`}
          playsInline
          preload="auto"
        />
        {activeStillSrc && (
          <img src={activeStillSrc} alt="" style={cropStyle} className={`absolute inset-0 w-full h-full object-contain ${activeSegment.mirror ? '-scale-x-100' : ''}`} />
        )}
        {activeSegment && isSegmentMissing(activeSegment) && (
          <div className="absolute inset-0 flex items-center justify-center text-port-text-muted text-sm">
            Source missing
          </div>
        )}
        {/* The segment fade scrim sits UNDER the overlay lane, matching the
            export: ffmpeg fades each segment before concat and composites
            overlays afterwards, so a fade dims the base video and leaves
            the overlay at its own opacity. */}
        {activeFadeScrim > 0 && (
          <div
            data-testid="fade-scrim"
            aria-hidden="true"
            style={{ opacity: activeFadeScrim }}
            className="absolute inset-0 bg-black pointer-events-none"
          />
        )}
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
              onMove={(place) => patchLane('overlay', overlay._key, () => place, 'position change')}
            />
          );
        })}
        {segments.length === 0 && (
          <div className="absolute inset-0 flex items-center justify-center text-port-text-muted text-sm">
            Add clips to start
          </div>
        )}
      </div>

      {renderOnly.length > 0 && (
        <p className="text-xs text-port-text-muted">Only the render shows the {new Intl.ListFormat('en').format(renderOnly)}.</p>
      )}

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
            type="button"
            onClick={() => applyCut(cut)}
            aria-disabled={cut.reason ? true : undefined}
            title={cut.reason || cut.title}
            className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 px-2 py-2 bg-port-card border border-port-border rounded-md text-port-text whitespace-nowrap hover:border-port-accent aria-disabled:opacity-40 aria-disabled:cursor-not-allowed"
          >
            {cut.label}
          </button>
        ))}
        <input
          type="range"
          aria-label="Playhead position"
          min={0}
          max={Math.max(0.01, total)}
          step={0.01}
          value={playheadSec}
          onChange={(e) => seek(Number(e.target.value))}
          className="min-w-0 flex-1 basis-40"
          disabled={segments.length === 0}
        />
        <span className="font-mono text-[11px] tabular-nums whitespace-nowrap">
          {formatTimecode(t)} / {formatTimecode(total)}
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
      </div>

      <VideoTimelineTracks
        playSegments={playSegments}
        overlays={overlays}
        playTracks={playTracks}
        selection={selection}
        setSelection={setSelection}
        patchLane={patchLane}
        playheadRef={playheadRef}
        removeFromLane={removeFromLane}
        moveSegment={moveSegment}
        metaFor={metaFor}
        imageFor={imageFor}
        isSegmentMissing={isSegmentMissing}
        isOverlayMissing={isOverlayMissing}
        isBedMissing={isBedMissing}
        bedName={bedName}
        total={total}
        pxPerSec={pxPerSec}
        playheadSec={playheadSec}
        playing={playing}
        activeStartSec={activeStart}
        activeDurationSec={segmentDuration(activeSegment)}
        laneRef={laneRef}
        fps={cutSource.fps}
        seek={seek}
      />
    </div>
  );
}
