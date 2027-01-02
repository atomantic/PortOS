/**
 * Film's clip and frame inventory across versions, plus the director's work-wide ratings.
 *
 * Storage: `db-primary` — sparse ratings travel with the Writers Room work. They never change
 * a shot's selected take, another work's rating of that file or a shared Catalog reference.
 */
import { join } from 'node:path';
import { PATHS } from '../../../lib/fileUtils.js';
import { mapWithConcurrency } from '../../../lib/mapWithConcurrency.js';
import { resolveContainedRegularFile } from '../../../lib/pathSafety.js';
import { readImageSize } from '../../../lib/reactorStartingFrame.js';
import { readMp4TrackSize } from '../../../lib/video/mp4TrackSize.js';
import { filmIngredientKind, isFilmPosterFile } from '../../../lib/writersRoomValidation.js';
import { isValidVideoHistoryId } from '../../../lib/video/videoHistoryReadValidation.js';
import { filmSpendOwner } from '../../../lib/musicVideo/musicVideoSpend.js';
import { listIngredientsForRef } from '../../catalogDB/refs.js';
import { listMediaForIngredients } from '../../catalogDB/media.js';
import { getCollection, ERR_NOT_FOUND } from '../../mediaCollections/collectionStore.js';
import { getHistoryItem, loadCompactHistory } from '../../videoGen/history.js';
import { listRenderSpend } from '../../musicVideo/render/renderSpendStore.js';
import { notFound, nowIso, queueWorkWrite } from '../_shared.js';
import { announceWorkChanged, draftTextPending, getWork, saveManifest } from '../workManifest.js';
import { buildWorkTakeUsageRow } from '../filmTakeUsage.js';
import { workFilmJobs } from '../filmShotJobs.js';

// A completed render can miss its TAKE note if the shot changed while it ran.
// Collection video refs and some jobs hold a history id, which may differ from the filename.
async function addGenerated(work, add) {
  // The ledger retains metered results after the bounded job archive ages them out.
  for (const { entryKind, assetId, mediaKind } of await listRenderSpend(filmSpendOwner(work.id))) {
    if (entryKind === 'render' && assetId) add(mediaKind === 'video' ? 'videoId' : mediaKind, assetId);
  }
  for (const { kind, status, result, id } of await workFilmJobs(work.id)) {
    if (status !== 'completed') continue;
    if (kind === 'video' && !result?.filename) add('videoId', result?.generationId || id);
    else add(kind, result?.filename);
  }
  if (!work.mediaCollectionId) return;
  const collection = await getCollection(work.mediaCollectionId).catch(error => {
    if (error.code === ERR_NOT_FOUND) return null; // The collection can be deleted independently.
    throw error;
  });
  for (const { kind, ref } of collection?.items ?? []) add(kind === 'video' ? 'videoId' : kind, ref);
}

function describeReference({ caption, role, library }) {
  const tags = [role, ...(Array.isArray(library?.tags) ? library.tags : [])].filter(tag => typeof tag === 'string' && tag);
  return { ...(typeof caption === 'string' && caption ? { caption } : {}), tags };
}

// Check the cheapest sources first on a rating change. Never walk the gallery to verify a vote.
async function inventory(work, target) {
  const files = new Map();
  const byId = [];
  const add = (kind, filename, details = {}) => {
    if (kind === 'videoId') {
      if (isValidVideoHistoryId(filename)) byId.push({ id: filename, details });
      return;
    }
    if (!kind || (target && target !== filename) || kind !== filmIngredientKind(filename)) return;
    const item = files.get(filename) ?? { kind, filename, rating: work.filmIngredientRatings?.[filename] ?? null };
    if (details.caption && !item.caption) item.caption = details.caption;
    if (details.tags?.length) item.tags = [...new Set([...(item.tags ?? []), ...details.tags])];
    files.set(filename, item);
  };

  const usage = await buildWorkTakeUsageRow(work);
  const pendingDrafts = !!(usage?.unreadable || usage?.textPending || usage?.earlierTextPending);
  for (const { file } of usage?.data.shots ?? []) add(filmIngredientKind(file), file);
  add('image', usage?.data.posterFile);
  if (target && files.has(target)) return { files };

  // The explicit work role keeps unrelated casting portraits out of the cut's footage.
  const links = await listIngredientsForRef('work', work.id);
  const ingredientIds = links.filter(link => link.role === 'film-ingredients').map(link => link.ingredient.id);
  const media = await listMediaForIngredients(ingredientIds);
  for (const rows of media.values()) {
    for (const row of rows) {
      if (row.kind === 'video') add(filmIngredientKind(row.mediaKey) === 'video' ? 'video' : 'videoId', row.mediaKey, describeReference(row));
      else if (row.kind === 'portrait' || row.kind === 'reference') add('image', row.mediaKey, describeReference(row));
    }
  }
  if (target && files.has(target)) return { files };
  await addGenerated(work, add);

  const missing = new Set();
  const videos = await Promise.all(byId.map(({ id }) => getHistoryItem(id)));
  byId.forEach(({ id, details }, i) => {
    const filename = videos[i]?.filename;
    if (filmIngredientKind(filename) === 'video') add('video', filename, details);
    else missing.add(id);
  });

  // An unmetered render can age out of the job archive without ever getting a TAKE.
  // Keep an explicit vote reviewable while its file is still in the gallery.
  const retained = Object.keys(work.filmIngredientRatings ?? {}).filter(file => (!target || target === file) && !files.has(file));
  const available = await mapWithConcurrency(retained, 8, async filename => {
    const kind = filmIngredientKind(filename);
    const root = kind === 'image' ? PATHS.images : PATHS.videos;
    return kind && await resolveContainedRegularFile(root, join(root, filename)) ? kind : null;
  });
  available.forEach((kind, index) => add(kind, retained[index]));
  return { files, ingredientIds, pendingDrafts, missingVideos: missing.size, retainOnRestore: !!target && retained.includes(target) };
}

export async function listFilmIngredients(workId) {
  const work = await getWork(workId);
  const { files, ingredientIds, pendingDrafts, missingVideos } = await inventory(work);
  const items = [...files.values()];
  // Use the cached history projection once on list. The filename stem is not always the poster or history id.
  if (items.some(item => item.kind === 'video')) {
    for (const row of await loadCompactHistory()) {
      const item = files.get(row?.filename);
      if (item?.kind !== 'video' || item.assetId || !isValidVideoHistoryId(row.id)) continue;
      item.assetId = row.id;
      if (isFilmPosterFile(row.thumbnail)) item.thumbnail = row.thumbnail;
      if (Number.isSafeInteger(row.width) && row.width > 0 && Number.isSafeInteger(row.height) && row.height > 0) {
        item.width = row.width;
        item.height = row.height;
      }
    }
  }
  // Old imports lack dimensions. Read only headers, never launch a probe per clip
  // or infer its canvas from a resized poster or the requested generator aspect.
  const unmeasured = items.filter(item => !item.width && !/\.webm$/i.test(item.filename));
  await mapWithConcurrency(unmeasured, 8, async item => {
    const video = item.kind === 'video';
    const root = video ? PATHS.videos : PATHS.images;
    const path = await resolveContainedRegularFile(root, join(root, item.filename));
    if (!path) return;
    const size = video ? await readMp4TrackSize(path).catch(() => null) : await readImageSize(path);
    if (size) {
      item.width = size.width;
      item.height = size.height;
    }
  });
  return { items, ingredientIds, pendingDrafts, missingVideos, mediaCollectionId: work.mediaCollectionId ?? null };
}

export function rateFilmIngredient(workId, input) {
  return queueWorkWrite(workId, async () => {
    const work = await getWork(workId);
    const { filename, rating } = input;
    const { files, pendingDrafts, retainOnRestore } = await inventory(work, filename);
    if (!files.has(filename) && pendingDrafts) throw draftTextPending('Try again when all the versions are here.');
    if (!files.has(filename)) throw notFound('Film ingredient');
    if (files.get(filename).rating === rating) return input;
    const ratings = { ...work.filmIngredientRatings };
    if (rating === null && !retainOnRestore) delete ratings[filename];
    else ratings[filename] = rating;
    const next = { ...work, updatedAt: nowIso() };
    if (Object.keys(ratings).length) next.filmIngredientRatings = ratings;
    else delete next.filmIngredientRatings;
    await saveManifest(workId, next, { ownEvent: true });
    announceWorkChanged(workId, null, 'ingredients');
    return input;
  });
}
