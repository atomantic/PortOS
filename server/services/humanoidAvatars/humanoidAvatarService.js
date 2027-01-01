/**
 * Storage, build orchestration, MetaHuman import, and Cast-catalog linking for
 * agent-customizable humanoid avatars.
 *
 * Each avatar lives in `<dataDir>/<id>/` with:
 * - `record.json` (spec, build metadata, cast link, timestamps)
 * - `avatar.glb`  (self-contained binary glTF 2.0 with skeleton + OpenXR face morphs)
 */

import { randomUUID } from 'node:crypto';
import './mpfb2HumanoidGlb.js';
import { mkdtemp, readdir, readFile, rm, stat, writeFile as fsWriteFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { atomicWrite, ensureDir, PATHS } from '../../lib/fileUtils.js';
import { createRecordWriteQueue } from '../../lib/fileWriteQueue.js';
import { ServerError } from '../../lib/errorHandler.js';
import {
  AVATAR_BACKENDS,
  DEFAULT_AVATAR_SPEC,
  isHumanoidAvatarId,
  mergeAvatarSpec,
  normalizeAvatarSpec,
  parseAvatarInstructions,
} from '../../lib/humanoidAvatars/humanoidAvatarSpec.js';
import { normalizeMetaHumanGlb } from '../../lib/humanoidAvatars/metahumanImport.js';
import { normalizePortraitLook } from '../../lib/humanoidAvatars/portraitLook.js';
import { buildHumanoidAvatarGlb } from '../../lib/humanoidAvatars/avatarBackendRegistry.js';
import { MHR_DOWNLOAD_DISABLED } from '../../lib/humanoidAvatars/mhrAssets.js';
import { MAX_BASE64_UPLOAD_BYTES } from '../../lib/uploadLimits.js';
import { getVoiceRigModelUrl, humanoidModelRevision, isHumanoidVoiceReady, MAX_VOICE_RIG_BYTES } from '../../lib/voice/riggedAvatar.js';
import { emitToOperators } from '../socketIo.js';
import { uploadIngredientMediaFile } from '../catalog/catalogMedia.js';
import { convertMetaHumanFbxToGlb } from './metahumanFbxConverter.js';

const SUPPORTED_METAHUMAN_EXTS = new Set(['.glb', '.fbx']);
const queueAvatarWrite = createRecordWriteQueue(assertValidAvatarId);
const announceAvatarChange = () => emitToOperators('voice:avatar:library:changed');

function defaultAvatarsDir() {
  return join(PATHS.data, 'humanoid-avatars');
}

function assertValidAvatarId(id) {
  if (!isHumanoidAvatarId(id)) {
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

// Older cached-only builds included an absolute cache path. Filesystem and
// download errors can also contain paths that do not belong in an avatar.
function presentBuild(build) {
  if (build?.fallbackFrom !== 'mhr' || typeof build.fallbackReason !== 'string') return build;
  if (build.fallbackReason.startsWith('MHR assets not found in ')) return { ...build, fallbackReason: MHR_DOWNLOAD_DISABLED };
  if (!/[\\/]/.test(build.fallbackReason)) return build;
  return { ...build, fallbackReason: 'Meta MHR could not load its assets. Check the installation and try again.' };
}

function withModelUrl(record) {
  return {
    ...record,
    build: presentBuild(record.build),
    modelUrl: getVoiceRigModelUrl({ humanoidAvatarId: record.id, revision: humanoidModelRevision(record) }),
  };
}

// The portrait is display metadata. Keep it out of the parametric geometry
// spec, including when a Cast link normalizes that spec a second time.
function withPortraitLook(record, spec, patch) {
  const previous = record.spec?.portraitLook;
  if (record.build?.backend !== 'metahuman' || (!previous && !patch)) return spec;
  // A supplied fit replaces the whole set ({} resets it). Omitted fields
  // survive partial lighting edits and Cast attachment.
  return { ...spec, portraitLook: normalizePortraitLook({ ...previous, ...patch }) };
}

function geometrySpecFingerprint(spec) {
  const s = normalizeAvatarSpec(spec);
  return JSON.stringify({
    style: s.style,
    body: s.body,
    face: s.face,
    skin: s.skin,
    hair: s.hair,
    outfit: s.outfit,
  });
}

async function glbExists(glbPath) {
  try {
    const info = await stat(glbPath);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

async function buildAndPersist(
  record,
  {
    dataDir = defaultAvatarsDir(),
    backend = 'auto',
    mhrAssetsDir,
    allowDownload,
    allowFallback = true,
    rebuild = false,
    signal,
  } = {},
) {
  signal?.throwIfAborted();
  const chosenBackend = AVATAR_BACKENDS.includes(backend) ? backend : 'auto';
  // Refreshing the procedural mesh must not retry an auto fallback or
  // change the user's backend preference for subsequent geometry edits.
  const built = await buildHumanoidAvatarGlb(record.spec, {
    backend: rebuild ? 'procedural' : chosenBackend,
    mhrAssetsDir,
    allowDownload: rebuild ? false : allowDownload,
    allowFallback,
    signal,
  });
  // Commit boundary: aborting before persistence leaves disk and library untouched.
  signal?.throwIfAborted();
  const { fallbackFrom, fallbackReason } = rebuild ? record.build : built;
  const { dir, recordPath, glbPath } = avatarPaths(record.id, dataDir);
  await ensureDir(dir);
  await atomicWrite(glbPath, Buffer.from(built.glb));
  const updated = {
    ...record,
    // Cast keeps a copy of the old GLB. Only a new upload links this build.
    castMediaKey: null,
    build: presentBuild({
      backend: built.backendUsed,
      requestedBackend: chosenBackend,
      license: built.license,
      skeleton: built.skeleton,
      boneCount: built.boneCount,
      morphCount: built.morphCount,
      portraitCamera: built.portraitCamera,
      byteLength: built.byteLength,
      builtAt: new Date().toISOString(),
      ...(built.morphCoverage ? { morphCoverage: built.morphCoverage } : {}),
      ...(built.warnings?.length ? { warnings: built.warnings } : {}),
      ...(built.attachedAssets?.length ? { attachedAssets: built.attachedAssets } : {}),
      ...(fallbackFrom
        ? { fallbackFrom, fallbackReason: fallbackReason || `${fallbackFrom} backend unavailable` }
        : {}),
    }),
  };
  await atomicWrite(recordPath, JSON.stringify(updated, null, 2));
  announceAvatarChange();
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
    if (!entry.isDirectory() || !isHumanoidAvatarId(entry.name)) continue;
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

export async function attachHumanoidAvatarToCast(id, options) {
  options?.signal?.throwIfAborted();
  return queueAvatarWrite(id, () => attachToCastLocked(id, options));
}

async function attachToCastLocked(
  id,
  { castIngredientId = null, dataDir = defaultAvatarsDir(), attachMediaFn = uploadIngredientMediaFile, signal } = {},
) {
  signal?.throwIfAborted();
  const existing = await getHumanoidAvatar(id, { dataDir });
  const targetCastId = castIngredientId || existing.spec?.castIngredientId;
  if (!targetCastId) {
    throw new ServerError('Specify a Cast catalog ingredient id before attaching.', { status: 400, code: 'CAST_ID_REQUIRED' });
  }
  const glbPath = await getHumanoidAvatarGlbPath(id, { dataDir });
  const glbBuffer = await readFile(glbPath, signal ? { signal } : undefined);
  signal?.throwIfAborted();
  const nextSpec = withPortraitLook(existing, mergeAvatarSpec(existing.spec, { castIngredientId: targetCastId }));
  const media = await attachMediaFn({
    ingredientId: targetCastId,
    dataBase64: glbBuffer.toString('base64'),
    mimeType: 'model/gltf-binary',
    filename: `humanoid-avatar-${id}.glb`,
    role: 'humanoid-avatar',
    caption: `Humanoid avatar: ${existing.spec.name} (${existing.spec.style}, ${existing.build?.backend || 'procedural'})`,
    library: {
      ...(existing.build?.castReferenceBuild?.castIngredientId === targetCastId && { builtFrom: existing.build.castReferenceBuild.builtFrom }),
      humanoidAvatar: {
        avatarId: id,
        backend: existing.build?.backend || 'procedural',
        license: existing.build?.license || null,
        skeleton: existing.build?.skeleton || 'mixamo',
        morphCount: existing.build?.morphCount ?? 19,
        voiceLipSyncReady: isHumanoidVoiceReady(existing.build),
        portraitCamera: existing.build?.portraitCamera || null,
        ...(nextSpec.portraitLook && { portraitLook: nextSpec.portraitLook }),
      },
    },
  });

  const updated = {
    ...existing,
    spec: nextSpec,
    castMediaKey: media?.mediaKey || media?.media_key || null,
    updatedAt: new Date().toISOString(),
  };
  delete updated.modelUrl;
  const { recordPath } = avatarPaths(id, dataDir);
  await atomicWrite(recordPath, JSON.stringify(updated, null, 2));
  return { avatar: withModelUrl(updated), media };
}

export async function createHumanoidAvatar(
  { spec = {}, instructions = null, castIngredientId = null, attachToCast = false, backend = 'auto', allowDownload: bodyAllowDownload } = {},
  { dataDir = defaultAvatarsDir(), attachMediaFn = uploadIngredientMediaFile, mhrAssetsDir, allowDownload, signal } = {},
) {
  signal?.throwIfAborted();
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
    history: instructions ? [{ at: now, instructions: instructions.trim(), summary: instructionResult?.summary || '' }] : [],
    createdAt: now,
    updatedAt: now,
  };

  const effectiveAllowDownload = allowDownload !== undefined ? allowDownload : bodyAllowDownload;
  const { record } = await buildAndPersist(baseRecord, {
    dataDir,
    backend,
    mhrAssetsDir,
    allowDownload: effectiveAllowDownload,
    allowFallback: true,
    signal,
  });

  let attachedMedia = null;
  if (attachToCast && record.spec.castIngredientId) {
    signal?.throwIfAborted();
    const attached = await attachHumanoidAvatarToCast(id, {
      castIngredientId: record.spec.castIngredientId,
      dataDir,
      attachMediaFn,
      signal,
    });
    attachedMedia = attached.media;
    return { avatar: attached.avatar, instructionResult, media: attachedMedia };
  }

  return { avatar: record, instructionResult, media: attachedMedia };
}

/**
 * Import a user-exported Epic MetaHuman (.glb or .fbx converted via headless
 * Blender), detect its skeleton and ARKit/MetaHuman face blendshapes, wire the
 * 19 OpenXR speech morph targets for voice lip sync, and persist under the
 * PortOS data directory with `backend: "metahuman"`.
 */
export async function importMetaHumanAvatar(
  {
    name = null,
    filename = null,
    dataBase64 = null,
    sourcePath = null,
    castIngredientId = null,
    attachToCast = false,
    allowLocalPath = false,
  } = {},
  {
    dataDir = defaultAvatarsDir(),
    attachMediaFn = uploadIngredientMediaFile,
    convertFbxFn = convertMetaHumanFbxToGlb,
    castReferenceBuild, validateNormalized, signal,
  } = {},
) {
  signal?.throwIfAborted();
  let rawBytes = null;
  let sourceFormat = null;
  let sourceFilename = null;
  let tempDir = null;

  try {
    if (sourcePath) {
      if (!allowLocalPath) {
        throw new ServerError(
          'Importing from a local file path requires host control; upload the file from the browser instead.',
          { status: 403, code: 'HOST_CONTROL_REQUIRED' },
        );
      }
      if (!isAbsolute(sourcePath)) {
        throw new ServerError('sourcePath must be an absolute path to a .glb or .fbx file.', {
          status: 400,
          code: 'INVALID_SOURCE_PATH',
        });
      }
      const ext = extname(sourcePath).toLowerCase();
      if (!SUPPORTED_METAHUMAN_EXTS.has(ext)) {
        throw new ServerError('MetaHuman import supports .glb or .fbx files only.', {
          status: 400,
          code: 'UNSUPPORTED_FORMAT',
        });
      }
      let info;
      try {
        info = await stat(sourcePath);
      } catch {
        throw new ServerError('MetaHuman source file not found.', { status: 404, code: 'SOURCE_NOT_FOUND' });
      }
      if (!info.isFile() || info.size <= 0 || info.size > MAX_VOICE_RIG_BYTES) {
        throw new ServerError('MetaHuman source file is empty or exceeds the 128 MiB limit.', {
          status: 400,
          code: 'INVALID_SOURCE_SIZE',
        });
      }
      sourceFormat = ext.slice(1);
      sourceFilename = basename(sourcePath).slice(0, 128);
      signal?.throwIfAborted();
      rawBytes = ext === '.fbx'
        ? await convertFbxFn(sourcePath, { allowExternalTextures: true, ...(signal ? { signal } : {}) })
        : new Uint8Array(await readFile(sourcePath, signal ? { signal } : undefined));
    } else if (dataBase64) {
      const safeName = basename(String(filename || '')).slice(0, 128);
      const ext = extname(safeName).toLowerCase();
      if (!SUPPORTED_METAHUMAN_EXTS.has(ext)) {
        throw new ServerError('MetaHuman upload must be a .glb or .fbx file.', {
          status: 400,
          code: 'UNSUPPORTED_FORMAT',
        });
      }
      const cleanedB64 = String(dataBase64).replace(/^data:[^;]+;base64,/i, '').trim();
      const decoded = Buffer.from(cleanedB64, 'base64');
      if (decoded.byteLength <= 0) {
        throw new ServerError('Uploaded MetaHuman file is empty.', {
          status: 400,
          code: 'INVALID_UPLOAD_SIZE',
        });
      }
      if (decoded.byteLength > MAX_BASE64_UPLOAD_BYTES) {
        const maxMiB = Math.floor(MAX_BASE64_UPLOAD_BYTES / (1024 * 1024));
        throw new ServerError(
          `Uploaded MetaHuman file exceeds the ${maxMiB} MiB browser upload limit. For larger exports, use the local file path option on this machine.`,
          { status: 413, code: 'UPLOAD_TOO_LARGE' },
        );
      }
      sourceFormat = ext.slice(1);
      sourceFilename = safeName;
      if (ext === '.fbx') {
        signal?.throwIfAborted();
        tempDir = await mkdtemp(join(tmpdir(), 'portos-metahuman-upload-'));
        const tempFbx = join(tempDir, 'input.fbx');
        await fsWriteFile(tempFbx, decoded, signal ? { signal } : undefined);
        rawBytes = await convertFbxFn(tempFbx, { allowExternalTextures: false, allowedRoot: tempDir, ...(signal ? { signal } : {}) });
      } else {
        rawBytes = new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
      }
    } else {
      throw new ServerError('Provide either an uploaded file (dataBase64 + filename) or a local sourcePath.', {
        status: 400,
        code: 'SOURCE_REQUIRED',
      });
    }

    signal?.throwIfAborted();
    let normalized;
    try {
      normalized = normalizeMetaHumanGlb(rawBytes);
    } catch (err) {
      throw new ServerError(err?.message || 'Failed to parse MetaHuman GLB.', {
        status: 400,
        code: 'INVALID_METAHUMAN_GLB',
      });
    }

    validateNormalized?.(normalized, rawBytes);

    const baseName = sourceFilename.replace(/\.(glb|fbx)$/i, '').replace(/[_-]+/g, ' ').trim();
    const displayName = (typeof name === 'string' && name.trim()) || baseName || 'Imported MetaHuman';
    const spec = normalizeAvatarSpec({
      name: displayName.slice(0, 120),
      style: 'realistic',
      castIngredientId: castIngredientId || null,
    });

    const now = new Date().toISOString();
    const id = `avatar-${randomUUID().slice(0, 8)}`;
    const record = {
      id,
      spec,
      castMediaKey: null,
      history: [{
        at: now,
        instructions: `Imported MetaHuman (${sourceFormat.toUpperCase()})`,
        summary: `Skeleton: ${normalized.skeleton} (${normalized.mappedJointCount}/17 joints), Voice morphs: ${Object.keys(normalized.mappedMorphs).length}/19 mapped (${normalized.morphFormat})`,
      }, ...(castReferenceBuild ? [{
        at: now, instructions: 'Created from Cast references and a selected MetaHuman base',
        summary: castReferenceBuild.report,
      }] : [])],
      build: {
        backend: normalized.backendUsed,
        license: normalized.license,
        licenseNotice: normalized.licenseNotice,
        skeleton: normalized.skeleton,
        boneCount: normalized.boneCount,
        mappedJointCount: normalized.mappedJointCount,
        boneMap: normalized.boneMap,
        morphFormat: normalized.morphFormat,
        sourceMorphCount: normalized.sourceMorphCount,
        morphCount: normalized.morphCount,
        mappedMorphs: normalized.mappedMorphs,
        unmappedOpenXrTargets: normalized.unmappedOpenXrTargets,
        voiceLipSyncReady: normalized.voiceLipSyncReady,
        lipSyncStatus: normalized.lipSyncStatus,
        sourceFormat,
        sourceFilename,
        portraitCamera: normalized.portraitCamera,
        byteLength: normalized.byteLength,
        warnings: normalized.warnings,
        ...(castReferenceBuild && { castReferenceBuild }),
        builtAt: now,
      },
      createdAt: now,
      updatedAt: now,
    };

    // Commit boundary: aborting before persistence leaves disk and library untouched.
    signal?.throwIfAborted();
    const { dir, recordPath, glbPath } = avatarPaths(id, dataDir);
    await ensureDir(dir);
    await atomicWrite(glbPath, Buffer.from(normalized.glb));
    await atomicWrite(recordPath, JSON.stringify(record, null, 2));
    announceAvatarChange();

    const importReport = {
      sourceFormat,
      sourceFilename,
      skeleton: normalized.skeleton,
      boneCount: normalized.boneCount,
      mappedJointCount: normalized.mappedJointCount,
      morphFormat: normalized.morphFormat,
      sourceMorphCount: normalized.sourceMorphCount,
      mappedMorphCount: Object.keys(normalized.mappedMorphs).length,
      voiceLipSyncReady: normalized.voiceLipSyncReady,
      lipSyncStatus: normalized.lipSyncStatus,
      warnings: normalized.warnings,
    };

    let attachedMedia = null;
    if (attachToCast && record.spec.castIngredientId) {
      signal?.throwIfAborted();
      const attached = await attachHumanoidAvatarToCast(id, {
        castIngredientId: record.spec.castIngredientId,
        dataDir,
        attachMediaFn,
        signal,
      });
      attachedMedia = attached.media;
      return { avatar: attached.avatar, importReport, media: attachedMedia };
    }

    return { avatar: withModelUrl(record), importReport, media: attachedMedia };
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  }
}

// A slow Cast upload must not restore an older build revision after a rebuild
// or recreate a deleted record. One queue covers the entire read/write cycle.
export async function updateHumanoidAvatar(id, patch, options) {
  options?.signal?.throwIfAborted();
  return queueAvatarWrite(id, () => updateAvatarLocked(id, patch, options));
}

async function updateAvatarLocked(
  id,
  { spec = null, instructions = null, castIngredientId = undefined, attachToCast = false, backend = undefined, allowDownload: bodyAllowDownload, rebuild = false } = {},
  { dataDir = defaultAvatarsDir(), attachMediaFn = uploadIngredientMediaFile, mhrAssetsDir, allowDownload, signal } = {},
) {
  signal?.throwIfAborted();
  const existing = await getHumanoidAvatar(id, { dataDir });
  const isMetaHuman = existing.build?.backend === 'metahuman';

  if (rebuild && existing.build?.backend !== 'procedural') {
    throw new ServerError('Only saved procedural avatars can be rebuilt in place.', { status: 400, code: 'AVATAR_REBUILD_UNSUPPORTED' });
  }

  if (isMetaHuman && typeof instructions === 'string' && instructions.trim()) {
    throw new ServerError(
      'Imported MetaHuman geometry cannot be reshaped by instructions. Edit the portrait settings here or re-export the model from MetaHuman Creator.',
      { status: 400, code: 'METAHUMAN_READ_ONLY_GEOMETRY' },
    );
  }

  let nextSpec = normalizeAvatarSpec(existing.spec || DEFAULT_AVATAR_SPEC);
  if (spec && typeof spec === 'object') {
    nextSpec = isMetaHuman
      ? mergeAvatarSpec(nextSpec, {
          ...(spec.name !== undefined ? { name: spec.name } : {}),
          ...(spec.style !== undefined ? { style: spec.style } : {}),
          ...(spec.castIngredientId !== undefined ? { castIngredientId: spec.castIngredientId } : {}),
          ...(spec.referenceImageUrl !== undefined ? { referenceImageUrl: spec.referenceImageUrl } : {}),
        })
      : mergeAvatarSpec(nextSpec, spec);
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
  nextSpec = withPortraitLook(existing, nextSpec, spec?.portraitLook);
  const lookChanged = isMetaHuman && !isDeepStrictEqual(
    normalizePortraitLook(existing.spec.portraitLook), normalizePortraitLook(nextSpec.portraitLook),
  );

  const prevRequested = existing.build?.requestedBackend || existing.build?.backend || 'auto';
  const chosenBackend = backend !== undefined && AVATAR_BACKENDS.includes(backend) ? backend : prevRequested;
  const effectiveAllowDownload = allowDownload !== undefined ? allowDownload : bodyAllowDownload;

  const nextRecord = {
    ...existing,
    spec: nextSpec,
    castMediaKey: lookChanged || nextSpec.castIngredientId !== existing.spec.castIngredientId ? null : existing.castMediaKey,
    history,
    updatedAt: now,
  };
  delete nextRecord.modelUrl;

  const { recordPath, glbPath } = avatarPaths(id, dataDir);
  const geometryUnchanged = geometrySpecFingerprint(existing.spec) === geometrySpecFingerprint(nextSpec);
  const backendUnchanged = chosenBackend === prevRequested;
  const retryingFallbackDownload = Boolean(existing.build?.fallbackFrom) && effectiveAllowDownload === true;

  let record;
  if (isMetaHuman || (!rebuild && geometryUnchanged && backendUnchanged && !retryingFallbackDownload && (await glbExists(glbPath)))) {
    // Imported MetaHuman GLBs and metadata-only edits keep the existing GLB intact.
    signal?.throwIfAborted();
    await atomicWrite(recordPath, JSON.stringify(nextRecord, null, 2));
    record = withModelUrl(nextRecord);
    if (nextSpec.name !== existing.spec.name || lookChanged) announceAvatarChange();
  } else {
    // Never silently downgrade an existing MHR avatar to procedural on an offline edit.
    const allowFallback = existing.build?.backend !== 'mhr' && chosenBackend === 'auto';
    const built = await buildAndPersist(nextRecord, {
      dataDir,
      rebuild,
      backend: chosenBackend,
      mhrAssetsDir,
      allowDownload: effectiveAllowDownload,
      allowFallback,
      signal,
    });
    record = built.record;
  }

  let attachedMedia = null;
  if (attachToCast && record.spec.castIngredientId) {
    signal?.throwIfAborted();
    const attached = await attachToCastLocked(id, {
      castIngredientId: record.spec.castIngredientId,
      dataDir,
      attachMediaFn,
      signal,
    });
    attachedMedia = attached.media;
    return { avatar: attached.avatar, instructionResult, media: attachedMedia };
  }

  return { avatar: record, instructionResult, media: attachedMedia };
}

export async function deleteHumanoidAvatar(id, { dataDir = defaultAvatarsDir(), signal } = {}) {
  signal?.throwIfAborted();
  return queueAvatarWrite(id, async () => {
    signal?.throwIfAborted();
    const { dir } = avatarPaths(id, dataDir);
    await getHumanoidAvatar(id, { dataDir });
    signal?.throwIfAborted();
    await rm(dir, { recursive: true, force: true });
    announceAvatarChange();
    return { deleted: true, id };
  });
}
