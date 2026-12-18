/**
 * Music Video — development artifacts ("ingredients"): pure record transforms.
 *
 * A project carries a list of reviewable development files — a Cast & Sets
 * check-in sheet, an animatic, a treatment, a storyboard — each with its own
 * review status, notes and version history. The BYTES of every version are an
 * immutable file under `data/music-video/<projectId>/dev/<artifactId>/v<N>.<ext>`
 * (devArtifactStore.js); only the metadata below lives on the project record:
 *
 *   {
 *     id, kind, title, status, version, file, mimeType, bytes,
 *     createdAt, updatedAt, deleted, deletedAt,
 *     versions: [{ version, file, mimeType, bytes, source, createdAt }],
 *     notes:    [{ id, text, target, version, createdAt, resolvedAt }],
 *   }
 *
 * `version`/`file`/`mimeType`/`bytes` mirror the newest entry of `versions`, so
 * a reader that only wants "the current sheet" never walks the history. A new
 * version resets the review to `pending` unless the writer names a status
 * (the Cast & Sets stage approves its own sheet in auto mode). Deletion is a
 * soft tombstone; files are never unlinked, so an old version stays viewable
 * from a clone that still points at it.
 *
 * Peer sync: `devArtifacts` is WIRE-LOCAL (lib/syncWire.js), like
 * `productionRuns` — the files it points at exist only on this install (the
 * project's asset manifest does not ship them), so a peer would receive
 * dangling pointers. `mergeProjectRecord` restores the local list over a newer
 * remote copy.
 */

import { DEV_ARTIFACT_NOTE_MAX, DEV_ARTIFACT_TARGET_MAX, DEV_ARTIFACT_TITLE_MAX, canonicalDevArtifactExt, containerDevArtifacts, createDevArtifactModel } from '../../lib/devArtifacts/devArtifactModel.js';
import { MUSIC_VIDEO_DEV_ARTIFACT_KINDS, MUSIC_VIDEO_DEV_ARTIFACT_STATUSES } from '../../lib/musicVideo/musicVideoValidation.js';

export { DEV_ARTIFACT_NOTE_MAX, DEV_ARTIFACT_TARGET_MAX, DEV_ARTIFACT_TITLE_MAX, canonicalDevArtifactExt };

// Extension → served media type. The only formats a development file may be.
export const DEV_ARTIFACT_TYPES = Object.freeze({
  html: 'text/html',
  md: 'text/markdown',
  mp4: 'video/mp4',
  png: 'image/png',
  jpg: 'image/jpeg',
});

/** Every artifact on a project (tombstones included), tolerating a record with none. */
export const projectDevArtifacts = containerDevArtifacts;

// The shared transforms (lib/devArtifactModel.js) bound to Music Video's kinds and id prefixes.
export const {
  liveDevArtifacts,
  findDevArtifact,
  devArtifactTypeFor,
  newDevArtifactId,
  nextDevArtifactVersion,
  addDevArtifactVersion,
  addDevArtifactNote,
  resolveDevArtifactNote,
  resolveDevArtifactNotes,
  reviewDevArtifact,
  deleteDevArtifact,
  devArtifactVersion,
} = createDevArtifactModel({
  kinds: MUSIC_VIDEO_DEV_ARTIFACT_KINDS,
  statuses: MUSIC_VIDEO_DEV_ARTIFACT_STATUSES,
  types: DEV_ARTIFACT_TYPES,
  idPrefix: 'mvd-',
  noteIdPrefix: 'mvdn-',
});
