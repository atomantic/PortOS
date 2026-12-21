import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { matchesMusicVideoAspect } from '../../../../../server/lib/musicVideo/musicVideoAspect.js';
import { sequenceTakeSelectionPatch } from '../../../../../server/lib/musicVideo/musicVideoSequenceTake.js';
import { useVideoFileSrc } from '../../../hooks/useVideoFileSrc.js';
import { clipLoops, clipNeedsMoreFootage, clipPlaybackWindow } from '../../../lib/musicVideoLayers.js';
import { selectedPerformanceInstruction } from '../../../lib/musicVideoShotTiming.js';
import { takeClipUrl } from '../../../lib/musicVideoTakes.js';
import { isLowResVideo } from '../../../lib/videoResolution.js';
import { clipTimeAt, releaseVideo, useSongFrames } from '../animaticTiming.js';
import { sceneFrameFit, sceneMirrorStyle } from './SceneFrameFit.jsx';
import { SECONDARY_BUTTON } from './sceneCardProps.js';

function TakeFrames({ scene, src, fps, audioRef, time, label, onMeasure, onError }) {
  const videoRef = useRef(null);
  const [seekingFirstFrame, setSeekingFirstFrame] = useState(true);
  const sync = useCallback((songTime) => {
    const video = videoRef.current;
    if (!video || video.readyState < 1 || video.seeking) return;
    const target = clipTimeAt(scene, songTime, video.duration, { showGaps: true, fps });
    if (target == null) return;
    // Both decoders follow the song, including the pane hidden by A/B mode. Finish an
    // in-flight seek before asking for the current frame so slow decoding can catch up.
    if (Math.abs(video.currentTime - target) > 0.0001) video.currentTime = target;
    else if (video.readyState >= 2) setSeekingFirstFrame(false);
  }, [scene, fps]);

  useSongFrames(audioRef, sync);
  useEffect(() => { if (audioRef.current?.paused !== false) sync(time); }, [audioRef, sync, time]);
  useEffect(() => {
    const video = videoRef.current;
    return () => releaseVideo(video);
  }, []);

  const onLoadedMetadata = ({ currentTarget: video }) => {
    const { duration, videoWidth: width, videoHeight: height } = video;
    if (!(Number.isFinite(duration) && duration > 0)) { onError(); return; }
    onMeasure({ duration, width, height });
    sync(time);
  };
  const nudge = () => {
    const audio = audioRef.current;
    sync(audio && !audio.paused ? audio.currentTime : time);
  };
  return (
    <video ref={videoRef} src={src} muted playsInline preload="auto" aria-label={`Take ${label} footage`}
      style={sceneMirrorStyle(scene)} onLoadedMetadata={onLoadedMetadata} onLoadedData={nudge} onSeeked={nudge} onError={onError}
      className={`absolute inset-0 h-full w-full ${sceneFrameFit(scene) === 'fill' ? 'object-cover' : 'object-contain'} ${seekingFirstFrame ? 'opacity-0' : ''}`} />
  );
}

export default function TakeComparePane({ scene, take, label, aspect, audioRef, time, hidden, matched, focused, onSelect, busy }) {
  const file = useVideoFileSrc(take.assetId, { geometry: true });
  const [size, setSize] = useState(null);
  const [failed, setFailed] = useState(false);
  const virtual = useMemo(() => ({
    ...scene, videoHistoryId: take.assetId, ...sequenceTakeSelectionPatch(scene, take),
  }), [scene, take]);
  const selected = take.assetId === scene.videoHistoryId;
  const model = take.modelId || file.modelId || take.costModelId;
  const decoder = take.ltxVideoDecoder || file.ltxVideoDecoder;
  const sourceOffset = virtual.sourceTake?.offsetSec;
  const edit = typeof sourceOffset === 'number' && size
    ? { inSec: sourceOffset, outSec: size.duration }
    : selectedPerformanceInstruction(virtual)?.edit;
  const clipSec = size ? clipPlaybackWindow(virtual, edit, Math.min(size.duration, edit?.outSec ?? Infinity)).sourceSec : null;
  const needsFootage = clipNeedsMoreFootage({
    loop: clipLoops(virtual, edit), holdLastFrame: virtual.holdLastFrame, spanSec: virtual.endSec - virtual.startSec, clipSec,
  });
  const src = file.resolving ? null : file.src || takeClipUrl(take);
  const gap = size && clipTimeAt(virtual, time, size.duration, { showGaps: true }) == null;
  const message = failed ? 'Take media is missing or unreadable' : !size ? 'Loading take…'
    : gap ? (time < scene.startSec ? 'Before cut' : time >= scene.endSec ? 'After cut' : 'Coverage gap · no source frame') : null;
  const [width, height] = aspect.split(':').map(Number);
  const retry = () => {
    setSize(null);
    setFailed(false);
    file.retry();
  };

  return (
    <section aria-label={`Take ${label}`} aria-hidden={hidden || undefined} inert={hidden || undefined}
      className={`min-w-0 rounded-lg border bg-port-bg p-2 ${focused ? 'border-port-accent' : 'border-port-border'} ${matched ? 'col-start-1 row-start-1' : ''} ${hidden ? 'invisible' : ''}`}>
      <div className="relative mx-auto overflow-hidden rounded bg-black" style={{ aspectRatio: `${width} / ${height}`, maxWidth: `${48 * width / height}dvh` }}>
        {src && !failed && (
          <TakeFrames key={src} scene={virtual} src={src} fps={file.fps}
            label={label} audioRef={audioRef} time={time} onMeasure={setSize} onError={() => setFailed(true)} />
        )}
        {message && (
          <div className="absolute inset-0 flex items-center justify-center bg-black p-2 text-center text-xs text-white">{message}</div>
        )}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
        <strong>{label}{selected ? ' · Active take' : ''}</strong>
        {[take.tier, take.provider, model, decoder && `Decoder · ${decoder}`].filter(Boolean).map((badge, index) => (
          <span key={index} className="max-w-full break-words rounded border border-port-border px-1.5 py-0.5 text-port-text-muted">{badge}</span>
        ))}
      </div>
      <div className="mt-1 space-y-1 text-xs text-port-warning">
        {take.dependencyState?.status === 'stale' && <p>Stale take · made for an earlier version of the shot</p>}
        {!file.resolving && !file.src && !failed && <p>Video History entry unavailable</p>}
        {needsFootage && <p>Take needs more footage to cover this cut</p>}
        {size?.width > 0 && size.height > 0 && !matchesMusicVideoAspect(size.width, size.height, aspect) && (
          <p>Aspect mismatch · {size.width}×{size.height} for {aspect}</p>
        )}
        {size && isLowResVideo(size) && <p>Low resolution · under 720p</p>}
      </div>
      <div className="mt-2 flex flex-wrap gap-2">
        {failed && <button type="button" className={SECONDARY_BUTTON} onClick={retry}>Retry media</button>}
        {!selected && take.takeId && onSelect && (
          <button type="button" className={SECONDARY_BUTTON} disabled={busy || failed || !size} onClick={() => onSelect(take)}>Use this take</button>
        )}
      </div>
    </section>
  );
}
