// Plays a Video Timeline and its suggested edits on one clock, with a switch between the two cuts at the same time.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Pause, Play, Volume2, VolumeX } from '../components/icons';
import { BedAudio } from '../components/media/VideoTimelineLanes';
import useKeyCapture from '../hooks/useKeyCapture.js';
import { onRadioGroupKeyDown } from '../lib/a11yKeyboard.js';
import { clamp, formatTimecode } from '../lib/formatters';
import { auditionRange, compareFrame, compareSides } from '../lib/timelineProposalView.js';
import { pictureCropStyle } from '../lib/videoFrame.js';
import {
  assetUrl, audioTrackStateAt, bedAssetId, canvasAspectRatio, fadeMultiplier, findSegmentAt, overlayOpacityAt, playedDuration, renderOnlyEffects, segmentDuration, segmentName,
} from '../lib/videoTimelineModel';
import { useTimelinePlayback } from './useTimelinePlayback';

const SIDES = [['original', 'Original'], ['proposed', 'Proposed']];
const SIDE_LABELS = Object.fromEntries(SIDES);
const LIST_FORMAT = new Intl.ListFormat('en');

/**
 * `proposed` has the proposed `segments`, and the `overlays` and `audio` with attached entries at their new times. `cue` ({ side, atSec }), a new
 * object for each press, plays one cut across the edit at that time. Playing and switching save nothing.
 */
export default function TimelineProposalCompare({
  lanes, proposed, resolveLanes, canvas, finishing, metaFor, imageFor, isSegmentMissing, reportBedDuration, cue,
}) {
  const { audio } = lanes;
  const sides = useMemo(() => compareSides(lanes, proposed, resolveLanes), [lanes, proposed, resolveLanes]);
  const [sideName, setSideName] = useState('proposed');
  const side = sides[sideName];
  const authored = side.authored.segments;
  const rootRef = useRef(null);
  const playheadRef = useRef(0);
  const onFrameRef = useRef(null);
  const stopAtRef = useRef(null);
  const sliderRef = useRef(null);
  const timecodeRef = useRef(null);
  const fadeScrimRef = useRef(null);
  const overlayRefs = useRef(new Map());
  // Audio beds stop once playback enters the shorter cut's pastEnd segment.
  const [pastEnd, setPastEnd] = useState(false);
  // Files the browser could not play.
  const [failedSources, setFailedSources] = useState(() => new Set());
  // Discrete mid-clip silence changes when an audio bed starts or ends over a silent clip.
  const [silentOverride, setSilentOverride] = useState(null);

  const {
    t, playing, muted, seek, togglePlaying, toggleMuted,
    videoRef, bedRegistry, activeSegment, playable, activeWithin, activeStart,
  } = useTimelinePlayback({
    playSegments: side.segments,
    playTracks: pastEnd ? side.endedTracks : side.tracks,
    clipVolume: audio.clipVolume, total: sides.totalSec, metaFor, playheadRef, visible: true, onFrameRef,
  });

  const isPastEnd = t >= side.totalSec;
  useLayoutEffect(() => {
    if (isPastEnd !== pastEnd) setPastEnd(isPastEnd);
  }, [isPastEnd, pastEnd]);

  const sourceOf = useCallback((segment) => {
    if (segment.type === 'still') return assetUrl(segment.assetKind, segment.assetFile);
    const meta = metaFor(segment.clipId);
    return meta ? `/data/videos/${meta.filename}` : null;
  }, [metaFor]);

  const isSilentAt = useCallback((seg, segWithin, sec) => {
    if (!seg || seg.pastEnd) return true;
    const missing = isSegmentMissing(seg);
    const failed = !missing && failedSources.has(sourceOf(seg));
    const segSilent = missing || failed || seg.type === 'still'
      || segWithin >= playedDuration(seg)
      || (audio.clipVolume ?? 1) * (seg.volume ?? 1) === 0;
    return segSilent && !side.tracks.some((track) => (track.volume ?? 1) > 0 && audioTrackStateAt(track, sec).active);
  }, [audio.clipVolume, failedSources, isSegmentMissing, side.tracks, sourceOf]);

  const { index, within, segment, note, silent: boundarySilent } = compareFrame(side, t, {
    clipVolume: audio.clipVolume, isSegmentMissing, isPlaybackFailed: (entry) => failedSources.has(sourceOf(entry)),
  });
  const overrideMatches = Boolean(
    playing
    && silentOverride
    && silentOverride.t === t
    && silentOverride.side === side
    && silentOverride.isSilentAt === isSilentAt,
  );
  const silent = overrideMatches ? silentOverride.value : boundarySilent;
  const silentRef = useRef(silent);
  useLayoutEffect(() => {
    silentRef.current = silent;
  }, [silent]);
  useLayoutEffect(() => {
    if (!playing) {
      if (silentOverride !== null) setSilentOverride(null);
      return;
    }
    const sec = clamp(playheadRef.current, 0, sides.totalSec);
    const segInfo = findSegmentAt(side.segments, sec);
    const seg = segInfo.index >= 0 ? side.segments[segInfo.index] : null;
    const liveSilent = isSilentAt(seg, segInfo.within, sec);
    if (liveSilent === boundarySilent) {
      if (silentOverride !== null) setSilentOverride(null);
      return;
    }
    if (!overrideMatches || silentOverride.value !== liveSilent) {
      silentRef.current = liveSilent;
      setSilentOverride({ t, side, isSilentAt, value: liveSilent });
    }
  }, [playing, t, side, sides.totalSec, isSilentAt, boundarySilent, overrideMatches, silentOverride]);

  // Update the range slider, timecode, fade scrim, and overlay opacities directly through DOM refs
  // during playback without triggering 60Hz React re-renders.
  const syncFrameDom = useCallback((sec, segInfo, seg) => {
    const clampedSec = clamp(sec, 0, sides.totalSec);
    const formatted = formatTimecode(clampedSec);
    if (sliderRef.current) {
      sliderRef.current.value = String(clampedSec);
      sliderRef.current.setAttribute('aria-valuetext', formatted);
    }
    if (timecodeRef.current) {
      timecodeRef.current.textContent = formatted;
    }
    if (fadeScrimRef.current) {
      const nextScrim = seg
        ? 1 - fadeMultiplier(seg.fadeInSec || 0, seg.fadeOutSec || 0, segmentDuration(seg), segInfo.within)
        : 0;
      fadeScrimRef.current.style.opacity = String(nextScrim);
    }
    for (const overlay of side.authored.overlays) {
      const el = overlayRefs.current.get(overlay._key);
      if (el) el.style.opacity = String(overlayOpacityAt(overlay, clampedSec, side.totalSec));
    }
  }, [side, sides.totalSec]);

  useLayoutEffect(() => {
    onFrameRef.current = (sec, segInfo, seg) => {
      if (stopAtRef.current !== null && sec >= stopAtRef.current) {
        const target = stopAtRef.current;
        stopAtRef.current = null;
        seek(target);
        return;
      }
      syncFrameDom(sec, segInfo, seg);
      if (segInfo.index === index) {
        const nextSilent = isSilentAt(seg, segInfo.within, sec);
        if (nextSilent !== silentRef.current) {
          silentRef.current = nextSilent;
          setSilentOverride(nextSilent === boundarySilent ? null : { t, side, isSilentAt, value: nextSilent });
        }
      }
    };
  }, [seek, syncFrameDom, index, isSilentAt, boundarySilent, t, side]);

  useLayoutEffect(() => {
    const sec = playing ? playheadRef.current : t;
    const segInfo = playing ? findSegmentAt(side.segments, sec) : { index: -1, within: activeWithin, startAtProj: activeStart };
    const seg = playing ? (segInfo.index >= 0 ? side.segments[segInfo.index] : null) : activeSegment;
    syncFrameDom(sec, segInfo, seg);
  }, [t, playing, side, sides.totalSec, activeSegment, activeWithin, activeStart, syncFrameDom]);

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

  const stillSrc = activeSegment.type === 'still' ? sourceOf(activeSegment) : null;
  const cropStyle = pictureCropStyle(activeSegment.crop, activeSegment.mirror);
  const mirrorClass = activeSegment.mirror ? '-scale-x-100' : '';
  const scrim = 1 - fadeMultiplier(segment.fadeInSec || 0, segment.fadeOutSec || 0, segmentDuration(segment), within);
  const hasActiveFade = Boolean(segment && ((segment.fadeInSec || 0) > 0 || (segment.fadeOutSec || 0) > 0));
  const aspects = useMemo(() => ({
    original: canvasAspectRatio(sides.original.authored.segments, metaFor, canvas),
    proposed: canvasAspectRatio(sides.proposed.authored.segments, metaFor, canvas),
  }), [sides, metaFor, canvas]);
  const aspect = aspects[sideName];
  const differentAspect = Math.abs(aspects.original - aspects.proposed) > 0.001;
  const renderOnly = useMemo(() => renderOnlyEffects(authored, finishing), [authored, finishing]);
  const boosted = useMemo(
    () => authored.some(({ volume }) => (volume ?? 1) * (audio.clipVolume ?? 1) > 1) || audio.tracks.some(({ volume }) => volume > 1),
    [authored, audio.clipVolume, audio.tracks],
  );
  const sideLabel = SIDE_LABELS[sideName];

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
        {(scrim > 0 || (playing && hasActiveFade)) && (
          <div ref={fadeScrimRef} aria-hidden="true" style={{ opacity: scrim }} className="pointer-events-none absolute inset-0 bg-black" />
        )}
        {!segment.pastEnd && side.authored.overlays.map((overlay) => {
          const src = assetUrl(overlay.assetKind, overlay.assetFile);
          return src && (
            <img
              key={overlay._key}
              ref={(el) => {
                if (el) overlayRefs.current.set(overlay._key, el);
                else overlayRefs.current.delete(overlay._key);
              }}
              src={src}
              alt=""
              data-testid="compare-overlay"
              style={{
                left: `${(overlay.x || 0) * 100}%`, top: `${(overlay.y || 0) * 100}%`, width: `${(overlay.width || 0.25) * 100}%`,
                opacity: overlayOpacityAt(overlay, t, side.totalSec),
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
          ref={sliderRef}
          type="range"
          aria-label="Time in both cuts"
          aria-valuetext={formatTimecode(t)}
          min={0}
          max={sides.totalSec}
          step={0.01}
          defaultValue={clamp(t, 0, sides.totalSec)}
          onChange={(event) => { stopAtRef.current = null; seek(event.currentTarget.valueAsNumber); }}
          className="min-w-0 flex-1 basis-40 pointer-coarse:h-11"
        />
        <span className="whitespace-nowrap font-mono tabular-nums"><span ref={timecodeRef}>{formatTimecode(t)}</span> / {formatTimecode(sides.totalSec)}</span>
      </div>
      {/* Read out when playback stops or the cut is switched, never frame by frame. */}
      <p aria-live={playing ? 'off' : 'polite'} className="text-xs text-port-text">
        {sideLabel}: {segment.pastEnd ? note : `clip ${index + 1} of ${side.clipCount}, ${segmentName(segment, metaFor(segment.clipId), imageFor(segment.assetFile))}${note ? ` · ${note}` : ''}`}
        {silent && !segment.pastEnd && ' · No sound here'}
      </p>
      <p className="text-xs text-port-text-muted">
        This preview is approximate, and the render decides the exact frames and mix.
        {renderOnly.length > 0 && ` Only the render shows the ${LIST_FORMAT.format(renderOnly)}.`}
        {boosted && ' Volumes above 100% play at 100% here.'}
        {differentAspect && ' The first clip sets the picture size, so the two cuts render in different shapes.'}
      </p>
    </section>
  );
}
