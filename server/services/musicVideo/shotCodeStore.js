/**
 * The code files kept with a Music Video, under `data/music-video/<projectId>/code/`.
 *
 * Every path a request names passes the shared rules (lib/musicVideo/musicVideoShotCode.js), and nothing
 * from the code folder down may be a symbolic link, so neither a request nor a link left in the folder can
 * aim a read, write or delete outside it. A program on this machine may also put files there itself: the
 * listing reads the folder. Links, hidden names and caches are not listed, and what is not listed is never
 * deleted. Nothing here runs the code (shotCodeRender.js does, in a copy).
 *
 * Storage: `asset-file-db-indexed` — machine-local files, covered by the rsync snapshot backup and
 * carried by a project bundle, never federated. The shots name them by relative path (`scene.code`),
 * which syncs with the project, so another machine can say which files it lacks. A clone copies the folder.
 */
import { randomUUID } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { constants } from 'node:fs';
import { chmod, lstat, readFile, readdir, rmdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { atomicWrite, copyFileGuarded, ensureDir, renameGuarded, rmGuarded, syncDirectory, unlinkGuarded } from '../../lib/fileCore.js';
import { createRecordWriteQueue } from '../../lib/fileWriteQueue.js';
import { SHOT_CODE_LIMITS, indexShotCodeFiles, isShotCodeName, isShotCodePath, isShotCodeRef, resolveShotCode, shotCodeFiles, shotCodeOriginalPath,
  shotCodeVersionFolder } from '../../lib/musicVideo/musicVideoShotCode.js';
import { PATHS } from '../../lib/paths.js';
import { kebabCase } from '../../lib/textUtils.js';

const PROJECT_ID = /^[A-Za-z0-9_-]{1,120}$/;
// One project's writes run in turn, so a revision checked before a write still holds when it lands.
const queueWrite = createRecordWriteQueue();
/** Do `work` while no file of the project's code changes through PortOS. */
export const holdShotCode = queueWrite;

const refusal = (message, code, status = 400, context = null) => new ServerError(message, { status, code, ...(context ? { context } : {}) });
const missing = () => refusal('That code file is not on this machine', 'NOT_FOUND', 404);
const statOrNull = (path) => lstat(path).catch((error) => {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
  throw error;
});

/** The code folder of a project. */
export function shotCodeDir(projectId) {
  if (typeof projectId !== 'string' || !PROJECT_ID.test(projectId)) throw refusal('Invalid project id', 'VALIDATION_ERROR');
  return join(PATHS.data, 'music-video', projectId, 'code');
}

/** The absolute path of one validated reference, refused when a link sits on the way. */
async function resolveInside(projectId, ref) {
  if (!isShotCodeRef(ref)) throw refusal('That is not a path the code folder can hold', 'MUSIC_VIDEO_CODE_PATH');
  const names = ref.split('/').filter(Boolean);
  let current = shotCodeDir(projectId);
  for (const name of [null, ...names]) {
    if (name) current = join(current, name);
    if ((await statOrNull(current))?.isSymbolicLink()) throw refusal('Symbolic links are not followed in the code folder', 'MUSIC_VIDEO_CODE_PATH');
  }
  return current;
}

const present = (path, info) => ({ path, bytes: info.size, mtime: new Date(info.mtimeMs).toISOString(), revision: `${info.mtimeMs}-${info.size}` });

/** One regular file: `{ absolute, info }`, or 404. */
async function locate(projectId, path) {
  const absolute = await resolveInside(projectId, path);
  const info = await statOrNull(absolute);
  if (!info?.isFile()) throw missing();
  return { absolute, info };
}

/** The files a listing shows in and under `directory`: `{ path, absolute }`. Links, hidden names and caches are passed over. */
async function* filesIn(directory, prefix = '') {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const path = `${prefix}${entry.name}`, absolute = join(directory, entry.name);
    if (!isShotCodeName(entry.name) || !isShotCodePath(path)) continue;
    if (entry.isDirectory()) yield* filesIn(absolute, `${path}/`);
    else if (entry.isFile()) yield { path, absolute };
  }
}

/** The files of a project, sorted by path. A program may have put more there than the limit: `truncated` then, with the first of them. */
async function collect(projectId) {
  const root = shotCodeDir(projectId), files = [];
  let truncated = false;
  if (!(await statOrNull(root))?.isDirectory()) return { files, truncated };
  for await (const { path, absolute } of filesIn(root)) {
    if (files.length === SHOT_CODE_LIMITS.files) { truncated = true; break; }
    const info = await statOrNull(absolute);
    if (info?.isFile()) files.push({ ...present(path, info), absolute, executable: (info.mode & 0o111) !== 0 });
  }
  return { files: files.sort((a, b) => (a.path < b.path ? -1 : 1)), truncated };
}

/** Every file of a project, for a copy that has to be complete: `[{ path, absolute, executable, bytes, mtime, revision }]`. */
export async function walkShotCode(projectId) {
  const { files, truncated } = await collect(projectId);
  if (truncated) throw refusal(`The code folder has more than ${SHOT_CODE_LIMITS.files} files. Delete what the shots do not need, such as rendered pictures.`, 'MUSIC_VIDEO_CODE_LIMIT', 413);
  return files;
}

/** The files that `code` names, as walkShotCode gives them. Refused while some are not on this machine. */
export async function requireShotCodeFiles(projectId, code) {
  const files = await walkShotCode(projectId);
  const index = indexShotCodeFiles(files);
  const lacking = resolveShotCode(code, index).filter((entry) => !entry.files.length).map(({ ref }) => ref);
  if (lacking.length) throw refusal(`Not on this machine: ${lacking.join(', ')}. Add ${lacking.length === 1 ? 'it' : 'them'} to the project's code first.`, 'MUSIC_VIDEO_CODE_MISSING', 409);
  return shotCodeFiles(code, index);
}

const toListedFile = ({ absolute: _absolute, executable: _executable, ...file }) => file;

/** Every file of a project with internal paths and flags alongside `truncated`, for callers that both list and hash. */
export async function collectShotCode(projectId) {
  return collect(projectId);
}

/** The listing a client sees: `{ files: [{ path, bytes, mtime, revision }], truncated }`. */
export async function listShotCode(projectId) {
  const { files, truncated } = await collect(projectId);
  return { files: files.map(toListedFile), truncated };
}

/**
 * One file with its text. `content` is null when it cannot be shown as text, and `unreadable`
 * says why: `binary` or `large`.
 */
export async function readShotCodeFile(projectId, path) {
  const { absolute, info } = await locate(projectId, path);
  const file = present(path, info);
  if (info.size > SHOT_CODE_LIMITS.textBytes) return { ...file, content: null, unreadable: 'large' };
  const bytes = await readFile(absolute);
  if (!isUtf8(bytes) || bytes.includes(0)) return { ...file, content: null, unreadable: 'binary' };
  return { ...file, content: bytes.toString('utf8'), unreadable: null };
}

/** Where the bytes of one file are, for a download. */
export const locateShotCodeFile = async (projectId, path) => (await locate(projectId, path)).absolute;

/**
 * Where a write goes. It may be the only copy of the code, so replacing a file takes the revision its caller
 * saw (`baseRevision`), and without one the file must be new. A new file also needs room below the limit.
 */
async function writableTarget(projectId, path, baseRevision = null) {
  const absolute = await resolveInside(projectId, path);
  const info = await statOrNull(absolute);
  if (info && !info.isFile()) throw refusal('A folder already has that name', 'MUSIC_VIDEO_CODE_PATH');
  const revision = info ? present(path, info).revision : null;
  if (baseRevision !== revision) {
    throw refusal(baseRevision === null ? 'That file already exists' : info ? 'This file changed after you opened it' : 'This file was deleted after you opened it',
      'MUSIC_VIDEO_CODE_CHANGED', 409, { revision });
  }
  const root = shotCodeDir(projectId);
  if (!info && await statOrNull(root)) {
    let count = 0;
    for await (const _file of filesIn(root)) {
      count += 1;
      if (count === SHOT_CODE_LIMITS.files) throw refusal(`A project can keep ${SHOT_CODE_LIMITS.files} code files. Delete what the shots do not need first.`, 'MUSIC_VIDEO_CODE_LIMIT', 413);
    }
  }
  return { absolute, info };
}

/** Create or replace one text file. */
export const writeShotCodeText = (projectId, path, content, { baseRevision } = {}) => queueWrite(projectId, async () => {
  if (Buffer.byteLength(content, 'utf8') > SHOT_CODE_LIMITS.textBytes) throw refusal('A text file can hold at most 2 MiB', 'MUSIC_VIDEO_CODE_TOO_LARGE', 413);
  const { absolute } = await writableTarget(projectId, path, baseRevision);
  await atomicWrite(absolute, content);
  return present(path, await lstat(absolute));
});

/** Create or replace one file of any type with an uploaded one. The caller removes `tempPath`. */
export const placeShotCodeFile = (projectId, path, tempPath, { baseRevision } = {}) => queueWrite(projectId, async () => {
  const { absolute, info } = await writableTarget(projectId, path, baseRevision);
  const folder = dirname(absolute);
  await ensureDir(folder);
  // A hidden name, so a listing never shows a half-copied file.
  const staged = join(folder, `.upload-${randomUUID()}`);
  try {
    await copyFileGuarded(tempPath, staged, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    // A new version of a script can still be started like the one it replaces.
    if (info) await chmod(staged, info.mode & 0o777);
    await renameGuarded(staged, absolute);
  } catch (error) {
    await unlinkGuarded(staged).catch(() => {});
    throw error;
  }
  await syncDirectory(folder);
  return present(path, await lstat(absolute));
});

const removeIfEmpty = (directory) => rmdir(directory).then(() => true, () => false);

/** Remove a folder and the folders in it as far as they are empty. Answers whether it is gone. */
async function removeEmptyFolders(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && isShotCodeName(entry.name)) await removeEmptyFolders(join(directory, entry.name));
  }
  return removeIfEmpty(directory);
}

/**
 * Delete one file, or the files a listing shows in a folder named with a trailing `/`. Folders left empty go too.
 * `keptUnlisted` says that the folder stays, because something a listing passes over is in it, such as a hidden file.
 */
export const deleteShotCode = (projectId, ref) => queueWrite(projectId, async () => {
  const absolute = await resolveInside(projectId, ref);
  const info = await statOrNull(absolute);
  const isFolder = ref.endsWith('/');
  if (!(isFolder ? info?.isDirectory() : info?.isFile())) throw missing();
  if (isFolder) {
    for await (const file of filesIn(absolute, ref)) await unlinkGuarded(file.absolute);
  } else {
    await unlinkGuarded(absolute);
  }
  const keptUnlisted = isFolder && !await removeEmptyFolders(absolute);
  const root = shotCodeDir(projectId);
  let above = dirname(absolute);
  while (above !== root && await removeIfEmpty(above)) above = dirname(above);
  return { keptUnlisted };
});

/**
 * Copy `paths` into the folder of a version, each under the path of the project file it stands in for. What the
 * folder has already stays as it is. All of them, or nothing.
 */
async function copyIntoVersion(projectId, id, paths) {
  const folder = shotCodeVersionFolder(id), root = shotCodeDir(projectId);
  // Of a project file and the fork's file that stands in for it, a shot is drawn with the fork's.
  const sources = new Map([...paths].sort((a, b) => Boolean(shotCodeOriginalPath(a)) - Boolean(shotCodeOriginalPath(b)))
    .map((path) => [`${folder}${shotCodeOriginalPath(path) || path}`, path]));
  const { files, truncated } = await collect(projectId);
  const known = new Map(files.map((file) => [file.path, file]));
  const added = [...sources].filter(([target]) => !known.has(target));
  const tooLong = added.find(([target]) => !isShotCodePath(target));
  if (tooLong) throw refusal(`A version cannot keep a copy of ${tooLong[1]}: it lies too deep in the code folder, or its path is too long.`, 'MUSIC_VIDEO_CODE_PATH');
  if (truncated || files.length + added.length > SHOT_CODE_LIMITS.files) {
    throw refusal(`A project can keep ${SHOT_CODE_LIMITS.files} code files, and this needs ${added.length} more. Delete what the shots do not need first.`, 'MUSIC_VIDEO_CODE_LIMIT', 413);
  }
  const copied = [];
  try {
    for (const [target, source] of added) {
      const { absolute } = await locate(projectId, source);
      const copy = await resolveInside(projectId, target);
      await ensureDir(dirname(copy));
      copied.push(copy);
      await copyFileGuarded(absolute, copy, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    }
  } catch (error) {
    for (const copy of copied) await unlinkGuarded(copy).catch(() => {});
    await removeEmptyFolders(join(root, ...folder.split('/').filter(Boolean))).catch(() => {});
    throw error;
  }
  return added.map(([target]) => target);
}

/** Give a new version a folder of its own with copies of `paths`. Answers its id, called after `name` and `number`. */
export const createShotCodeVersion = (projectId, { name, number, paths }) => queueWrite(projectId, async () => {
  const called = `${kebabCase(name).slice(0, 40).replace(/-$/, '') || 'shot'}-v${number}`;
  let id;
  do id = `${called}-${randomUUID().slice(0, 4)}`; while (await statOrNull(await resolveInside(projectId, shotCodeVersionFolder(id))));
  await copyIntoVersion(projectId, id, paths);
  return id;
});

/** Give a version its own copies of `paths` too. Answers the paths of the copies that are new. */
export const extendShotCodeVersion = (projectId, id, paths) => queueWrite(projectId, () => copyIntoVersion(projectId, id, paths));

/** Copy a project's code to a new project that has none yet. All of it, or nothing. */
export async function copyShotCode(sourceId, targetId) {
  const files = await walkShotCode(sourceId);
  try {
    for (const file of files) {
      const target = join(shotCodeDir(targetId), ...file.path.split('/'));
      await ensureDir(dirname(target));
      await copyFileGuarded(file.absolute, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    }
  } catch (error) {
    await discardShotCode(targetId);
    throw error;
  }
}

/** Remove the code folder of a project that was never created. */
export const discardShotCode = (projectId) => rmGuarded(shotCodeDir(projectId), { recursive: true, force: true });
