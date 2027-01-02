// How the selected Video Timeline clip plays: its speed, its direction, the flip of its picture and the hold of its last frame.

import { CLIP_SPEED_FPS_RANGE, CLIP_TIMING_FPS, clipSpeedRate } from '../../lib/musicVideoLayers.js';
import { commitOnEnterToGroup } from '../../lib/a11yKeyboard';
import { retimePatch } from '../../lib/videoTimelineRetime.js';
import { MAX_HOLD_SEC } from '../../../../server/lib/video/videoTimelineConstraints.js';
import { Stepper } from '../musicVideo/scene/SceneClipTiming.jsx';
import { NumberField } from './VideoTimelineInspector';

// What Film does with edits of a cut it prepared. An adopted timeline is the film's own cut, so nothing replaces it.
function filmCutNote(source) {
  if (source?.kind !== 'film' || source.adoptedTimeline) return null;
  const note = 'Edits here do not update the Film.';
  return source.copy || source.shotIds ? note : `${note} Update cut in Film refreshes this timeline from the film and replaces them.`;
}

function Toggle({ id, label, hint, checked, onChange }) {
  return (
    <label htmlFor={id} className="flex items-center gap-2 text-xs text-port-text pointer-coarse:min-h-11">
      <input id={id} type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} className="shrink-0 accent-port-accent" />
      <span>{label} <span className="text-port-text-muted">{hint}</span></span>
    </label>
  );
}

/**
 * `segment` is a clip or a still of the video lane as saved, and `source` is where its project came from. A still has no
 * footage, so only its picture can be flipped.
 */
export default function VideoTimelineClipTiming({ segment, source, patchLane }) {
  const save = (patch, what) => patchLane('segment', segment._key, patch, what);
  const note = filmCutNote(source);
  const speed = segment.speedFps || 0;
  return (
    <div role="group" aria-label="Clip timing" className="space-y-2 text-port-text">
      {note && <p className="text-[11px] text-port-text-muted">{note}</p>}
      {segment.type === 'clip' && (
        <>
          <Stepper
            key={segment._key} id="segment-speed" label="Speed" value={speed} range={CLIP_SPEED_FPS_RANGE}
            less="Play the clip one fps slower" more="Play the clip one fps faster" onFieldKeyDown={commitOnEnterToGroup}
            onSet={(next) => save((clip) => retimePatch(clip, { speedFps: next || undefined }), 'speed change')}
            readout={`${CLIP_TIMING_FPS + speed} fps (${Number(clipSpeedRate(segment).toFixed(2))}×)`}
          >
            {(commit) => (
              <button type="button" aria-disabled={!speed || undefined} onClick={() => commit(0)}
                className="port-btn port-btn-secondary text-xs pointer-coarse:min-h-11 aria-disabled:opacity-40 aria-disabled:cursor-not-allowed">
                Normal speed
              </button>
            )}
          </Stepper>
          <NumberField
            id="segment-hold" label="Hold last frame (s)" value={segment.holdSec ?? 0} max={MAX_HOLD_SEC}
            onCommit={(sec) => save((clip) => retimePatch(clip, { holdSec: sec || undefined }), 'hold change')}
          />
          <Toggle id="segment-reverse" label="Reverse" hint="plays backwards, without sound in the preview" checked={segment.reverse === true}
            onChange={(on) => save(() => ({ reverse: on || undefined }), 'reverse change')} />
        </>
      )}
      <Toggle id="segment-mirror" label="Mirror" hint="flips the picture left to right" checked={segment.mirror === true}
        onChange={(on) => save(() => ({ mirror: on || undefined }), 'mirror change')} />
    </div>
  );
}
