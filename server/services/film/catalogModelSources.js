/** Catalog and saved humanoid GLB sources for immutable film snapshots. */
import { constants, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { PATHS } from '../../lib/fileUtils.js';
import { isSafeFilename } from '../../lib/pathSafety.js';
import { sha256File } from '../../lib/fileCore.js';
import { createRevisionCache, fileRevision } from '../../lib/fileRevisionCache.js';
import { ServerError } from '../../lib/errorHandler.js';
import { validateBoundedAccessors } from '../../lib/humanoidAvatars/glbContainer.js';
import { assertInsideWithoutSymlinks, blenderRefusal } from './workspace.js';

export const MAX_FILM_MODEL_BYTES = 256 * 1024 * 1024;
const MAX_JSON_BYTES = 16 * 1024 * 1024;
const missing = message => blenderRefusal(message, 'MODEL_ASSET_MISSING', 409);
const invalid = () => blenderRefusal('The model is not a self-contained binary glTF 2.0 file. External texture and buffer URIs are not supported.', 'MODEL_ASSET_INVALID', 422);

async function assetFile(root, file) {
  await assertInsideWithoutSymlinks(root, file);
  const info = await lstat(file).catch(() => null);
  if (!info?.isFile()) throw missing('The model file is not available on this machine');
  if (info.size > MAX_FILM_MODEL_BYTES) throw blenderRefusal('That model is too large to copy into a film', 'MUSIC_VIDEO_BLENDER_FILE_TOO_LARGE', 413);
  return { file, bytes: info.size, copyTo: async destination => {
    await assertInsideWithoutSymlinks(root, file);
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.size <= 0) throw missing('The library model is missing');
      if (before.size > MAX_FILM_MODEL_BYTES) throw blenderRefusal('That model is too large to copy into a film', 'MUSIC_VIDEO_BLENDER_FILE_TOO_LARGE', 413);
      await pipeline(handle.createReadStream({ autoClose: false, start: 0, end: before.size - 1 }), createWriteStream(destination, { flags: 'wx', mode: 0o600 }));
      const after = await handle.stat();
      if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || (await lstat(destination)).size !== before.size) {
        throw blenderRefusal('The library model changed while copying. Try again.', 'MODEL_SOURCE_CHANGED', 409);
      }
      await assertInsideWithoutSymlinks(root, file);
    } finally {
      await handle.close();
    }
  } };
}

// Validate the bounded JSON/chunk envelope without loading potentially huge
// embedded geometry into memory. The film worker still owns GLTF decoding.
// Called on the exact staged bytes, so neither uploads nor replaced files can
// bypass the self-contained-source requirement.
export async function validateFilmGlb(file) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size < 20) throw invalid();
    if (info.size > MAX_FILM_MODEL_BYTES) throw blenderRefusal('That model is too large to copy into a film', 'MUSIC_VIDEO_BLENDER_FILE_TOO_LARGE', 413);
    const read = async (length, offset) => {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      if (bytesRead !== length) throw invalid();
      return buffer;
    };
    const header = await read(20, 0);
    const length = header.readUInt32LE(12);
    if (header.readUInt32LE(0) !== 0x46546c67 || header.readUInt32LE(4) !== 2
      || header.readUInt32LE(8) !== info.size || header.readUInt32LE(16) !== 0x4e4f534a
      || !length || length % 4 || length > MAX_JSON_BYTES || length + 20 > info.size) throw invalid();
    let external = false;
    let doc;
    try {
      doc = JSON.parse((await read(length, 20)).toString('utf8'), (key, value) => {
        if (key === 'uri') external = true;
        return value;
      });
    } catch { throw invalid(); }
    if (external || doc?.asset?.version !== '2.0' || !Array.isArray(doc.meshes) || !doc.meshes.length) throw invalid();
    const offset = 20 + length;
    if (offset + 8 > info.size) throw invalid();
    const bin = await read(8, offset);
    const binLength = bin.readUInt32LE(0);
    if (!binLength || binLength % 4 || bin.readUInt32LE(4) !== 0x004e4942 || binLength !== info.size - offset - 8
      || !Array.isArray(doc.buffers) || doc.buffers.length !== 1 || !Number.isSafeInteger(doc.buffers[0]?.byteLength)
      || doc.buffers[0].byteLength <= 0 || doc.buffers[0].byteLength > binLength || binLength - doc.buffers[0].byteLength > 3) throw invalid();
    try {
      // Share the native rig importer's bounded accessor checks without
      // materializing the binary chunk. Dense uncompressed GLBs are supported.
      const unsupportedCompression = new Set(['KHR_draco_mesh_compression', 'EXT_meshopt_compression', 'KHR_meshopt_compression']);
      if (doc.extensionsUsed?.some(name => unsupportedCompression.has(name))
        || doc.extensionsRequired?.some(name => unsupportedCompression.has(name))) {
        throw new Error('Compressed mesh data is not supported; export an uncompressed GLB.');
      }
      validateBoundedAccessors(doc, binLength);
      const validAccessor = index => Number.isSafeInteger(index) && index >= 0 && index < doc.accessors.length;
      for (const mesh of doc.meshes) {
        if (!Array.isArray(mesh?.primitives) || !mesh.primitives.length) throw new Error('Mesh has no primitives.');
        for (const primitive of mesh.primitives) {
          const attributes = primitive?.attributes;
          if (!attributes || !validAccessor(attributes.POSITION)
            || !Object.values(attributes).every(validAccessor)
            || (primitive.indices !== undefined && !validAccessor(primitive.indices))
            || !(primitive.targets ?? []).every(target => target && Object.values(target).every(validAccessor))) {
            throw new Error('Mesh references an invalid geometry accessor.');
          }
        }
      }
      for (const skin of doc.skins ?? []) {
        if (skin?.inverseBindMatrices !== undefined && !validAccessor(skin.inverseBindMatrices)) {
          throw new Error('Skin references an invalid inverse bind accessor.');
        }
      }
      for (const animation of doc.animations ?? []) {
        if (!(animation?.samplers ?? []).every(sampler => validAccessor(sampler?.input) && validAccessor(sampler?.output))) {
          throw new Error('Animation references an invalid accessor.');
        }
      }
      for (const image of doc.images ?? []) {
        if (!Number.isSafeInteger(image?.bufferView) || image.bufferView < 0 || !doc.bufferViews[image.bufferView]) {
          throw new Error('Embedded image references an invalid buffer view.');
        }
      }
    } catch (error) {
      throw blenderRefusal(`Invalid or unsupported GLB geometry: ${error.message}`, 'MODEL_ASSET_INVALID', 422);
    }
    return { bytes: info.size, rigged: Boolean(doc.skins?.length), animated: Boolean(doc.animations?.length) };
  } finally {
    await handle.close();
  }
}

function catalogProvenance(row) {
  const avatar = row.library?.humanoidAvatar;
  return {
    ingredientId: row.ingredientId, mediaKey: row.mediaKey, ingredientName: row.ingredientName,
    ...(avatar?.avatarId ? { avatarId: avatar.avatarId } : {}),
    ...(avatar?.backend ? { backend: avatar.backend } : {}),
    ...(avatar?.skeleton ? { skeleton: avatar.skeleton } : {}),
    ...(avatar?.license ? { license: avatar.license } : {}),
  };
}

async function catalogSource(row) {
  if (!isSafeFilename(row.mediaKey, ['.glb'])) throw missing('The catalog attachment is not a GLB model');
  const file = join(PATHS.models, row.mediaKey);
  return {
    ...await assetFile(PATHS.models, file), ext: 'glb', variant: 'attached', name: row.ingredientName,
    sourceAt: row.updatedAt ?? row.createdAt ?? null, provenance: catalogProvenance(row),
    validate: validateFilmGlb,
  };
}

async function humanoidSource(record) {
  const { getHumanoidAvatarGlbPath } = await import('../humanoidAvatars/humanoidAvatarService.js');
  const root = join(PATHS.data, 'humanoid-avatars');
  const file = await getHumanoidAvatarGlbPath(record.id);
  return {
    ...await assetFile(root, file), ext: 'glb', variant: 'saved', name: record.spec?.name || 'Humanoid avatar',
    sourceAt: record.updatedAt ?? null, provenance: {
      avatarId: record.id, ...(record.spec?.castIngredientId ? { ingredientId: record.spec.castIngredientId } : {}),
      ...(record.castMediaKey ? { castAttachmentMediaKey: record.castMediaKey } : {}),
      ...(record.build?.backend ? { backend: record.build.backend } : {}),
      ...(record.build?.skeleton ? { skeleton: record.build.skeleton } : {}),
      ...(record.build?.license ? { license: record.build.license } : {}),
    }, validate: validateFilmGlb,
  };
}

export async function resolveCatalogFilmSource(kind, id, mediaKey) {
  if (kind === 'catalog-model') {
    const { listCatalogModelAttachments } = await import('../catalogDB/media.js');
    const rows = await listCatalogModelAttachments({ ingredientId: id, mediaKey });
    const row = rows.find(row => row.ingredientId === id && row.mediaKey === mediaKey && row.kind === 'model' && !row.deleted && !row.retained);
    if (!row) throw blenderRefusal('That model attachment is no longer in the catalog record', 'NOT_FOUND', 404);
    return catalogSource(row);
  }
  const { getHumanoidAvatar } = await import('../humanoidAvatars/humanoidAvatarService.js');
  const record = await getHumanoidAvatar(id);
  if (record?.id !== id) throw blenderRefusal('That saved avatar is not in the library', 'NOT_FOUND', 404);
  return humanoidSource(record);
}

const inspections = createRevisionCache(500);

/**
 * Validation and checksum of a library file for LISTING only, remembered until its
 * inode, size or modified time changes. A copy into a film never reads this:
 * `writeCopy` validates and hashes the staged bytes itself.
 */
export async function inspectFilmSource(file, validate) {
  const revision = `${await fileRevision(file)}:${validate ? 'checked' : 'hashed'}`;
  let result = inspections.get(file, revision);
  if (!result) {
    try {
      const meta = validate ? await validate(file) : null;
      result = { meta, sha256: await sha256File(file) };
    } catch (error) {
      // A refusal is a fact about these bytes; a read error may not recur.
      if (!(error instanceof ServerError)) throw error;
      result = { error };
    }
    inspections.set(file, revision, result);
  }
  if (result.error) throw result.error;
  return result;
}

/** Why a library source can't be used, for the page. Raw filesystem errors carry local paths. */
export const filmSourceReason = error => (error instanceof ServerError ? error.message : 'The model file could not be read');

async function candidate(item, resolve) {
  try {
    const source = await resolve();
    const { meta: { bytes, rigged, animated }, sha256 } = await inspectFilmSource(source.file, validateFilmGlb);
    return { item: { ...item, available: true, sha256, bytes, sourceAt: source.sourceAt, detail: item.detail + (animated ? ' · animated' : rigged ? ' · rigged' : '') }, source: { ...source, bytes, sha256 } };
  } catch (error) {
    return { item: { ...item, available: false, unavailableReason: filmSourceReason(error) } };
  }
}

/** Keep independent sources usable if either catalog or humanoid listing is unavailable. */
export async function listCatalogFilmModelSources() {
  const [attachments, avatars] = await Promise.allSettled([
    import('../catalogDB/media.js').then(mod => mod.listCatalogModelAttachments()),
    import('../humanoidAvatars/humanoidAvatarService.js').then(mod => mod.listHumanoidAvatars()),
  ]);
  const errors = [];
  const items = [];
  const attached = new Map();
  if (attachments.status === 'rejected') errors.push('Catalog models could not be loaded.');
  else for (const row of attachments.value) {
    const avatar = row.library?.humanoidAvatar;
    const entry = await candidate({
      kind: 'catalog-model', id: row.ingredientId, mediaKey: row.mediaKey, name: row.ingredientName,
      detail: [row.ingredientType === 'character' ? 'Cast GLB' : 'Catalog GLB', avatar?.backend, row.caption, row.mediaKey].filter(Boolean).join(' · '),
    }, () => catalogSource(row));
    items.push(entry.item);
    if (entry.source && avatar?.avatarId) attached.set(JSON.stringify([avatar.avatarId, row.mediaKey]), entry.source);
  }
  if (avatars.status === 'rejected') errors.push('Saved humanoid avatars could not be loaded.');
  else for (const record of avatars.value) {
    const entry = await candidate({
      kind: 'humanoid-avatar', id: record.id, name: record.spec?.name || 'Humanoid avatar',
      detail: ['Saved humanoid GLB', record.build?.backend, record.build?.skeleton, record.updatedAt].filter(Boolean).join(' · '),
    }, () => humanoidSource(record));
    // Do not hide a newer avatar revision because an earlier one was attached.
    // Collapse an exact byte-identical attachment only; it already has the
    // catalog identity in its picker label.
    const prior = attached.get(JSON.stringify([record.id, record.castMediaKey]));
    if (prior && entry.source && prior.bytes === entry.source.bytes) {
      const identical = prior.sha256 === entry.source.sha256;
      if (identical) continue;
    }
    items.push(entry.item);
  }
  return { items, errors };
}
