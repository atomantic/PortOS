/**
 * A throwaway copy of a Music Video's code folder, in which one version of a shot is drawn.
 *
 * The files the version keeps of its own lie in it where the project files they stand in for would be, so the code
 * finds them without knowing about versions. Whatever a command writes or changes there never reaches the project.
 * The folders a listing passes over, such as `.venv` and `node_modules`, are linked instead of copied.
 *
 * A copy has the time of its file. Compilers that keep their work from one run to the next go by that, and by the path.
 */
import { constants } from 'node:fs';
import { readdir, stat, symlink, utimes } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { copyFileGuarded, ensureDir } from '../../lib/fileCore.js';
import { SHOT_CODE_VERSIONS_FOLDER, isShotCodeCache, isShotCodeName, shotCodeFiles, shotCodeOriginalPath } from '../../lib/musicVideo/musicVideoShotCode.js';
import { shotCodeDir, walkShotCode } from './shotCodeStore.js';

const VERSIONS = SHOT_CODE_VERSIONS_FOLDER.slice(0, -1);

async function copyNew(source, target, { atime, mtime }) {
  try {
    await copyFileGuarded(source, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    await utimes(target, atime, mtime);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}

/** Copy the folder `source` to `target`, under what is there already. */
async function copyBeneath(source, target, isTop = false) {
  await ensureDir(target);
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if ((isTop && entry.name === VERSIONS) || isShotCodeCache(entry.name)) continue;
    const from = join(source, entry.name), to = join(target, entry.name);
    // Follows a link that somebody put into the folder. One that leads nowhere is passed over.
    const info = await stat(from).catch(() => null);
    if (info?.isFile()) await copyNew(from, to, info);
    else if (!info?.isDirectory()) continue;
    // A link stays one, except where files of the version lie in it: a write must not go through it into the original.
    else if ((entry.isDirectory() && isShotCodeName(entry.name)) || await stat(to).catch(() => null)) await copyBeneath(from, to);
    else await symlink(from, to, 'junction');
  }
}

/** Fill `directory` with the project's code as the version in `code` sees it. */
export async function stageShotCode(projectId, code, directory) {
  for (const { path, absolute } of shotCodeFiles(code, await walkShotCode(projectId))) {
    const original = shotCodeOriginalPath(path);
    if (!original) continue;
    const target = join(directory, ...original.split('/'));
    await ensureDir(dirname(target));
    await copyNew(absolute, target, await stat(absolute));
  }
  await copyBeneath(shotCodeDir(projectId), directory, true);
}
