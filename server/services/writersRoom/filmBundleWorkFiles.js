/** Publish retryable Film draft and bible files without replacing existing files. */
import { constants } from 'node:fs';
import { link, lstat, mkdir, mkdtemp, open, readdir, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { ensureDir, syncDirectory } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { wrDraftPath, wrWorkDir } from './_shared.js';

const conflict = () => new ServerError('Existing Film import files differ; refusing to overwrite them', { status: 409, code: 'FILM_BUNDLE_CONFLICT' });

async function regularDirectory(path) {
  try { await mkdir(path); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const info = await lstat(path);
  if (!info.isDirectory()) throw conflict();
}

async function matches(path, expected) {
  const before = await lstat(path).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!before) return false;
  if (!before.isFile() || before.size !== expected.length) throw conflict();
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await file.stat();
    if (info.ino !== before.ino || info.dev !== before.dev || info.size !== expected.length) throw conflict();
    const actual = await file.readFile();
    const after = await file.stat();
    if (!actual.equals(expected) || after.size !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) throw conflict();
    return true;
  } finally { await file.close(); }
}

export async function publishFilmWorkFiles({ id, drafts, bibles, timestamp }) {
  const directory = wrWorkDir(id);
  const draftDirectory = join(directory, 'drafts');
  const files = drafts.map(draft => ({ path: wrDraftPath(id, draft.id), data: Buffer.from(draft.body) }));
  for (const [filename, key] of [['characters.json', 'characters'], ['places.json', 'places'], ['objects.json', 'objects']]) {
    if (bibles[key].length) files.push({ path: join(directory, filename), data: Buffer.from(JSON.stringify({ [key]: bibles[key], updatedAt: timestamp }, null, 2)) });
  }
  await ensureDir(dirname(directory));
  await regularDirectory(directory);
  await regularDirectory(draftDirectory);
  const expectedDrafts = new Set(files.filter(file => dirname(file.path) === draftDirectory).map(file => basename(file.path)));
  for (const name of await readdir(draftDirectory)) if (!expectedDrafts.has(name)) throw conflict();
  const expectedRoot = new Set(['drafts', ...files.filter(file => dirname(file.path) === directory).map(file => basename(file.path))]);
  for (const name of await readdir(directory)) if (!expectedRoot.has(name) && !/^\.film-stage-[A-Za-z0-9]+$/.test(name)) throw conflict();
  // Check all collisions before creating any new visible work file.
  const missing = [];
  for (const file of files) if (!await matches(file.path, file.data)) missing.push(file);
  const scratch = await mkdtemp(join(directory, '.film-stage-'));
  try {
    for (const [index, file] of missing.entries()) {
      const staged = join(scratch, String(index));
      const handle = await open(staged, 'wx', 0o600);
      try { await handle.writeFile(file.data); await handle.sync(); } finally { await handle.close(); }
      try { await link(staged, file.path); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (!await matches(file.path, file.data)) throw conflict();
      }
    }
    await syncDirectory(draftDirectory);
    await syncDirectory(directory);
  } finally { await rm(scratch, { recursive: true, force: true }); }
}
