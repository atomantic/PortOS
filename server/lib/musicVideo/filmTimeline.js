// Project a Music Video's original shot settings and song edit onto one continuous Film clock.

import { resolveSoundtrackCues } from '../film/soundtrack/cues.js';
import { round3 } from '../primitives/roundNumber.js';
import { coldOpenPlan, songScenes, timedSongScenes } from './musicVideoColdOpen.js';

/**
 * A read-only projection. Keep the actual scene for edits, including any dormant
 * song timings on an opening shot. Timing, numbering and the cue are derived
 * together so a split or reorder cannot leave a stored shot index out of date.
 * The optional generated ending follows the editable cut.
 */
export function filmTimeline(project) {
  const opening = coldOpenPlan(project);
  const lead = opening.at(-1)?.endSec ?? 0;
  const song = timedSongScenes(project).filter((scene) => scene.endSec > scene.startSec);
  const at = (sec) => lead ? round3(lead + sec) : sec;
  const shots = [
    ...opening.map(({ scene, startSec, endSec }) => ({ scene, startSec, endSec })),
    ...song.map((scene) => ({ scene, startSec: at(scene.startSec), endSec: at(scene.endSec) })),
  ].map((shot, index) => ({ ...shot, sceneId: shot.scene.sceneId, number: index + 1 }));
  const placed = new Set(song);
  const off = songScenes(project).filter((scene) => !placed.has(scene));
  // An incomplete board can have a gap before the first picture. In that
  // case the track still starts immediately after the opening.
  const anchor = song[0]?.startSec === 0 ? song[0].sceneId : null;
  const [songCue] = resolveSoundtrackCues({ scenes: shots }, [{
    anchorShotId: anchor ?? null, anchorAtSec: anchor ? lead : null, offsetSec: anchor ? 0 : lead,
  }]);
  const audioSec = project?.audioAnalysis?.durationSec;
  const songDurationSec = song.reduce((end, scene) => Math.max(end, scene.endSec),
    Number.isFinite(audioSec) && audioSec > 0 ? audioSec : 0);
  return { shots, off, songCue, songStartSec: songCue.startSec, songDurationSec, durationSec: at(songDurationSec) };
}

/** For components shared with Film that take a flat array of timed scenes. Never persist this view. */
export function filmScenes(project) {
  return filmTimeline(project).shots.map(({ scene, startSec, endSec }) => {
    const { preMusic, ...fields } = scene;
    return { ...fields, startSec, endSec };
  });
}
