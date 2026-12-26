/**
 * The versions of the code that draws a Music Video shot: fork one, use one, give one its own copy of a project
 * file, and delete one with its files and its clip.
 *
 * A version is an entry of the shot's `code` (lib/musicVideo/musicVideoShotCode.js). Its files lie in a folder of
 * the code folder (shotCodeStore.js), and the clip it drew is a take of the shot (`take.code.version`), so using a
 * version brings its clip along. Taking a shot off the board leaves the folders alone: Undo brings the shot back.
 */
import { ServerError } from '../../lib/errorHandler.js';
import { SHOT_CODE_LIMITS, FIRST_SHOT_CODE_VERSION, dropShotCodeVersion, forkShotCode, normalizeShotCode, selectShotCodeVersion, shotCodeClip,
  shotCodeUses, shotCodeVersionFolder, shotCodeVersions } from '../../lib/musicVideo/musicVideoShotCode.js';
import { musicVideoEvents } from './events.js';
import { editShot } from './projects/projectBoardEdits.js';
import { requireProject } from './requireProject.js';
import { dropShotCodeClips } from './shotCodeClips.js';
import { cancelShotCodeRenders } from './shotCodeRender.js';
import { createShotCodeVersion, deleteShotCode, extendShotCodeVersion, listShotCode, requireShotCodeFiles } from './shotCodeStore.js';
import { findSceneIndex, markCodeClip, replaceScene, selectSceneTake } from './takes.js';

const refusal = (message, code, status = 409) => new ServerError(message, { status, code });
const announce = (projectId) => musicVideoEvents.emit('shot-code', { projectId });

function versionOf(scene, id) {
  const version = shotCodeVersions(scene.code).find((entry) => entry.id === id);
  if (!version) throw refusal('This shot has no such version of its code', 'NOT_FOUND', 404);
  return version;
}

const withScene = (project, idx, scene) => {
  const saved = replaceScene(project, idx, scene);
  return { project: saved, scene: saved.scenes[idx] };
};

/** Fork the version in use, or `from`: a new version with its own copies of that version's files, put in use. Answers with the shot as `scene`, and `edit`. */
export async function forkShotCodeVersion(projectId, sceneId, { from = null } = {}) {
  const project = await requireProject(projectId);
  const scene = project.scenes[findSceneIndex(project, sceneId)];
  const versions = shotCodeVersions(scene.code);
  if (!versions.length) throw refusal('This shot has no code to fork yet', 'MUSIC_VIDEO_CODE_MISSING');
  if (versions.length >= SHOT_CODE_LIMITS.versions) throw refusal(`A shot can keep ${SHOT_CODE_LIMITS.versions} versions of its code. Delete one first.`, 'MUSIC_VIDEO_CODE_LIMIT');
  const source = versionOf(scene, from || versions.find((entry) => entry.inUse).id);
  const paths = (await requireShotCodeFiles(projectId, source)).map((file) => file.path);
  const id = await createShotCodeVersion(projectId, { name: scene.label, number: Math.max(...versions.map(({ number }) => number)) + 1, paths });
  const folder = shotCodeVersionFolder(id);
  try {
    return await editShot(projectId, sceneId, (current) => {
      const idx = findSceneIndex(current, sceneId), now = markCodeClip(current.scenes[idx]);
      versionOf(now, source.id);
      return withScene(current, idx, { ...now, code: forkShotCode(now.code, { id, from: source.id, files: paths.length ? [folder] : [] }) });
    });
  } catch (error) {
    if (paths.length) await deleteShotCode(projectId, folder).catch((failure) => console.error(`❌ Music Video code: could not remove the files of a fork that was not saved: ${failure.message}`));
    throw error;
  } finally {
    announce(projectId);
  }
}

/** Put a version in use, with the clip it drew. A version that has drawn none leaves the shot's clip as it is. Answers like a fork. */
export const switchShotCodeVersion = (projectId, sceneId, id) => editShot(projectId, sceneId, (current) => {
  const idx = findSceneIndex(current, sceneId), scene = markCodeClip(current.scenes[idx]);
  versionOf(scene, id);
  const clip = shotCodeClip(scene, id);
  const switched = withScene(current, idx, { ...scene, code: selectShotCodeVersion(scene.code, id) });
  return clip ? selectSceneTake(switched.project, sceneId, clip.takeId) : switched;
});

/**
 * Give a version its own copies of a file or folder of the project (`ref`), so that it can be changed for this shot
 * alone. It names the copies instead of `ref` then. Answers like a fork, with the paths of the copies that are new as `copied`.
 */
export async function copyIntoShotCodeVersion(projectId, sceneId, id, ref) {
  const project = await requireProject(projectId);
  versionOf(project.scenes[findSceneIndex(project, sceneId)], id);
  if (id === FIRST_SHOT_CODE_VERSION) throw refusal('Version 1 is the project\'s own files. Fork it to change a file for this shot alone.', 'MUSIC_VIDEO_CODE_VERSION');
  const paths = (await requireShotCodeFiles(projectId, { files: [ref] })).map((file) => file.path);
  const copied = await extendShotCodeVersion(projectId, id, paths);
  const folder = shotCodeVersionFolder(id);
  try {
    const changed = await editShot(projectId, sceneId, (current) => {
      const idx = findSceneIndex(current, sceneId), scene = current.scenes[idx];
      versionOf(scene, id);
      const named = (entry) => (entry.version?.id === id ? { ...entry, files: [...(entry.files || []).filter((file) => file !== ref), folder] } : entry);
      return withScene(current, idx, { ...scene, code: normalizeShotCode({ ...named(scene.code), versions: (scene.code.versions || []).map(named) }) });
    });
    return { ...changed, copied };
  } finally {
    announce(projectId);
  }
}

/** Delete a version that is not in use, with its files and its clip. A clip that something else uses stays in the library. Answers like a fork. */
export async function deleteShotCodeVersion(projectId, sceneId, id) {
  const project = await requireProject(projectId);
  const scene = project.scenes[findSceneIndex(project, sceneId)];
  const assertUnused = (version) => {
    if (version.id === FIRST_SHOT_CODE_VERSION) throw refusal('Version 1 is the project\'s own files, so it stays', 'MUSIC_VIDEO_CODE_VERSION');
    if (version.inUse) throw refusal('This version is in use. Use another one before you delete it.', 'MUSIC_VIDEO_CODE_VERSION');
  };
  assertUnused(versionOf(scene, id));
  cancelShotCodeRenders(projectId, { sceneId, version: id });
  await dropShotCodeClips(projectId, scene, id);
  const changed = await editShot(projectId, sceneId, (current) => {
    const idx = findSceneIndex(current, sceneId), now = current.scenes[idx];
    assertUnused(versionOf(now, id));
    return withScene(current, idx, { ...now, code: dropShotCodeVersion(now.code, id) });
  });
  const folder = shotCodeVersionFolder(id);
  const { files } = await listShotCode(projectId);
  const inside = files.filter(({ path }) => path.startsWith(folder));
  // The other half of a shot that was cut in two may still be drawn by them.
  if (inside.length && !shotCodeUses(changed.project.scenes, inside).size) await deleteShotCode(projectId, folder);
  announce(projectId);
  return changed;
}
