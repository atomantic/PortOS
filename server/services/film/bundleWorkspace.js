/** Validate and publish staged film workspace files without executing their source. */
import { isUtf8 } from 'node:buffer';
import { link, lstat, mkdir, mkdtemp, open, readFile, readdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { PATHS, syncDirectory } from '../../lib/fileUtils.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { assertBundleSpace } from '../../lib/projectBundles/bundleSpace.js';
import { copyCheckedFile } from '../../lib/projectBundles/verifiedStagedFile.js';
import { assertInsideWithoutSymlinks, blenderRefusal } from './workspace.js';

const PUBLISH_CONCURRENCY = 16;

// These JSON indexes are read automatically when the restored workspace opens.
// Source files under src/ are retained as inert bytes, not parsed here.
export async function validateWorkspaceIndexes(workspace, sources, { bad, fallbackFps }) {
  let total = 0, nodes = 0;
  for (const file of workspace.files) {
    if (!(file.path === 'manifest.json' || file.path === 'song.json' || (file.path.startsWith('renders/') && file.path.endsWith('.json')))) continue;
    if (file.size > 4 * 1024 * 1024 || (total += file.size) > 16 * 1024 * 1024) throw bad('Film workspace indexes exceed their limits');
    const bytes = await readFile(sources.get(file.sha256));
    let value;
    try { if (!isUtf8(bytes)) throw new Error('utf8'); value = JSON.parse(bytes.toString('utf8')); } catch { throw bad('Invalid Film workspace index'); }
    const pending = [{ value, depth: 0 }];
    while (pending.length) {
      const node = pending.pop();
      if (++nodes > 250000 || node.depth > 64) throw bad('Film workspace indexes exceed their nesting limits');
      if (!node.value || typeof node.value !== 'object') continue;
      for (const key of Object.keys(node.value)) {
        if (['__proto__', 'constructor', 'prototype'].includes(key)) throw bad('Unsafe Film workspace index key');
        pending.push({ value: node.value[key], depth: node.depth + 1 });
        if (nodes + pending.length > 250000) throw bad('Film workspace indexes exceed their nesting limits');
      }
    }
    if (file.path === 'manifest.json') {
      const { validateBlenderManifest } = await import('../film/manifest.js');
      const fps = Number.isFinite(value?.fps) && value.fps > 0 ? value.fps : fallbackFps;
      const validated = validateBlenderManifest(value, { durationSec: 3600, fps }).manifest;
      if (!validated) throw bad('Invalid synced Film shot manifest');
      const available = new Set([...workspace.directories, ...workspace.files.map(entry => entry.path)]);
      for (const shot of validated.shots) {
        for (const dependency of [...(shot.deps || []), ...(shot.entry ? [shot.entry] : []), ...(shot.layers || []).map(layer => layer.entry)]) {
          if (!available.has(`src/${dependency}`)) throw bad(`Film shot ${shot.id} has an unresolved workspace dependency: ${dependency}`);
        }
      }
    }
    if (/\/(?:stills|sheets|cuts)\.json$/.test(file.path) && !Array.isArray(value)) throw bad('Invalid Film render index');
  }
}


async function regularDirectory(path, conflict) {
  try { await mkdir(path); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw conflict('Film workspace path conflicts with an existing file');
}

/** Leaf check: the file itself must not be a symlink (ancestors are verified per parent directory). */
async function assertNotSymlink(target) {
  const info = await lstat(target).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (info?.isSymbolicLink()) throw blenderRefusal('Symbolic links are not followed inside the Blender workspace', 'MUSIC_VIDEO_BLENDER_PATH');
}

export async function publishWorkspace(root, workspace, sources, { conflict }) {
  if (!workspace.exists) return;
  const base = dirname(root);
  await assertInsideWithoutSymlinks(PATHS.data, base);
  await mkdir(base, { recursive: true });
  await assertInsideWithoutSymlinks(PATHS.data, root);
  await regularDirectory(root, conflict);
  const expected = new Set([...workspace.directories, ...workspace.files.map(file => file.path)]);
  async function checkExisting(dir, relative = '') {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (!expected.has(path) || (!entry.isDirectory() && !entry.isFile())) throw conflict('Existing Film workspace differs from the bundle');
      if (entry.isDirectory()) await checkExisting(join(dir, entry.name), path);
    }
  }
  await checkExisting(root);
  for (const path of [...workspace.directories].sort((a, b) => a.split('/').length - b.split('/').length)) {
    const target = join(root, ...path.split('/'));
    await assertInsideWithoutSymlinks(root, target);
    await regularDirectory(target, conflict);
  }
  // Directories were verified above, so one ancestor walk per distinct parent covers every
  // file inside it; each file's own leaf is still checked with lstat in the per-file step.
  const parents = [...new Set(workspace.files.map(file => dirname(join(root, ...file.path.split('/')))))].filter(parent => parent !== root);
  await mapWithConcurrency(parents, PUBLISH_CONCURRENCY, parent => assertInsideWithoutSymlinks(root, parent));
  const checked = await mapWithConcurrency(workspace.files, PUBLISH_CONCURRENCY, async file => {
    const target = join(root, ...file.path.split('/'));
    await assertNotSymlink(target);
    return await copyCheckedFile(target, file.sha256, file.size, undefined, { error: conflict }) ? null : { ...file, target };
  });
  const missing = checked.filter(Boolean);
  const needed = missing.reduce((sum, file) => sum + file.size, 0);
  await assertBundleSpace(root, needed, 'Insufficient space for Film workspace');
  const scratch = await mkdtemp(join(base, '.film-import-'));
  try {
    await mapWithConcurrency(missing, PUBLISH_CONCURRENCY, async (file, index) => {
      const staged = join(scratch, String(index)), output = await open(staged, 'wx', 0o600);
      try {
        if (!await copyCheckedFile(sources.get(file.sha256), file.sha256, file.size, output, { error: conflict })) throw conflict('Film workspace source disappeared');
        await output.sync();
      } finally { await output.close(); }
      // Full ancestor walk right before linking: a parent swapped for a symlink during staging must not redirect the write.
      await assertInsideWithoutSymlinks(root, file.target);
      try { await link(staged, file.target); }
      catch (error) { if (error.code !== 'EEXIST' || !await copyCheckedFile(file.target, file.sha256, file.size, undefined, { error: conflict })) throw error; }
    });
    for (const path of [...workspace.directories].sort((a, b) => b.split('/').length - a.split('/').length)) await syncDirectory(join(root, ...path.split('/')));
    await syncDirectory(root);
  } finally { await rm(scratch, { recursive: true, force: true }); }
}
