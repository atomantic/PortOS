/**
 * The one SubRip writer: numbered blocks with `HH:MM:SS,mmm --> HH:MM:SS,mmm` timings.
 *
 * Shared with the client, so no Node-only imports. Choosing and timing the cues stays with the caller.
 */

const pad = (value, width = 2) => String(value).padStart(width, '0');

function srtStamp(seconds) {
  const ms = Math.max(0, Math.round(seconds * 1000));
  return `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor(ms / 60_000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`;
}

/** SubRip text for `{ startSec, endSec, text }` cues, in the given order; `''` for none. */
export const writeSrt = (cues) => cues
  .map((cue, index) => `${index + 1}\n${srtStamp(cue.startSec)} --> ${srtStamp(cue.endSec)}\n${cue.text}\n`)
  .join('\n');
