// Plain-language text and playback stretches for Film version changes (#25769).
import { plural } from '../../../lib/formatters.js';

export const CHANGE_LABELS = {
  added: 'Added', removed: 'Removed', moved: 'Moved', take: 'New take', length: 'Length', clipStart: 'Clip start', finishing: 'Finishing',
};

/** "2 shots changed", with the soundtrack and film look named after it; '' when there is nothing to compare. */
export function changeSummary({ changed, soundtrack, look }) {
  if (changed == null) return '';
  return [
    changed ? `${plural(changed, 'shot')} changed` : (!soundtrack && !look && 'No changes'),
    soundtrack && 'soundtrack changed',
    look && 'film look changed',
  ].filter(Boolean).join(', ');
}

const LEAD_SEC = 1;

/** The stretches to play for `shotIds`: each shot with a second either side, overlapping ones joined. */
export function filmChangeRanges(scenes, duration, shotIds) {
  const wanted = new Set(shotIds);
  const ranges = [];
  for (const shot of scenes) {
    if (!wanted.has(shot.sceneId)) continue;
    const startSec = Math.max(0, shot.startSec - LEAD_SEC);
    const endSec = Math.min(duration, shot.endSec + LEAD_SEC);
    const last = ranges.at(-1);
    if (last && startSec <= last.endSec) last.endSec = endSec;
    else ranges.push({ startSec, endSec });
  }
  return ranges;
}
