/**
 * Which gallery images and videos nothing uses, for the Media History "Unused" filter.
 *
 * Built on the usage index (mediaUsage.js). `replaced` is media a project still lists as an earlier or
 * rejected take (mediaUsageCandidates.js) while nothing uses it; `unlinked` is media no record names at
 * all, though the project it was rendered for may have it in its own collection; `unused` is both. A
 * finished film, timeline or stitched video is an output, so it is never listed, and neither is media an
 * undecided shot may still pick, a queued job reads or the user filed in their own collection (or as a
 * voice avatar).
 *
 * `project` is `<source>:<id>` (`music-video:<id>`, `film:<id>`, `catalog:<id>`…) and keeps the takes of that
 * record plus the unlinked media in its own collection.
 */
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { PATHS } from '../lib/paths.js';
import { isFileBackend } from '../lib/pgFileFacade.js';
import { mapWithConcurrency } from '../lib/mapWithConcurrency.js';
import { isAssembledVideo } from '../lib/video/assembledVideo.js';
import { AVATAR_COLLECTION_ID } from './mediaCollections/ownerAdapters.js';
import { collectMediaRefs, readUsage, usageStamp } from './mediaUsage.js';

const projectKey = ({ source, id }) => `${source}:${id}`;
const collectionKeys = (collection) => (collection.items || []).map((item) => `${item.kind}:${item.ref}`);
const MUSIC_VIDEO_COLLECTION = /^mvc-(.+)$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f-]{27}$/;

// PortOS fills its own collections with a project's renders, so being in one says nothing about use. A collection synced
// from another machine has no `source`: a random id with no owner is then the user's own.
const keptByUser = ({ id, source, universeId, seriesId, description }) => id === AVATAR_COLLECTION_ID || source === 'user'
  || (!source && UUID.test(id) && !universeId && !seriesId && !/^Auto-(?:created for project|generated images for) /.test(description || ''));

/** Media the queued and running jobs read. */
async function jobInputKeys(videos) {
  const { listJobs } = await import('./mediaJobQueue/state.js');
  const jobs = [...listJobs({ status: 'queued' }), ...listJobs({ status: 'running' })];
  const lookup = { ids: new Set(videos.map((row) => row.id)), byFilename: new Map(videos.map((row) => [row.filename, row.id])) };
  return jobs.flatMap((job) => collectMediaRefs(job.params, lookup).map(({ key }) => key));
}

/**
 * `{ places, isReplaced, isUnlinked, usedKeys, replacedKeys, videos, collections, unreadFilmTitles, unreadableTitles, stamp }`
 * over the whole library, or null on the file backend, which has no index. While `unreadFilmTitles` or `unreadableTitles`
 * names a record, it may use a file listed here, so nothing may be deleted as unused.
 */
export async function readUnusedMedia() {
  if (isFileBackend()) return null;
  const [{ loadCompactHistory }, { listCollections }] = await Promise.all([import('./videoGen/history.js'), import('./mediaCollections.js')]);
  // Read before the index, so a change during the read shows as a new stamp.
  const stamp = await usageStamp();
  const [{ index, candidates, unreadFilmTitles, unreadableTitles }, videos, collections] = await Promise.all([readUsage(), loadCompactHistory(), listCollections()]);
  const used = new Set([...await jobInputKeys(videos), ...collections.filter(keptByUser).flatMap(collectionKeys)]);
  for (const [key, usages] of Object.entries(index)) if (usages.some((usage) => !usage.spare)) used.add(key);
  for (const [key, places] of Object.entries(candidates)) if (places.some((place) => place.state === 'kept')) used.add(key);
  for (const row of videos) if (row.stitchedFrom || row.timelineProjectId || isAssembledVideo({ ...row, kind: 'video' })) used.add(`video:${row.id}`);
  const isReplaced = (key) => Object.hasOwn(candidates, key) && !used.has(key);
  return {
    videos, collections, unreadFilmTitles, unreadableTitles, stamp, usedKeys: used, isReplaced,
    isUnlinked: (key) => !Object.hasOwn(candidates, key) && !used.has(key),
    replacedKeys: Object.keys(candidates).filter(isReplaced),
    places: (key) => (Object.hasOwn(candidates, key) ? candidates[key] : []),
  };
}

/** Whether nothing uses `key` right now. `unused` is an earlier read, used again while no record has changed since. */
export async function isStillUnused(key, unused) {
  const stamp = await usageStamp();
  if (!stamp || stamp !== unused.stamp) {
    const now = await readUnusedMedia();
    return !now.unreadFilmTitles.length && !now.unreadableTitles.length && !now.usedKeys.has(key);
  }
  // Jobs and collections are not in the stamp.
  const { listCollections } = await import('./mediaCollections.js');
  const held = [...await jobInputKeys(unused.videos), ...(await listCollections()).filter(keptByUser).flatMap(collectionKeys)];
  return !held.includes(key);
}

/** `[{ project, label, title, href, keys }]` for each music video and film collection. A deleted music video keeps its collection, with no page to link to. */
async function collectionProjects(collections) {
  const [{ writersRoomStore }, { listProjectNames }] = await Promise.all([import('./writersRoom/store.js'), import('./musicVideo/projects/projects.js')]);
  const [allWorks, musicVideos] = await Promise.all([writersRoomStore().listWorks(), listProjectNames()]);
  const works = new Map(allWorks.filter((work) => work.mediaCollectionId).map((work) => [work.mediaCollectionId, work]));
  const live = new Set(musicVideos.map(({ id }) => id));
  return collections.flatMap((collection) => {
    const musicVideo = MUSIC_VIDEO_COLLECTION.exec(collection.id)?.[1];
    const work = works.get(collection.id);
    if (!musicVideo && !work) return [];
    return [{ keys: new Set(collectionKeys(collection)),
      ...(musicVideo ? { project: `music-video:${musicVideo}`, label: 'Music video', title: collection.name.replace(/^Music video: /, ''),
        href: live.has(musicVideo) ? `/music-video/${encodeURIComponent(musicVideo)}/assets` : null }
        : { project: `film:${work.id}`, label: 'Film', title: work.title || null, href: `/film/${encodeURIComponent(work.id)}` }) }];
  });
}

/** The gallery scope of one filter: `{ mediaKeys }` to keep or `{ excludeKeys }` to leave out, plus `describe(key)` for a row's note. */
export async function unusedMediaScope({ use, project }) {
  const unused = await readUnusedMedia();
  if (!unused) return { mediaKeys: new Set(), describe: () => null };
  const owners = await collectionProjects(unused.collections);
  const describe = (key) => describeUnused(unused, owners, key);
  if (project) {
    const replaced = use === 'unlinked' ? [] : unused.replacedKeys.filter((key) => unused.places(key).some((place) => projectKey(place) === project));
    const unlinked = use === 'replaced' ? [] : owners.filter((owner) => owner.project === project).flatMap(({ keys }) => [...keys]).filter(unused.isUnlinked);
    return { mediaKeys: new Set([...replaced, ...unlinked]), describe };
  }
  if (use === 'replaced') return { mediaKeys: new Set(unused.replacedKeys), describe };
  return { excludeKeys: new Set([...unused.usedKeys, ...(use === 'unlinked' ? unused.replacedKeys : [])]), describe };
}

const videoRow = (videos, key) => videos.find((row) => `video:${row.id}` === key);

/** What a card says about an unused file: where it was a take and the picture or clip used there now, or else the project it was rendered for. */
function describeUnused(unused, owners, key) {
  if (unused.isUnlinked(key)) {
    return owners.filter(({ keys }) => keys.has(key)).map(({ label, title, href }) => ({ label, title, role: null, href, state: 'filed', by: null }));
  }
  return unused.places(key).filter((place) => place.state !== 'kept').map(({ label, title, role, href, state, by }) => {
    const thumbnail = by?.startsWith('video:') ? videoRow(unused.videos, by)?.thumbnail : null;
    return { label, title, role, href, state, by: by && by !== key ? {
      key: by, thumbnailUrl: by.startsWith('image:') ? `/data/image-thumbnails/${encodeURIComponent(by.slice(6).replace(/\.png$/i, ''))}.webp`
        : thumbnail ? `/data/video-thumbnails/${thumbnail}` : null } : null };
  });
}

async function sizeOf(keys, fileOf) {
  const files = [...new Set(keys.map(fileOf))];
  const sizes = await mapWithConcurrency(files, 16, (file) => stat(file).then((info) => info.size, () => 0));
  return { count: keys.length, bytes: sizes.reduce((sum, size) => sum + size, 0) };
}

/**
 * `{ replaced, unlinked, projects, unread, unreadable }` for the visible library: `{ count, bytes }` of files on this machine for
 * each group (of `project` when given), every project that has any, most first, `unreadFilmTitles` and `unreadableTitles`.
 */
export async function summarizeUnusedMedia({ project } = {}) {
  const unused = await readUnusedMedia();
  const none = { count: 0, bytes: 0 };
  if (!unused) return { replaced: none, unlinked: none, projects: [], unread: [], unreadable: [] };
  const { listGalleryImageRefs } = await import('./mediaAssetIndex/db.js');
  const images = await listGalleryImageRefs({ visibleOnly: true });
  const files = new Map([
    ...images.map((ref) => [`image:${ref}`, join(PATHS.images, ref)]),
    ...unused.videos.filter((row) => !row.hidden && row.filename).map((row) => [`video:${row.id}`, join(PATHS.videos, row.filename)]),
  ]);
  const projects = new Map();
  const add = (id, label, title, key) => {
    if (!projects.has(id)) projects.set(id, { id, label, title, keys: new Set() });
    projects.get(id).keys.add(key);
  };
  for (const key of unused.replacedKeys) {
    if (files.has(key)) for (const place of unused.places(key)) add(projectKey(place), place.label, place.title, key);
  }
  for (const owner of await collectionProjects(unused.collections)) {
    for (const key of owner.keys) if (files.has(key) && unused.isUnlinked(key)) add(owner.project, owner.label, owner.title, key);
  }
  const scope = project ? [...(projects.get(project)?.keys || [])] : [...files.keys()];
  const [replaced, unlinked] = await Promise.all([unused.isReplaced, unused.isUnlinked]
    .map((test) => sizeOf(scope.filter(test), (key) => files.get(key))));
  return {
    replaced, unlinked, unread: unused.unreadFilmTitles.map((title) => title || 'Untitled'),
    unreadable: unused.unreadableTitles.map((title) => title || 'Untitled'),
    projects: [...projects.values()].map(({ keys, ...row }) => ({ ...row, count: keys.size })).sort((a, b) => b.count - a.count),
  };
}
