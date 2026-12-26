import { mkdtemp, mkdir, writeFile, rm, symlink, readlink } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { sha256Text } from '../lib/fileCore.js';
import { OLLAMA_MODEL_MEDIATYPE, OLLAMA_PROJECTOR_MEDIATYPE } from '../lib/localLlmDisk.js';
import { manifestPathFor } from './ollama/ollamaHuggingFaceImport.js';
import { parseOllamaModelRef } from '../lib/localLlmDisk.js';
import { listSplashLocalModels, requireSplashLocalModel, stageSplashLocalModel, isPreparedSplashLocalModel, recordSplashLocalPrepared } from './splashLocalModels.js';

const name = 'hf.co/example/model:BF16';
const records = [{ id: name }];
vi.mock('./ollamaDiskImport.js', () => ({ listStoredModels: async () => records }));
let root;
let store;
let manifest;
let weights;
const list = () => listSplashLocalModels();
async function blob(data, mediaType) {
  const digest = sha256Text(data);
  const path = join(store, 'blobs', `sha256-${digest}`);
  await writeFile(path, data);
  return { digest: `sha256:${digest}`, size: data.length, mediaType, path };
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'splash-local-'));
  store = join(root, 'ollama');
  vi.stubEnv('OLLAMA_MODELS', store);
  manifest = manifestPathFor(store, parseOllamaModelRef(name));
  await mkdir(dirname(manifest), { recursive: true });
  await mkdir(join(store, 'blobs'));
  weights = await blob('GGUFweights', OLLAMA_MODEL_MEDIATYPE);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});
const writeManifest = layers => writeFile(manifest, JSON.stringify({ layers }));
it('keeps the entire target/projector identity, links existing files, and requires preparation for each release', async () => {
  const projector = await blob('GGUFprojector', OLLAMA_PROJECTOR_MEDIATYPE);
  await writeManifest([weights, projector]);
  const [candidate] = await list();
  expect(candidate).toMatchObject({ label: name, size: weights.size + projector.size, vision: true });
  expect(await requireSplashLocalModel(candidate.id)).toEqual(candidate);
  const args = await stageSplashLocalModel(root, '1.9.0', candidate);
  expect(args).toEqual(['--model-dir', expect.stringMatching(/model\.gguf$/), '--mmproj', expect.stringMatching(/mmproj\.gguf$/)]);
  expect(await readlink(args[1])).toBe(candidate.weights.path);
  expect(await readlink(args[3])).toBe(candidate.projector.path);
  expect(await isPreparedSplashLocalModel(root, '1.9.0', candidate)).toBe(false);
  await recordSplashLocalPrepared(root, '1.9.0', candidate);
  expect(await isPreparedSplashLocalModel(root, '1.9.0', candidate)).toBe(true);
  expect(await isPreparedSplashLocalModel(root, '2.0.0', candidate)).toBe(false);
  await writeManifest([weights]);
  await expect(requireSplashLocalModel(candidate.id)).rejects.toThrow('no longer installed');
});
it('refuses missing projectors, malformed digests, non-GGUF files, adapters and multiple weight layers', async () => {
  for (const layers of [
    [weights, { digest: `sha256:${'a'.repeat(64)}`, size: 25, mediaType: OLLAMA_PROJECTOR_MEDIATYPE }],
    [{ ...weights, digest: 'sha256:../../other' }],
    [await blob('not a GGUF', OLLAMA_MODEL_MEDIATYPE)],
    [weights, { mediaType: 'application/vnd.ollama.image.adapter' }],
    [weights, weights],
  ]) {
    await writeManifest(layers);
    expect(await list()).toEqual([]);
  }
});
it('rejects replaced but correctly sized blobs and symlinked blob paths', async () => {
  await writeManifest([weights]);
  const [candidate] = await list();
  await writeFile(weights.path, 'GGUFchanged');
  await expect(stageSplashLocalModel(root, '1.9.0', candidate)).rejects.toThrow('digest does not match');
  await rm(weights.path);
  const other = join(root, 'other.gguf');
  await writeFile(other, 'GGUFweights');
  await symlink(other, weights.path);
  expect(await list()).toEqual([]);
});
