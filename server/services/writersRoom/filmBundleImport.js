/** Import a validated Film bundle without replacing existing records or running source code. */
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ServerError } from '../../lib/errorHandler.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { withTransaction } from '../../lib/db.js';
import { isFileBackend } from '../../lib/pgFileFacade.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { writersRoomWorkUpdateSchema } from '../../lib/writersRoomValidation.js';
import { catalogMediaAttachSchema } from '../../lib/catalog/catalogValidation.js';
import { z } from '../../lib/schema/index.js';
import { renameFilmCreditsImages } from '../../lib/film/filmScript.js';
import { finishingWithDesignsOff } from '../../lib/film/title/titleDesign.js';
import { sanitizeBibleList } from '../../lib/story/storyBible.js';
import { planFilmBundleImport } from './filmBundleImportPlan.js';
import { filmBundleAssetLocalName, publishFilmBundleAssets } from './filmBundleAssets.js';
import { linkFilmBundleCatalog } from './filmBundleCatalogCommit.js';
import { FILM_PICTURE_AREAS, filmBibleMedia, filmBundleMediaAreas, filmBundleRatings, filmTakeReferences, remapFilmTakeReferences, renameFilmFinishingPictures } from './filmBundleReferences.js';
import { createImportedFilmWork } from './local.js';
import { getInstanceId, UNKNOWN_INSTANCE_ID } from '../instanceIdentity.js';
import { publishFilmCollection } from './filmBundleCollection.js';
import { autoSubscribeRecordToAllPeers } from '../sharing/recordEvents.js';
import { WRITERS_ROOM_WORK_KIND } from './syncLogic.js';
import { publishFilmBundleVideoHistory } from './filmBundleVideoHistory.js';
import { resolveFilmBundleLinks } from './filmBundle/links.js';

const fail = message => new ServerError(message, { status: 422, code: 'FILM_BUNDLE_UNSUPPORTED' });
const bibleKinds = [['characters', 'character', 'wr-char-'], ['places', 'place', 'wr-place-'], ['objects', 'object', 'wr-object-']];
const sourceKey = (area, filename) => `${area}\u0000${filename}`;
const metadataSchema = z.record(z.string(), z.unknown());

function mapBibleIds(value, ids, key = '') {
  if (key === 'ingredientId' && typeof value === 'string' && value) {
    if (!ids.has(value)) throw fail('Film bible refers to an absent Catalog identity');
    return ids.get(value);
  }
  if (Array.isArray(value)) return value.map(item => mapBibleIds(item, ids));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, mapBibleIds(item, ids, name)]));
  return value;
}

// Blocking names Catalog characters and places by id; an id this import did not link stays as is and reads as unresolved in Film.
function remapFilmPrevizIngredients(previz, ids) {
  const id = (value) => (value && ids.has(value) ? ids.get(value) : value);
  return {
    ...previz,
    cast: previz.cast.map((instance) => (instance.ingredientId ? { ...instance, ingredientId: id(instance.ingredientId) } : instance)),
    shots: Object.fromEntries(Object.entries(previz.shots).map(([shotId, shot]) => [shotId,
      shot.set?.kind === 'catalog' ? { ...shot, set: { ...shot.set, ingredientId: id(shot.set.ingredientId) } } : shot])),
  };
}

function validateBibles(bibles, catalogIds) {
  for (const [key, kind, idPrefix] of bibleKinds) {
    const sanitized = sanitizeBibleList(bibles[key], kind, { idPrefix, preserveTimestamps: true });
    if (!isDeepStrictEqual(sanitized, bibles[key])) throw fail(`Film ${key} data cannot be restored without loss`);
    // Prove all Catalog pointers are resolvable before publishing anything.
    mapBibleIds(bibles[key], catalogIds);
  }
}

function workStyle(work) {
  const patch = Object.fromEntries(['imageStyle', 'voiceExemplars', 'voiceAntiExemplars']
    .filter(key => work[key] !== undefined).map(key => [key, work[key]]));
  return validateRequest(writersRoomWorkUpdateSchema, patch);
}

export function catalogMediaPlan(catalog, assets, { preserveIdentity = false } = {}) {
  const bySource = new Map();
  for (const item of catalog.ingredients) {
    if (!bySource.has(item.id)) bySource.set(item.id, new Map());
    const media = bySource.get(item.id);
    for (const entry of item.media) {
      const asset = assets.get(sourceKey(filmBundleMediaAreas[entry.kind], entry.mediaKey));
      if (!asset) throw fail('A Catalog media asset is missing');
      const mediaKey = filmBundleAssetLocalName(asset, { preserveIdentity });
      const fields = validateRequest(catalogMediaAttachSchema, { mediaKey, kind: entry.kind, role: entry.role ?? null, caption: entry.caption ?? null });
      const metadata = validateRequest(metadataSchema, entry.metadata ?? {});
      const library = validateRequest(metadataSchema, entry.library ?? {});
      const value = { ...fields, sha256: asset.sha256, metadata, library };
      const key = `${entry.kind}\u0000${mediaKey}`;
      if (media.has(key) && !isDeepStrictEqual(media.get(key), value)) throw fail('Conflicting Catalog media metadata');
      media.set(key, value);
    }
  }
  for (const media of bySource.values()) {
    if ([...media.values()].filter(item => item.kind === 'portrait').length > 1) throw fail('Multiple Catalog portraits cannot be restored safely');
  }
  return new Map([...bySource].map(([id, media]) => [id, [...media.values()]]));
}

export function validateFilmBundleForRestore(plan) {
  const { project, catalog, items, assets } = plan;
  const sourceWork = project.work;
  const style = workStyle(sourceWork);
  // Two files with identical bytes may have different votes. Keep their identities in both Catalog and TAKE notes.
  const preserveIdentity = !!sourceWork.filmIngredientRatings;
  const mediaBySource = catalogMediaPlan(catalog, assets, { preserveIdentity });
  const sourceIds = new Map(items.map(item => [item.id, item.id]));
  validateBibles(project.bibles, sourceIds);
  return { style, mediaBySource, preserveIdentity };
}

/** All archive and record checks happen before the first file or Catalog write. */
export async function importFilmBundle(zip) {
  return importFilmBundlePlan(planFilmBundleImport(zip), createHash('sha256').update(zip).digest('hex'));
}

/** `plan` must contain completely verified media and the digest of the complete archive. */
export async function importFilmBundlePlan(plan, archiveHash) {
  if (!/^[a-f0-9]{64}$/.test(archiveHash ?? '')) throw fail('Film archive identity is missing');
  const { project, catalog, items, assets, bytesByHash } = plan;
  const sourceWork = project.work;
  const { style, mediaBySource, preserveIdentity } = validateFilmBundleForRestore(plan);
  const { links, notes: linkNotes } = await resolveFilmBundleLinks(sourceWork);
  const fileBackend = isFileBackend();
  if (fileBackend && project.videoHistory?.length) throw fail('Film collection video import requires PostgreSQL');
  const instanceId = fileBackend ? null : await getInstanceId();
  if (!fileBackend && (!instanceId || instanceId === UNKNOWN_INSTANCE_ID)) throw fail('This installation needs an identity before importing a Film bundle');
  const stableId = (kind, source = '') => {
    const value = createHash('sha256').update(JSON.stringify(['portos-film-import-v1', instanceId, archiveHash, kind, source])).digest('hex').slice(0, 32);
    return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
  };
  const workId = `wr-work-${fileBackend ? randomUUID() : stableId('work')}`;
  const draftIds = new Map(sourceWork.drafts.map(draft => [draft.id, `wr-draft-${fileBackend ? randomUUID() : stableId('draft', draft.id)}`]));
  const bodies = new Map(project.drafts.map(draft => [draft.id, draft.body]));
  const sourceTime = Date.parse(sourceWork.createdAt);
  const timestamp = !fileBackend && Number.isFinite(sourceTime) && sourceTime >= 0 && sourceTime < 8e15
    ? new Date(sourceTime).toISOString() : '2000-01-01T00:00:00.000Z';
  const answer = await withBackupAssetPublication(async () => {
    const commit = async client => {
      if (client) {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`portos:film-import:${workId}`]);
        const { readWork } = await import('./db.js');
        const previous = await readWork(workId, { client, includeDeleted: true });
        if (previous) {
          if (previous.deleted || previous.filmBundle?.archiveSha256 !== archiveHash || previous.filmBundle?.importInstanceId !== instanceId) {
            throw new ServerError('Film import identity conflicts with an existing work', { status: 409, code: 'FILM_BUNDLE_CONFLICT' });
          }
          return { work: previous, report: { catalog: previous.filmBundle.catalogReport, metadataRetained: previous.filmBundle.notes, reusedImport: true } };
        }
      }
      const initial = await linkFilmBundleCatalog(workId, items, { dryRun: true, client });
      const published = await publishFilmBundleAssets([...assets.values()], bytesByHash, { preserveIdentity });
      const linked = await linkFilmBundleCatalog(workId, items, { mediaBySource, client });
      const takeVideos = project.drafts.flatMap(draft => filmTakeReferences(draft.body))
        .filter(take => take.area === 'videos')
        .flatMap(take => published.get(sourceKey('videos', take.filename))?.filename ?? []);
      const videos = await publishFilmBundleVideoHistory(project.videoHistory, published, stableId, timestamp, takeVideos);
      const collection = await publishFilmCollection(project.collection, fileBackend ? randomUUID() : stableId('collection'), published, client, videos);
      const collectionId = collection?.id ?? null;
      if (client && collection?.items.some(item => item.kind === 'image')) {
        const [{ insertImagesIfAbsentBatch }, { imageToRow }] = await Promise.all([import('../mediaAssetIndex/db.js'), import('../mediaAssetIndex/logic.js')]);
        const imageRows = collection.items
          .filter(value => value.kind === 'image')
          .map(item => imageToRow({ filename: item.ref, path: `/data/images/${item.ref}`, createdAt: timestamp, filmImportWorkId: workId }));
        await insertImagesIfAbsentBatch(imageRows, client);
      }
      const identityMap = new Map(linked.map(item => [item.sourceId, item.targetId]));
      const bibles = Object.fromEntries(bibleKinds.map(([key]) => [key, filmBibleMedia(mapBibleIds(project.bibles[key], identityMap), filename => {
        const asset = published.get(sourceKey('imageRefs', filename));
        if (!asset) throw fail('A Film bible image is missing');
        return asset.filename;
      })]));
      // Pending generation tokens are retained in sourceBibles, not resumed.
      bibles.characters = bibles.characters.map(character => ({ ...character, referenceSheetRequests: {} }));
      const drafts = sourceWork.drafts.map((source, index) => {
        const id = draftIds.get(source.id);
        const body = renameFilmCreditsImages(remapFilmTakeReferences(bodies.get(source.id), published),
          filename => published.get(sourceKey('images', filename))?.filename ?? filename);
        const takeOf = filename => (published.get(sourceKey('videos', filename)) ?? published.get(sourceKey('images', filename)))?.filename ?? filename;
        const remapAudio = audio => ({ ...audio, filename: published.get(sourceKey('music', audio.filename)).filename,
          ...(audio.runwayCue ? { runwayCue: { ...audio.runwayCue, picture: audio.runwayCue.picture.map(shot => {
            const match = /^\/data\/(images|videos)\/([^/]+)$/.exec(shot.take);
            const mapped = match && published.get(sourceKey(match[1], match[2]));
            return mapped ? { ...shot, take: `/data/${match[1]}/${mapped.filename}` } : shot;
          }) } } : {}),
          ...(audio.followShots?.pieces ? { followShots: { pieces: audio.followShots.pieces.map(piece => (piece.take ? { ...piece, take: takeOf(piece.take) } : piece)) } } : {}) });
        const pictureOf = filename => FILM_PICTURE_AREAS.map(area => published.get(sourceKey(area, filename))).find(Boolean)?.filename ?? filename;
        const soundtrack = source.soundtrack ? { revision: fileBackend ? randomUUID() : stableId('soundtrack', source.id),
          tracks: source.soundtrack.tracks.map(track => ({ ...remapAudio(track), ...(track.takes ? { takes: track.takes.map(remapAudio) } : {}) })),
          ...(source.soundtrack.voices ? { voices: source.soundtrack.voices } : {}) } : undefined;
        return { id, label: source.label, contentFile: `drafts/${id}.md`, createdAt: fileBackend ? new Date().toISOString() : new Date(Date.parse(timestamp) + index).toISOString(),
          createdFromVersionId: source.createdFromVersionId ? draftIds.get(source.createdFromVersionId) : null,
          ...(source.referencedIngredientIds ? { referencedIngredientIds: source.referencedIngredientIds.map(item => identityMap.get(item)) } : {}),
          ...(soundtrack ? { soundtrack } : {}), ...(source.finishing ? { finishing: renameFilmFinishingPictures(finishingWithDesignsOff(source.finishing), pictureOf, takeOf) } : {}),
          ...(source.previz ? { previz: remapFilmPrevizIngredients(source.previz, identityMap) } : {}), body };
      });
      const media = [...assets.values()].map(asset => ({ ...asset, localFilename: published.get(sourceKey(asset.area, asset.filename)).filename }));
      const filmIngredientRatings = filmBundleRatings(sourceWork.filmIngredientRatings, media);
      const voiceBindings = project.bibles.characters.filter(character => character.voiceId).map(character => ({ characterId: character.id, voiceId: character.voiceId }));
      const provenance = { version: 1, sourceWork, sourceDrafts: project.drafts, sourceBibles: project.bibles, sourceCatalog: catalog, sourceCollection: project.collection ?? null,
        sourceVideoHistory: project.videoHistory ?? [], media, catalogReport: linked, voiceBindings, sourcePortability: plan.portability ?? null,
        ...(!fileBackend ? { archiveSha256: archiveHash, importInstanceId: instanceId } : {}),
        notes: [...linkNotes, 'External project links, live-mode settings and pending sheet requests are retained as source metadata and are not activated.',
          ...(project.collection ? ['Source collection ownership, machine and removal history are retained as metadata and are not linked to destination records.'] : []),
          ...(videos.size ? ['Source video history is retained as metadata; playback entries are reconstructed with new local identities.'] : []),
          ...(voiceBindings.length ? ['Imported voice bindings are unverified on this installation; review them before generating speech.'] : [])] };
      const work = await createImportedFilmWork({ id: workId, title: sourceWork.title, kind: sourceWork.kind, status: sourceWork.status, releaseUrl: sourceWork.releaseUrl, ...links, style, filmIngredientRatings,
        ...(sourceWork.posterFile ? { posterFile: published.get(sourceKey('images', sourceWork.posterFile)).filename } : {}),
        drafts, activeDraftVersionId: draftIds.get(sourceWork.activeDraftVersionId), bibles, provenance, mediaCollectionId: collectionId, client, ...(client ? { timestamp } : {}) });
      return { work, report: { catalog: linked, metadataRetained: provenance.notes, preflightChanged: !isDeepStrictEqual(initial, linked) } };
    };
    if (fileBackend) return commit();
    if (project.collection?.items.some(item => item.kind === 'image')) {
      const { queueMediaIndexRefresh } = await import('../mediaAssetIndex/db.js');
      return queueMediaIndexRefresh(() => withTransaction(commit));
    }
    return withTransaction(commit);
  });
  // Only after commit: a rolled-back import must not leave subscriptions behind.
  autoSubscribeRecordToAllPeers(WRITERS_ROOM_WORK_KIND, answer.work.id).catch(() => {});
  if (answer.work.mediaCollectionId) autoSubscribeRecordToAllPeers('mediaCollection', answer.work.mediaCollectionId).catch(() => {});
  return answer;
}
