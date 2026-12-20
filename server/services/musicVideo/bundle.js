/** Native Music Video bundle for footage and embedded code; imported source remains inert. */
import { createHash } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { lstat, readFile, statfs } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { PATHS } from '../../lib/fileUtils.js';
import { withTransaction } from '../../lib/db.js';
import { isFileBackend } from '../../lib/pgFileFacade.js';
import { ServerError } from '../../lib/errorHandler.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { sendStagedBundle, withStagedBundleExport } from '../../lib/projectBundles/stagedBundleExport.js';
import { withTemporaryStoredZip64 } from '../../lib/projectBundles/seekableStoredZip64.js';
import { exportSliceForRef } from '../catalogDB/facets.js';
import { getTrack } from '../tracks/index.js';
import { getInstanceId, UNKNOWN_INSTANCE_ID } from '../instanceIdentity.js';
import { getCollection, musicVideoCollectionId, musicVideoCollectionNameFor, ERR_NOT_FOUND } from '../mediaCollections.js';
import { sanitizeCollection } from '../mediaCollections/collectionStore.js';
import { HISTORY_UNCHANGED, mutateVideoHistory, readHistorySnapshot } from '../videoGen/history.js';
import { emitRecordInvalidated } from '../sharing/recordEvents.js';
import { isFilmBundleAssetName } from '../writersRoom/filmBundleArchive.js';
import { publishFilmBundleAssets } from '../writersRoom/filmBundleAssets.js';
import { catalogMediaPlan } from '../writersRoom/filmBundleImport.js';
import { filmBundleMediaAreas } from '../writersRoom/filmBundleReferences.js';
import { linkFilmBundleCatalog } from '../writersRoom/filmBundleCatalogCommit.js';
import { publishFilmCollection } from '../writersRoom/filmBundleCollection.js';
import { getStoredProjectRecord } from './projects/projects.js';
import { createImportedMusicVideoRecord } from './projects/projectsDB.js';
import { projectTakeAssets } from './mediaPool.js';
import * as projectLogic from './projects/projectsLogic.js';
import { collectMusicVideoReferences, remapMusicVideoReferences } from './bundleReferences.js';
import { validateMusicVideoBundle } from './bundleManifest.js';
import { pruneDocumentAliases, remapDocumentDirectories, snapshotDocuments, validateGeneratedIndexes } from './bundles/documents.js';
import { publishWorkspace } from '../film/bundleWorkspace.js';

const bad = message => new ServerError(message, { status: 400, code: 'MUSIC_VIDEO_BUNDLE_INVALID' });
const conflict = message => new ServerError(message, { status: 409, code: 'MUSIC_VIDEO_BUNDLE_CONFLICT' });
const keyOf = (area, filename) => `${area}\u0000${filename}`;
const requireSource = async id => {
  const project = await getStoredProjectRecord(id);
  if (!project || project.deleted) throw new ServerError('Music Video project not found', { status: 404, code: 'NOT_FOUND' });
  return project;
};

/** Preserve raw sidecar text as provenance, never replacing a destination sidecar. */
async function imageSidecars(filename, snapshot) {
  const stem = filename.slice(0, -extname(filename).length), values = [];
  for (const name of [...new Set([`${stem}.metadata.json`, `${filename}.metadata.json`])]) {
    const path = join(PATHS.images, name);
    const info = await lstat(path).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (!info) continue;
    if (!info.isFile() || info.size > 1024 * 1024) throw conflict('Music Video image provenance is unsafe or too large');
    const staged = await snapshot(path), bytes = await readFile(staged.path);
    try { if (!isUtf8(bytes)) throw new Error('utf8'); JSON.parse(bytes.toString('utf8')); } catch { throw conflict('Music Video image provenance is invalid'); }
    values.push({ name, content: bytes.toString('utf8') });
  }
  return values.length ? { sidecars: values } : undefined;
}

export async function streamMusicVideoBundle(id, res, { signal } = {}) {
  return withStagedBundleExport(async ({ snapshot }) => {
    const project = await requireSource(id);
    const collection = await getCollection(musicVideoCollectionId(id)).catch(error => { if (error.code === ERR_NOT_FOUND) return null; throw error; });
    const catalog = await exportSliceForRef('music-video', id), allHistory = await readHistorySnapshot();
    const refs = collectMusicVideoReferences(project, collection, allHistory);
    const history = allHistory.filter(row => refs.videos.has(row?.id));
    if (history.length !== refs.videos.size) throw conflict('A Music Video take is missing from history');
    for (const row of history) if (row.musicVideo?.sourceImageId) refs.images.add(row.musicVideo.sourceImageId);
    let audio = null;
    if (project.trackId) {
      const track = await getTrack(project.trackId);
      if (!track || track.deletedAt || !track.audioFilename) throw conflict('The linked Music Video track is unavailable');
      audio = { filename: track.audioFilename, track };
    } else if (project.uploadedAudioFilename) audio = { filename: project.uploadedAudioFilename, track: null };
    const references = [];
    if (audio) references.push({ area: 'music', filename: audio.filename });
    for (const filename of refs.images) references.push({ area: 'images', filename });
    for (const row of history) {
      references.push({ area: 'videos', filename: row.filename });
      if (row.thumbnail) references.push({ area: 'videoThumbnails', filename: row.thumbnail });
    }
    for (const item of catalog.ingredients) for (const media of item.media) {
      const area = filmBundleMediaAreas[media.kind];
      if (!area) throw conflict('Unsupported Music Video Catalog media');
      references.push({ area, filename: media.mediaKey });
    }
    for (const item of project.bundleImport?.media ?? []) {
      if (!item || !/^[a-f0-9]{64}$/.test(item.sha256 ?? '') || !Number.isSafeInteger(item.size)) throw conflict('Invalid retained Music Video provenance');
      references.push({ area: item.area, filename: item.localFilename, expectedSha: item.sha256, expectedSize: item.size, provenance: item.provenance });
    }
    const assets = [], contents = new Map(), byName = new Map();
    for (const ref of references) {
      if (!isFilmBundleAssetName(ref.area, ref.filename)) throw conflict('Unsafe or unsupported Music Video media filename');
      const key = keyOf(ref.area, ref.filename), prior = byName.get(key);
      if (prior) {
        if (ref.expectedSha && (prior.sha256 !== ref.expectedSha || prior.size !== ref.expectedSize)) throw conflict('Retained Music Video media changed');
        if (ref.provenance !== undefined) prior.provenance = ref.provenance;
        continue;
      }
      const staged = await snapshot(join(PATHS[ref.area], ref.filename));
      if (ref.expectedSha && (staged.sha256 !== ref.expectedSha || staged.size !== ref.expectedSize)) throw conflict('Retained Music Video media changed');
      const provenance = ref.provenance ?? (ref.area === 'images' ? await imageSidecars(ref.filename, snapshot) : undefined);
      const asset = { area: ref.area, filename: ref.filename, sha256: staged.sha256, size: staged.size, ...(provenance === undefined ? {} : { provenance }) };
      assets.push(asset); byName.set(key, asset); contents.set(staged.sha256, staged.path);
    }
    const hasDocuments = project.composition?.mode === 'document' || project.composition?.document || project.composition?.documentDraft;
    const exportedProject = hasDocuments ? pruneDocumentAliases(project) : project;
    const docSnapshot = hasDocuments ? await snapshotDocuments(exportedProject, snapshot, { signal }) : null;
    if (docSnapshot) for (const [digest, path] of docSnapshot.contents) contents.set(digest, path);
    const manifest = { format: 'portos.music-video.bundle', version: docSnapshot ? 2 : 1, ...(docSnapshot ? { documents: docSnapshot.documents } : {}),
      project: JSON.parse(JSON.stringify(exportedProject)), collection, catalog, history, audio, assets };
    const plan = validateMusicVideoBundle(manifest);
    catalogMediaPlan(catalog, plan.assets, { preserveIdentity: true });
    if (!isDeepStrictEqual(await requireSource(id), project)) throw conflict('Music Video changed during export');
    const afterCatalog = await exportSliceForRef('music-video', id);
    if (!isDeepStrictEqual(afterCatalog.ingredients, catalog.ingredients)) throw conflict('Music Video Catalog changed during export');
    const afterCollection = await getCollection(musicVideoCollectionId(id)).catch(error => { if (error.code === ERR_NOT_FOUND) return null; throw error; });
    if (!isDeepStrictEqual(afterCollection, collection)) throw conflict('Music Video collection changed during export');
    const allAfterHistory = await readHistorySnapshot();
    const afterRefs = collectMusicVideoReferences(project, collection, allAfterHistory);
    const afterHistory = allAfterHistory.filter(row => afterRefs.videos.has(row?.id));
    if (!isDeepStrictEqual(afterHistory, history)) throw conflict('Music Video history changed during export');
    await sendStagedBundle(res, { manifest, contents, filename: 'portos-music-video.zip', signal });
  }, { signal });
}

async function publishMusicVideoHistory(rows, published, stableId, projectId, sourceProjectId, timestamp) {
  const ids = new Map();
  const candidates = rows.map(source => {
    const id = stableId('video', source.id), video = published.get(keyOf('videos', source.filename));
    const thumbnail = source.thumbnail ? published.get(keyOf('videoThumbnails', source.thumbnail)) : null;
    const sourceImage = source.musicVideo?.sourceImageId ? published.get(keyOf('images', source.musicVideo.sourceImageId)) : null;
    if (!video || (source.thumbnail && !thumbnail) || (source.musicVideo?.sourceImageId && !sourceImage)) throw bad('Music Video history media is missing');
    ids.set(source.id, id);
    const sourceTime = Date.parse(source.createdAt);
    const createdAt = Number.isFinite(sourceTime) && sourceTime >= 0 && sourceTime < 8e15 ? new Date(sourceTime).toISOString() : timestamp;
    return { id, filename: video.filename, thumbnail: thumbnail?.filename ?? null, createdAt,
      modelId: typeof source.modelId === 'string' ? source.modelId.slice(0, 200) : 'music-video-bundle',
      prompt: typeof source.prompt === 'string' ? source.prompt.slice(0, 20000) : '',
      ...(Number.isFinite(source.durationSec) && source.durationSec >= 0 && source.durationSec <= 86400 ? { durationSec: source.durationSec } : {}),
      musicVideo: { projectId, ...(typeof source.musicVideo?.sceneId === 'string' ? { sceneId: source.musicVideo.sceneId.slice(0, 128) } : {}),
        ...(sourceImage ? { sourceImageId: sourceImage.filename } : {}) },
      ...(source.musicVideoProjectId === sourceProjectId ? { musicVideoProjectId: projectId } : {}) };
  });
  if (!candidates.length) return ids;
  await mutateVideoHistory(history => {
    let changed = false;
    for (const row of candidates) {
      const current = history.filter(entry => entry?.id === row.id);
      if (current.length > 1 || (current.length && !isDeepStrictEqual(current[0], row))) throw conflict('Music Video history conflicts with an existing row');
      if (!current.length) { history.push(row); changed = true; }
    }
    return changed ? history : HISTORY_UNCHANGED;
  }, { stampOrigin: false });
  return ids;
}

function completeCollection(project, collection, history, timestamp) {
  const added = [...projectTakeAssets(project), ...history.map(row => ({ kind: 'video', ref: row.id }))];
  const items = [...collection.items], seen = new Set(items.map(item => `${item.kind}:${item.ref}`));
  for (const item of added) {
    const key = `${item.kind}:${item.ref}`;
    if (!seen.has(key)) { items.push({ kind: item.kind, ref: item.ref, addedAt: timestamp }); seen.add(key); }
  }
  const result = sanitizeCollection({ ...collection, items });
  if (!result || result.items.length !== items.length) throw bad('Music Video collection exceeds its limits');
  return result;
}

function fallbackCollection(project, refs, timestamp) {
  const items = [...refs.images].map(ref => ({ kind: 'image', ref, addedAt: timestamp }))
    .concat([...refs.videos].map(ref => ({ kind: 'video', ref, addedAt: timestamp })));
  return sanitizeCollection({ id: musicVideoCollectionId(project.id), name: musicVideoCollectionNameFor(project.name),
    description: 'Every still and clip generated for this music video.', items, createdAt: timestamp, updatedAt: timestamp });
}

export async function importMusicVideoBundle(path, { signal } = {}) {
  if (isFileBackend()) throw new ServerError('Music Video bundle import requires PostgreSQL', { status: 422, code: 'MUSIC_VIDEO_BUNDLE_UNSUPPORTED' });
  try {
    return await withTemporaryStoredZip64(path, async archive => {
      const bytes = await archive.readSmall('manifest.json', 4 * 1024 * 1024);
      let raw; try { if (!isUtf8(bytes)) throw new Error('utf8'); raw = JSON.parse(bytes.toString('utf8')); } catch { throw bad('Invalid Music Video manifest'); }
      const plan = validateMusicVideoBundle(raw), { project, collection, catalog, history, audio, refs, assets, items, digests } = plan;
      const mediaBySource = catalogMediaPlan(catalog, assets, { preserveIdentity: true });
      const members = new Map(archive.entries.map(entry => [entry.name, entry.size]));
      if (members.size !== digests.size + 1 || [...digests].some(([sha, size]) => members.get(`assets/${sha}`) !== size)) throw bad('Music Video archive has missing or unexpected members');
      const space = await statfs(tmpdir()), free = space.bavail * space.bsize, required = [...digests.values()].reduce((a, b) => a + b, 0);
      if (required > free - Math.max(256 * 1024 * 1024, Math.floor(free * 0.05))) throw new ServerError('Insufficient space to stage Music Video', { status: 507, code: 'BUNDLE_NO_SPACE' });
      const archiveHash = await archive.sha256(), sources = new Map();
      for (const sha of digests.keys()) sources.set(sha, await archive.extract(`assets/${sha}`, sha));
      const documents = plan.manifest.documents || [];
      const documentManifests = plan.manifest.version === 2 ? await validateGeneratedIndexes(project, documents, sources) : [];
      const instance = await getInstanceId();
      if (!instance || instance === UNKNOWN_INSTANCE_ID) throw conflict('Installation identity is unavailable');
      const stableId = (kind, source = '') => {
        const digest = createHash('sha256').update(JSON.stringify(['portos-music-video-v1', instance, archiveHash, kind, source])).digest().subarray(0, 16);
        digest[6] = (digest[6] & 0x0f) | 0x50; digest[8] = (digest[8] & 0x3f) | 0x80;
        const hex = digest.toString('hex');
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      };
      const id = `mv-${stableId('project')}`;
      const documentMap = new Map(documents.map(doc => [doc.directory, `music-video/${id}/composition/doc-${stableId('document', doc.directory)}`]));
      const documentAliases = Object.fromEntries([
        ...Object.entries(project.bundleImport?.documentAliases || {}).map(([source, current]) => [source, documentMap.get(current)]),
        ...documentMap,
      ]);
      if (Object.keys(documentAliases).length > 4096 || Object.values(documentAliases).some(value => !value)) throw bad('Music Video document provenance exceeds its limits');
      const sourceTime = Date.parse(project.createdAt), timestamp = Number.isFinite(sourceTime) && sourceTime >= 0 && sourceTime < 8e15 ? new Date(sourceTime).toISOString() : '2000-01-01T00:00:00.000Z';
      const commit = async client => {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`portos:music-video-import:${id}`]);
        const previous = (await client.query('SELECT data, deleted FROM music_video_projects WHERE id = $1', [id])).rows[0];
        if (previous) {
          if (previous.deleted || previous.data?.bundleImport?.archiveSha256 !== archiveHash || previous.data?.bundleImport?.instanceId !== instance) throw conflict('Music Video import identity conflicts with an existing project');
          const saved = projectLogic.afterLoad(previous.data);
          return { project: saved, report: { reusedImport: true, catalog: saved.bundleImport.catalogReport, notes: saved.bundleImport.notes } };
        }
        await linkFilmBundleCatalog(id, items, { refKind: 'music-video', dryRun: true, client });
        const published = await publishFilmBundleAssets([...assets.values()], sources, { preserveIdentity: true });
        for (const doc of documents) await publishWorkspace(join(PATHS.data, ...documentMap.get(doc.directory).split('/')), { exists: true, directories: doc.directories, files: doc.files }, sources, { conflict });
        const linked = await linkFilmBundleCatalog(id, items, { refKind: 'music-video', mediaBySource, client });
        const videos = await publishMusicVideoHistory(history, published, stableId, id, project.id, timestamp);
        const imageMap = new Map([...refs.images].map(name => [name, published.get(keyOf('images', name))?.filename]));
        const identityMap = new Map(linked.map(entry => [entry.sourceId, entry.targetId]));
        const mapped = remapDocumentDirectories(remapMusicVideoReferences(project, { images: imageMap, videos, catalog: identityMap }), documentMap);
        const basePool = collection || fallbackCollection(project, refs, timestamp);
        const pool = basePool && completeCollection(project, basePool, history, timestamp);
        if (!pool) throw bad('Music Video pool cannot be restored');
        await publishFilmCollection(pool, musicVideoCollectionId(id), published, client, videos);
        if (imageMap.size) {
          const [{ insertImageIfAbsent }, { imageToRow }] = await Promise.all([import('../mediaAssetIndex/db.js'), import('../mediaAssetIndex/logic.js')]);
          for (const filename of new Set(imageMap.values())) await insertImageIfAbsent(imageToRow({ filename, path: `/data/images/${filename}`, createdAt: timestamp, musicVideoImportProjectId: id }), client);
        }
        const notes = ['The packaged soundtrack is attached locally; any source track link and project lineage are retained as provenance.',
          'Source image metadata and video history are retained as provenance; verify reused Catalog references before rendering again.'];
        const requiresCodeTrust = ['code', 'document'].includes(mapped.composition?.mode) || !!mapped.composition?.codeVideo || !!mapped.composition?.document || !!mapped.composition?.documentDraft;
        const result = { ...mapped, id, parentProjectId: null, rootProjectId: null, trackId: null,
          ...(requiresCodeTrust ? { importedCodeInert: true } : {}),
          uploadedAudioFilename: audio ? published.get(keyOf('music', audio.filename)).filename : null,
          bundleImport: { archiveSha256: archiveHash, instanceId: instance, requiresCodeTrust, ...(documents.length ? { documentAliases } : {}), sourceProject: project, sourceCatalog: catalog,
            sourceHistory: history, sourceCollection: collection, sourceAudio: audio, catalogReport: linked, notes,
            media: [...assets.values()].map(asset => ({ ...asset, localFilename: published.get(keyOf(asset.area, asset.filename)).filename })) } };
        if (documentManifests.length) {
          const { basisFor, matchesBasis, matchesStructuralBasis } = await import('./documentGeneration.js');
          const { presentMusicVideoDependencies } = await import('../../lib/musicVideo/musicVideoDependencies.js');
          const presentedSource = presentMusicVideoDependencies(project), presentedResult = presentMusicVideoDependencies(result);
          const entries = documentManifests.map(manifest => ({ sourceBasis: manifest.basis, sourceStructuralBasis: manifest.structuralBasis || null,
            ...(matchesBasis(presentedSource, manifest) ? { targetBasis: basisFor(presentedResult, !!manifest.structuralBasis) } : {}),
            ...(matchesStructuralBasis(presentedSource, manifest) ? { targetStructuralBasis: basisFor(presentedResult, false) } : {}) }))
            .filter(entry => entry.targetBasis || entry.targetStructuralBasis);
          if (entries.length) result.bundleImport.documentBasis = entries;
        }
        const prepared = projectLogic.beforeSave(result), stored = projectLogic.toStored(prepared);
        if (!isDeepStrictEqual(projectLogic.afterLoad(stored), result)) throw conflict('Music Video project cannot be restored without changing its state');
        const created = await createImportedMusicVideoRecord(client, id, result, stored, timestamp);
        if (!created.rowCount) throw conflict('Music Video project identity already exists');
        return { project: result, report: { reusedImport: false, catalog: linked, notes } };
      };
      const answer = await withBackupAssetPublication(async () => {
        if (refs.images.size) return (await import('../mediaAssetIndex/db.js')).queueMediaIndexRefresh(() => withTransaction(commit));
        return withTransaction(commit);
      });
      emitRecordInvalidated('musicVideoProject', id);
      return answer;
    }, { signal });
  } catch (error) { if (error.code === 'INVALID_STORED_ZIP64') throw bad('Malformed or unsupported Music Video ZIP64'); throw error; }
}
