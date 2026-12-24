/** The lowest Writers Room wire version that can represent a draft's Film soundtrack or finishing, read from what they hold. */

// A new track field or role gets a line here with its `writersRoomWorks` bump, or an older peer's edit erases it on merge (#25325).
const TAKE_ERA_FIELDS = ['takes', 'fullEndSec', 'origin', 'durationSec', 'generation'];
const CUE_ERA_FIELDS = ['id', 'anchorShotId', 'anchorAtSec', 'endSec'];
const holds = (track, fields) => fields.some((field) => track[field] !== undefined);
const RETIMED_PICTURE_FIELDS = ['speedFps', 'reverse'];
const audioOf = (track) => [track, ...(Array.isArray(track.takes) ? track.takes : [])];
// A cue's recorded picture, on the track or on any of its takes.
const holdsRetimedPicture = (track) => audioOf(track).some((item) => (
  Array.isArray(item?.runwayCue?.picture) && item.runwayCue.picture.some((shot) => shot && holds(shot, RETIMED_PICTURE_FIELDS))
));

function trackWireVersion(track) {
  if (audioOf(track).some((item) => item?.followShots !== undefined)) return 8;
  if (holdsRetimedPicture(track)) return 7;
  if (holds(track, TAKE_ERA_FIELDS)) return 6;
  if (track.runwayCue !== undefined) return 5;
  if (track.role === 'voiceover') return 4;
  return holds(track, CUE_ERA_FIELDS) ? 2 : 1;
}

// Synced drafts are stored as received, so a malformed track list reads as holding nothing instead of failing the merge.
export const soundtrackWireVersion = (soundtrack) => Math.max(1, ...(Array.isArray(soundtrack?.tracks)
  ? soundtrack.tracks.filter(Boolean).map(trackWireVersion) : []));

// Before v8 a peer lowered a clip sound above 100% to 100%.
export const finishingWireVersion = (finishing) => (Object.values(finishing?.shots ?? {}).some((shot) => shot?.clipVolume > 1) ? 8 : 1);
