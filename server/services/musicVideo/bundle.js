/** Native Music Video bundle for footage and embedded code; imported source remains inert. */
import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { chmod, lstat, readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { PATHS, sha256File } from '../../lib/fileUtils.js';
import { withTransaction } from '../../lib/db.js';
import { isFileBackend } from '../../lib/pgFileFacade.js';
import { ServerError } from '../../lib/errorHandler.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { assertBundleMedia, restampRetainedMedia, sendStagedBundle, withStagedBundleExport } from '../../lib/projectBundles/stagedBundleExport.js';
import { stageStoredBundle } from '../../lib/projectBundles/stageStoredBundle.js';
import { stableImportId } from '../../lib/projectBundles/stableImportId.js';
import { exportSliceForRef } from '../catalogDB/facets.js';
import { getTrack } from '../tracks/index.js';
import { getInstanceId, UNKNOWN_INSTANCE_ID } from '../instanceIdentity.js';
import { getCollection, musicVideoCollectionId, musicVideoCollectionNameFor, ERR_NOT_FOUND } from '../mediaCollections.js';
import { sanitizeCollection } from '../mediaCollections/collectionStore.js';
import { HISTORY_UNCHANGED, mutateVideoHistory, readHistorySnapshot } from '../videoGen/history.js';
import { autoSubscribeRecordToAllPeers, emitRecordInvalidated, emitRecordUpdated } from '../sharing/recordEvents.js';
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
import { assertSupportedMusicVideoBundle, collectMusicVideoReferences, remapMusicVideoReferences } from './bundleReferences.js';
import { omitFromMusicVideoBundle, withoutVocalStem } from './bundleOmissions.js';
import { carriedMediaRefs, devFilePath, musicVideoSoundTrackIds, rebindSong, rehomeDevArtifacts, remapCarried } from './bundleCarried.js';
import { normalizeAudioLayers } from './audioLayers.js';
import { normalizeSoundBed } from './soundBed.js';
import { resolveDevArtifactFile } from './devArtifactStore.js';
import { shotCodeDir, walkShotCode } from './shotCodeStore.js';
import { validateMusicVideoBundle } from './bundleManifest.js';
import { documentFileSizes, pruneDocumentAliases, remapDocumentDirectories, snapshotDocuments, validateGeneratedIndexes } from './bundles/documents.js';
import { assertInsideWithoutSymlinks } from '../film/workspace.js';
import { publishWorkspace } from '../film/bundleWorkspace.js';
import { songSourceFilename } from '../../lib/musicVideo/musicVideoSongSource.js';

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

const hasDocumentVersions = project => !!(project.composition?.mode === 'document' || project.composition?.document || project.composition?.documentDraft);

/** Library tracks the sound bed and cold open name. A track that is gone is cleared from the copy and listed. */
async function planSoundTracks(project, omitted) {
  const next = { ...project, soundBed: normalizeSoundBed(project.soundBed) };
  // A bed naming the song itself mixes nothing.
  if (!next.soundBed || next.soundBed.trackId === project.trackId) delete next.soundBed;
  const soundTracks = [], gone = new Set();
  for (const trackId of musicVideoSoundTrackIds(next)) {
    const track = await getTrack(trackId);
    if (track && !track.deletedAt && track.audioFilename) soundTracks.push({ trackId, title: String(track.title || 'Sound').slice(0, 200), filename: track.audioFilename });
    else gone.add(trackId);
  }
  if (gone.has(next.soundBed?.trackId)) { delete next.soundBed; omitted.push('Sound bed (its track is missing)'); }
  const layersOf = scene => (Array.isArray(scene.preMusic?.layers) ? scene.preMusic.layers : []);
  if (next.scenes.some(scene => layersOf(scene).some(layer => gone.has(layer?.trackId)))) {
    omitted.push('Cold-open sound layers whose track is missing');
    next.scenes = next.scenes.map(scene => (layersOf(scene).length
      ? { ...scene, preMusic: { ...scene.preMusic, layers: layersOf(scene).filter(layer => !gone.has(layer?.trackId)) } } : scene));
  }
  return { project: next, soundTracks };
}

/** Name each development version's source file and point the exported record at this project's own folder. */
function planDevFiles(project) {
  if (!project.devArtifacts?.length) return { project, devSources: [] };
  const devSources = [];
  const invalid = () => conflict('A Music Video development artifact has an invalid file');
  for (const artifact of project.devArtifacts) {
    if (!Array.isArray(artifact?.versions) || !artifact.versions.length || typeof artifact.file !== 'string') throw invalid();
    for (const version of artifact.versions) {
      const path = devFilePath(artifact, version), source = path && resolveDevArtifactFile(version.file);
      if (!source) throw invalid();
      devSources.push({ path, source });
    }
  }
  return { project: { ...project, devArtifacts: rehomeDevArtifacts(project.devArtifacts, project.id) }, devSources };
}

/** Every folder on the way to the files, for a workspace that lists them. */
const foldersOf = files => [...new Set(files.flatMap(({ path }) => path.split('/').slice(0, -1).map((_, index, names) => names.slice(0, index + 1).join('/'))))];

const regularFile = async (path, label) => {
  const info = await lstat(path).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!info?.isFile()) throw conflict(`A referenced media file is missing (${label})`);
  return info;
};

/**
 * Everything that decides whether a project exports and what it leaves out. The export and its check
 * both run this, so they cannot disagree. It reads records and file metadata only: nothing is copied.
 */
async function planMusicVideoExport(id, { missingStatus } = {}) {
  const source = await requireSource(id);
  assertSupportedMusicVideoBundle(source);
  const stripped = omitFromMusicVideoBundle(source), omitted = stripped.omitted;
  let project = stripped.project;
  if (project.audioLayers !== undefined) project.audioLayers = normalizeAudioLayers(project.audioLayers);
  const isGone = async (area, filename) => !isFilmBundleAssetName(area, filename)
    || !await lstat(join(PATHS[area], filename)).then(info => info.isFile(), () => false);
  if (project.vocalStemFilename && await isGone('music', project.vocalStemFilename)) {
    project = withoutVocalStem(project);
    omitted.push('Vocal stem (its file is missing)');
  }
  const cover = project.publishKit?.coverArt;
  if (cover?.filename && await isGone('videoThumbnails', cover.filename)) {
    const { coverArt: _coverArt, ...kit } = project.publishKit;
    project.publishKit = kit;
    omitted.push('Publish kit cover art (its file is missing)');
  }
  const planned = await planSoundTracks(project, omitted);
  const { devSources, project: rehomed } = planDevFiles(planned.project), { soundTracks } = planned;
  project = hasDocumentVersions(rehomed) ? pruneDocumentAliases(rehomed) : rehomed;
  const collection = await getCollection(musicVideoCollectionId(id)).catch(error => { if (error.code === ERR_NOT_FOUND) return null; throw error; });
  const catalog = await exportSliceForRef('music-video', id), allHistory = await readHistorySnapshot();
  const refs = collectMusicVideoReferences(project, collection, allHistory);
  const history = allHistory.filter(row => refs.videos.has(row?.id));
  const shotsOf = (kind, ref) => [...new Set(projectTakeAssets(project).filter(asset => asset.kind === kind && asset.ref === ref).map(asset => asset.sceneId))]
    .map(sceneId => `Shot ${project.scenes.findIndex(scene => scene.sceneId === sceneId) + 1}`).join(', ') || undefined;
  const known = new Set(history.map(row => row.id));
  const deletedVideos = [...refs.videos].filter(ref => !known.has(ref)).map(ref => ({ filename: `deleted video ${ref}`, use: shotsOf('video', ref) }));
  for (const row of history) if (row.musicVideo?.sourceImageId) refs.images.add(row.musicVideo.sourceImageId);
  let audio = null;
  if (project.trackId) {
    const track = await getTrack(project.trackId);
    if (!track || track.deletedAt || !track.audioFilename) throw conflict('The linked Music Video track is unavailable');
    // The package holds the song this video plays, so its track record names that file.
    const filename = songSourceFilename(project, track);
    if (!filename) throw conflict('The take this Music Video plays is no longer on its track');
    audio = { filename, track: { ...track, audioFilename: filename } };
  } else if (project.uploadedAudioFilename) audio = { filename: project.uploadedAudioFilename, track: null };
  const references = [];
  if (audio) references.push({ use: 'song', area: 'music', filename: audio.filename });
  for (const filename of refs.images) references.push({ use: shotsOf('image', filename), area: 'images', filename });
  for (const row of history) {
    references.push({ use: shotsOf('video', row.id), area: 'videos', filename: row.filename });
    if (row.thumbnail) references.push({ use: `thumbnail of ${row.filename}`, area: 'videoThumbnails', filename: row.thumbnail });
  }
  for (const item of catalog.ingredients) for (const media of item.media) {
    const area = filmBundleMediaAreas[media.kind];
    if (!area) throw conflict('Unsupported Music Video Catalog media');
    references.push({ use: `Catalog entry ${item.name}`, area, filename: media.mediaKey });
  }
  for (const item of project.bundleImport?.media ?? []) {
    if (!item || !/^[a-f0-9]{64}$/.test(item.sha256 ?? '') || !Number.isSafeInteger(item.size)) throw conflict('Invalid retained Music Video provenance');
    references.push({ use: 'kept from the imported bundle', area: item.area, filename: item.localFilename, expectedSha: item.sha256, expectedSize: item.size, provenance: item.provenance });
  }
  // A vocal stem or cover that is gone was left out above, so a missing carried file is an audio layer.
  references.push(...carriedMediaRefs(project).map(ref => ({ use: 'audio layer', ...ref })), ...soundTracks.map(track => ({ use: `sound ${track.title}`, area: 'music', filename: track.filename })));
  if (references.some(ref => !isFilmBundleAssetName(ref.area, ref.filename))) throw conflict('Unsafe or unsupported Music Video media filename');
  await assertBundleMedia([...deletedVideos, ...references.map(({ area, filename, use }) => ({ path: join(PATHS[area], filename), filename, use })),
    ...devSources.map(file => ({ path: file.source, filename: file.path, use: 'development file' }))], { status: missingStatus });

  // Validate the manifest now, with stand-in digests, so a refusal does not wait for the media copy.
  const standIn = key => createHash('sha256').update(key).digest('hex');
  const assets = new Map();
  for (const ref of references) {
    const key = keyOf(ref.area, ref.filename);
    const prior = assets.get(key);
    if (prior) {
      // A retained entry also names this file: validate against the digest it recorded.
      if (ref.expectedSha) Object.assign(prior, { sha256: ref.expectedSha, size: ref.expectedSize });
      continue;
    }
    const info = await regularFile(join(PATHS[ref.area], ref.filename), ref.filename);
    assets.set(key, { area: ref.area, filename: ref.filename, sha256: ref.expectedSha ?? standIn(key), size: ref.expectedSize ?? info.size });
  }
  const packed = [...assets.values()].map(({ area, filename, size }) => ({ path: join(PATHS[area], filename), size }));
  const planFiles = async (sources, folder) => {
    const files = [];
    for (const file of sources) {
      await assertInsideWithoutSymlinks(PATHS.data, file.source);
      const { size } = await regularFile(file.source, file.path);
      files.push({ path: file.path, sha256: standIn(`${folder}/${file.path}`), size, ...(file.executable ? { executable: true } : {}) });
      packed.push({ path: file.source, size });
    }
    return files;
  };
  const codeSources = (await walkShotCode(id)).map(({ path, absolute, revision, executable }) => ({ path, source: absolute, revision, executable }));
  const devFiles = await planFiles(devSources, 'dev'), codeFiles = await planFiles(codeSources, 'code');
  if (hasDocumentVersions(project)) packed.push(...await documentFileSizes(project));
  const version = codeFiles.length ? 4 : omitted.length || soundTracks.length || devFiles.length || project.soundBed || project.audioLayers?.length || project.vocalStemFilename || project.excerpts?.length
    || project.devArtifacts?.length || project.publishKit ? 3 : hasDocumentVersions(project) ? 2 : 1;
  const manifest = { format: 'portos.music-video.bundle', version,
    ...(version >= 3 ? { omitted, ...(soundTracks.length ? { soundTracks } : {}), ...(devFiles.length ? { devFiles } : {}), ...(codeFiles.length ? { codeFiles } : {}) } : {}),
    project: JSON.parse(JSON.stringify(project)), collection, catalog, history, audio, assets: [...assets.values()] };
  catalogMediaPlan(catalog, validateMusicVideoBundle(manifest, { structureOnly: true }).assets, { preserveIdentity: true });
  return { source, project, omitted, manifest, references, devSources, codeSources, packed, collection, catalog, history };
}

/** The bytes the ZIP will hold. It stores identical files once, so files of the same size are compared by digest. */
async function storedBytes(files) {
  let total = 0;
  for (const [size, group] of Map.groupBy(files, file => file.size)) {
    const digests = new Set();
    if (group.length > 1) for (const { path } of group) digests.add(await sha256File(path));
    total += size * (digests.size || 1);
  }
  return total;
}

export async function checkMusicVideoBundle(id) {
  const { omitted, packed } = await planMusicVideoExport(id, { missingStatus: 409 });
  return { ok: true, omitted, sizeBytes: await storedBytes(packed) };
}

export async function streamMusicVideoBundle(id, res, { signal, omitLocations } = {}) {
  return withStagedBundleExport(async ({ snapshot }) => {
    const plan = await planMusicVideoExport(id);
    const { source, project, references, collection, catalog, history } = plan;
    const assets = [], contents = new Map(), byName = new Map();
    const assertRetained = (ref, { sha256, size }) => {
      if (ref.expectedSha && (sha256 !== ref.expectedSha || size !== ref.expectedSize)) throw conflict('Retained Music Video media changed');
    };
    for (const ref of references) {
      const key = keyOf(ref.area, ref.filename), prior = byName.get(key);
      if (prior) {
        assertRetained(ref, prior.source);
        if (ref.provenance !== undefined) prior.asset.provenance = ref.provenance;
        continue;
      }
      const staged = await snapshot(join(PATHS[ref.area], ref.filename));
      assertRetained(ref, staged.source);
      const provenance = ref.provenance ?? (ref.area === 'images' ? await imageSidecars(ref.filename, snapshot) : undefined);
      const asset = { area: ref.area, filename: ref.filename, sha256: staged.sha256, size: staged.size, ...(provenance === undefined ? {} : { provenance }) };
      assets.push(asset); byName.set(key, { asset, source: staged.source }); contents.set(staged.sha256, staged.path);
    }
    const stageFiles = async (sources) => {
      const files = [];
      for (const file of sources) {
        const staged = await snapshot(file.source);
        files.push({ path: file.path, sha256: staged.sha256, size: staged.size, ...(file.executable ? { executable: true } : {}) });
        contents.set(staged.sha256, staged.path);
      }
      return files;
    };
    const devFiles = await stageFiles(plan.devSources), codeFiles = await stageFiles(plan.codeSources);
    const docSnapshot = hasDocumentVersions(project) ? await snapshotDocuments(project, snapshot, { signal }) : null;
    if (docSnapshot) for (const [digest, path] of docSnapshot.contents) contents.set(digest, path);
    const { bundleImport } = plan.manifest.project;
    const packedProject = { ...plan.manifest.project,
      ...(bundleImport?.media ? { bundleImport: { ...bundleImport, media: restampRetainedMedia(bundleImport.media, assets) } } : {}) };
    const manifest = { ...plan.manifest, project: packedProject, assets, ...(devFiles.length ? { devFiles } : {}), ...(codeFiles.length ? { codeFiles } : {}), ...(docSnapshot ? { documents: docSnapshot.documents } : {}) };
    validateMusicVideoBundle(manifest);
    if (!isDeepStrictEqual(await requireSource(id), source)) throw conflict('Music Video changed during export');
    if (!isDeepStrictEqual((await walkShotCode(id)).map(file => file.revision), plan.codeSources.map(file => file.revision))) throw conflict('Music Video code changed during export');
    const afterCatalog = await exportSliceForRef('music-video', id);
    if (!isDeepStrictEqual(afterCatalog.ingredients, catalog.ingredients)) throw conflict('Music Video Catalog changed during export');
    const afterCollection = await getCollection(musicVideoCollectionId(id)).catch(error => { if (error.code === ERR_NOT_FOUND) return null; throw error; });
    if (!isDeepStrictEqual(afterCollection, collection)) throw conflict('Music Video collection changed during export');
    const allAfterHistory = await readHistorySnapshot();
    const afterRefs = collectMusicVideoReferences(project, collection, allAfterHistory);
    const afterHistory = allAfterHistory.filter(row => afterRefs.videos.has(row?.id));
    if (!isDeepStrictEqual(afterHistory, history)) throw conflict('Music Video history changed during export');
    await sendStagedBundle(res, { manifest, contents, filename: 'portos-music-video.zip', signal });
  }, { signal, omitLocations });
}

/** Add the packaged library tracks under installation-scoped ids, in the project's own transaction. */
async function restoreSoundTracks(soundTracks, { stableId, published, client, timestamp }) {
  const trackIds = new Map(), created = [];
  if (!soundTracks.length) return { trackIds, created };
  const { insertBundleTrack } = await import('../tracks/db.js');
  for (const source of soundTracks) {
    const id = `track-${stableId('track', source.trackId)}`;
    const result = await insertBundleTrack(client, { id, title: source.title || 'Sound', audioFilename: published.get(keyOf('music', source.filename)).filename }, timestamp);
    if (!result.ok) throw conflict('Music Video sound track conflicts with an existing track');
    if (result.created) created.push(id);
    trackIds.set(source.trackId, id);
  }
  return { trackIds, created };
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
  return stageStoredBundle(path, { label: 'Music Video', signal, parseManifest: validateMusicVideoBundle, digestsOf: plan => plan.digests,
    validateBeforeExtract: plan => ({ ...plan, mediaBySource: catalogMediaPlan(plan.catalog, plan.assets, { preserveIdentity: true }) }) }, async (plan, { archiveHash, sources }) => {
    const { project, collection, catalog, history, audio, refs, assets, items, mediaBySource } = plan;
    const documents = plan.manifest.documents || [], soundTracks = plan.manifest.soundTracks || [], { devFiles, codeFiles } = plan.carried;
    const documentManifests = documents.length ? await validateGeneratedIndexes(project, documents, sources) : [];
    const instance = await getInstanceId();
    if (!instance || instance === UNKNOWN_INSTANCE_ID) throw conflict('Installation identity is unavailable');
    const stableId = stableImportId('portos-music-video-v1', instance, archiveHash);
    const id = `mv-${stableId('project')}`;
    const documentMap = new Map(documents.map(doc => [doc.directory, `music-video/${id}/composition/doc-${stableId('document', doc.directory)}`]));
    const documentAliases = Object.fromEntries([
      ...Object.entries(project.bundleImport?.documentAliases || {}).map(([source, current]) => [source, documentMap.get(current)]),
      ...documentMap,
    ]);
    if (Object.keys(documentAliases).length > 4096 || Object.values(documentAliases).some(value => !value)) throw bad('Music Video document provenance exceeds its limits');
    const sourceTime = Date.parse(project.createdAt), timestamp = Number.isFinite(sourceTime) && sourceTime >= 0 && sourceTime < 8e15 ? new Date(sourceTime).toISOString() : '2000-01-01T00:00:00.000Z';
    let createdTracks = [];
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
      if (devFiles.length) await publishWorkspace(join(PATHS.data, 'music-video', id, 'dev'),
        { exists: true, directories: [...new Set(devFiles.map(file => file.path.split('/')[0]))], files: devFiles }, sources, { conflict });
      if (codeFiles.length) await publishWorkspace(shotCodeDir(id), { exists: true, directories: foldersOf(codeFiles), files: codeFiles }, sources, { conflict });
      for (const file of codeFiles) if (file.executable) await chmod(join(shotCodeDir(id), ...file.path.split('/')), 0o755);
      const sound = await restoreSoundTracks(soundTracks, { stableId, published, client, timestamp });
      createdTracks = sound.created;
      const linked = await linkFilmBundleCatalog(id, items, { refKind: 'music-video', mediaBySource, client });
      const videos = await publishMusicVideoHistory(history, published, stableId, id, project.id, timestamp);
      const imageMap = new Map([...refs.images].map(name => [name, published.get(keyOf('images', name))?.filename]));
      const identityMap = new Map(linked.map(entry => [entry.sourceId, entry.targetId]));
      // Cleared again here: the manifest is untrusted, and earlier bundle versions carried some of this state.
      const cleared = omitFromMusicVideoBundle(remapMusicVideoReferences(project, { images: imageMap, videos, catalog: identityMap }));
      const carried = remapCarried(cleared.project, { projectId: id, trackIds: sound.trackIds, localName: (area, name) => published.get(keyOf(area, name)).filename });
      const mapped = remapDocumentDirectories(carried, documentMap);
      const omitted = [...new Set([...(plan.manifest.omitted || []), ...cleared.omitted])];
      // Layer, stem, sound and cover files can be removed or replaced later, so they are not pinned as retained media.
      const pinned = new Set([...refs.images].map(name => keyOf('images', name)));
      for (const row of history) { pinned.add(keyOf('videos', row.filename)); if (row.thumbnail) pinned.add(keyOf('videoThumbnails', row.thumbnail)); }
      const releasable = new Set(plan.carried.media.map(ref => keyOf(ref.area, ref.filename)).filter(key => !pinned.has(key)));
      if (audio) releasable.delete(keyOf('music', audio.filename));
      const basePool = collection || fallbackCollection(project, refs, timestamp);
      const pool = basePool && completeCollection(project, basePool, history, timestamp);
      if (!pool) throw bad('Music Video pool cannot be restored');
      await publishFilmCollection(pool, musicVideoCollectionId(id), published, client, videos);
      if (imageMap.size) {
        const [{ insertImagesIfAbsentBatch }, { imageToRow }] = await Promise.all([import('../mediaAssetIndex/db.js'), import('../mediaAssetIndex/logic.js')]);
        const imageRows = [...new Set(imageMap.values())].map(filename => imageToRow({ filename, path: `/data/images/${filename}`, createdAt: timestamp, musicVideoImportProjectId: id }));
        await insertImagesIfAbsentBatch(imageRows, client);
      }
      const notes = ['The packaged soundtrack is attached locally; any source track link and project lineage are retained as provenance.',
        'Source image metadata and video history are retained as provenance; verify reused Catalog references before rendering again.'];
      // The code behind the shots asks for no trust: a bundle is the owner's own backup (docs/SECURITY_RISK_ASSESSMENT.md),
      // and nothing runs it before someone here reads its command and presses Render in Trusted local.
      const requiresCodeTrust = ['code', 'document'].includes(mapped.composition?.mode) || !!mapped.composition?.codeVideo || !!mapped.composition?.document || !!mapped.composition?.documentDraft;
      const songFilename = audio ? published.get(keyOf('music', audio.filename)).filename : null;
      const result = { ...mapped, ...(audio ? rebindSong(mapped, audio.filename, songFilename) : {}), id, parentProjectId: null, rootProjectId: null, trackId: null,
        ...(requiresCodeTrust ? { importedCodeInert: true } : {}),
        uploadedAudioFilename: songFilename,
        bundleImport: { archiveSha256: archiveHash, instanceId: instance, requiresCodeTrust, ...(documents.length ? { documentAliases } : {}), sourceProject: project, sourceCatalog: catalog,
          sourceHistory: history, sourceCollection: collection, sourceAudio: audio, catalogReport: linked, notes,
          ...(omitted.length ? { omitted } : {}),
          media: [...assets.values()].filter(asset => !releasable.has(keyOf(asset.area, asset.filename))).map(asset => ({ ...asset, localFilename: published.get(keyOf(asset.area, asset.filename)).filename })) } };
      if (documentManifests.length) {
        const { basisFor, matchesBasis, matchesStructuralBasis } = await import('./composition/documentGeneration.js');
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
    // The invalidation carries no write origin, so the importing tab refetches its list too.
    for (const trackId of createdTracks) {
      emitRecordUpdated('track', trackId);
      autoSubscribeRecordToAllPeers('track', trackId).catch(() => {});
    }
    emitRecordInvalidated('musicVideoProject', id);
    emitRecordUpdated('musicVideoProject', id);
    autoSubscribeRecordToAllPeers('musicVideoProject', id).catch(() => {});
    autoSubscribeRecordToAllPeers('mediaCollection', musicVideoCollectionId(id)).catch(() => {});
    return answer;
  });
}
