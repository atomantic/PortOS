// Preview and publish an independent Writers Room Film from one reviewed Music Video revision, with no source edit.

import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { ServerError } from '../../lib/errorHandler.js';
import { PATHS } from '../../lib/fileUtils.js';
import { createKeyedFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { planMusicVideoFilmCopy } from '../../lib/musicVideo/filmCopyPlan.js';
import { musicVideoSceneCastIds } from '../../lib/musicVideo/musicVideoConditioning.js';
import { autoSubscribeRecordToAllPeers } from '../sharing/recordEvents.js';
import { getTrack } from '../tracks/index.js';
import { readHistorySnapshot } from '../videoGen/history.js';
import { createImportedFilmWork } from '../writersRoom/local.js';
import { writersRoomStore } from '../writersRoom/store.js';
import { WRITERS_ROOM_WORK_KIND } from '../writersRoom/syncLogic.js';
import { normalizeAudioLayers } from './audioLayers.js';
import { getStoredProjectRecord, withStoredProjectReadLock } from './projects/projects.js';

const queueCopy = createKeyedFileWriteQueue();
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const identity = (revision, kind) => {
  const hex = digest(['music-video-film-v1', revision, kind]);
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join('-');
};
const stale = () => new ServerError('The project or its media changed. Review the Film copy again.', { status: 409, code: 'MUSIC_VIDEO_FILM_CHANGED' });
const conflict = 'A deleted Film or another work already owns this copy. Restore that Film or revise the Music Video.';

// What picked references resolve against. A failed catalog read fails the copy rather than dropping picks.
async function readConditioning(project) {
  const picked = (project.scenes ?? []).filter(scene => Array.isArray(scene.frameReferenceIds) || Array.isArray(scene.clipReferenceIds));
  if (!picked.length) return {};
  const conditioning = project.castAndSets?.source === 'catalog'
    ? await (await import('./catalogCheckin.js')).withCatalogCheckin(project) : project;
  const ids = [...new Set(picked.flatMap(scene => musicVideoSceneCastIds(conditioning, scene)))];
  const castMedia = ids.length
    ? Object.fromEntries(await (await import('../catalog/catalogDB.js')).listMediaForIngredients(ids)) : null;
  return { conditioning, castMedia };
}

async function readPlan(project) {
  if (!project || project.deleted) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  const source = { ...project, audioLayers: normalizeAudioLayers(project.audioLayers) };
  const ids = new Set([project.trackId]);
  for (const scene of project.scenes ?? []) for (const layer of scene.preMusic?.layers ?? []) if (layer.trackId) ids.add(layer.trackId);
  const [history, tracks, picks] = await Promise.all([readHistorySnapshot(),
    mapWithConcurrency([...ids].filter(Boolean), 6, id => getTrack(id)), readConditioning(source)]);
  // Collect just the validated basenames the plan uses, then check (and measure the stills) in parallel.
  const files = new Map(), stills = new Set();
  const plan = planMusicVideoFilmCopy(source, { history, tracks, ...picks, hasFile(area, file) {
    files.set(area + '/' + file, join(PATHS[area], file));
    return true;
  }, imageSize: file => { stills.add(file); } });
  const media = await mapWithConcurrency([...files], 12, async ([key, path]) => {
    const stat = await lstat(path).catch(error => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      return null;
    });
    return [key, stat?.isFile() && stat.size ? [stat.size, stat.mtimeMs] : null];
  });
  const missing = new Set(media.filter(([, value]) => !value).map(([key]) => key));
  const sizes = new Map();
  if (stills.size) {
    const { readImageSize } = await import('../../lib/reactorStartingFrame.js');
    await mapWithConcurrency([...stills], 12, async file => sizes.set(file, await readImageSize(join(PATHS.images, file))));
  }
  const checked = missing.size || stills.size ? planMusicVideoFilmCopy(source, { history, tracks, ...picks,
    hasFile: (area, file) => !missing.has(area + '/' + file), imageSize: file => sizes.get(file) }) : plan;
  const revision = digest([project, checked.body, checked.cues, checked.finishing, media]);
  const workId = 'wr-work-' + identity(revision, 'work');
  return { ...checked, revision, workId };
}

async function readCopy(plan, client) {
  const work = await writersRoomStore().readWork(plan.workId, { includeDeleted: true, client });
  if (work && (work.deleted || work.kind !== 'screenplay' || work.musicVideoSource?.revision !== plan.revision
    || work.musicVideoSource.projectId !== plan.source.projectId)) {
    plan.report.blockers.push(conflict);
    return null;
  }
  return work;
}

export async function previewFilmCopy(id) {
  const plan = await readPlan(await getStoredProjectRecord(id));
  const work = await readCopy(plan);
  return { ...plan.report, title: work?.title ?? plan.report.title, revision: plan.revision, filmId: work?.id ?? null };
}

function verify(plan, revision) {
  if (revision !== plan.revision) throw stale();
  if (plan.report.blockers.length) {
    throw new ServerError(plan.report.blockers[0], { status: 422, code: 'MUSIC_VIDEO_FILM_BLOCKED' });
  }
}

async function publish(plan, staged, client) {
  const { revision, workId, report, source } = plan;
  const now = Date.now();
  const { body, cues, finishing, ratings } = staged ?? plan;
  if (staged) await (await import('./filmCopyMedia.js')).publishFilmCopyMedia(staged, report.creditsSec);
  const snapshotId = 'wr-draft-' + identity(revision, 'snapshot');
  const activeDraftVersionId = 'wr-draft-' + identity(revision, 'edit');
  const drafts = [snapshotId, activeDraftVersionId].map((id, index) => ({
    id, label: index ? 'Film edit' : 'Music Video import', contentFile: `drafts/${id}.md`,
    createdAt: new Date(now + index).toISOString(), createdFromVersionId: index ? snapshotId : null,
    soundtrack: { revision: randomUUID(), tracks: cues }, finishing: { revision: randomUUID(), ...finishing }, body,
  }));
  return createImportedFilmWork({
    id: workId, title: report.title, kind: 'screenplay', status: 'drafting', activeDraftVersionId, drafts,
    bibles: { characters: [], places: [], objects: [] }, musicVideoSource: { ...source, revision, snapshotId },
    filmIngredientRatings: ratings, client,
  });
}

const result = (work, created) => ({ filmId: work.id, title: work.title, draftVersionId: work.activeDraftVersionId, created });

export function createFilmCopy(id, revision, { signal } = {}) {
  return queueCopy(id, async () => {
    const plan = await readPlan(await getStoredProjectRecord(id));
    const previous = await readCopy(plan);
    verify(plan, revision);
    if (previous) return result(previous, false);
    signal?.throwIfAborted();
    // Render only after confirmation, outside the transaction. Staged files stay private until the second revision check.
    const folder = plan.credits || plan.effects.length || plan.stills.length ? await mkdtemp(join(tmpdir(), 'portos-film-copy-')) : null;
    try {
      const staged = folder && await (await import('./filmCopyMedia.js')).stageFilmCopyMedia(plan, folder, signal);
      // The existing Music Video lock is also the cross-process admission. Its
      // database transaction publishes both drafts and the work in one commit.
      const answer = await withBackupAssetPublication(() => withStoredProjectReadLock(id, async (project, client) => {
        const current = await readPlan(project);
        const existing = await readCopy(current, client);
        verify(current, revision);
        if (existing) return result(existing, false);
        signal?.throwIfAborted();
        return result(await publish(current, staged, client), true);
      }));
      if (answer.created) autoSubscribeRecordToAllPeers(WRITERS_ROOM_WORK_KIND, answer.filmId).catch(() => {});
      return answer;
    } finally { if (folder) await rm(folder, { recursive: true, force: true }); }
  });
}
