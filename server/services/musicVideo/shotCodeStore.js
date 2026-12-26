/**
 * The code files kept with a Music Video, under `data/music-video/<projectId>/code/`.
 *
 * Every path a request names passes the shared rules (lib/musicVideo/musicVideoShotCode.js), and nothing
 * from the code folder down may be a symbolic link, so neither a request nor a link left in the folder can
 * aim a read, write or delete outside it. A program on this machine may also put files there itself: the
 * listing reads the folder. Links, hidden names and caches are not listed. Nothing here runs the code.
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
import { SHOT_CODE_LIMITS, isShotCodeName, isShotCodePath, isShotCodeRef } from '../../lib/musicVideo/musicVideoShotCode.js';
import { PATHS } from '../../lib/paths.js';

const PROJECT_ID = /^[A-Za-z0-9_-]{1,120}$/;
// One project's writes run in turn, so a revision checked before a write still holds when it lands.
const queueWrite = createRecordWriteQueue();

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

/** Every file in a project's code folder, sorted by path: `[{ path, absolute, executable, bytes, mtime, revision }]`. */
export async function walkShotCode(projectId) {
  const root = shotCodeDir(projectId);
  const top = await statOrNull(root);
  if (!top?.isDirectory()) return [];
  const found = [];
  async function visit(directory, prefix) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = `${prefix}${entry.name}`;
      if (!isShotCodeName(entry.name) || !isShotCodePath(path)) continue;
      const absolute = join(directory, entry.name);
      if (entry.isDirectory()) { await visit(absolute, `${path}/`); continue; }
      const info = entry.isFile() ? await statOrNull(absolute) : null;
      if (!info?.isFile()) continue;
      if (found.length >= SHOT_CODE_LIMITS.files) {
        throw refusal(`The code folder has more than ${SHOT_CODE_LIMITS.files} files. Remove what the shots do not need, such as rendered pictures.`, 'MUSIC_VIDEO_CODE_LIMIT', 413);
      }
      found.push({ ...present(path, info), absolute, executable: (info.mode & 0o111) !== 0 });
    }
  }
  await visit(root, '');
  return found.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** The listing a client sees: `[{ path, bytes, mtime, revision }]`. */
export const listShotCode = async (projectId) => (await walkShotCode(projectId)).map(({ absolute: _absolute, executable: _executable, ...file }) => file);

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

async function writableTarget(projectId, path) {
  const absolute = await resolveInside(projectId, path);
  const info = await statOrNull(absolute);
  if (info && !info.isFile()) throw refusal('A folder already has that name', 'MUSIC_VIDEO_CODE_PATH');
  return { absolute, info };
}

/** Create or replace one text file. A `baseRevision` that is no longer current refuses the write (null: the file must be new). */
export const writeShotCodeText = (projectId, path, content, { baseRevision } = {}) => queueWrite(projectId, async () => {
  if (Buffer.byteLength(content, 'utf8') > SHOT_CODE_LIMITS.textBytes) throw refusal('A text file can hold at most 2 MiB', 'MUSIC_VIDEO_CODE_TOO_LARGE', 413);
  const { absolute, info } = await writableTarget(projectId, path);
  const revision = info ? present(path, info).revision : null;
  if (baseRevision !== undefined && baseRevision !== revision) {
    throw refusal(baseRevision === null ? 'That file already exists' : info ? 'This file changed after you opened it' : 'This file was deleted after you opened it',
      'MUSIC_VIDEO_CODE_CHANGED', 409, { revision });
  }
  await atomicWrite(absolute, content);
  return present(path, await lstat(absolute));
});

/** Place an uploaded file of any type, replacing the one at `path`. The caller removes `tempPath`. */
export const placeShotCodeFile = (projectId, path, tempPath) => queueWrite(projectId, async () => {
  const { absolute, info } = await writableTarget(projectId, path);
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

/** Delete one file, or a folder named with a trailing `/`. Folders left empty go too. */
export const deleteShotCode = (projectId, ref) => queueWrite(projectId, async () => {
  const absolute = await resolveInside(projectId, ref);
  const info = await statOrNull(absolute);
  if (!(ref.endsWith('/') ? info?.isDirectory() : info?.isFile())) throw missing();
  await rmGuarded(absolute, { recursive: ref.endsWith('/') });
  const root = shotCodeDir(projectId);
  for (let folder = dirname(absolute); folder !== root; folder = dirname(folder)) {
    if (!await rmdir(folder).then(() => true, () => false)) break;
  }
});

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
