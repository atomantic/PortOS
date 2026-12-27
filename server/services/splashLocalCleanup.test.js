import { mkdtemp, mkdir, writeFile, rm, symlink, lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { pruneSplashLocalArtifacts } from './splashLocalCleanup.js';

let root;
let models;
const id = 'local-gguf-' + 'a'.repeat(64);
const other = 'local-gguf-' + 'b'.repeat(64);
const resolved = hash => join(models, '.resolved', hash.repeat(64));
const metadata = hash => join(models, '.metadata', hash.repeat(64));
const selection = hash => join(models, '.selections', hash.repeat(64));
const staged = model => join(root, 'local-gguf', model);
const exists = async path => lstat(path).then(() => true, () => false);
async function createAssembly(model, key, metaKey) {
  const directory = resolved(key);
  await mkdir(join(directory, 'target'), { recursive: true });
  await mkdir(metadata(metaKey), { recursive: true });
  await writeFile(join(metadata(metaKey), 'config.json'), '{}');
  await mkdir(staged(model), { recursive: true });
  await symlink(join(root, 'shared-weight.gguf'), join(staged(model), 'model.gguf'));
  const source = join(staged(model), 'model.gguf');
  await writeFile(join(directory, 'model.json'), JSON.stringify({ model: source }));
  await symlink(source, join(directory, 'target', 'model.gguf'));
  await symlink(join(metadata(metaKey), 'config.json'), join(directory, 'config.json'));
  await symlink(directory, selection(key));
  await mkdir(join(root, 'slot-cache', '8010', model), { recursive: true });
  await writeFile(join(root, 'slot-cache', '8010', model, 'kv.bin'), 'cache');
}
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'splash-cleanup-')));
  models = join(root, 'home', 'Library', 'Application Support', 'Splash', 'models');
  await mkdir(join(models, '.selections'), { recursive: true });
  await writeFile(join(root, 'shared-weight.gguf'), 'GGUF');
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
it('removes only the deleted identity, its private metadata, and per-slot cache', async () => {
  await createAssembly(id, 'c', 'd');
  await createAssembly(other, 'e', 'f');
  await pruneSplashLocalArtifacts(root, id);
  for (const path of [staged(id), resolved('c'), selection('c'), metadata('d'), join(root, 'slot-cache', '8010', id)]) expect(await exists(path)).toBe(false);
  for (const path of [staged(other), resolved('e'), selection('e'), metadata('f'), join(root, 'slot-cache', '8010', other), join(root, 'shared-weight.gguf')]) expect(await exists(path)).toBe(true);
});
it('preserves metadata shared by another assembly and refuses redirected cache directories', async () => {
  await createAssembly(id, 'c', 'd');
  await createAssembly(other, 'e', 'd');
  await pruneSplashLocalArtifacts(root, id);
  expect(await exists(metadata('d'))).toBe(true);
  expect(await exists(resolved('e'))).toBe(true);
  await expect(pruneSplashLocalArtifacts(root, '../invalid')).rejects.toThrow('Invalid');
  await symlink(staged(other), staged(id));
  await expect(pruneSplashLocalArtifacts(root, id)).rejects.toThrow('Unexpected');
  expect(await exists(staged(other))).toBe(true);
});
