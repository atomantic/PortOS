import { assertDocumentMediaPolicy } from './documentMediaPolicy.js';
import { musicVideoMediaMode } from '../../lib/musicVideo/musicVideoMediaPolicy.js';
/**
 * Music Video — development artifact workflow: import/upload, generated saves,
 * notes, review and soft delete over the pure transforms in devArtifacts.js
 * and the file store in devArtifactStore.js.
 *
 * Every record write goes through `mutateProjectRecord`, so it runs against the
 * freshest project under the backend's write serialization. An upload stages
 * its bytes to a unique fsynced temp file before the record lock and publishes
 * to its immutable `v<N>.<ext>` path via no-replace move only after all guards
 * pass under the lock. A stage-owned sheet writes and attaches its version only
 * after its stage guard passes under the lock.
 */

import { extname } from 'path';
import { ServerError } from '../../lib/errorHandler.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { unlinkGuarded } from '../../lib/fileCore.js';
import { MOVE_DEST_EXISTS } from '../../lib/noReplaceMove.js';
import { mutateProjectRecord } from './projects.js';
import { requireProject } from './requireProject.js';
import { musicVideoEvents } from './events.js';
import {
  addDevArtifactNote,
  addDevArtifactVersion,
  canonicalDevArtifactExt,
  deleteDevArtifact,
  devArtifactTypeFor,
  devArtifactVersion,
  findDevArtifact,
  liveDevArtifacts,
  newDevArtifactId,
  nextDevArtifactVersion,
  resolveDevArtifactNote,
  reviewDevArtifact,
} from './devArtifacts.js';
import {
  discardDevArtifactFile,
  discardStagedDevArtifactFile,
  publishDevArtifactFile,
  resolveDevArtifactFile,
  stageDevArtifactFile,
  writeDevArtifactFile,
} from './devArtifactStore.js';

/** Artifact kinds that show rendered output rather than planning imagery. */
export const DEV_ARTIFACT_EVIDENCE_KINDS = new Set(['storyboard', 'animatic']);

function publish(projectId, project, artifact) {
  musicVideoEvents.emit('dev-artifact', { projectId, artifactId: artifact?.id || null, project });
}

/** Live artifacts, newest activity first. */
export async function listDevArtifacts(projectId) {
  return liveDevArtifacts(await requireProject(projectId));
}

/** One live artifact. */
export async function getDevArtifact(projectId, artifactId) {
  return findDevArtifact(await requireProject(projectId), artifactId);
}

/**
 * Store a file (upload or generated) as a new artifact, or as the next version
 * of `artifactId`. `ext` picks the served media type. Returns `{ project, artifact }`.
 */
async function storeVersion(projectId, {
  artifactId = null, kind, title, ext, buffer = null, tempPath = null, source, status = null, notes = [],
  isCurrent = null, attach = null,
}) {
  const canonicalExt = canonicalDevArtifactExt(ext);
  const mimeType = devArtifactTypeFor(canonicalExt);
  if (!mimeType) throw new ServerError('Unsupported file type — accepted: HTML, Markdown, MP4, PNG, JPG', { status: 400, code: 'VALIDATION_ERROR' });
  const project = await requireProject(projectId);
  if (isCurrent && !isCurrent(project)) return null;
  // Code-only projects refuse images and clips as *document* assets, and the art guide must be
  // code-authored (productionReview.js checks the selected guide's type). Storyboards and
  // animatics are review evidence — frames and clips rendered FROM the code — so they are
  // exempt here; a planning guide (cast-sets, treatment, other) is still held to the policy.
  if (!DEV_ARTIFACT_EVIDENCE_KINDS.has(kind)) {
    await assertDocumentMediaPolicy(project, [{ rel: `guide.${canonicalExt}`, data: buffer, abs: tempPath }]);
  }
  if (artifactId) findDevArtifact(project, artifactId);
  const id = artifactId || newDevArtifactId();
  const version = nextDevArtifactVersion(project, artifactId);
  const out = await withBackupAssetPublication(async () => {
    const fileInput = { projectId, artifactId: id, version, ext: canonicalExt, buffer, tempPath };
    let staged = isCurrent ? null : await stageDevArtifactFile({ projectId, buffer, tempPath });
    let createdFile = null;
    let committed = false;
    try {
      return await mutateProjectRecord(projectId, async (current) => {
        if (isCurrent && !isCurrent(current)) return { project: current, skipPersist: true };
        if (musicVideoMediaMode(current) !== musicVideoMediaMode(project)) {
          throw new ServerError('Media mode changed during the artifact upload — try again', { status: 409, code: 'DEV_ARTIFACT_CONFLICT' });
        }
        if (artifactId) findDevArtifact(current, artifactId);
        // A concurrent write took this version number: refuse rather than point
        // two versions at one file.
        if (nextDevArtifactVersion(current, artifactId) !== version) {
          throw new ServerError('Another version of this artifact was saved at the same time — try again', { status: 409, code: 'DEV_ARTIFACT_CONFLICT' });
        }
        let saved;
        if (staged) {
          const { file } = await publishDevArtifactFile(staged.stagedPath, fileInput);
          saved = { file, bytes: staged.bytes };
          staged = null;
        } else {
          saved = await writeDevArtifactFile(fileInput);
        }
        createdFile = saved.file;
        const { file, bytes } = saved;
        const next = addDevArtifactVersion(current, {
          artifactId, id: artifactId ? null : id, kind, title, file, mimeType, bytes, source, status, notes,
        });
        return attach ? { ...next, project: attach(next.project, next.artifact) } : next;
      }, {
        onCommitted: () => { committed = true; },
      });
    } catch (err) {
      if (createdFile && !committed && err?.code !== 'DEV_ARTIFACT_CONFLICT') {
        await discardDevArtifactFile(createdFile);
      }
      if (err?.code === MOVE_DEST_EXISTS) {
        throw new ServerError('Another version of this artifact was saved at the same time — try again', { status: 409, code: 'DEV_ARTIFACT_CONFLICT' });
      }
      throw err;
    } finally {
      if (staged) await discardStagedDevArtifactFile(staged.stagedPath);
    }
  });
  if (out.skipPersist) return null;
  console.log(`🗂️ Music Video dev artifact ${out.artifact.id.slice(4, 12)} v${version} saved for ${projectId.slice(0, 11)} (${out.artifact.kind}, ${mimeType})`);
  publish(projectId, out.project, out.artifact);
  return { project: out.project, artifact: out.artifact };
}

/**
 * Import an uploaded file. The temp upload is always removed. `notes` are
 * plain strings (or `{ text, target }`) recorded against the new version.
 */
export async function importDevArtifact(projectId, { tempPath, originalName, artifactId = null, kind, title, status = null, notes = [] }) {
  try {
    const ext = extname(String(originalName || '')).slice(1).toLowerCase();
    return await storeVersion(projectId, {
      artifactId,
      kind,
      title: title || String(originalName || '').replace(/\.[^.]+$/, ''),
      ext,
      tempPath,
      source: 'upload',
      status,
      notes: notes.map((n) => (typeof n === 'string' ? { text: n } : n)),
    });
  } finally {
    await unlinkGuarded(tempPath).catch(() => {});
  }
}

/** Save generated HTML (e.g. the Cast & Sets sheet) as a new artifact or version. */
export async function saveGeneratedDevArtifact(projectId, { artifactId = null, kind, title, html, status = null, source = 'generated', isCurrent, attach }) {
  return storeVersion(projectId, {
    artifactId, kind, title, ext: 'html', buffer: Buffer.from(html, 'utf8'), source, status, isCurrent, attach,
  });
}

/**
 * Resolve the file to serve for a version (`version` null = current).
 * Returns `{ path, mimeType, artifact, version }`.
 */
export async function resolveDevArtifactDownload(projectId, artifactId, version = null) {
  const artifact = await getDevArtifact(projectId, artifactId);
  const entry = devArtifactVersion(artifact, version);
  const path = resolveDevArtifactFile(entry.file);
  if (!path) throw new ServerError('Artifact file path is invalid', { status: 404, code: 'NOT_FOUND' });
  return { path, mimeType: entry.mimeType, artifact, version: entry.version };
}

export async function addNote(projectId, artifactId, input) {
  const out = await mutateProjectRecord(projectId, (current) => addDevArtifactNote(current, artifactId, input));
  publish(projectId, out.project, out.artifact);
  return { project: out.project, artifact: out.artifact, note: out.note };
}

export async function setNoteResolved(projectId, artifactId, noteId, resolved) {
  const out = await mutateProjectRecord(projectId, (current) => resolveDevArtifactNote(current, artifactId, noteId, resolved));
  publish(projectId, out.project, out.artifact);
  return { project: out.project, artifact: out.artifact, note: out.note };
}

/**
 * Approve / request changes. Approving the sheet the Cast & Sets stage is
 * waiting on is the stage's own "Approve & continue", so it is delegated there
 * (the stage then applies its references and releases the autopilot).
 */
export async function reviewArtifact(projectId, artifactId, { status, note = null }) {
  const project = await requireProject(projectId);
  findDevArtifact(project, artifactId);
  const stage = project.castAndSets;
  // A catalog stage approves against its live catalog basis, on the stage itself; its guide is an ordinary artifact.
  if (status === 'approved' && stage?.artifactId === artifactId && stage.status === 'review' && stage.source !== 'catalog') {
    const { approveCastAndSets } = await import('./cast/castAndSetsService.js');
    if (note) await addNote(projectId, artifactId, { text: note });
    const approved = await approveCastAndSets(projectId);
    return { project: approved.project, artifact: findDevArtifact(approved.project, artifactId) };
  }
  const out = await mutateProjectRecord(projectId, (current) => reviewDevArtifact(current, artifactId, { status, note }));
  console.log(`🗂️ Music Video dev artifact ${artifactId.slice(4, 12)} marked ${status}`);
  publish(projectId, out.project, out.artifact);
  return { project: out.project, artifact: out.artifact };
}

export async function removeDevArtifact(projectId, artifactId) {
  const out = await mutateProjectRecord(projectId, (current) => deleteDevArtifact(current, artifactId));
  publish(projectId, out.project, null);
  return { project: out.project };
}
