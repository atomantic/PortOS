// Compact docked Shot Inspector for Music Video's EditorStage: visual take bin, live offset scrubber, timing controls, and jump to full Shot Studio drawer.

import { filmTimeline } from '../../../../../server/lib/musicVideo/filmTimeline.js';
import { useState } from 'react';
import { Maximize2 } from '../../icons';
import { formatDurationSec } from '../../../lib/formatters.js';
import { CLIP_OFFSET_FRAMES_RANGE, CLIP_TIMING_FPS, clipMirrored, clipOffsetFramesAt, clipReversed } from '../../../lib/musicVideoLayers.js';
import { musicVideoAspect } from '../../../../../server/lib/musicVideo/musicVideoAspect.js';
import { sceneTakeList, takeClipUrl, takeImageUrl, takeProvenance, takeThumbUrl, TAKE_SLOT } from '../../../lib/musicVideoTakes.js';
import useSceneClipPlayback from '../scene/useSceneClipPlayback.js';
import ShotTakeBin from '../../shotStudio/ShotTakeBin.jsx';
import ShotClipTimingBar from '../../shotStudio/ShotClipTimingBar.jsx';
import { CaptionedVideo } from '../../media/CaptionedMedia.jsx';

const aspectRatio = (aspect) => {
  if (typeof aspect !== 'string') return 16 / 9;
  const [w, h] = aspect.split(':').map(Number);
  return w > 0 && h > 0 ? w / h : 16 / 9;
};

function takeLabel(take, index) {
  if (take.note) return take.note;
  const kind = take.kind === 'video' ? 'Clip' : 'Frame';
  return `${kind} ${index + 1} · ${takeProvenance(take)}`;
}

export default function EditorShotInspectorPanel({
  project, scene, shotName, locked = false, onOpenShot, onEditShot = null, onSelectTake = null,
}) {
  const [group, setGroup] = useState('all');
  const [auditionKey, setAuditionKey] = useState(null);
  const scenes = project?.scenes || [];
  const clipPlayback = useSceneClipPlayback(scene || { sceneId: '' }, scenes);

  if (!scene) {
    return (
      <div className="p-3 text-xs text-port-text-muted">
        Seek to a shot on the timeline to inspect its takes and clip timing.
      </div>
    );
  }

  const videoTakes = sceneTakeList(scene, 'video');
  const imageTakes = sceneTakeList(scene, 'image');
  const allTakes = [
    ...videoTakes.map((take, index) => ({
      key: `video:${take.takeId || take.assetId}:${index}`,
      name: takeLabel(take, index),
      src: takeClipUrl(take),
      posterSrc: takeThumbUrl(take),
      video: true,
      active: scene[TAKE_SLOT.video] === take.assetId,
      review: take.status === 'rejected' ? 'rejected' : null,
      raw: take,
    })),
    ...imageTakes.map((take, index) => ({
      key: `image:${take.takeId || take.assetId}:${index}`,
      name: takeLabel(take, index),
      src: takeImageUrl(take),
      video: false,
      active: scene[TAKE_SLOT.image] === take.assetId,
      review: take.status === 'rejected' ? 'rejected' : null,
      raw: take,
    })),
  ];

  const auditionItem = allTakes.find((item) => item.key === auditionKey) ?? null;
  const normalizedTakes = allTakes.map((item) => ({
    ...item,
    previewing: auditionItem ? item.key === auditionItem.key : item.active,
  }));

  const span = filmTimeline(project).shots.find((entry) => entry.sceneId === scene.sceneId) ?? scene;
  const hasSpan = Number.isFinite(span.startSec) && Number.isFinite(span.endSec);
  const shotSec = hasSpan ? Math.max(0, span.endSec - span.startSec) : 0;
  const offsetFrames = Number.isInteger(scene.offsetFrames) ? scene.offsetFrames : 0;
  const ratio = aspectRatio(musicVideoAspect(project));
  const auditioningAlternate = Boolean(auditionItem && !auditionItem.active);

  const commitTake = (item) => {
    if (locked || !onSelectTake || !item?.raw?.takeId) return;
    onSelectTake(scene, item.raw);
    setAuditionKey(null);
  };

  return (
    <div className="space-y-3 p-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="truncate text-xs font-semibold text-port-text">{shotName ? shotName(scene) : scene.sceneId}</h3>
          {hasSpan && (
            <p className="font-mono text-[11px] tabular-nums text-port-text-muted">
              {formatDurationSec(span.startSec)}–{formatDurationSec(span.endSec)} ({formatDurationSec(shotSec)})
            </p>
          )}
        </div>
        {onOpenShot && (
          <button type="button" className="port-studio-btn gap-1" onClick={() => onOpenShot(scene)}>
            <Maximize2 size={12} aria-hidden="true" /> Open Shot Studio
          </button>
        )}
      </div>

      {clipPlayback.clipSrc && (
        <CaptionedVideo
          key={clipPlayback.clipSrc}
          src={clipPlayback.clipSrc}
          preload="metadata"
          muted
          tabIndex={-1}
          className="hidden"
          onLoadedMetadata={clipPlayback.onLoadedMetadata}
        />
      )}

      {auditioningAlternate && (
        <div role="status" className="space-y-1.5 rounded border border-port-accent/40 bg-port-accent/10 p-2 text-xs">
          <div className="overflow-hidden rounded bg-black/80" style={{ aspectRatio: String(ratio) }}>
            {auditionItem.video ? (
              <CaptionedVideo
                key={auditionItem.src}
                src={auditionItem.src}
                controls
                muted
                playsInline
                aria-label={auditionItem.name}
                className="h-full w-full object-contain"
              />
            ) : (
              <img src={auditionItem.src} alt={auditionItem.name} className="h-full w-full object-contain" />
            )}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <span className="min-w-0 truncate font-medium text-port-text">Previewing {auditionItem.name}</span>
            <div className="flex items-center gap-1.5">
              {onSelectTake && auditionItem.raw.takeId && (
                <button type="button" className="port-studio-btn port-studio-btn-primary" disabled={locked} onClick={() => commitTake(auditionItem)}>
                  Use in cut
                </button>
              )}
              <button type="button" className="port-studio-btn" onClick={() => setAuditionKey(null)}>
                Back to cut take
              </button>
            </div>
          </div>
        </div>
      )}

      <ShotTakeBin
        takes={normalizedTakes}
        group={group}
        onGroupChange={setGroup}
        aspect={ratio}
        compact
        ariaLabel="Inspector takes"
        emptyMessage="No takes for this shot yet. Open Shot Studio to render one."
        onPreview={(item) => setAuditionKey(item.active ? null : item.key)}
        onUse={commitTake}
        isUseDisabled={(item) => locked || item.active || !item.raw.takeId || !onSelectTake}
      />

      {clipPlayback.clipId && onEditShot && (
        <ShotClipTimingBar
          idPrefix={`mv-inspector-${scene.sceneId}`}
          clipSec={clipPlayback.clipSec}
          shotSec={shotSec}
          startSec={offsetFrames / CLIP_TIMING_FPS}
          minStartSec={CLIP_OFFSET_FRAMES_RANGE.min / CLIP_TIMING_FPS}
          inSec={clipPlayback.edit?.inSec ?? 0}
          offsetFromEnd={clipReversed(scene)}
          speedFps={Number.isInteger(scene.speedFps) ? scene.speedFps : 0}
          reverse={clipReversed(scene)}
          mirror={clipMirrored(scene)}
          holdLastFrame={scene.holdLastFrame === true}
          disabled={locked}
          shortNote={clipPlayback.underCovered
            ? 'The render will not repeat it: tick Hold last frame, start the clip earlier or shorten the shot.'
            : null}
          onChangeStartSec={(nextSec) => {
            const nextFrames = clipOffsetFramesAt(nextSec);
            if (nextFrames !== offsetFrames) onEditShot(scene.sceneId, { offsetFrames: nextFrames || null });
          }}
          onChangeSpeedFps={(speedFps) => onEditShot(scene.sceneId, { speedFps: speedFps || null })}
          onChangeReverse={scene.shotMode === 'performance' ? null : (reverse) => onEditShot(scene.sceneId, { reverse: reverse || null })}
          onChangeMirror={(mirror) => onEditShot(scene.sceneId, { mirror: mirror || null })}
          onChangeHoldLastFrame={(holdLastFrame) => onEditShot(scene.sceneId, { holdLastFrame: holdLastFrame || null })}
        />
      )}

      {scene.prompt && (
        <div className="rounded border border-port-border/70 bg-port-bg/40 p-2 text-xs">
          <p className="text-[11px] font-medium text-port-text-muted">Shot prompt</p>
          <p className="mt-0.5 line-clamp-3 whitespace-pre-line text-port-text">{scene.prompt}</p>
        </div>
      )}
    </div>
  );
}
