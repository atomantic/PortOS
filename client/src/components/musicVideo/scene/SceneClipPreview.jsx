import { useState } from 'react';
import { Film, Maximize2, Video } from '../../icons';
import { isPreMusicShot } from '../../../../../server/lib/musicVideo/musicVideoColdOpen.js';
import VideoTrimControl from '../../media/VideoTrimControl.jsx';
import HandheldCameraControl from '../../media/HandheldCameraControl.jsx';
import { CLIP_TIMING_FPS, clipReversed } from '../../../lib/musicVideoLayers.js';
import useVideoFrame from '../../../hooks/useVideoFrame.js';
import { sceneFrameFit, sceneMirrorStyle } from './SceneFrameFit.jsx';
import ShotFinalPreviewPlayer from '../shot/ShotFinalPreviewPlayer.jsx';

const MODE_BUTTON = 'inline-flex min-h-[44px] items-center gap-1 rounded border px-2 py-1 text-xs transition-colors pointer-fine:sm:min-h-0';

/** Native playback and source trim; metadata lifetime belongs to the card's hook. */
export default function SceneClipPreview({ project = null, scene, index, performance, playback, onOpenPreview, onTrimClip, onHandheldClip = null, takeBusy, generatingVideo, settingsBusy = false }) {
  const { clipPlayerRef, clipSrc, onLoadedMetadata, clipId: playbackClipId } = playback;
  // A source-take return plays the owner's clip. Trim stays on this shot's own file.
  const clipId = playbackClipId || scene.videoHistoryId;
  const [previewMode, setPreviewMode] = useState('source');
  const canFinalPreview = Boolean(
    project?.id && clipId && !performance && !isPreMusicShot(scene)
    && Number.isFinite(scene.startSec) && scene.startSec >= 0
    && Number.isFinite(scene.endSec) && scene.endSec > scene.startSec,
  );
  const showFinal = canFinalPreview && previewMode === 'final';
  // Live while it plays, on the same 24 fps grid as the shot's clip Offset.
  const { frame } = useVideoFrame(clipPlayerRef, CLIP_TIMING_FPS, clipId);

  const switchMode = (next) => {
    if (next === 'final') clipPlayerRef.current?.pause();
    setPreviewMode(next);
  };

  return (
    <>
      {clipId && !performance && (
        <div className="space-y-1.5">
          {canFinalPreview && (
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Clip preview mode">
              <button
                type="button"
                aria-pressed={!showFinal}
                onClick={() => switchMode('source')}
                className={`${MODE_BUTTON} ${!showFinal ? 'border-port-accent bg-port-accent/15 text-port-text' : 'border-port-border bg-port-bg text-port-text-muted hover:bg-port-border/40'}`}
              >
                <Video size={12} aria-hidden="true" /> Source clip
              </button>
              <button
                type="button"
                aria-pressed={showFinal}
                onClick={() => switchMode('final')}
                className={`${MODE_BUTTON} ${showFinal ? 'border-port-accent bg-port-accent/15 text-port-text' : 'border-port-border bg-port-bg text-port-text-muted hover:bg-port-border/40'}`}
              >
                <Film size={12} aria-hidden="true" /> Final look
              </button>
            </div>
          )}
          {showFinal && (
            <ShotFinalPreviewPlayer project={project} scene={scene} disabled={settingsBusy || takeBusy || !!generatingVideo} />
          )}
          <div className="relative w-full" hidden={showFinal}>
            <video aria-label="Scene clip preview video"
              ref={clipPlayerRef}
              src={clipSrc}
              style={sceneMirrorStyle(scene)}
              className={`block w-full aspect-video ${sceneFrameFit(scene) === 'fill' ? 'object-cover' : 'object-contain'} rounded border border-port-border bg-black`}
              muted
              playsInline
              preload="metadata"
              controls
              onLoadedMetadata={onLoadedMetadata}
            />
            <div className="pointer-events-none absolute left-1 top-1 flex flex-wrap gap-1 text-[10px]">
              <span className="port-media-overlay rounded px-1.5 py-0.5 tabular-nums" data-testid="clip-frame-counter">Frame {frame}</span>
              {/* This thumbnail plays the file as is; the player and the render play it backwards. */}
              {clipReversed(scene) && (
                <span className="port-media-overlay rounded px-1.5 py-0.5">Reversed in the player</span>
              )}
            </div>
            {/* Keep native play/pause ownership on the video. Pause before the
                lightbox's unmuted autoplay so both players cannot play together. */}
            <button
              type="button"
              onClick={() => {
                clipPlayerRef.current?.pause();
                onOpenPreview?.(`video:${clipId}`);
              }}
              aria-label={`View scene ${index + 1} clip full size`}
              title={`View scene ${index + 1} clip full size`}
              className="always-dark absolute top-1 right-1 min-h-[44px] min-w-[44px] pointer-fine:sm:min-h-0 pointer-fine:sm:min-w-0 p-1 flex items-center justify-center rounded bg-black/50 text-white hover:bg-black/80 focus:outline-hidden focus:ring-2 focus:ring-port-accent"
            >
              <Maximize2 className="w-3 h-3" />
            </button>
          </div>
        </div>
      )}
      {/* Keep a frame range of the clip as a new take of this shot. */}
      {scene.videoHistoryId && scene.videoHistoryId === clipId && !performance && onTrimClip && (
        <VideoTrimControl videoRef={clipPlayerRef} sourceKey={scene.videoHistoryId} showFrame={false}
          disabled={takeBusy || !!generatingVideo}
          onTrim={(range) => onTrimClip(scene, range)} />
      )}
      {/* Re-shoot the clip as if a person were holding the camera, as a new take of this shot. */}
      {scene.videoHistoryId && scene.videoHistoryId === clipId && !performance && onHandheldClip && (
        <HandheldCameraControl key={scene.videoHistoryId} clipId={scene.videoHistoryId}
          disabled={takeBusy || !!generatingVideo}
          onApply={(settings) => onHandheldClip(scene, settings)} />
      )}
    </>
  );
}
