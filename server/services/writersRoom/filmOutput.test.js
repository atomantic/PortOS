// Exercise real MP4 replacement in an isolated library.
import { afterAll, expect, it, vi } from 'vitest';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy, mockTestIdentity } from '../../lib/mockPathsDataRoot.js';
import { sha256Text } from '../../lib/fileCore.js';

const isolated = { dataRoot: () => lazyTempDataRoot('film-current-') };
vi.mock('../../lib/paths.js', async original => makePathsProxy(await original(), isolated));
vi.mock('../../lib/fileUtils.js', async original => makePathsProxy(await original(), isolated));
vi.mock('../instanceIdentity.js', () => mockTestIdentity());
vi.mock('../../lib/databaseMaintenanceJournal.js', async original => ({ ...await original(), assertDatabaseAdmission: () => {} }));
vi.mock('../mediaUsage.js', () => ({ assertMediaKeysDeletable: vi.fn(async () => {}), readUsage: async () => ({ index: {}, unreadFilmTitles: [], unreadableTitles: [] }) }));
vi.mock('../mediaCollections.js', () => ({ listCollections: async () => [], findOrCreateFilmCollection: async () => ({ id: 'film-example' }), bulkUpdateCollectionItems: vi.fn(async () => ({})) }));
vi.mock('../../lib/pgFileFacade.js', async original => ({ ...await original(), isFileBackend: () => false }));
vi.mock('../mediaAssetIndex/index.js', () => ({ unindexVideo: async () => {}, indexVideo: async () => {} }));
vi.mock('../mediaJobQueue/state.js', () => ({ listJobs: () => [] }));
vi.mock('../musicVideo/mediaPoolDelete.js', () => ({ forgetDeletedMusicVideoAssets: vi.fn() }));
vi.mock('../../lib/trashFiles.js', () => ({ trashFiles: paths => Promise.all(paths.filter(Boolean).map(path => rm(path, { force: true }))) }));
const work = { title: 'Example', activeDraftVersionId: 'wr-draft-1', drafts: [] };
let body;
vi.mock('./local.js', () => ({ getWorkWithBody: async () => ({ manifest: work, body }) }));
vi.mock('./workManifest.js', () => ({ getWork: async () => work }));

const { findFfmpeg, findFfprobe } = await import('../../lib/ffmpeg.js');
const { PATHS } = await import('../../lib/paths.js');
const { renderFilm } = await import('./filmOutput.js');
const { getRenderJobStatus, listProjects, deleteProject, keepProjectRender, updateProject } = await import('../videoTimeline/local.js');
const { renderInventory, earlierExports } = await import('../videoTimeline/renderStorage.js');
const { loadHistory } = await import('../videoGen/history.js');

const setDraft = duration => {
  body = `INT. ROOM\n[[SHOT a ${duration}s]]\n[[TAKE card.png]]\nWait.`;
  const contentHash = sha256Text(body);
  work.drafts = [{ id: work.activeDraftVersionId, contentHash, label: 'Example edit', finishing: { frame: { aspect: '16:9', height: 720 }, revision: 'v1' } }];
  return { target: 'film', draftId: work.activeDraftVersionId, contentHash, soundtrackRevision: null, finishingRevision: 'v1' };
};
async function finish(jobId) {
  await vi.waitFor(() => expect(getRenderJobStatus(jobId)?.status).not.toBe('running'), { timeout: 30000, interval: 100 });
  expect(getRenderJobStatus(jobId)).toMatchObject({ status: 'complete' });
  const entry = (await loadHistory()).find(row => row.id === jobId);
  return join(PATHS.videos, entry.filename);
}
afterAll(cleanupTempDataRoots);

it('reuses one output and protects a master pinned during encoding', async ({ skip }) => {
  if (!await findFfmpeg() || !await findFfprobe()) skip();
  await mkdir(PATHS.images, { recursive: true });
  const source = join(PATHS.images, 'card.png');
  await writeFile(source, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64'));
  const input = setDraft(1);
  const [first, repeated] = await Promise.all([renderFilm('example', input), renderFilm('example', input)]);
  expect(first.jobId).toBe(repeated.jobId);
  const { id } = first.project;
  await expect(deleteProject(id)).rejects.toMatchObject({ code: 'RENDER_IN_PROGRESS' });
  const initial = await finish(first.jobId);
  expect((await renderFilm('example', input)).lastRender.historyId).toBe(first.jobId);
  const second = await renderFilm('example', setDraft(2));
  expect(second.project.id).toBe(id);
  await keepProjectRender(id, first.jobId, true);
  const replacement = await finish(second.jobId);
  expect(existsSync(initial)).toBe(true);
  expect(existsSync(replacement)).toBe(true);
  await keepProjectRender(id, first.jobId, false);
  const third = await renderFilm('example', setDraft(1));
  const latest = await finish(third.jobId);
  expect(existsSync(initial)).toBe(false);
  expect(existsSync(replacement)).toBe(false);
  expect(existsSync(latest)).toBe(true);
  expect(await listProjects()).toHaveLength(1);
  const before = await renderInventory(third.project);
  await keepProjectRender(id, third.jobId, true);
  await expect(deleteProject(id, before.preview)).rejects.toMatchObject({ code: 'CONFLICT' });
  const copy = await updateProject(id, { name: 'My edit' });
  expect(copy.source).toMatchObject({ independent: true, managed: false });
  await deleteProject(id, (await renderInventory(copy)).preview);
  expect(existsSync(latest)).toBe(true);
  expect(await earlierExports(await listProjects())).toMatchObject([{ id: third.jobId, missingTimeline: true }]);
  expect(existsSync(source)).toBe(true);
}, 100000);
