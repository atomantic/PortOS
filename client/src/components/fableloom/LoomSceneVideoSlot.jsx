

import AccessibleVideo from '../AccessibleVideo.jsx';

export default function LoomSceneVideoSlot({ videoHistoryId, compact, title, previewItemClass, onInteract }) {
  return (
    <AccessibleVideo
      src={`/data/videos/${encodeURIComponent(videoHistoryId)}.mp4`}
      aria-label={`${title} video preview`}
      wrapperClassName={`${previewItemClass} h-full w-full`.trim()}
      className={`${compact ? '' : previewItemClass} block h-full w-full object-cover`.trim()}
      controls={!compact}
      autoPlay={compact}
      muted={compact}
      loop={compact}
      playsInline
      preload={compact ? 'metadata' : 'none'}
      onPointerDown={onInteract}
      onClick={onInteract}
    />
  );
}
