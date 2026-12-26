/**
 * Storage, build orchestration, and Cast-catalog linking for agent-customizable
 * humanoid avatars.
 *
 * Each avatar lives in `<dataDir>/<id>/` with:
 * - `record.json` (spec, build metadata, cast link, timestamps)
 * - `avatar.glb`  (self-contained binary glTF 2.0 with 17-bone Mixamo rig + 19 OpenXR face morphs)
 */

import { randomUUID } from 'node:crypto';
import { readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite, ensureDir, PATHS } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import {
  AVATAR_BACKENDS,
  DEFAULT_AVATAR_SPEC,
  mergeAvatarSpec,
  normalizeAvatarSpec,
  parseAvatarInstructions,
} from '../../lib/humanoidAvatars/humanoidAvatarSpec.js';
import { buildHumanoidAvatarGlb } from '../../lib/humanoidAvatars/proceduralHumanoidGlb.js';
import { uploadIngredientMediaFile } from '../catalog/catalogMedia.js';

const AVATAR_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export function defaultAvatarsDir() {
  return join(PATHS.data, 'humanoid-avatars');
}

function assertValidAvatarId(id) {
  if (typeof id !== 'string' || !AVATAR_ID_RE.test(id)) {
    throw new ServerError('Invalid avatar id', { status: 400, code: 'INVALID_AVATAR_ID' });
  }
}

function avatarPaths(id, dataDir = defaultAvatarsDir()) {
  assertValidAvatarId(id);
  const dir = join(dataDir, id);
  return {
    dir,
    recordPath: join(dir, 'record.json'),
    glbPath: join(dir, 'avatar.glb'),
  };
}

function withModelUrl(record) {
  const rev = encodeURIComponent(record.updatedAt || record.createdAt || '1');
  return {
    ...record,
    modelUrl: `/api/humanoid-avatars/${encodeURIComponent(record.id)}/model.glb?v=${rev}`,
  };
}

async function buildAndPersist(record, { dataDir = defaultAvatarsDir(), backend = 'auto' } = {}) {
  const chosenBackend = AVATAR_BACKENDS.includes(backend) ? backend : 'auto';
  const built = await buildHumanoidAvatarGlb(record.spec, { backend: chosenBackend });
  const { dir, recordPath, glbPath } = avatarPaths(record.id, dataDir);
  await ensureDir(dir);
  await atomicWrite(glbPath, Buffer.from(built.glb));
  const updated = {
    ...record,
    build: {
      backend: built.backendUsed,
      license: built.license,
      skeleton: built.skeleton,
      boneCount: built.boneCount,
      morphCount: built.morphCount,
      portraitCamera: built.portraitCamera,
      byteLength: built.byteLength,
      builtAt: new Date().toISOString(),
    },
  };
  await atomicWrite(recordPath, JSON.stringify(updated, null, 2));
  return { record: withModelUrl(updated), glb: built.glb };
}

export async function listHumanoidAvatars({ castIngredientId = null, dataDir = defaultAvatarsDir() } = {}) {
  let entries;
  try {
    entries = await readdir(dataDir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
  const records = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !AVATAR_ID_RE.test(entry.name)) continue;
    let rec = null;
    try { rec = JSON.parse(await readFile(join(dataDir, entry.name, 'record.json'), 'utf8')); } catch (err) { if (err?.code !== 'ENOENT') throw err; }
    if (!rec || !rec.id) continue;
    if (castIngredientId && rec.spec?.castIngredientId !== castIngredientId) continue;
    records.push(withModelUrl(rec));
  }
  records.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  return records;
}

export async function getHumanoidAvatar(id, { dataDir = defaultAvatarsDir() } = {}) {
  const { recordPath } = avatarPaths(id, dataDir);
  let rec;
  try {
    rec = JSON.parse(await readFile(recordPath, 'utf8'));
  } catch (err) {
    if (err?.code === 'ENOENT') throw new ServerError('Humanoid avatar not found', { status: 404, code: 'AVATAR_NOT_FOUND' });
    throw err;
  }
  return withModelUrl(rec);
}

export async function getHumanoidAvatarGlbPath(id, { dataDir = defaultAvatarsDir() } = {}) {
  const { glbPath } = avatarPaths(id, dataDir);
  try {
    const info = await stat(glbPath);
    if (!info.isFile()) throw new Error('missing');
  } catch {
    throw new ServerError('Avatar GLB not found', { status: 404, code: 'AVATAR_GLB_NOT_FOUND' });
  }
  return glbPath;
}

export async function attachHumanoidAvatarToCast(
  id,
  { castIngredientId = null, dataDir = defaultAvatarsDir(), attachMediaFn = uploadIngredientMediaFile } = {},
) {
  const existing = await getHumanoidAvatar(id, { dataDir });
  const targetCastId = castIngredientId || existing.spec?.castIngredientId;
  if (!targetCastId) {
    throw new ServerError('Specify a Cast catalog ingredient id before attaching.', { status: 400, code: 'CAST_ID_REQUIRED' });
  }
  const glbPath = await getHumanoidAvatarGlbPath(id, { dataDir });
  const glbBuffer = await readFile(glbPath);
  const media = await attachMediaFn({
    ingredientId: targetCastId,
    dataBase64: glbBuffer.toString('base64'),
    mimeType: 'model/gltf-binary',
    filename: `humanoid-avatar-${id}.glb`,
    role: 'humanoid-avatar',
    caption: `Humanoid avatar: ${existing.spec.name} (${existing.spec.style}, ${existing.build?.backend || 'procedural'})`,
    library: {
      humanoidAvatar: {
        avatarId: id,
        backend: existing.build?.backend || 'procedural',
        skeleton: existing.build?.skeleton || 'mixamo',
        morphCount: existing.build?.morphCount || 19,
        portraitCamera: existing.build?.portraitCamera || null,
      },
    },
  });

  const nextSpec = mergeAvatarSpec(existing.spec, { castIngredientId: targetCastId });
  const updated = {
    ...existing,
    spec: nextSpec,
    castMediaKey: media?.mediaKey || media?.media_key || existing.castMediaKey || null,
    updatedAt: new Date().toISOString(),
  };
  delete updated.modelUrl;
  const { recordPath } = avatarPaths(id, dataDir);
  await atomicWrite(recordPath, JSON.stringify(updated, null, 2));
  return { avatar: withModelUrl(updated), media };
}

export async function createHumanoidAvatar(
  { spec = {}, instructions = null, castIngredientId = null, attachToCast = false, backend = 'auto' } = {},
  { dataDir = defaultAvatarsDir(), attachMediaFn = uploadIngredientMediaFile } = {},
) {
  let mergedSpec = normalizeAvatarSpec(spec);
  let instructionResult = null;
  if (typeof instructions === 'string' && instructions.trim()) {
    instructionResult = parseAvatarInstructions(instructions, mergedSpec);
    mergedSpec = mergeAvatarSpec(mergedSpec, instructionResult.patch);
    if (!spec?.name) {
      mergedSpec = mergeAvatarSpec(mergedSpec, { name: instructions.trim().slice(0, 64) });
    }
  }
  if (castIngredientId) {
    mergedSpec = mergeAvatarSpec(mergedSpec, { castIngredientId });
  }

  const now = new Date().toISOString();
  const id = `avatar-${randomUUID().slice(0, 8)}`;
  const baseRecord = {
    id,
    spec: mergedSpec,
    castMediaKey: null,
    history: instructions ? [{ at: now, instructions: instructions.trim(), summary: instructionResult?.summary || '' }] : [],
    createdAt: now,
    updatedAt: now,
  };

  const { record } = await buildAndPersist(baseRecord, { dataDir, backend });

  let attachedMedia = null;
  if (attachToCast && record.spec.castIngredientId) {
    const attached = await attachHumanoidAvatarToCast(id, {
      castIngredientId: record.spec.castIngredientId,
      dataDir,
      attachMediaFn,
    });
    attachedMedia = attached.media;
    return { avatar: attached.avatar, instructionResult, media: attachedMedia };
  }

  return { avatar: record, instructionResult, media: attachedMedia };
}

export async function updateHumanoidAvatar(
  id,
  { spec = null, instructions = null, castIngredientId = undefined, attachToCast = false, backend = 'auto' } = {},
  { dataDir = defaultAvatarsDir(), attachMediaFn = uploadIngredientMediaFile } = {},
) {
  const existing = await getHumanoidAvatar(id, { dataDir });
  let nextSpec = normalizeAvatarSpec(existing.spec || DEFAULT_AVATAR_SPEC);
  if (spec && typeof spec === 'object') {
    nextSpec = mergeAvatarSpec(nextSpec, spec);
  }
  let instructionResult = null;
  const now = new Date().toISOString();
  const history = Array.isArray(existing.history) ? [...existing.history] : [];
  if (typeof instructions === 'string' && instructions.trim()) {
    instructionResult = parseAvatarInstructions(instructions, nextSpec);
    nextSpec = mergeAvatarSpec(nextSpec, instructionResult.patch);
    history.unshift({ at: now, instructions: instructions.trim(), summary: instructionResult.summary });
    if (history.length > 25) history.length = 25;
  }
  if (castIngredientId !== undefined) {
    nextSpec = mergeAvatarSpec(nextSpec, { castIngredientId });
  }

  const nextRecord = {
    ...existing,
    spec: nextSpec,
    history,
    updatedAt: now,
  };
  delete nextRecord.modelUrl;

  const { record } = await buildAndPersist(nextRecord, { dataDir, backend });

  let attachedMedia = null;
  if (attachToCast && record.spec.castIngredientId) {
    const attached = await attachHumanoidAvatarToCast(id, {
      castIngredientId: record.spec.castIngredientId,
      dataDir,
      attachMediaFn,
    });
    attachedMedia = attached.media;
    return { avatar: attached.avatar, instructionResult, media: attachedMedia };
  }

  return { avatar: record, instructionResult, media: attachedMedia };
}

export async function deleteHumanoidAvatar(id, { dataDir = defaultAvatarsDir() } = {}) {
  const { dir } = avatarPaths(id, dataDir);
  await getHumanoidAvatar(id, { dataDir });
  await rm(dir, { recursive: true, force: true });
  return { deleted: true, id };
}
