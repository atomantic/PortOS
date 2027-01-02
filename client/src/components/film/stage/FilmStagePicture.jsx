// Keep the next take mounted across the cut and hold the outgoing picture until its replacement has a frame.
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { CaptionedVideo } from '../../media/CaptionedMedia.jsx';
import { applyPictureStyle, pictureCropStyle, shotProgress } from '../../../lib/videoFrame.js';
import { releaseMediaLevel, setMediaLevel } from '../../../lib/mediaLevel.js';
import { clipSpeedRate } from '../../../lib/musicVideoLayers.js';
import { FILM_FPS, isMovingCrop } from '../../../../../server/lib/film/filmFrame.js';
import { filmSourceFrameSec } from '../../../../../server/lib/film/retime/shotSourceWindow.js';
import { useSongFrames } from '../../musicVideo/animaticTiming.js';
import { reverseCueSec } from '../useFilmPlayback.js';

export default function FilmStagePicture({
  scenes, shot, take, src, playing, nextShot, nextTake, nextStartSec, videoRef, stillRef, clipVolume, clipStartSec,
  speedFps = 0, reversed = false, mirrored, onClipLength, sync, setError, clock = null,
}) {
  const localImageRef = useRef(null);
  const imageRef = stillRef ?? localImageRef;
  const failedImages = useRef(new WeakSet());
  const [shown, setShown] = useState(null);
  const current = useMemo(() => ({
    key: `${shot.sceneId}:${src}`, sceneId: shot.sceneId, src, video: take.video, name: take.name, mirrored, end: shot.endSec,
  }), [shot.sceneId, shot.endSec, src, take.video, take.name, mirrored]);
  const offset = shot.startSec - clipStartSec;
  const failed = useCallback(() => {
    setShown(null);
    setError(current.video ? 'This clip could not be opened.' : 'This frame could not be opened.');
  }, [current, setError]);
  const ready = useCallback((el) => {
    if (current.video ? el.readyState >= 2 && !el.seeking : el.naturalWidth > 0) setShown(current);
  }, [current]);
  const start = useCallback((el) => {
    onClipLength?.(current.src, el.duration);
    sync(el, offset, undefined, null, {
      clipStartSec, speedFps, reverse: reversed, shotStartSec: shot.startSec, shotEndSec: shot.endSec,
    });
  }, [current, offset, onClipLength, sync, clipStartSec, speedFps, reversed, shot.startSec, shot.endSec]);

  // A preloaded clip can cross the cut without firing another metadata or data event.
  useLayoutEffect(() => {
    const el = current.video ? videoRef.current : imageRef.current;
    if (!el) return;
    if (current.video ? el.error : failedImages.current.has(el)) {
      failed();
      return;
    }
    if (current.video && el.readyState >= 1) start(el);
    ready(el);
    return () => { if (current.video && !el.paused) el.pause(); };
  }, [current, videoRef, start, ready, failed]);
  useLayoutEffect(() => {
    if (videoRef.current) setMediaLevel(videoRef.current, clipVolume);
  }, [videoRef, clipVolume, current]);

  // Each cut can mount another clip, so one that leaves lets go of its audio node.
  useLayoutEffect(() => {
    const el = videoRef.current;
    return () => { if (el) releaseMediaLevel(el); };
  }, [videoRef, current]);

  // A crop that moves follows the film clock. React renders the picture at the start of its move, so every render and
  // every frame of playback puts it where it is now.
  const frameMove = useCallback((t) => {
    const el = current.video ? videoRef.current : imageRef.current;
    if (el) applyPictureStyle(el, pictureCropStyle(shot.crop, mirrored, shotProgress(shot, t)));
  }, [current.video, videoRef, imageRef, shot, mirrored]);
  useLayoutEffect(() => { frameMove(clock ? clock.read().t : shot.startSec); });
  useSongFrames(null, frameMove, Boolean(clock) && isMovingCrop(shot.crop), clock);

  const pictures = [current];
  const hold = playing && shown && shown.key !== current.key && shown.end === shot.startSec;
  if (hold) pictures.unshift(shown);
  if (nextShot && nextTake?.src && !nextTake.file) {
    pictures.push({ key: `${nextShot.sceneId}:${nextTake.src}`, src: nextTake.src, video: nextTake.video });
  }

  return pictures.map((picture) => {
    const active = picture === current;
    const visible = hold ? picture === shown : active;
    // Keep the outgoing crop during a slow seek. Framing changes must not restart the playing clip.
    const view = active ? shot : visible ? scenes?.find(scene => scene.sceneId === picture.sceneId) : nextShot;
    const style = {
      ...pictureCropStyle(view?.crop, picture.mirrored, visible && !active ? 1 : 0),
      visibility: visible ? 'visible' : 'hidden',
    };
    const className = 'absolute inset-0 h-full w-full object-contain';
    if (!picture.video) return (
      <img key={picture.key} src={picture.src} className={className} style={style}
        ref={active ? imageRef : null} alt={active ? current.name : ''} aria-hidden={!active || undefined}
        data-shown={active ? 'true' : undefined} onLoad={active ? (e) => ready(e.currentTarget) : undefined}
        onError={active ? failed : (e) => failedImages.current.add(e.currentTarget)} />
    );
    const decoded = active ? (e) => ready(e.currentTarget) : undefined;
    return (
      <CaptionedVideo key={picture.key} src={picture.src} className={className} style={style}
        ref={active ? videoRef : null} aria-label={active ? current.name : undefined} aria-hidden={!active || undefined}
        playsInline preload="auto" muted={!active || !(clipVolume > 0)}
        data-ready={active && shown?.key === current.key ? 'true' : undefined}
        onLoadedMetadata={(e) => {
          if (active) start(e.currentTarget);
          else if (picture !== shown && nextShot) {
            const cue = nextShot.reverse
              ? reverseCueSec(nextStartSec ?? 0, nextShot.endSec - nextShot.startSec, clipSpeedRate(nextShot), e.currentTarget.duration)
              : filmSourceFrameSec(nextShot, { clipStartSec: nextStartSec, speedFps: nextShot.speedFps }, 0,
                { durationSec: e.currentTarget.duration, fps: FILM_FPS, playing: true });
            // A clip rests on its first frame without a seek.
            if (cue > 1 / FILM_FPS) e.currentTarget.currentTime = cue;
          }
        }}
        onLoadedData={decoded} onCanPlay={decoded} onSeeked={decoded} onError={active ? failed : undefined} />
    );
  });
}
