// One checklist of what a film still needs before a full cut, built from facts the board computes (#25001).
//
// Items feed the shared StageChecklist: `{ id, label, done, detail?, shots?: [{ sceneId, label, text }], action? }`.

import { takeFileState, tracksWithoutFile } from './filmMissingFiles.js';
import { filmChangedLines, filmDefaultTake, filmShotStatus, hasUsableFilmClip, soundtrackTrackName } from './filmScript.js';
import { coversWholeFilm, currentFilmCut } from '../../../server/lib/film/filmCutStatus.js';
export { filmCutFrameDiffers, filmCutChanges, filmCutIsStale } from '../../../server/lib/film/filmCutStatus.js';
import { filmShotSourceWindow } from '../../../server/lib/film/retime/shotSourceWindow.js';

/** Where a shot's own length is short of the shot by less than this (seconds) is rounding, not a short clip. */
const SHORT_CLIP_SLACK_SEC = 0.05;

const shotRef = (shot, text) => ({ sceneId: shot.sceneId, label: `Shot ${shot.number ?? shot.sceneId}`, text });
const seconds = (n) => `${Math.round(n * 100) / 100} s`;

// The cut's own rule for the shot's clip: from its start offset, at its speed, unless its last frame is held.
const shortClipText = (shot, shortfalls, entry) => {
  const clip = shot.takes?.find((take) => take.video && take.review !== 'rejected');
  const delivered = shortfalls?.get(clip?.filename)?.seconds?.delivered;
  if (!Number.isFinite(delivered) || entry?.holdLastFrame) return null;
  const { startSec, rate } = filmShotSourceWindow(shot, entry);
  const length = shot.endSec - shot.startSec;
  const plays = Math.max(0, delivered - startSec) / rate;
  return plays < length - SHORT_CLIP_SLACK_SEC ? `Clip runs ${seconds(plays)} in a ${seconds(length)} shot` : null;
};

/** Why the file of the take that `shot` plays cannot go into a cut made here, or null. */
const fileText = (shot, missingFiles) => {
  const take = filmDefaultTake(shot);
  const state = takeFileState(missingFiles, take);
  return state && `The ${take.video ? 'clip' : 'still'} "${take.name}" is ${state === 'elsewhere' ? 'only on another machine' : 'missing'}`;
};

const soundFilesDetail = (tracks) => (tracks.length ? `${tracks.map((track) => `${soundtrackTrackName(track)}: the sound file "${track.filename}" is missing.`).join(' ')} `
  + `Bring the ${tracks.length === 1 ? 'file' : 'files'} back or choose another sound in Soundtrack.` : '');

// What the film's MP4 still needs. Film's own render saves the cut before it encodes, so that cut without an MP4 is a render that stopped.
const cutDetail = (fullCuts, current) => {
  if (!fullCuts.length) return 'Choose Render & export to make a full-film cut.';
  if (!current) return 'The saved cut is older than the script, soundtrack or finishing. Use Render & export to make a current cut.';
  if (current.activeRenderJobId) return 'The MP4 is rendering now.';
  return current.managed ? 'The last render did not finish. Use Render & export.' : 'The saved cut has no current MP4 yet. Use Render & export.';
};

/**
 * @param {{ scenes: object[] }} plan the parsed script
 * @param {{ voiceStatus?: string, tracks?: object[], cuts?: object[]|null, shortfalls?: Map, failed?: { stills?: Map, clips?: Map }, revision?: object|null, missingFiles?: object[] }} inputs
 *   `cuts` is null until the list has loaded, `missingFiles` is undefined when no one looked, and `voiceStatus` is `'stale'` only when the voice lines no longer match the script;
 *   an unknown answer never counts as a finished or an open item.
 */
export function filmChecklist(plan, { voiceStatus, tracks, cuts = null, shortfalls, failed, revision = null, missingFiles } = {}) {
  const scenes = plan?.scenes ?? [];
  const items = [];
  const item = (id, label, shots, extra = {}) => items.push({ id, label, done: !shots.length, shots, ...extra });

  item('lengths', 'Every shot has an explicit length',
    scenes.filter((shot) => shot.estimated).map((shot) => shotRef(shot, 'Provisional 8 s length')),
    { action: { label: 'Open Script', anchor: 'script' } });
  item('pictures', 'Every shot has a picture',
    scenes.filter((shot) => filmShotStatus(shot) === 'none').map((shot) => shotRef(shot, 'No picture')));
  // A film with no clips is a stills film: only once one shot moves does a still-only shot read as unfinished.
  if (scenes.some(hasUsableFilmClip)) {
    item('clips', 'Every shot that should move has a clip',
      scenes.filter((shot) => filmShotStatus(shot) !== 'none' && !hasUsableFilmClip(shot)).map((shot) => shotRef(shot, 'Still only')));
  }
  if (missingFiles) {
    const shots = scenes.flatMap((shot) => { const text = fileText(shot, missingFiles); return text ? [shotRef(shot, text)] : []; });
    const sounds = tracksWithoutFile(missingFiles, tracks);
    items.push({ id: 'files', label: 'Every file is here', done: !shots.length && !sounds.length, shots, detail: soundFilesDetail(sounds),
      ...(sounds.length && { action: { label: 'Open Soundtrack', anchor: 'soundtrack' } }) });
  }
  const failures = [];
  for (const [kind, map] of [['still', failed?.stills], ['clip', failed?.clips]]) {
    for (const shot of scenes) {
      const entry = map?.get(shot.sceneId);
      if (entry) failures.push(shotRef(shot, `The ${kind} failed${entry.error ? `: ${entry.error}` : ''}`));
    }
  }
  item('failed', 'No failed renders', failures);
  item('short', 'No clip is shorter than its shot',
    scenes.flatMap((shot) => { const text = shortClipText(shot, shortfalls, revision?.finishing?.shots?.[shot.sceneId]); return text ? [shotRef(shot, text)] : []; }));
  const changed = filmChangedLines(scenes, tracks);
  // One row per shot; a cue whose shot and speaker are both gone is still counted in the detail.
  const changedShots = new Map(changed.filter(({ shot }) => shot).map(({ shot, speaker }) => [shot.sceneId, shotRef(shot, `${speaker}'s line changed since it was spoken`)]));
  items.push({
    id: 'dialogue', label: 'Dialogue is current', done: voiceStatus !== 'stale' && !changed.length, shots: [...changedShots.values()],
    detail: [
      voiceStatus === 'stale' && 'The script changed since the voice lines were made. Render them again.',
      changed.length && `${changed.length === 1 ? '1 spoken take says' : `${changed.length} spoken takes say`} an old script line. Speak the new line in Soundtrack.`,
    ].filter(Boolean).join(' '),
    action: { label: 'Open Soundtrack', anchor: 'soundtrack' },
  });
  if (Array.isArray(cuts) && revision) {
    const fullCuts = cuts.filter(coversWholeFilm);
    const current = currentFilmCut(fullCuts, revision);
    const rendered = !!current?.lastRender && !current.lastRender.olderCut;
    items.push({ id: 'cut', label: 'The finished MP4 is current', done: rendered, shots: [], detail: cutDetail(fullCuts, current) });
  }
  return items;
}
