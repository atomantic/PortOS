/** Remove only artifacts owned by one deleted, unreferenced local Splash GGUF. */
import { lstat, readdir, readFile, readlink, realpath, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { isLocalSplashModelId } from '../lib/splashRuntime.js';

const HASH = /^[a-f0-9]{64}$/;
const stat = path => lstat(path).catch(error => {
  if (error.code === 'ENOENT') return null;
  throw error;
});

async function verifiedDirectory(path) {
  const info = await stat(path);
  if (!info) return false;
  if (!info.isDirectory() || await realpath(path) !== path) throw new Error('Unexpected Splash cache directory');
  return true;
}

async function entries(path) {
  return await verifiedDirectory(path) ? readdir(path, { withFileTypes: true }) : [];
}

async function linkedTarget(path) {
  if (!(await stat(path))?.isSymbolicLink()) return null;
  const target = await readlink(path);
  return isAbsolute(target) ? target : resolve(dirname(path), target);
}

async function referencesMetadata(directory, target) {
  for (const entry of await entries(directory)) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      const linked = await linkedTarget(path);
      if (linked === target || linked?.startsWith(target + sep)) return true;
    } else if (entry.isDirectory() && await referencesMetadata(path, target)) return true;
  }
  return false;
}

/** Caller holds the Splash lifecycle lock and has verified the last Ollama alias is gone. */
export async function pruneSplashLocalArtifacts(root, id) {
  if (!isLocalSplashModelId(id)) throw new Error('Invalid local Splash model identity');
  if (!(await stat(root))) return;
  root = await realpath(root);
  const localRoot = join(root, 'local-gguf');
  const staged = join(localRoot, id);
  const source = join(staged, 'model.gguf');
  const models = join(root, 'home', 'Library', 'Application Support', 'Splash', 'models');
  const resolved = join(models, '.resolved');
  const selections = join(models, '.selections');
  const metadata = join(models, '.metadata');
  const obsolete = [];
  const metadataCandidates = new Set();
  for (const entry of await entries(resolved)) {
    if (!entry.isDirectory() || !HASH.test(entry.name)) continue;
    const path = join(resolved, entry.name);
    if (!await verifiedDirectory(path)) continue;
    const marker = join(path, 'model.json');
    const info = await stat(marker);
    if (!info?.isFile() || info.size > 1024 * 1024) continue;
    const model = JSON.parse(await readFile(marker, 'utf8'));
    if (model.model !== source) continue;
    // The vendor assembly must also link to this exact PortOS staging path.
    if (await linkedTarget(join(path, 'target', 'model.gguf')) !== source) continue;
    obsolete.push(path);
    const config = await linkedTarget(join(path, 'config.json'));
    const target = config && dirname(config);
    if (target && dirname(target) === metadata && HASH.test(target.split(sep).at(-1))) metadataCandidates.add(target);
  }
  for (const entry of await entries(selections)) {
    if (!entry.isSymbolicLink() || !HASH.test(entry.name)) continue;
    const path = join(selections, entry.name);
    if (obsolete.includes(await linkedTarget(path))) await rm(path);
  }
  for (const path of obsolete) await rm(path, { recursive: true });
  for (const path of metadataCandidates) {
    // Never remove a tokenizer/config directory shared by a surviving assembly.
    if (await verifiedDirectory(path) && !await referencesMetadata(resolved, path)) {
      await rm(path, { recursive: true });
    }
  }
  const cacheRoot = join(root, 'slot-cache');
  for (const entry of await entries(cacheRoot)) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    const path = join(cacheRoot, entry.name, id);
    if (await verifiedDirectory(path)) await rm(path, { recursive: true });
  }
  if (await verifiedDirectory(staged)) await rm(staged, { recursive: true });
}
