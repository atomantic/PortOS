/** Commit an immutable development artifact file and its owner record under backup admission. */

import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { ServerError } from '../../lib/errorHandler.js';
import { MOVE_DEST_EXISTS } from '../../lib/noReplaceMove.js';

/**
 * Stage before taking the owner lock, unless the caller needs to defer I/O until
 * a stage guard passes. The mutator must invoke onCommitted after saving the
 * record, before any presentation that can fail. artifactId identifies an
 * existing artifact; fileInput.artifactId is the destination (also for new ones).
 */
export function commitDevArtifactVersion({
  files, model, artifactId, fileInput, mutate, update, guard = null, stageUpfront = true,
  conflictMessage = 'Another version of this artifact was saved at the same time — try again',
}) {
  const conflict = () => new ServerError(conflictMessage, { status: 409, code: 'DEV_ARTIFACT_CONFLICT' });
  return withBackupAssetPublication(async () => {
    let staged = stageUpfront ? await files.stageDevArtifactFile(fileInput) : null;
    let createdFile = null;
    let committed = false;
    try {
      return await mutate(async (current) => {
        if (guard && !guard(current)) return { project: current, skipPersist: true };
        if (artifactId) model.findDevArtifact(current, artifactId);
        // A concurrent write may have claimed the version since staging began.
        if (model.nextDevArtifactVersion(current, artifactId) !== fileInput.version) throw conflict();

        let saved;
        if (staged) {
          const { file } = await files.publishDevArtifactFile(staged.stagedPath, fileInput);
          saved = { file, bytes: staged.bytes };
          staged = null;
        } else {
          saved = await files.writeDevArtifactFile(fileInput);
        }
        createdFile = saved.file;
        return update(current, saved);
      }, { onCommitted: () => { committed = true; } });
    } catch (err) {
      if (createdFile && !committed && err?.code !== 'DEV_ARTIFACT_CONFLICT') {
        await files.discardDevArtifactFile(createdFile);
      }
      if (err?.code === MOVE_DEST_EXISTS) throw conflict();
      throw err;
    } finally {
      if (staged) await files.discardStagedDevArtifactFile(staged.stagedPath);
    }
  });
}
