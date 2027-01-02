/**
 * Tells which recorded Pipeline voice lines no longer fit their words or voice.
 *
 * Computed on read from each line's `renderedFrom` (what the recording was made
 * from) and never stored: the stored-line sanitizer drops `outdated`. A line
 * without `renderedFrom` predates it, so it is unknown and never flagged.
 */

import { getSeries } from './series.js';
import { getUniverse } from '../universeBuilder.js';
import { pickCanon } from './seriesCanon.js';
import { resolveVoiceForLine } from './audio.js';

const recorded = (line) => Boolean(line?.audioFilename && line.renderedFrom);
const followsCharacter = (line) => recorded(line) && !line.voiceIdOverride && Boolean(line.characterId);

// `characters: null` means the canon could not be read, which is not the same as
// an empty canon: a voice that depends on it cannot be judged.
function isOutdated(line, characters) {
  if (!recorded(line)) return false;
  if (line.renderedFrom.text !== line.text) return true;
  if (characters === null && followsCharacter(line)) return false;
  return (resolveVoiceForLine(line, { characters }) || null) !== (line.renderedFrom.voiceId || null);
}

async function loadCharacters(seriesId) {
  const series = await getSeries(seriesId).catch(() => null);
  if (!series) return null;
  if (!series.universeId) return [];
  const universe = await getUniverse(series.universeId).catch(() => null);
  return universe ? pickCanon(universe).characters : null;
}

/** The issue with `outdated: true` on each out-of-date voice line; the same object when there is none. */
export async function markOutdatedVoiceLines(issue) {
  const lines = issue?.stages?.audio?.lines;
  if (!Array.isArray(lines) || !lines.some(recorded)) return issue;
  // Read the canon only when some line's current voice comes from its character.
  const characters = lines.some(followsCharacter) ? await loadCharacters(issue.seriesId) : [];
  if (!lines.some((line) => isOutdated(line, characters))) return issue;
  return {
    ...issue,
    stages: {
      ...issue.stages,
      audio: {
        ...issue.stages.audio,
        lines: lines.map((line) => (isOutdated(line, characters) ? { ...line, outdated: true } : line)),
      },
    },
  };
}

/** What a finished cut says when it mixed in out-of-date recordings, by line number; null when it mixed none. */
export async function outdatedVoiceLineWarning(issue) {
  const lines = (await markOutdatedVoiceLines(issue))?.stages?.audio?.lines || [];
  // Only a placed line is mixed into the cut.
  const numbers = lines.flatMap((line, index) => (line.outdated && line.offsetSec != null ? [index + 1] : []));
  if (!numbers.length) return null;
  return `Final cut uses out-of-date dialogue recordings (line${numbers.length === 1 ? '' : 's'} ${numbers.join(', ')}): the words or the voice changed after recording. Re-render them and stitch again.`;
}
