// The Video Timeline's picture. The entry that plays next is mounted hidden under the active one, a clip already on its
// first frame, and the outgoing picture stays until its replacement has one.
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { applyPictureStyle, hasFrame, pictureCropStyle } from '../../lib/videoFrame.js';
import { clipSourceTimeAt, findSegmentAt, segmentDuration, segmentSource } from '../../lib/videoTimelineModel.js';
import { isMovingCrop } from '../../../../server/lib/film/filmFrame.js';
import { useSongFrames } from '../musicVideo/animaticTiming.js';

/** One line over the picture that says why it is not as expected. */
export function TimelinePlayerStatus({ children }) {
  return children && (
    <p role="status" className="port-media-overlay pointer-events-none absolute bottom-2 left-1/2 z-10 w-max max-w-[calc(100%-1rem)] -translate-x-1/2 rounded px-3 py-1 text-center text-xs">
      {children}
    </p>
  );
}

// An element that leaves the page lets go of its file. A paused one would go on downloading and hold a connection.
function ClipVideo({ videoRef, src, ...props }) {
  const elementRef = useRef(null);
  const attach = useCallback((element) => {
    elementRef.current = element;
    if (videoRef) videoRef.current = element;
  }, [videoRef]);
  useLayoutEffect(() => {
    const element = elementRef.current;
    // StrictMode runs the cleanup on an element that stays.
    if (!element.getAttribute('src')) element.setAttribute('src', src);
    return () => {
      element.pause();
      element.removeAttribute('src');
      element.load();
    };
  }, [src]);
  return <video {...props} ref={attach} src={src} />;
}

// An element belongs to one entry and one file, so a split of one file gets its own element too.
function pictureOf(segment, index, metaFor) {
  const src = segment ? segmentSource(segment, metaFor) : null;
  return src && { key: `${segment._key ?? index}:${src}`, src, video: segment.type === 'clip', segment };
}

/**
 * `t` is the playhead's project time. During playback the live one is in `playheadRef`.
 * `videoRef` holds the active clip's element, and null while a still or nothing is active. `onActiveMetadata` gets an
 * active clip that loads late. `onMediaError` and `onMediaLoad` hear every file, the hidden one too.
 * The active element has `data-ready` once its picture is on the screen.
 */
export default function TimelineStagePicture({
  segments, activeIndex, nextSegment, metaFor, videoRef, playheadRef, t, playing, onActiveMetadata, testId, onMediaError, onMediaLoad,
}) {
  const imageRef = useRef(null);
  const nextRef = useRef(null);
  // The key of the last picture that reached the screen.
  const [shown, setShown] = useState(null);
  const current = pictureOf(segments[activeIndex], activeIndex, metaFor);
  const next = pictureOf(nextSegment, activeIndex + 1, metaFor);
  const previous = pictureOf(segments[activeIndex - 1], activeIndex - 1, metaFor);
  const currentKey = current?.key ?? null;
  const currentIsVideo = current?.video === true;

  // A preloaded file can cross the cut without firing another load event.
  useLayoutEffect(() => {
    const el = currentIsVideo ? videoRef.current : imageRef.current;
    if (!currentKey || !el) return undefined;
    // A broken file never gets a picture, so nothing may be held for it.
    if (currentIsVideo ? el.error : el.complete && !el.naturalWidth) setShown(null);
    else if (currentIsVideo ? hasFrame(el) : el.naturalWidth > 0) {
      // The effects paint the cut before the render that `shown` brings. Unmarked, the picture would miss their first frame.
      el.dataset.ready = 'true';
      setShown(currentKey);
    }
    return () => { if (currentIsVideo) el.pause(); };
  }, [currentKey, currentIsVideo, videoRef]);

  // A paused player holds nothing, and an element that left the page must not be held when Play is pressed.
  useLayoutEffect(() => {
    if (!playing) setShown((key) => (key === currentKey ? key : null));
  }, [playing, currentKey]);

  const nextKey = next?.key ?? null;
  const nextStart = next?.video ? clipSourceTimeAt(next.segment, 0) : null;
  const cueNext = useCallback(() => {
    const el = nextRef.current;
    if (nextStart === null || !el || el.readyState < 1) return;
    if (Math.abs(el.currentTime - nextStart) > 0.001) el.currentTime = nextStart;
  }, [nextStart]);
  // A clip the playhead has left is the next one again and stands where it stopped.
  useLayoutEffect(() => { cueNext(); }, [nextKey, cueNext]);

  // A crop that moves follows the playhead. React renders the picture at the start of its move, so every render and every
  // frame of playback puts it where it is now.
  const moving = isMovingCrop(segments[activeIndex]?.crop);
  const frameMove = useCallback((at) => {
    const el = currentIsVideo ? videoRef.current : imageRef.current;
    const { index, within } = findSegmentAt(segments, at);
    if (!el || index !== activeIndex) return;
    const { crop, mirror } = segments[index];
    applyPictureStyle(el, pictureCropStyle(crop, mirror, within / segmentDuration(segments[index])));
  }, [segments, activeIndex, currentIsVideo, videoRef]);
  useLayoutEffect(() => { frameMove(playing ? playheadRef.current : t); });
  const clock = useMemo(() => ({ read: () => ({ t: playheadRef.current }), playing }), [playheadRef, playing]);
  useSongFrames(null, frameMove, moving && playing, clock);

  // The export ends a fade-out on black, so that picture is not held.
  const held = playing && current && previous && shown === previous.key && !(previous.segment.fadeOutSec > 0)
    ? previous : null;

  return [held, current, next].map((picture) => {
    if (!picture) return null;
    const active = picture === current;
    const visible = held ? picture === held : active;
    const ready = active && shown === picture.key;
    const decoded = active && !ready ? (event) => {
      const el = event.currentTarget;
      if (picture.video ? hasFrame(el) : el.naturalWidth > 0) setShown(picture.key);
    } : undefined;
    const failed = (event) => {
      if (active) setShown(null);
      onMediaError?.(event);
    };
    const shared = {
      src: picture.src,
      // The effects copy this picture to a canvas, and read its flip and its zoom from this style.
      style: pictureCropStyle(picture.segment.crop, picture.segment.mirror, picture === held ? 1 : 0),
      className: `absolute inset-0 h-full w-full object-contain ${visible ? '' : 'invisible'}`,
      'aria-hidden': !active || undefined,
      'data-ready': ready ? 'true' : undefined,
      onError: failed,
    };
    if (!picture.video) {
      return (
        <img key={picture.key} {...shared} alt="" ref={active ? imageRef : null}
          onLoad={(event) => { decoded?.(event); onMediaLoad?.(event); }} />
      );
    }
    return (
      <ClipVideo key={picture.key} {...shared} videoRef={active ? videoRef : picture === next ? nextRef : null}
        data-testid={active ? testId : undefined} playsInline preload="auto" muted={!active}
        onLoadedMetadata={(event) => {
          if (active) onActiveMetadata(event.currentTarget);
          else if (picture === next) cueNext();
        }}
        onLoadedData={(event) => { decoded?.(event); onMediaLoad?.(event); }}
        onCanPlay={decoded} onSeeked={decoded} onPlaying={decoded} />
    );
  });
}
