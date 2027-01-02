import { stepButtonClass as STEP } from '../controlClasses.js';
import { useState } from 'react';
import { Crosshair, Minus, Plus } from '../../icons';
import { CLIP_OFFSET_FRAMES_RANGE, CLIP_SPEED_FPS_RANGE, CLIP_TIMING_FPS, clipMirrored, clipOffsetFramesAt, clipReversed, clipSpeedRate } from '../../../lib/musicVideoLayers.js';
import { pluralize } from '../../../lib/textUtils.js';
import { CutWindowScrubber } from '../../shotStudio/ShotClipTimingBar.jsx';
import { commitOnEnter } from '../../../lib/a11yKeyboard.js';

/** A whole number with a button on each side. `onFieldKeyDown` is what Enter in the field does (`commitOnEnterToGroup` where Space plays). */
export function Stepper({ id, label, value, range, disabled, onSet, readout, less, more, onFieldKeyDown = commitOnEnter, children = null }) {
  const [draft, setDraft] = useState(null);
  const commit = (next) => {
    setDraft(null);
    if (!Number.isInteger(next) || next === value || next < range.min || next > range.max) return;
    onSet(next);
  };
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <label htmlFor={id} className="w-12">{label}</label>
      <span className="flex items-center gap-1">
        <button type="button" onClick={() => commit(value - 1)} disabled={disabled || value <= range.min} className={STEP} aria-label={less}>
          <Minus size={13} />
        </button>
        <input id={id} type="number" inputMode="numeric" min={range.min} max={range.max} step={1} value={draft ?? value} disabled={disabled}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={(e) => (e.target.value.trim() === '' ? setDraft(null) : commit(Number(e.target.value)))}
          onKeyDown={onFieldKeyDown}
          className="w-16 bg-port-bg border border-port-border rounded px-1 py-1 text-base sm:text-xs tabular-nums min-h-[44px] pointer-fine:sm:min-h-0 disabled:opacity-50" />
        <button type="button" onClick={() => commit(value + 1)} disabled={disabled || value >= range.max} className={STEP} aria-label={more}>
          <Plus size={13} />
        </button>
      </span>
      {children?.(commit)}
      <span className="tabular-nums text-port-text-muted">{readout}</span>
    </div>
  );
}

/**
 * A footage shot's clip timing, set by hand and played the same way by the
 * player and the final render, from the one clip file: Speed in frames per
 * second over the 24 fps grid, Offset in frames against the song, Reverse, Mirror, and
 * Hold last frame for a clip shorter than its shot.
 * `onChange(patch)` saves `{ speedFps }`, `{ offsetFrames }` (0 clears it), `{ reverse }`, `{ mirror }` or `{ holdLastFrame }`.
 * `clipInSec` is where the shot's source edit opens the clip (the offset counts from it), and
 * `onPreviewClipSec(fileSec)` seeks the card's player while the window is dragged.
 * `playheadOffset()`, when given, returns the offset that opens the shot on the frame the clip
 * player shows (or null), for the Offset row's "At playhead" button.
 */
export default function SceneClipTiming({
  fieldId, scene, clipSec = null, shotSec = null, disabled = false, disabledReason = null,
  mirrorAvailable = true, playheadOffset = null, clipInSec = 0, onPreviewClipSec = null, onChange,
}) {
  const speed = Number.isInteger(scene.speedFps) ? scene.speedFps : 0;
  const offset = Number.isInteger(scene.offsetFrames) ? scene.offsetFrames : 0;
  const rate = clipSpeedRate(scene);
  const offsetText = offset > 0 ? `starts ${pluralize(offset, 'frame')} into the clip`
    : offset < 0 ? `clip starts ${pluralize(-offset, 'frame')} later` : 'on the cut';
  return (
    <div className="space-y-1.5" title={disabledReason || undefined}>
      {clipSec != null && clipSec > 0 && shotSec != null && shotSec > 0 && (
        <CutWindowScrubber
          clipSec={clipSec}
          shotSec={shotSec}
          startSec={offset / CLIP_TIMING_FPS}
          minStartSec={CLIP_OFFSET_FRAMES_RANGE.min / CLIP_TIMING_FPS}
          inSec={clipInSec}
          offsetFromEnd={clipReversed(scene)}
          rate={rate}
          fps={CLIP_TIMING_FPS}
          playheadSec={null}
          disabled={disabled}
          onPreviewStartSec={onPreviewClipSec && ((_offsetSec, fileSec) => onPreviewClipSec(fileSec))}
          onChangeStartSec={(nextSec) => {
            const nextFrames = clipOffsetFramesAt(nextSec);
            if (nextFrames !== offset) onChange({ offsetFrames: nextFrames || null });
          }}
        />
      )}
      <Stepper id={fieldId('speed')} label="Speed" value={speed} range={CLIP_SPEED_FPS_RANGE} disabled={disabled}
        less="Play the clip one fps slower" more="Play the clip one fps faster"
        onSet={(next) => onChange({ speedFps: next || null })}
        readout={`${CLIP_TIMING_FPS + speed} fps (${Number(rate.toFixed(2))}×)`} />
      <Stepper id={fieldId('offset')} label="Offset" value={offset} range={CLIP_OFFSET_FRAMES_RANGE} disabled={disabled}
        less="Start the clip one frame later" more="Start the clip one frame further in"
        onSet={(next) => onChange({ offsetFrames: next || null })}
        readout={offsetText}>
        {playheadOffset && ((commit) => (
          <button type="button" disabled={disabled} onClick={() => commit(playheadOffset())}
            title="Open the shot on the frame showing in the clip player" className={`${STEP} gap-1 px-2`}>
            <Crosshair size={13} aria-hidden="true" /> At playhead
          </button>
        ))}
      </Stepper>
      {/* A lip-sync performance never reverses: its mouth follows the song. */}
      {scene.shotMode !== 'performance' && (
        <label htmlFor={fieldId('reverse')} className="flex min-h-[44px] items-center gap-2 text-xs pointer-fine:sm:min-h-0">
          <input id={fieldId('reverse')} type="checkbox" checked={clipReversed(scene)} disabled={disabled}
            onChange={(e) => onChange({ reverse: e.target.checked || null })} />
          Reverse <span className="text-port-text-muted">plays backwards, no loop</span>
        </label>
      )}
      {/* Flipped left to right for screen direction; text and overlays are never flipped. */}
      {mirrorAvailable && (
        <label htmlFor={fieldId('mirror')} className="flex min-h-[44px] items-center gap-2 text-xs pointer-fine:sm:min-h-0">
          <input id={fieldId('mirror')} type="checkbox" checked={clipMirrored(scene)} disabled={disabled}
            onChange={(e) => onChange({ mirror: e.target.checked || null })} />
          Mirror <span className="text-port-text-muted">flips the picture left to right</span>
        </label>
      )}
      {/* Holding fills the shot without changing the clip, so a locked video keeps it open. */}
      <label htmlFor={fieldId('hold')} className="flex min-h-[44px] items-center gap-2 text-xs pointer-fine:sm:min-h-0">
        <input id={fieldId('hold')} type="checkbox" checked={scene.holdLastFrame === true}
          onChange={(e) => onChange({ holdLastFrame: e.target.checked || null })} />
        Hold last frame <span className="text-port-text-muted">when the clip ends before the shot</span>
      </label>
    </div>
  );
}
