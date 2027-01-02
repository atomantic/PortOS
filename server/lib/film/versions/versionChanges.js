/** What changed between two Film versions, per shot ID: added, removed, moved, take, length, clip start and finishing, plus the soundtrack and the film-wide look. */

import { isDeepStrictEqual } from 'node:util';
import { filmScript, filmDefaultTake } from '../filmScript.js';
import { cleanShotFinishing } from '../shotFinishing.js';
import { normalizeFrame } from '../filmFrame.js';
import { isFilmLookNeutral, normalizeFilmLook } from '../filmLook.js';
import { keptByLongestIncreasingRun } from '../../primitives/longestIncreasingRun.js';
import { round3 } from '../../primitives/roundNumber.js';

// Finishing fields that only steer a later render; they change nothing the film plays.
const DIRECTION_FIELDS = ['clipStartSec', 'prompt', 'motionMode', 'motionPrompt', 'screenTravel', 'camera', 'keptStart',
  'frameReferences', 'clipReferences', 'endFrame', 'endFramePrompt', 'startFrameLayout'];

const playedFinishing = (entry) => {
  const cleaned = cleanShotFinishing(entry) ?? {};
  for (const key of DIRECTION_FIELDS) delete cleaned[key];
  return cleaned;
};

/**
 * One version as the plain shot list `shotListChanges` compares: `{ id, number, seconds, take, clipStartSec, finishing }`.
 * Any editor with stable shot IDs (saved Music Video cuts, say) can build the same list.
 */
export function filmVersionShots({ script = '', scenes = filmScript(String(script ?? '')).scenes, finishing = null } = {}) {
  return scenes.map((shot) => {
    const entry = finishing?.shots?.[shot.sceneId];
    const take = filmDefaultTake(shot);
    return {
      id: shot.sceneId,
      number: shot.number,
      seconds: round3(shot.endSec - shot.startSec),
      take: take ? { filename: take.filename, video: take.video, src: take.src } : null,
      clipStartSec: entry?.clipStartSec > 0 ? entry.clipStartSec : 0,
      finishing: playedFinishing(entry),
    };
  });
}

const differingSettings = (before, after) => [...new Set([...Object.keys(before), ...Object.keys(after)])]
  .filter((name) => !isDeepStrictEqual(before[name], after[name]))
  .sort();

const byId = (shots) => {
  const map = new Map();
  shots.forEach((shot) => { if (!map.has(shot.id)) map.set(shot.id, shot); });
  return map;
};

/**
 * `[{ shotId, changes, from, to, before, after }]` for every changed shot, in the new order with removed shots last.
 * `from`/`to` are the old and new shot numbers and `before`/`after` the default takes. A renumbered shot alone is
 * not a change, and `moved` means its order changed against the other kept shots.
 * A `finishing` change also has `settings`, the sorted names of the settings that differ.
 */
export function shotListChanges(beforeShots, afterShots) {
  const before = byId(beforeShots);
  const after = byId(afterShots);
  const oldPosition = new Map([...before.keys()].map((id, index) => [id, index]));
  const newOrder = [...after.keys()];
  const kept = keptByLongestIncreasingRun(oldPosition, newOrder);
  const inOrder = new Set(newOrder.filter((_, index) => kept[index]));
  const entry = (id, changes, old, next) => ({
    shotId: id, changes, from: old?.number ?? null, to: next?.number ?? null, before: old?.take ?? null, after: next?.take ?? null,
  });
  const changed = [];
  for (const [id, shot] of after) {
    const old = before.get(id);
    if (!old) { changed.push(entry(id, ['added'], null, shot)); continue; }
    const settings = differingSettings(old.finishing, shot.finishing);
    const changes = [
      !inOrder.has(id) && 'moved',
      old.take?.filename !== shot.take?.filename && 'take',
      old.seconds !== shot.seconds && 'length',
      old.clipStartSec !== shot.clipStartSec && 'clipStart',
      settings.length && 'finishing',
    ].filter(Boolean);
    if (changes.length) changed.push({ ...entry(id, changes, old, shot), ...(settings.length ? { settings } : {}) });
  }
  for (const [id, old] of before) if (!after.has(id)) changed.push(entry(id, ['removed'], old, null));
  return changed;
}

// Alternative takes a track keeps but does not play are not part of the mix.
const playedTracks = (soundtrack) => (soundtrack?.tracks ?? []).map(({ takes: _takes, ...track }) => track);

const filmWide = (finishing) => {
  const look = finishing?.filmLook ? normalizeFilmLook(finishing.filmLook) : null;
  return { look: look && !isFilmLookNeutral(look) ? look : null, frame: normalizeFrame(finishing?.frame) };
};

/** `{ soundtrack, look }`: what changed outside the shots. `look` is the film-wide look or frame. */
export function filmWideChanges(before, after) {
  return {
    soundtrack: !isDeepStrictEqual(playedTracks(before.soundtrack), playedTracks(after.soundtrack)),
    look: !isDeepStrictEqual(filmWide(before.finishing), filmWide(after.finishing)),
  };
}

/** `{ shots, soundtrack, look }` between two `{ script, finishing, soundtrack }` versions. */
export function filmVersionChanges(before, after) {
  return { shots: shotListChanges(filmVersionShots(before), filmVersionShots(after)), ...filmWideChanges(before, after) };
}
