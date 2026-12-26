/**
 * The code behind a Music Video's shots, as a director review reads and changes it.
 *
 * No review runs this code, and no agent of one is told to. A review agent reads
 * the files itself; an accepted `code-replace` changes one passage of one file, and
 * the shot's clip stays as it is until the operator renders the shot again
 * (services/musicVideo/shotCodeRender.js).
 */
import { ServerError } from '../../lib/errorHandler.js';
import { shotCodeFiles } from '../../lib/musicVideo/musicVideoShotCode.js';
import { replaceOnce } from '../../lib/projectReview/projectReviewRecords.js';
import { musicVideoEvents } from '../musicVideo/events.js';
import { requireProject } from '../musicVideo/requireProject.js';
import { listShotCode, readShotCodeFile, writeShotCodeText } from '../musicVideo/shotCodeStore.js';

const brief = ({ sceneId, label, startSec, endSec, visualIntent, videoHistoryId, code }) => ({ sceneId, label, startSec, endSec, visualIntent, videoHistoryId, code });

/**
 * What a run is told about the code: `{ files, shots, shot }`, or null when the project keeps none on this
 * machine. A run scoped to the code needs some, and one scoped to a shot needs that shot's.
 */
export async function reviewedCode(projectId, scope = null) {
  const project = await requireProject(projectId);
  const { files } = await listShotCode(projectId);
  const scene = scope?.sceneId ? project.scenes?.find((entry) => entry.sceneId === scope.sceneId) : null;
  if (scope?.sceneId && !scene) throw new ServerError('Shot not found', { status: 404, code: 'NOT_FOUND' });
  if (scope && !(scene ? shotCodeFiles(scene.code, files) : files).length) {
    throw new ServerError(scene ? 'None of this shot\'s code files are on this machine. Add them in its Code section first.' : 'This project has no code files on this machine. Add them in Project settings, Code first.',
      { status: 409, code: 'MUSIC_VIDEO_CODE_MISSING' });
  }
  if (!files.length) return null;
  return {
    files: files.length,
    shots: (project.scenes || []).filter((entry) => entry.code?.files?.length).length,
    shot: scene && brief(scene),
  };
}

/** Apply a `code-replace` edit to the file it names. */
export async function replaceInShotCode(projectId, edit) {
  const { content, revision } = await readShotCodeFile(projectId, edit.path);
  await writeShotCodeText(projectId, edit.path, replaceOnce(content || '', edit, edit.path), { baseRevision: revision });
  musicVideoEvents.emit('shot-code', { projectId });
}
