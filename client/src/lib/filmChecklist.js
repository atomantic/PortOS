// One checklist of what a film still needs before a full cut, built from facts the board computes (#25001).
//
// Items feed the shared StageChecklist: `{ id, label, done, detail?, shots?: [{ sceneId, label, text }], action? }`.

import { filmShotStatus, hasUsableFilmClip } from './filmScript.js';
import { frameSize, hasFilmCrop } from '../../../server/lib/film/filmFrame.js';
import { timelineCanvasDiffers, validTimelineCanvas } from '../../../server/lib/video/videoTimelineConstraints.js';
import { filmShotSourceWindow } from '../../../server/lib/film/retime/shotSourceWindow.js';

/** Where a shot's own length is short of the shot by less than this (seconds) is rounding, not a short clip. */
const SHORT_CLIP_SLACK_SEC = 0.05;

// Some cuts predate the finishing revision and even the canvas. A current MP4 can still reveal a mismatch.
export function filmCutFrameDiffers(cut, frame) {
  const currentRender = cut.lastRender?.olderCut ? null : cut.lastRender?.canvas;
  return timelineCanvasDiffers(validTimelineCanvas(cut.canvas) ? cut.canvas : currentRender, frameSize(frame));
}

// A copied draft can have the same saved inputs. Compare those, not the draft id.
// A script revision includes the take list, even when the selected footage is unchanged.
export function filmCutChanges(cut, revision) {
  const changes = [];
  if (cut.contentHash !== revision?.contentHash) changes.push('script or take list');
  if (cut.soundtrackRevision !== undefined && cut.soundtrackRevision !== (revision?.soundtrack?.revision ?? null)) changes.push('soundtrack');
  if (cut.finishingRevision !== undefined) {
    if (cut.finishingRevision !== (revision?.finishing?.revision ?? null)) changes.push('finishing settings');
  } else if (hasFilmCrop(revision?.finishing)) {
    changes.push('unverified crop');
  }
  if (filmCutFrameDiffers(cut, revision?.finishing?.frame)) changes.push('frame size');
  return changes;
}

export const filmCutIsStale = (cut, revision) => filmCutChanges(cut, revision).length > 0;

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

/**
 * @param {{ scenes: object[] }} plan the parsed script
 * @param {{ voiceStatus?: string, cuts?: object[]|null, shortfalls?: Map, failed?: { stills?: Map, clips?: Map }, revision?: object|null }} inputs
 *   `cuts` is null until the list has loaded and `voiceStatus` is `'stale'` only when the voice lines no longer match the script;
 *   an unknown answer never counts as a finished or an open item.
 */
export function filmChecklist(plan, { voiceStatus, cuts = null, shortfalls, failed, revision = null } = {}) {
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
  items.push({
    id: 'dialogue', label: 'Dialogue is current', done: voiceStatus !== 'stale', shots: [],
    detail: 'The script changed since the voice lines were made. Render them again.',
    action: { label: 'Open Soundtrack', anchor: 'soundtrack' },
  });
  if (Array.isArray(cuts) && revision) {
    const fullCuts = cuts.filter((cut) => !cut.chapterId);
    const current = fullCuts.some((cut) => !filmCutIsStale(cut, revision));
    items.push({
      id: 'cut', label: 'A cut exists and is current', done: current, shots: [],
      detail: fullCuts.length ? 'The saved cut is older than the script, soundtrack or finishing. Use Render & export to make a current cut.' : 'Choose Render & export to make a full-film cut.',
    });
  }
  return items;
}
