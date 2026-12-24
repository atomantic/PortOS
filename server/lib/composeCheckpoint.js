/** Inspect local Compose projects and verify the safetensors files required to serve a checkpoint. */

import { constants } from 'node:fs';
import { access, lstat, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { isSafeHfRepoRelativePath, verifySafetensorsStructure } from './hfCache.js';

const COMPOSE_FILENAMES = ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'];
export const SINGLE_WEIGHT = 'model.safetensors';

const CHECKPOINT_METADATA = ['config.json', 'tokenizer.json', 'tokenizer_config.json'];

export const resolveUserHome = (env) =>
  String(env?.HOME || env?.USERPROFILE || '').trim() || homedir();

export const isDirectory = (path) => stat(path).then((info) => info.isDirectory(), () => false);
const isFile = (path) => stat(path).then((info) => info.isFile(), () => false);

export async function findComposeFile(dir) {
  for (const name of COMPOSE_FILENAMES) {
    if (await isFile(join(dir, name))) return name;
  }
  return null;
}

export async function ifMissing(operation, fallback) {
  try {
    return await operation();
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  }
}

export const readText = (path) => ifMissing(() => readFile(path, 'utf8'), null);

export async function resolveHubMainSnapshot(repo, { requireReadableRef = false } = {}) {
  // An older complete snapshot cannot stand in for the selected revision.
  const refPath = join(repo, 'refs', 'main');
  if (requireReadableRef && !await readableFile(refPath)) return null;
  const ref = (await readText(refPath))?.trim() ?? '';
  return /^[a-f0-9]{40}$/i.test(ref) ? join(repo, 'snapshots', ref) : null;
}

export async function readableFile(path) {
  const info = await ifMissing(() => stat(path), null);
  if (!info?.isFile() || !info.size) return null;
  await access(path, constants.R_OK);
  return info;
}

async function completeTensor(path) {
  const info = await readableFile(path);
  if (!info) return false;
  const result = await verifySafetensorsStructure(path, info.size);
  if (result.reason === 'unreadable') throw new Error('Cannot open model weights');
  return result.ok;
}

/** Return false for incomplete weights and let callers distinguish filesystem errors. */
export async function completeSafetensorsCheckpoint(dir, {
  metadata = CHECKPOINT_METADATA,
  extraMetadata = [],
  requireIndex = false,
  rejectDanglingIndex = false,
  validateWeightMap,
} = {}) {
  for (const name of [...metadata, ...extraMetadata]) {
    if (!await readableFile(join(dir, name))) return false;
  }

  const indexPath = join(dir, 'model.safetensors.index.json');
  // SGLang treats a dangling Hub index as incomplete, even if a single tensor exists.
  const indexStat = rejectDanglingIndex ? lstat : stat;
  const indexEntry = await ifMissing(() => indexStat(indexPath), null);
  if (!indexEntry) return !requireIndex && completeTensor(join(dir, SINGLE_WEIGHT));
  if (!(rejectDanglingIndex ? await readableFile(indexPath) : indexEntry.isFile())) return false;

  const contents = await readText(indexPath);
  let weightMap;
  try {
    weightMap = JSON.parse(contents)?.weight_map;
  } catch (err) {
    if (err instanceof SyntaxError) return false;
    throw err;
  }
  if (!weightMap || typeof weightMap !== 'object' || Array.isArray(weightMap)) return false;

  const shards = new Set(Object.values(weightMap));
  if (!shards.size) return false;
  for (const shard of shards) {
    if (!isSafeHfRepoRelativePath(shard) || !shard.endsWith('.safetensors')
      || !await completeTensor(join(dir, shard))) return false;
  }
  return validateWeightMap ? validateWeightMap(weightMap) : true;
}
