// One picture at a cut of a Video Timeline edit that is not applied yet: a still, or a take's file resting on one source frame.
import { useEffect, useRef } from 'react';
import { assetUrl } from '../../lib/videoTimelineModel';
import { pictureCropStyle } from '../../lib/videoFrame.js';

const FRAME_CLASS = 'absolute inset-0 h-full w-full object-contain';
const NOTE_CLASS = 'absolute inset-0 flex items-center justify-center text-[10px] text-port-text-muted';

/**
 * `sourceSec` is where the file rests. Give it the middle of the frame, so rounding cannot show the one before it.
 * `clip` is the take's record. `progress` (0 to 1) is how far into the segment the picture is, for a crop that moves.
 * Without a `segment` the box says `empty`.
 */
export default function VideoTimelineEdgePicture({ segment, clip, sourceSec, progress = 0, label, empty = '' }) {
  const videoRef = useRef(null);
  const seek = () => { if (videoRef.current && sourceSec != null) videoRef.current.currentTime = sourceSec; };
  useEffect(seek, [sourceSec]);

  const style = segment && pictureCropStyle(segment.crop, segment.mirror, progress);
  let content = <span className={NOTE_CLASS}>{empty}</span>;
  if (segment?.type === 'still') {
    content = <img src={assetUrl(segment.assetKind, segment.assetFile)} alt="" style={style} className={FRAME_CLASS} />;
  } else if (segment && !clip?.filename) {
    content = <span className={NOTE_CLASS}>Source missing</span>;
  } else if (segment) {
    content = (
      <video
        ref={videoRef}
        src={`/data/videos/${encodeURIComponent(clip.filename)}`}
        muted
        playsInline
        preload="auto"
        style={style}
        className={FRAME_CLASS}
        onLoadedMetadata={seek}
      />
    );
  }
  return (
    <div role="img" aria-label={segment ? label : `${label}: ${empty}`} className="always-dark relative aspect-video overflow-hidden rounded bg-black">
      {content}
    </div>
  );
}
