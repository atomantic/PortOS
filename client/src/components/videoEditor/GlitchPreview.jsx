// Transient effect edits shared by a workspace's controls and its player: `{ sceneId, glitches }`, and in Video Timeline any effect field.

import { createContext, useState } from 'react';
import { sceneShotGlitchFrames } from '../../../../server/lib/musicVideo/musicVideoTransitions.js';
import { isWholeShotSignal } from '../../../../server/lib/musicVideo/signalTuning.js';

export const GlitchDraft = createContext(null);
export const SetGlitchDraft = createContext(null);

// Keep the controls on the saved values until release. A draft must never get
// written by another control's save or invalidate the slider's own field draft.
export default function GlitchPreview({ children }) {
  const [draft, setDraft] = useState(null);
  return (
    <SetGlitchDraft value={setDraft}>
      <GlitchDraft value={draft}>{children}</GlitchDraft>
    </SetGlitchDraft>
  );
}

// Stay on the current frame whenever the effect is already visible, including
// during repeats. Otherwise cue a real frame of the effect, even on short shots.
export function glitchPreviewTime(glitch, time, startSec, endSec, fps = 24) {
  if (!glitch) return null;
  const frame = Math.floor(time * fps + 1e-6);
  const inShot = time >= startSec && time < endSec;
  if (isWholeShotSignal(glitch)) {
    // The renderer rounds scene boundaries, the player floors its clock, and
    // seeks land on milliseconds. A cut at 1.2 s must show frame 29, not 28.
    const first = Math.round(startSec * fps);
    const end = Math.round(endSec * fps);
    if (end <= first || (inShot && frame >= first && frame < end)) return null;
    return Math.ceil(Math.max(startSec, first / fps) * 1000) / 1000;
  }
  const frames = sceneShotGlitchFrames([{ startSec, endSec, glitches: [glitch] }], fps);
  if (!frames.length || (inShot && frames.some(hit => hit.frame === frame))) return null;
  return Math.min(endSec - 0.001, (frames[0].frame + 0.5) / fps);
}
