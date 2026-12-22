/** The lowest Writers Room wire version that can represent a draft's Film soundtrack, read from what its tracks hold. */

// A new track field or role gets a line here with its `writersRoomWorks` bump, or an older peer's edit erases it on merge (#25325).
const TAKE_ERA_FIELDS = ['takes', 'fullEndSec', 'origin', 'durationSec', 'generation'];
const CUE_ERA_FIELDS = ['id', 'anchorShotId', 'anchorAtSec', 'endSec'];
const holds = (track, fields) => fields.some((field) => track[field] !== undefined);

function trackWireVersion(track) {
  if (holds(track, TAKE_ERA_FIELDS)) return 6;
  if (track.runwayCue !== undefined) return 5;
  if (track.role === 'voiceover') return 4;
  return holds(track, CUE_ERA_FIELDS) ? 2 : 1;
}

// Synced drafts are stored as received, so a malformed track list reads as holding nothing instead of failing the merge.
export const soundtrackWireVersion = (soundtrack) => Math.max(1, ...(Array.isArray(soundtrack?.tracks)
  ? soundtrack.tracks.filter(Boolean).map(trackWireVersion) : []));
