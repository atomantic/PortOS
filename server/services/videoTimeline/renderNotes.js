/**
 * The notes a finished render keeps: each effect the file does not draw, named by its Film shot when the segment
 * came from Film and by its clip number otherwise. Pure.
 */
import { isWholeShotSignal } from '../../lib/musicVideo/signalTuning.js';

// Film places each shot as `shot-<id>` (filmCutAttachments.js); other segments are only numbered.
function filmShotId(project, segment) {
  if (project.source?.kind !== 'film') return null;
  const placementId = project.segments?.[segment.index]?.placementId;
  return placementId?.startsWith('shot-') ? placementId.slice('shot-'.length) : null;
}

/** `notes` from the finish plan, plus one for each in-shot effect that starts after its segment ends. */
export function timelineRenderNotes(notes, { project, segments, bounds, fps }) {
  const ids = segments.map((segment) => filmShotId(project, segment));
  const named = notes.map((note) => note.replace(/\b([Cc])lip (\d+)\b/g, (match, first, number) => {
    const id = ids[number - 1];
    return id ? `${first === 'C' ? 'Shot' : 'shot'} ${id}` : match;
  }));
  const late = segments.flatMap((segment, i) => {
    const span = (bounds[i + 1] - bounds[i]) / fps;
    const [name, kind] = ids[i] ? [`Shot ${ids[i]}`, 'shot'] : [`Clip ${i + 1}`, 'clip'];
    return (segment.glitches ?? [])
      // A whole-shot effect ignores its start, and one at zero strength draws nothing anyway.
      .filter((glitch) => !isWholeShotSignal(glitch) && glitch.strength !== 0 && glitch.atSec >= span)
      .map((glitch) => `${name}: the ${glitch.style} effect at ${glitch.atSec} s starts after the ${kind} ends (${Math.round(span * 100) / 100} s), so it is not drawn.`);
  });
  return [...named, ...late];
}
