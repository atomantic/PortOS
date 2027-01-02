/** The lowest Writers Room wire version that can represent a draft's Film soundtrack or finishing, read from what they hold. */

import { DAMAGE_RANGES } from '../../musicVideo/signalTuning.js';
import { usesSignalLook } from '../../schemaVersions/storyCanon.js';
import { PORTRAIT_HEIGHTS } from '../filmFrame.js';
import { shotTextIsTimedEra } from '../shotText.js';

// A new track field, role, or shot finishing field gets a line here with its `writersRoomWorks` bump, or an older peer's edit erases it on merge (#25325).
const TAKE_ERA_FIELDS = ['takes', 'fullEndSec', 'origin', 'durationSec', 'generation'];
const CUE_ERA_FIELDS = ['id', 'anchorShotId', 'anchorAtSec', 'endSec'];
const holds = (track, fields) => fields.some((field) => track[field] !== undefined);
const RETIMED_PICTURE_FIELDS = ['speedFps', 'reverse'];
const audioOf = (track) => [track, ...(Array.isArray(track.takes) ? track.takes : [])];
// A cue's recorded picture, on the track or on any of its takes.
const pictureHolds = (track, fields) => audioOf(track).some((item) => (
  Array.isArray(item?.runwayCue?.picture) && item.runwayCue.picture.some((shot) => shot && holds(shot, fields))
));

function trackWireVersion(track) {
  if (pictureHolds(track, ['crop'])) return 13;
  if (audioOf(track).some((item) => item?.followShots !== undefined)) return 8;
  if (pictureHolds(track, RETIMED_PICTURE_FIELDS)) return 7;
  if (holds(track, TAKE_ERA_FIELDS)) return 6;
  if (track.runwayCue !== undefined) return 5;
  if (track.role === 'voiceover') return 4;
  return holds(track, CUE_ERA_FIELDS) ? 2 : 1;
}

// Synced drafts are stored as received, so a malformed track list reads as holding nothing instead of failing the merge.
export const soundtrackWireVersion = (soundtrack) => Math.max(1, ...(Array.isArray(soundtrack?.tracks)
  ? soundtrack.tracks.filter(Boolean).map(trackWireVersion) : []));

// The same styles can play on a cut or inside a shot.
const SIGNAL_EFFECTS = new Set(['sync-fold', 'field-stack', 'raster-contour', 'chroma-unlock', 'beam-slit']);

// Before v8 a peer lowered clip sound above 100% to 100%. Before v9 it dropped animated shot text, and before v10 its second line, timing, exit, style and design. Non-objects hold neither.
function finishingShotVersion(shot) {
  if (!shot || typeof shot !== 'object' || Array.isArray(shot)) return 1;
  if (shot.transitionInPlacement != null || shot.transitionOutPlacement != null
    || [shot.wipeIn, shot.wipeOut].some(w => w?.style === 'horizontal-slit' || w?.slit != null)
    || (Array.isArray(shot.glitches) && shot.glitches.some(g => g?.placement != null || (g?.tuning && holds(g.tuning, Object.keys(DAMAGE_RANGES)))))) return 19;
  if (shot.textEffect?.hidden || shot.textEffect?.designPlacement != null) return 18;
  if (shot.startFrameLayout != null) return 17;
  if (['frameReferences', 'clipReferences', 'endFrame', 'endFramePrompt'].some((field) => shot[field] != null)) return 16;
  if (shot.keptStart != null) return 15;
  if (shot.transitionIn === 'signal-tune' || shot.transitionOut === 'signal-tune'
    || (Array.isArray(shot.glitches) && shot.glitches.some(g => g?.style === 'signal-tune' || g?.tuning != null || g?.wholeShot != null))) return 14;
  if (shot.framing != null) return 13;
  if (usesSignalLook(shot.filmLook) || shot.wipeIn?.style === 'sync-roll' || shot.wipeOut?.style === 'sync-roll'
    || SIGNAL_EFFECTS.has(shot.transitionIn) || SIGNAL_EFFECTS.has(shot.transitionOut)
    || (Array.isArray(shot.glitches) && shot.glitches.some(glitch => SIGNAL_EFFECTS.has(glitch?.style)))) return 11;
  if (shot.textEffect != null) return shotTextIsTimedEra(shot.textEffect) ? 10 : 9;
  return shot.clipVolume > 1 ? 8 : 1;
}

const needsViewport = frame => frame?.sourceAspect != null || frame?.fit != null || PORTRAIT_HEIGHTS.includes(frame?.height);

export const finishingWireVersion = (finishing) => Math.max(
  needsViewport(finishing?.frame) ? 13 : 1,
  usesSignalLook(finishing?.filmLook) ? 11 : 1, ...Object.values(finishing?.shots ?? {}).map(finishingShotVersion),
);
