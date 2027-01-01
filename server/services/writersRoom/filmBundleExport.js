/** Snapshot a Writers Room Film work, its draft versions, Catalog slice and referenced media. */
import { stripLocalFilmAudioCandidates } from '../../lib/syncWire.js';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { isUtf8 } from 'node:buffer';
import { basename, extname, join } from 'node:path';
import { PATHS } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { isFilmPosterFile } from '../../lib/writersRoomValidation.js';
import { filmCreditsImages, filmScript } from '../../lib/film/filmScript.js';
import { trackFilenames } from '../../lib/film/soundtrack/takes.js';
import { getWork } from './local.js';
import { queueWorkWrite, wrDraftPath } from './_shared.js';
import { listCharacters } from './characters.js';
import { listPlaces } from './places.js';
import { listObjects } from './objects.js';
import { exportSliceForRef } from '../catalogDB/facets.js';
import { FILM_BUNDLE_MAX_BYTES, isFilmBundleAssetName, validateFilmBundleEnvelope, writeFilmBundleArchive } from './filmBundleArchive.js';
import { FILM_PICTURE_AREAS, filmBibleMedia, filmBundleMediaAreas, filmBundleRatings, filmFinishingPictures, filmTakeReferences } from './filmBundleReferences.js';
import { planFilmBundleImport, planFilmBundleManifest } from './filmBundleImportPlan.js';
import { filmPortability } from '../../lib/projectBundles/portability.js';
import { assertBundleMedia, restampRetainedMedia, sendStagedBundle, withStagedBundleExport } from '../../lib/projectBundles/stagedBundleExport.js';

const DEFAULT_CONCURRENCY = 8;
const MAX_MEDIA_BYTES = FILM_BUNDLE_MAX_BYTES - 4 * 1024 * 1024;
const STREAM_MAX_MEDIA_BYTES = 100 * 1024 ** 3;
const fail = (message, status = 409) => new ServerError(message, { status, code: 'FILM_BUNDLE_EXPORT' });
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

function createByteBudget(limit) {
  let reserved = 0;
  return {
    reserve(bytes) {
      if (!Number.isSafeInteger(bytes) || bytes < 0 || reserved + bytes > limit) throw fail('Film bundle exceeds its current size limit', 413);
      reserved += bytes;
    },
    release(bytes) {
      reserved -= bytes;
    },
  };
}

async function readFileSnapshot(path, limit, { optional = false, signal, budget } = {}) {
  signal?.throwIfAborted();
  const before = await lstat(path).catch(error => {
    if (error.code === 'ENOENT' && optional) return null;
    if (error.code === 'ENOENT') throw fail(`A referenced Film file is missing: ${basename(path)}`);
    throw error;
  });
  if (!before) return null;
  if (!before.isFile()) throw fail('A referenced Film file is not a regular file');
  budget?.reserve(before.size);
  try {
    signal?.throwIfAborted();
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(error => {
      if (error.code === 'ENOENT' && optional) return null;
      if (error.code === 'ENOENT') throw fail(`A referenced Film file is missing: ${basename(path)}`);
      throw error;
    });
    if (!handle) {
      budget?.release(before.size);
      return null;
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.ino !== before.ino || stat.dev !== before.dev || (budget && stat.size !== before.size)) throw fail('A referenced Film file changed');
      if (!budget && stat.size > limit) throw fail('Film bundle exceeds its current size limit', 413);
      const buffer = Buffer.alloc(stat.size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        signal?.throwIfAborted();
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      const after = await handle.stat();
      if (offset !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) throw fail('A referenced Film file changed during export');
      return buffer.subarray(0, offset);
    } finally { await handle.close(); }
  } catch (error) {
    budget?.release(before.size);
    throw error;
  }
}

async function pictureArea(filename) {
  for (const area of FILM_PICTURE_AREAS) {
    if (await lstat(join(PATHS[area], filename)).then(info => info.isFile(), () => false)) return area;
  }
  return null;
}

/** Phase 1: snapshot work metadata, drafts, and deduplicated media references under `queueWorkWrite`. */
async function snapshotFilmWork(workId, { signal, concurrency }) {
  return queueWorkWrite(workId, async () => {
    signal?.throwIfAborted();
    const work = stripLocalFilmAudioCandidates(await getWork(workId));
    if (work.timelineImport) throw fail('This edit-first Film uses local timeline lanes. Export its rendered MP4; editable Film bundles do not yet include the timeline.', 422);
    if (!Array.isArray(work.drafts) || !work.drafts.length || work.drafts.length > 200) throw fail('Film needs between 1 and 200 draft versions');
    const { posterFile, filmIngredientRatings, ...workDetails } = work;

    const loadCollectionAndVideos = async () => {
      const collections = work.mediaCollectionId ? await import('../mediaCollections.js') : null;
      const collection = collections ? await collections.getCollection(work.mediaCollectionId).catch(error => {
        if (error.code === collections.ERR_NOT_FOUND) throw fail('The Film work collection is missing');
        throw error;
      }) : null;
      const videoHistory = [], deletedVideos = [];
      if (collection?.items.some(item => item.kind === 'video')) {
        const { readHistorySnapshot } = await import('../videoGen/history.js');
        const historyById = new Map();
        for (const row of await readHistorySnapshot()) {
          if (row?.id !== undefined && !historyById.has(row.id)) historyById.set(row.id, row);
        }
        for (const item of collection.items.filter(item => item.kind === 'video')) {
          const row = historyById.get(item.ref) ?? null;
          if (!row) { deletedVideos.push({ filename: `deleted video ${item.ref}`, use: 'media collection of the film' }); continue; }
          if (!isFilmBundleAssetName('videos', row.filename)
            || (row.thumbnail != null && row.thumbnail !== '' && !isFilmBundleAssetName('videoThumbnails', row.thumbnail))) throw fail('A Film collection video history record is unsafe', 422);
          videoHistory.push(row);
        }
      }
      return { collection, videoHistory, deletedVideos };
    };

    const [{ collection, videoHistory, deletedVideos }, catalog, characters, places, objects, poster] = await Promise.all([
      loadCollectionAndVideos(),
      exportSliceForRef('work', workId),
      listCharacters(workId),
      listPlaces(workId),
      listObjects(workId),
      // A poster whose file is gone is left out of the bundle rather than failing the export.
      isFilmPosterFile(posterFile) ? lstat(join(PATHS.images, posterFile)).then(info => info.isFile(), () => false) : false,
    ]);
    const bibles = { characters, places, objects };

    const draftSnapshots = await mapWithConcurrency(work.drafts, concurrency, async draft => {
      signal?.throwIfAborted();
      const bytes = await readFileSnapshot(wrDraftPath(workId, draft.id), 5_000_000, { signal });
      if (!isUtf8(bytes) || (draft.contentHash && sha(bytes) !== draft.contentHash)) throw fail('A Film draft is invalid or changed during export');
      const body = bytes.toString('utf8');
      const version = draft.label || draft.id, { scenes } = filmScript(body);
      const takes = filmTakeReferences(body).map(take => {
        const shot = scenes.find(scene => scene.takes.some(item => item.filename === take.filename));
        return { ...take, use: `take${shot ? ` of shot ${shot.sceneId}` : ''} in ${version}` };
      });
      const creditsImages = filmCreditsImages(body);
      const soundtrack = (draft.soundtrack?.tracks ?? []).flatMap(track =>
        trackFilenames(track).map(filename => ({ use: `soundtrack of ${version}`, area: 'music', filename })),
      );
      return { id: draft.id, body, version, takes, creditsImages, soundtrack };
    });

    // Like the poster, a picture already gone is left out: the rendered card still plays.
    const uniqueCreditFiles = [...new Set(draftSnapshots.flatMap(draft => draft.creditsImages.map(({ file }) => file)))];
    const presentCreditFiles = new Map(await mapWithConcurrency(uniqueCreditFiles, concurrency, async file => {
      signal?.throwIfAborted();
      return [file, await lstat(join(PATHS.images, file)).then(info => info.isFile(), () => false)];
    }));

    const drafts = [];
    const references = [];
    if (poster) references.push({ area: 'images', filename: posterFile });
    for (const item of collection?.items ?? []) if (item.kind === 'image') references.push({ use: 'media collection of the film', area: 'images', filename: item.ref });
    for (const row of videoHistory) {
      references.push({ use: 'media collection of the film', area: 'videos', filename: row.filename });
      if (row.thumbnail) references.push({ use: `thumbnail of ${row.filename}`, area: 'videoThumbnails', filename: row.thumbnail });
    }
    for (const entry of Object.values(bibles).flat()) {
      filmBibleMedia(entry, filename => { references.push({ use: `picture of ${entry.name}`, area: 'imageRefs', filename }); return filename; });
    }
    for (const draft of draftSnapshots) {
      drafts.push({ id: draft.id, body: draft.body });
      for (const take of draft.takes) references.push(take);
      for (const { shotId, file, use } of draft.creditsImages) {
        if (presentCreditFiles.get(file)) references.push({ use: `credits ${use} of shot ${shotId} in ${draft.version}`, area: 'images', filename: file });
      }
      for (const trackRef of draft.soundtrack) references.push(trackRef);
    }
    for (const ingredient of catalog.ingredients) for (const media of ingredient.media ?? []) {
      const area = filmBundleMediaAreas[media.kind];
      if (!area) throw fail(`Unsupported Catalog media kind: ${media.kind}`, 422);
      references.push({ use: `Catalog entry ${ingredient.name}`, area, filename: media.mediaKey });
    }
    if (work.filmBundle !== undefined) {
      if (!Array.isArray(work.filmBundle?.media) || work.filmBundle.media.length > 4096) throw fail('Imported Film provenance is invalid', 422);
      for (const asset of work.filmBundle.media) {
        if (!asset || !isFilmBundleAssetName(asset.area, asset.localFilename) || !/^[a-f0-9]{64}$/.test(asset.sha256 ?? '')
          || !Number.isSafeInteger(asset.size) || asset.size < 0) throw fail('Imported Film media provenance is invalid', 422);
        references.push({ use: 'kept from the imported bundle', area: asset.area, filename: asset.localFilename, expectedSha: asset.sha256, expectedSize: asset.size,
          ...(Object.hasOwn(asset, 'provenance') ? { provenance: asset.provenance } : {}) });
      }
    }
    // Like the poster, a picked picture already gone is left out: renders skip it and name it.
    const listed = new Set(references.map(({ area, filename }) => `${area}\u0000${filename}`));
    const unlisted = new Set();
    const finishingPicks = work.drafts.flatMap(draft => filmFinishingPictures(draft.finishing).map(pick => ({ draft, ...pick })));
    // Versions repeat the same picks, so each name is looked up once.
    const uniqueFinishingFiles = [...new Set(finishingPicks.map(({ filename }) => filename))];
    const areas = new Map(await mapWithConcurrency(uniqueFinishingFiles, concurrency, async filename => {
      signal?.throwIfAborted();
      return [filename, await pictureArea(filename)];
    }));
    for (const { draft, shotId, filename } of finishingPicks) {
      const area = areas.get(filename);
      if (!area) continue;
      const key = `${area}\u0000${filename}`;
      if (!listed.has(key)) unlisted.add(key);
      references.push({ use: `reference of shot ${shotId} in ${draft.label || draft.id}`, area, filename });
    }
    if (references.some(({ area, filename }) => !isFilmBundleAssetName(area, filename))) throw fail('A Film media reference has an unsafe filename', 422);
    const byName = new Map();
    for (const reference of references) {
      const key = `${reference.area}\u0000${reference.filename}`;
      const prior = byName.get(key);
      if (prior && prior.expectedSha && reference.expectedSha && prior.expectedSha !== reference.expectedSha) throw fail('Imported Film media provenance conflicts', 422);
      byName.set(key, { ...prior, ...reference, ...(prior?.expectedSha && !reference.expectedSha ? { expectedSha: prior.expectedSha, expectedSize: prior.expectedSize } : {}),
        ...(prior?.provenance && !reference.provenance ? { provenance: prior.provenance } : {}) });
    }
    return {
      work, workDetails, posterFile, poster, filmIngredientRatings, collection, videoHistory, deletedVideos,
      catalog, bibles, drafts, references, unlisted, uniqueReferences: [...byName.values()],
    };
  });
}

async function readImageSidecar(filename, { signal } = {}) {
  const stem = filename.slice(0, -extname(filename).length);
  return await readFileSnapshot(join(PATHS.images, `${stem}.metadata.json`), 1024 * 1024, { optional: true, signal })
    ?? await readFileSnapshot(join(PATHS.images, `${filename}.metadata.json`), 1024 * 1024, { optional: true, signal });
}

/** Snapshot work state and obtain each media file from the selected staging strategy. */
async function collectFilmBundle(workId, readMedia, maxMediaBytes, missingStatus, { signal, concurrency = DEFAULT_CONCURRENCY, onStageError } = {}) {
  const snapshot = await snapshotFilmWork(workId, { signal, concurrency });
  const {
    work, workDetails, posterFile, poster, filmIngredientRatings, collection, videoHistory, deletedVideos,
    catalog, bibles, drafts, references, unlisted, uniqueReferences,
  } = snapshot;

  await assertBundleMedia(
    [...deletedVideos, ...references.map(({ area, filename, use }) => ({ path: join(PATHS[area], filename), filename, use }))],
    { status: missingStatus, concurrency, signal },
  );

  const budget = createByteBudget(maxMediaBytes);
  const stagedItems = await mapWithConcurrency(uniqueReferences, concurrency, async ({ area, filename, expectedSha, expectedSize, provenance }) => {
    try {
      signal?.throwIfAborted();
      const staged = await readMedia(join(PATHS[area], filename), { budget, signal });
      const { sha256, source } = staged;
      if (expectedSha && (source.sha256 !== expectedSha || source.size !== expectedSize)) throw fail('Retained Film media changed');
      const asset = { area, filename, sha256, size: staged.size };
      const sidecar = area === 'images' ? await readImageSidecar(filename, { signal }) : null;
      if (sidecar) {
        try { asset.provenance = JSON.parse(sidecar.toString('utf8')); } catch { throw fail('A Film image provenance sidecar is invalid'); }
      }
      if (provenance !== undefined) asset.provenance = provenance;
      return { asset, value: staged.value };
    } catch (error) {
      onStageError?.();
      throw error;
    }
  });

  const assets = [], contents = new Map();
  for (const { asset, value } of stagedItems) {
    assets.push(asset);
    contents.set(asset.sha256, value);
  }
  const ratings = filmBundleRatings(filmIngredientRatings, assets);
  // Older importers refuse media that nothing they read names. They do read the retained list, so pictures only
  // shot settings name are listed there too.
  const retained = [...restampRetainedMedia(work.filmBundle?.media ?? [], assets),
    ...assets.filter(asset => unlisted.has(`${asset.area}\u0000${asset.filename}`))
      .map(({ area, filename, sha256, size }) => ({ area, filename, localFilename: filename, sha256, size }))];
  const packedWork = { ...workDetails, ...(poster ? { posterFile } : {}), ...(ratings ? { filmIngredientRatings: ratings } : {}),
    ...(work.filmBundle || retained.length ? { filmBundle: { ...work.filmBundle, media: retained } } : {}) };
  return { manifest: { format: 'portos.film.bundle', version: 5, portability: filmPortability(), project: { work: packedWork, drafts, bibles, ...(collection ? { collection } : {}), ...(videoHistory.length ? { videoHistory } : {}) }, catalog, assets }, contents };
}

/** Legacy bounded ZIP for existing API callers. */
export async function exportFilmBundle(workId, { maxMediaBytes = MAX_MEDIA_BYTES, concurrency = DEFAULT_CONCURRENCY, signal } = {}) {
  const stageAbort = new AbortController();
  const stageSignal = signal ? AbortSignal.any([signal, stageAbort.signal]) : stageAbort.signal;
  const { manifest, contents } = await collectFilmBundle(workId, async (path, { budget, signal: itemSignal }) => {
    const value = await readFileSnapshot(path, maxMediaBytes, { budget, signal: itemSignal });
    const source = { size: value.length, sha256: sha(value) };
    return { value, ...source, source };
  }, maxMediaBytes, 409, { signal: stageSignal, concurrency, onStageError: () => stageAbort.abort() });
  const zip = writeFilmBundleArchive(manifest, contents);
  const plan = planFilmBundleImport(zip);
  const { validateFilmBundleForRestore } = await import('./filmBundleImport.js');
  validateFilmBundleForRestore(plan);
  return zip;
}

/** Stage an immutable snapshot, validate it, then stream its ZIP64 bytes. */
export async function streamFilmBundle(workId, res, { signal, omitLocations, maxMediaBytes = STREAM_MAX_MEDIA_BYTES, concurrency = DEFAULT_CONCURRENCY } = {}) {
  const stageAbort = new AbortController();
  const stageSignal = signal ? AbortSignal.any([signal, stageAbort.signal]) : stageAbort.signal;
  return withStagedBundleExport(async ({ snapshot }) => {
    const { manifest: raw, contents } = await collectFilmBundle(workId, async path => {
      const staged = await snapshot(path);
      return { value: staged.path, size: staged.size, sha256: staged.sha256, source: staged.source };
    }, maxMediaBytes, undefined, { signal: stageSignal, concurrency, onStageError: () => stageAbort.abort() });
    const manifest = validateFilmBundleEnvelope(raw, { staged: true });
    const plan = planFilmBundleManifest(manifest, contents);
    const { validateFilmBundleForRestore } = await import('./filmBundleImport.js');
    validateFilmBundleForRestore(plan);
    await sendStagedBundle(res, { manifest, contents, filename: 'portos-film.zip', signal });
  }, { signal: stageSignal, omitLocations, totalLimit: maxMediaBytes });
}
