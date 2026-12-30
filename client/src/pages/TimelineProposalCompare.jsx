// Plays a Video Timeline and its suggested edits on one clock, with a switch between the two cuts at the same time.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Pause, Play, Volume2, VolumeX } from '../components/icons';
import { BedAudio } from '../components/media/VideoTimelineLanes';
import useKeyCapture from '../hooks/useKeyCapture.js';
import { onRadioGroupKeyDown } from '../lib/a11yKeyboard.js';
import { clamp, formatTimecode } from '../lib/formatters';
import { auditionRange, compareFrame, compareSides } from '../lib/timelineProposalView.js';
import { pictureCropStyle } from '../lib/videoFrame.js';
import {
  assetUrl, bedAssetId, canvasAspectRatio, fadeMultiplier, overlayOpacityAt, renderOnlyEffects, segmentDuration, segmentName,
} from '../lib/videoTimelineModel';
import { useTimelinePlayback } from './useTimelinePlayback';

const SIDES = [['original', 'Original'], ['proposed', 'Proposed']];

/**
 * `segments` is the proposed video lane; every other lane of `lanes` belongs to both cuts. `cue` ({ side, atSec }), a new
 * object for each press, plays one cut across the edit at that time. Playing and switching save nothing.
 */
export default function TimelineProposalCompare({
  lanes, segments, resolveLanes, canvas, finishing, metaFor, imageFor, isSegmentMissing, reportBedDuration, cue,
}) {
  const { overlays, audio } = lanes;
  const sides = useMemo(() => compareSides(lanes, segments, resolveLanes), [lanes, segments, resolveLanes]);
  const [sideName, setSideName] = useState('proposed');
  const side = sides[sideName];
  const cuts = { original: lanes.segments, proposed: segments };
  const authored = cuts[sideName];
  const rootRef = useRef(null);
  const playheadRef = useRef(0);
  const onFrameRef = useRef(null);
  const stopAtRef = useRef(null);
  // The time on the page. The playback hook only commits its own at a cut, so this one follows every frame.
  const [at, setAt] = useState(0);
  // Files the browser could not play.
  const [failedSources, setFailedSources] = useState(() => new Set());

  const { t, playing, muted, seek, togglePlaying, toggleMuted, videoRef, bedRegistry, activeSegment, playable } = useTimelinePlayback({
    playSegments: side.segments,
    playTracks: at < side.totalSec ? side.tracks : side.endedTracks,
    clipVolume: audio.clipVolume, total: sides.totalSec, metaFor, playheadRef, visible: true, onFrameRef,
  });

  useLayoutEffect(() => {
    onFrameRef.current = (sec) => {
      setAt(sec);
      if (stopAtRef.current === null || sec < stopAtRef.current) return;
      seek(stopAtRef.current);
      stopAtRef.current = null;
    };
  }, [seek]);
  useLayoutEffect(() => { if (!playing) setAt(t); }, [t, playing]);

  // Playback starts one render later, when the other cut and its place are on the page.
  const [starting, setStarting] = useState(false);
  useEffect(() => {
    if (!starting) return;
    setStarting(false);
    togglePlaying();
  }, [starting, togglePlaying]);
  const playFrom = (name, fromSec, untilSec) => {
    stopAtRef.current = untilSec;
    seek(fromSec);
    setSideName(name);
    setStarting(true);
  };
  const showSide = (name) => {
    if (playing) playFrom(name, clamp(playheadRef.current, 0, sides.totalSec), stopAtRef.current);
    else setSideName(name);
  };
  const toggle = () => {
    stopAtRef.current = null;
    togglePlaying();
  };
  useEffect(() => {
    if (!cue) return;
    const { fromSec, untilSec } = auditionRange(sides[cue.side], cue.atSec);
    playFrom(cue.side, fromSec, untilSec);
    // Stacked, the picture is above the list the press came from.
    rootRef.current.scrollIntoView({ block: 'nearest' });
  }, [cue]);

  // A video that leaves the page while it plays can still be heard.
  useEffect(() => {
    const video = videoRef.current;
    return () => video?.pause();
  }, [videoRef]);

  useKeyCapture({
    enabledInDialog: true,
    onKeyDown: (event) => {
      if (event.code !== 'Space' || event.metaKey || event.ctrlKey || event.altKey) return false;
      // Another dialog can be open over this one.
      const dialog = event.target.closest?.('[role="dialog"]');
      if (dialog && !dialog.contains(rootRef.current)) return false;
      if (!event.repeat) toggle();
      return true;
    },
  });

  const sourceOf = (segment) => {
    if (segment.type === 'still') return assetUrl(segment.assetKind, segment.assetFile);
    const meta = metaFor(segment.clipId);
    return meta ? `/data/videos/${meta.filename}` : null;
  };
  const markSource = (event, failed) => {
    const src = event.currentTarget.getAttribute('src');
    setFailedSources((previous) => {
      if (previous.has(src) === failed) return previous;
      const next = new Set(previous);
      if (failed) next.add(src);
      else next.delete(src);
      return next;
    });
  };

  const { index, within, segment, note, silent } = compareFrame(side, at, {
    clipVolume: audio.clipVolume, isSegmentMissing, isPlaybackFailed: (entry) => failedSources.has(sourceOf(entry)),
  });
  const stillSrc = activeSegment.type === 'still' ? sourceOf(activeSegment) : null;
  const cropStyle = pictureCropStyle(activeSegment.crop, activeSegment.mirror);
  const mirrorClass = activeSegment.mirror ? '-scale-x-100' : '';
  const scrim = 1 - fadeMultiplier(segment.fadeInSec || 0, segment.fadeOutSec || 0, segmentDuration(segment), within);
  const aspectOf = (name) => canvasAspectRatio(cuts[name], metaFor, canvas);
  const aspect = aspectOf(sideName);
  const renderOnly = renderOnlyEffects(authored, finishing);
  const boosted = authored.some(({ volume }) => (volume ?? 1) * (audio.clipVolume ?? 1) > 1) || audio.tracks.some(({ volume }) => volume > 1);
  const sideLabel = Object.fromEntries(SIDES)[sideName];

  return (
    <section ref={rootRef} aria-label="Compare the original with the proposed cut" className="min-w-0 space-y-2">
      <div role="radiogroup" aria-label="Cut in the preview" onKeyDown={onRadioGroupKeyDown} className="grid grid-cols-2 gap-2">
        {SIDES.map(([name, label]) => (
          <button
            key={name}
            type="button"
            role="radio"
            aria-checked={name === sideName}
            tabIndex={name === sideName ? 0 : -1}
            onClick={() => showSide(name)}
            className={`port-btn ${name === sideName ? 'port-btn-tint' : 'port-btn-secondary'} pointer-coarse:min-h-11`}
          >
            {label} <span className="font-mono text-xs tabular-nums">{formatTimecode(sides[name].totalSec)}</span>
          </button>
        ))}
      </div>
      <div
        className="always-dark relative mx-auto w-(--timeline-preview-width) overflow-hidden rounded-lg bg-black"
        style={{ aspectRatio: aspect, '--timeline-preview-width': `min(100%, calc(max(180px, 40dvh) * ${aspect}))` }}
      >
        <video
          ref={videoRef}
          data-testid="compare-video"
          style={cropStyle}
          className={`absolute inset-0 h-full w-full ${playable ? '' : 'invisible'} ${mirrorClass}`}
          playsInline
          preload="auto"
          onError={(event) => markSource(event, true)}
          onLoadedData={(event) => markSource(event, false)}
        />
        {stillSrc && (
          <img src={stillSrc} alt="" style={cropStyle} className={`absolute inset-0 h-full w-full object-contain ${mirrorClass}`}
            onError={(event) => markSource(event, true)} onLoad={(event) => markSource(event, false)} />
        )}
        {/* Under the overlays, as in the render: a fade dims the clip and not what lies over it. */}
        {scrim > 0 && <div aria-hidden="true" style={{ opacity: scrim }} className="pointer-events-none absolute inset-0 bg-black" />}
        {!segment.pastEnd && overlays.map((overlay) => {
          const src = assetUrl(overlay.assetKind, overlay.assetFile);
          return src && (
            <img
              key={overlay._key}
              src={src}
              alt=""
              data-testid="compare-overlay"
              style={{
                left: `${(overlay.x || 0) * 100}%`, top: `${(overlay.y || 0) * 100}%`, width: `${(overlay.width || 0.25) * 100}%`,
                opacity: overlayOpacityAt(overlay, at, side.totalSec),
              }}
              className="pointer-events-none absolute max-w-none"
            />
          );
        })}
        {note && <div className="port-media-overlay-strong absolute inset-0 flex items-center justify-center p-2 text-center text-sm">{note}</div>}
      </div>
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
        <button type="button" onClick={toggle} title={playing ? 'Pause (Space)' : 'Play (Space)'} aria-label={playing ? 'Pause' : 'Play'}
          className="rounded-md border border-port-border bg-port-card p-2 hover:border-port-accent pointer-coarse:min-h-11 pointer-coarse:min-w-11">
          {playing ? <Pause className="h-4 w-4" aria-hidden="true" /> : <Play className="h-4 w-4" aria-hidden="true" />}
        </button>
        <button type="button" onClick={toggleMuted} title={muted ? 'Unmute' : 'Mute'} aria-label={muted ? 'Unmute' : 'Mute'}
          className="rounded-md border border-port-border bg-port-card p-2 hover:border-port-accent pointer-coarse:min-h-11 pointer-coarse:min-w-11">
          {muted ? <VolumeX className="h-4 w-4" aria-hidden="true" /> : <Volume2 className="h-4 w-4" aria-hidden="true" />}
        </button>
        <input
          type="range"
          aria-label="Time in both cuts"
          aria-valuetext={formatTimecode(at)}
          min={0}
          max={sides.totalSec}
          step={0.01}
          value={at}
          onChange={(event) => { stopAtRef.current = null; seek(event.currentTarget.valueAsNumber); }}
          className="min-w-0 flex-1 basis-40 pointer-coarse:h-11"
        />
        <span className="whitespace-nowrap font-mono tabular-nums">{formatTimecode(at)} / {formatTimecode(sides.totalSec)}</span>
      </div>
      {/* Read out when playback stops or the cut is switched, never frame by frame. */}
      <p aria-live={playing ? 'off' : 'polite'} className="text-xs text-port-text">
        {sideLabel}: {segment.pastEnd ? note : `clip ${index + 1} of ${side.clipCount}, ${segmentName(segment, metaFor(segment.clipId), imageFor(segment.assetFile))}${note ? ` · ${note}` : ''}`}
        {silent && !segment.pastEnd && ' · No sound here'}
      </p>
      <p className="text-xs text-port-text-muted">
        This preview is approximate, and the render decides the exact frames and mix.
        {renderOnly.length > 0 && ` Only the render shows the ${new Intl.ListFormat('en').format(renderOnly)}.`}
        {boosted && ' Volumes above 100% play at 100% here.'}
        {Math.abs(aspectOf('original') - aspectOf('proposed')) > 0.001 && ' The first clip sets the picture size, so the two cuts render in different shapes.'}
      </p>
    </section>
  );
}
