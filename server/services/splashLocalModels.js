/** Reuse exact, locally installed Ollama GGUF weight and projector blobs in an isolated Splash instance. */

import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, readlink, realpath, symlink, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256File, sha256Text, atomicWrite } from '../lib/fileCore.js';
import { digestToBlobFilename, OLLAMA_MODEL_MEDIATYPE, OLLAMA_PROJECTOR_MEDIATYPE, parseOllamaModelRef } from '../lib/localLlmDisk.js';
import { isLocalSplashModelId } from '../lib/splashRuntime.js';
import { ServerError } from '../lib/errorHandler.js';
import { getModelsDir, manifestPathFor } from './ollama/ollamaHuggingFaceImport.js';

const DIGEST = /^sha256:[a-f0-9]{64}$/;
const PART = /^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/;
const unavailable = () => new ServerError('The selected local GGUF or its projector is no longer installed or has changed. Choose the installed model again.', { status: 409, code: 'SPLASH_LOCAL_MODEL_MISSING' });

async function checkedBlob(root, layer) {
  if (!DIGEST.test(layer?.digest) || !Number.isSafeInteger(layer.size) || layer.size < 4) return null;
  const path = join(root, digestToBlobFilename(layer.digest));
  if (!(await lstat(path).catch(() => null))?.isFile()) return null;
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null);
  if (!handle) return null;
  try {
    const stat = await handle.stat();
    const magic = Buffer.alloc(4);
    if (!stat.isFile() || stat.size !== layer.size || (await handle.read(magic, 0, 4, 0)).bytesRead !== 4 || magic.toString() !== 'GGUF') return null;
    return { path, digest: layer.digest, size: stat.size, stamp: [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs] };
  } finally {
    await handle.close();
  }
}

async function readCandidate(name, modelsDir) {
  const ref = parseOllamaModelRef(name);
  if (!Object.values(ref).every(part => PART.test(part))) return null;
  const manifestPath = manifestPathFor(modelsDir, ref);
  const stat = await lstat(manifestPath).catch(() => null);
  if (!stat?.isFile() || stat.size > 1024 * 1024) return null;
  let manifest;
  try { manifest = JSON.parse(await readFile(manifestPath, 'utf8')); } catch { return null; }
  if (!Array.isArray(manifest?.layers)) return null;
  const targets = manifest.layers.filter(layer => layer?.mediaType === OLLAMA_MODEL_MEDIATYPE);
  const projectors = manifest.layers.filter(layer => layer?.mediaType === OLLAMA_PROJECTOR_MEDIATYPE);
  // Ollama adapters, sharded weights and unsupported formats must not silently
  // turn into a different model. Templates and parameters are never imported.
  if (targets.length !== 1 || projectors.length > 1 || manifest.layers.some(layer => /adapter/i.test(layer?.mediaType))) return null;
  const root = await realpath(join(modelsDir, 'blobs')).catch(() => null);
  if (!root) return null;
  const weights = await checkedBlob(root, targets[0]);
  const projector = projectors.length ? await checkedBlob(root, projectors[0]) : null;
  if (!weights || (projectors.length && !projector)) return null;
  const id = `local-gguf-${sha256Text(JSON.stringify([weights.digest, projector?.digest ?? null]))}`;
  return { id, label: name, size: weights.size + (projector?.size ?? 0), vision: Boolean(projector), weights, projector };
}

export const readSplashLocalCandidate = name => readCandidate(name, getModelsDir());

/** Discovery is local-only, even when the Ollama daemon is stopped. */
export async function listSplashLocalModels({ modelsDir = getModelsDir(), list } = {}) {
  const inventory = list ?? (await import('./ollamaDiskImport.js')).listStoredModels;
  const rows = await inventory();
  const candidates = new Map();
  for (const { id } of rows) {
    const candidate = await readCandidate(id, modelsDir);
    if (candidate && !candidates.has(candidate.id)) candidates.set(candidate.id, candidate);
  }
  return [...candidates.values()];
}

export const presentSplashLocalModel = ({ id, label, size, vision }) => ({ id, label, size, vision });

export async function requireSplashLocalModel(id) {
  if (!isLocalSplashModelId(id)) throw unavailable();
  const model = (await listSplashLocalModels()).find(candidate => candidate.id === id);
  if (!model) throw unavailable();
  return model;
}

const files = model => [
  [model.weights, 'model.gguf'],
  ...(model.projector ? [[model.projector, 'mmproj.gguf']] : []),
];
const localDirectory = (root, model) => join(root, 'local-gguf', model.id);
const marker = (root, version, model) => join(localDirectory(root, model), `prepared-${version}.json`);
const identity = model => files(model).map(([blob]) => ({ digest: blob.digest, stamp: blob.stamp }));

export function localSplashArgs(root, model) {
  const directory = localDirectory(root, model);
  return ['--model-dir', join(directory, 'model.gguf'), ...(model.projector ? ['--mmproj', join(directory, 'mmproj.gguf')] : [])];
}

export async function isPreparedSplashLocalModel(root, version, model) {
  if (!version || !model) return false;
  const recorded = await readFile(marker(root, version, model), 'utf8').catch(() => null);
  if (recorded !== JSON.stringify(identity(model))) return false;
  return (await Promise.all(files(model).map(async ([blob, name]) => {
    const path = join(localDirectory(root, model), name);
    return await readlink(path).catch(() => null) === blob.path;
  }))).every(Boolean);
}

export async function stageSplashLocalModel(root, version, model, { signal } = {}) {
  const directory = localDirectory(root, model);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await rm(marker(root, version, model), { force: true });
  for (const [blob, name] of files(model)) {
    signal?.throwIfAborted();
    if (await sha256File(blob.path, { signal }) !== blob.digest.slice(7)) {
      throw new ServerError('Local GGUF digest does not match the Ollama manifest. Repair the model in Ollama before preparing it.', { status: 409, code: 'SPLASH_LOCAL_MODEL_DIGEST' });
    }
    const path = join(directory, name);
    // Stable source names allow Splash to reuse its own assembly. Never copy
    // model files, replace blobs, or import remote code or Ollama templates.
    if (await readlink(path).catch(() => null) !== blob.path) {
      await rm(path, { force: true });
      await symlink(blob.path, path);
    }
  }
  return localSplashArgs(root, model);
}

export async function recordSplashLocalPrepared(root, version, model) {
  // A replaced source between hashing and the vendor's preparation is not the
  // selection the operator chose.
  const current = await requireSplashLocalModel(model.id);
  if (JSON.stringify(identity(current)) !== JSON.stringify(identity(model))) throw unavailable();
  await atomicWrite(marker(root, version, model), JSON.stringify(identity(model)));
}
