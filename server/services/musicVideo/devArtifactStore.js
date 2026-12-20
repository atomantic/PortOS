/**
 * Music Video — development artifact files on disk (the shared store in
 * services/devArtifacts/devArtifactFileStore.js bound to `data/music-video/`).
 *
 * Every version of a development artifact is one immutable file:
 *
 *   data/music-video/<projectId>/dev/<artifactId>/v<N>.<ext>
 *
 * The project record holds only the data-relative path (devArtifacts.js), so a
 * version is never overwritten and a clone that carried the metadata over keeps
 * pointing at bytes that still exist. The folder is covered by the rsync
 * snapshot backup like every other `data/` subtree, and is NOT part of the
 * project's peer-sync asset manifest (the metadata is wire-local, see
 * devArtifacts.js).
 *
 * Storage: `asset-file-db-indexed` — never federated: immutable version files,
 * metadata on the project record's wire-local `devArtifacts[]`. Versions are
 * never overwritten and deletes are soft, so cloned metadata keeps valid
 * pointers; both halves are backed up (Postgres dump + rsync snapshot).
 *
 * Every path read back from a record is re-resolved and checked to sit inside
 * `data/music-video/`, so a hand-edited record cannot point the file route at
 * an arbitrary file.
 */

import { createDevArtifactFileStore } from '../devArtifacts/devArtifactFileStore.js';

export const {
  devArtifactRoot,
  resolveDevArtifactFile,
  stageDevArtifactFile,
  publishDevArtifactFile,
  discardStagedDevArtifactFile,
  writeDevArtifactFile,
  discardDevArtifactFile,
} = createDevArtifactFileStore({ root: 'music-video', ownerLabel: 'project id' });
