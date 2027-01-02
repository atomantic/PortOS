// Exercise real MP4 replacement in an isolated library.
import { afterAll, expect, it, vi } from 'vitest';
import { copyFile, mkdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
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
vi.mock('../mediaAssetIndex/index.js', () => ({ unindexVideo: async () => {} }));
vi.mock('../mediaJobQueue/state.js', () => ({ listJobs: () => [] }));
vi.mock('../musicVideo/mediaPoolDelete.js', () => ({ forgetDeletedMusicVideoAssets: vi.fn() }));
vi.mock('../../lib/trashFiles.js', () => ({ trashFiles: paths => Promise.all(paths.filter(Boolean).map(path => rm(path, { force: true }))) }));
const releaseProof = vi.hoisted(() => ({ current: null }));
vi.mock('../mediaPublish/releases.js', async original => ({ ...await original(), readRelease: async () => releaseProof.current }));
const work = { title: 'Example', activeDraftVersionId: 'wr-draft-1', drafts: [] };
let body;
vi.mock('./local.js', () => ({ getWorkWithBody: async () => ({ manifest: work, body }) }));
vi.mock('./workManifest.js', () => ({ getWork: async () => work }));

const { findFfmpeg, findFfprobe } = await import('../../lib/ffmpeg.js');
const { PATHS } = await import('../../lib/paths.js');
const { renderFilm } = await import('./filmOutput.js');
const { getRenderJobStatus, listProjects, deleteProject, keepProjectRender, updateProject, retireEarlierFilmRenders, retireFilmReleaseRenderStorage, renderProject } = await import('../videoTimeline/local.js');
const { renderInventory, earlierExports } = await import('../videoTimeline/renderStorage.js');
const { loadHistory, mutateVideoHistory } = await import('../videoGen/history.js');

const setDraft = (duration, aspect = '16:9') => {
  body = `INT. ROOM\n[[SHOT a ${duration}s]]\n[[TAKE card.png]]\nWait.`;
  const contentHash = sha256Text(body);
  work.drafts = [{ id: work.activeDraftVersionId, contentHash, label: 'Example edit', finishing: { frame: { aspect, height: aspect === '9:16' ? 1280 : 720 }, revision: 'v1' } }];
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

const newSource = async () => {
  await mkdir(PATHS.images, { recursive: true });
  const source = join(PATHS.images, 'card.png');
  await writeFile(source, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64'));
  return source;
};

it.for([
  ['dissolve', true],
  ['fade-black', false],
])('checking an unedited film whose MP4 an older version made, with a %s cut, renders it again: %s', async ([style, again], { skip }) => {
  if (!await findFfmpeg() || !await findFfprobe()) skip();
  const source = await newSource();
  const input = setDraft(1);
  body += '\n[[SHOT b 1s]]\n[[TAKE card.png]]\nWait again.';
  input.contentHash = sha256Text(body);
  Object.assign(work.drafts[0], { contentHash: input.contentHash, finishing: { ...work.drafts[0].finishing, shots: { a: { cutEffect: { style, enabled: true, overlapSec: 0.5 } } } } });
  const check = () => renderFilm(`older-${style}`, input);
  const older = (await check()).jobId;
  await finish(older);
  // The stamp of an export made before a dissolve could hold its picture.
  const { size, mtimeMs } = await stat(source);
  await mutateVideoHistory(rows => rows.map(row => (row.id === older ? { ...row, inputStamp: sha256Text(JSON.stringify([1, [[source, size, mtimeMs]]])) } : row)));
  const checked = await check();
  expect(Boolean(checked.jobId)).toBe(again);
  if (again) await finish(checked.jobId);
  expect((await check()).lastRender.historyId).toBe(again ? checked.jobId : older);
}, 100000);

it('keeps a verified latest master per measured native format and retires only old files with the reviewed preview', async ({ skip }) => {
  if (!await findFfmpeg() || !await findFfprobe()) skip();
  const source = await newSource();
  const first = await renderFilm('orientation', setDraft(1));
  const firstPath = await finish(first.jobId);
  await keepProjectRender(first.project.id, first.jobId, true);
  const vertical = await renderFilm('orientation', setDraft(1, '9:16'));
  const verticalPath = await finish(vertical.jobId);
  expect(existsSync(firstPath)).toBe(true);
  const fourThree = await renderFilm('orientation', setDraft(1, '4:3'));
  const fourThreePath = await finish(fourThree.jobId);
  const latest = await renderFilm('orientation', setDraft(2));
  const latestPath = await finish(latest.jobId);
  expect(existsSync(firstPath)).toBe(true);
  expect(existsSync(verticalPath)).toBe(true);
  expect(existsSync(fourThreePath)).toBe(true);
  expect(existsSync(latestPath)).toBe(true);

  // A completed review is durable evidence rather than a permanent pin.
  const { mutateExportReviews, listExportReviews } = await import('../exportReview/exportReviewStore.js');
  const review = { id: 'review-earlier', historyId: first.jobId, createdAt: '2026-01-01T00:00:00Z', items: [] };
  await mutateExportReviews(reviews => ({ reviews: [...reviews, review] }));
  await keepProjectRender(first.project.id, first.jobId, false);
  const { getProject } = await import('../videoTimeline/local.js');
  const current = await getProject(first.project.id);
  const inventory = await renderInventory(current, null, { earlierOnly: true });
  expect(inventory.rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: first.jobId, reason: null, replacement: expect.objectContaining({ id: latest.jobId }) }),
    expect.objectContaining({ id: vertical.jobId, reason: 'Latest render for this format' }),
    expect.objectContaining({ id: latest.jobId, reason: 'Latest render for this format' }),
    expect.objectContaining({ id: fourThree.jobId, reason: 'Latest render for this format' }),
  ]));
  await expect(retireEarlierFilmRenders(first.project.id, 'stale')).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(existsSync(firstPath)).toBe(true);
  await retireEarlierFilmRenders(first.project.id, inventory.preview);
  expect(existsSync(firstPath)).toBe(false);
  expect(existsSync(verticalPath)).toBe(true);
  expect(existsSync(fourThreePath)).toBe(true);
  expect(existsSync(latestPath)).toBe(true);
  expect(existsSync(source)).toBe(true);
  expect(await getProject(first.project.id)).toEqual(current);
  expect(await listExportReviews()).toContainEqual(review);
}, 100000);

it('refuses to retire a valid prior MP4 when the latest path contains the wrong format with the same duration', async ({ skip }) => {
  if (!await findFfmpeg() || !await findFfprobe()) skip();
  await newSource();
  const first = await renderFilm('changed-file', setDraft(1));
  const previous = await finish(first.jobId);
  await keepProjectRender(first.project.id, first.jobId, true);
  const vertical = await renderFilm('changed-file', setDraft(2, '9:16'));
  const portrait = await finish(vertical.jobId);
  const newest = await renderFilm('changed-file', setDraft(2));
  const latest = await finish(newest.jobId);
  await copyFile(portrait, latest);
  await keepProjectRender(first.project.id, first.jobId, false);
  const { getProject } = await import('../videoTimeline/local.js');
  const current = await getProject(first.project.id);
  const inventory = await renderInventory(current, null, { earlierOnly: true });
  expect(inventory.rows.find(row => row.id === first.jobId)).toMatchObject({ reason: 'No verified replacement for this format' });
  await expect(retireEarlierFilmRenders(first.project.id, inventory.preview)).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(existsSync(previous)).toBe(true);
  expect(existsSync(portrait)).toBe(true);
}, 100000);

it('retires an earlier managed timeline only after the exact active release adopts a verified replacement', async ({ skip }) => {
  if (!await findFfmpeg() || !await findFfprobe()) skip();
  await newSource();
  const first = await renderFilm('canonical', setDraft(1, '4:3'));
  const previous = await finish(first.jobId);
  const { createFilmChapterCut } = await import('./filmChapterCut.js');
  const input = setDraft(2);
  const replacement = await createFilmChapterCut('canonical', input, { managed: true });
  const { jobId } = await renderProject(replacement.id);
  const latest = await finish(jobId);
  const entry = (await loadHistory()).find(row => row.id === jobId);
  const releaseId = `mp-${first.jobId}`;
  const source = { kind: 'film', workId: 'canonical', chapterId: null, timelineId: replacement.id, filename: entry.filename };
  const binding = {
    id: releaseId, source, renderHistoryId: jobId, renderMedia: { width: entry.width, height: entry.height },
    filmVersion: { canPublish: true, canonicalId: releaseId },
  };
  try {
    releaseProof.current = { ...binding, filmVersion: { ...binding.filmVersion, canPublish: false } };
    await retireFilmReleaseRenderStorage(releaseId, jobId, first.jobId);
    expect(existsSync(previous)).toBe(true);
    releaseProof.current = { ...binding, source: { ...source, filename: 'wrong.mp4' } };
    await retireFilmReleaseRenderStorage(releaseId, jobId, first.jobId);
    expect(existsSync(previous)).toBe(true);
    releaseProof.current = binding;
    await retireFilmReleaseRenderStorage(releaseId, jobId);
    expect(existsSync(previous)).toBe(true);
    await retireFilmReleaseRenderStorage(releaseId, jobId, first.jobId);
    expect(existsSync(previous)).toBe(false);
    expect(existsSync(latest)).toBe(true);
    expect((await listProjects()).map(project => project.id)).toEqual(expect.arrayContaining([first.project.id, replacement.id]));
  } finally { releaseProof.current = null; }
}, 100000);

it('retires an explicitly replaced native binding but keeps another independent native edit and the wide master', async ({ skip }) => {
  if (!await findFfmpeg() || !await findFfprobe()) skip();
  await newSource();
  const input = setDraft(1);
  const wide = await renderFilm('native-slots', input);
  const widePath = await finish(wide.jobId);
  const { createFilmChapterCut } = await import('./filmChapterCut.js');
  const releaseId = `mp-${wide.jobId}`;
  const makeNative = async () => {
    const owner = await createFilmChapterCut('native-slots', input, { independent: true, nativeReleaseId: releaseId, canvas: { width: 720, height: 1280 } });
    const { jobId } = await renderProject(owner.id);
    return { owner, jobId, path: await finish(jobId), entry: (await loadHistory()).find(row => row.id === jobId) };
  };
  const previous = await makeNative();
  const unrelated = await makeNative();
  const current = await makeNative();
  const binding = { renderHistoryId: current.jobId, width: current.entry.width, height: current.entry.height, source: {
    kind: 'film', workId: 'native-slots', chapterId: null, timelineId: current.owner.id, filename: current.entry.filename, timelineCutHash: current.entry.timelineCutHash, renderedAt: current.entry.createdAt,
  } };
  releaseProof.current = { id: releaseId, renderHistoryId: wide.jobId, source: { kind: 'film', workId: 'native-slots', chapterId: null, timelineId: wide.project.id },
    nativeRenders: [binding], filmVersion: { canonicalId: releaseId, canPublish: true, currentRenders: [{ renderHistoryId: current.jobId,
      timelineId: current.owner.id, filename: current.entry.filename, timelineCutHash: current.entry.timelineCutHash, renderedAt: current.entry.createdAt, width: current.entry.width, height: current.entry.height }] } };
  try {
    const correct = releaseProof.current;
    releaseProof.current = { ...correct, nativeRenders: [{ ...binding, source: { ...binding.source, renderedAt: '2026-01-01T00:00:00Z' } }] };
    await retireFilmReleaseRenderStorage(releaseId, current.jobId, previous.jobId);
    expect(existsSync(previous.path)).toBe(true);
    releaseProof.current = { ...correct, nativeRenders: [{ ...binding, source: { ...binding.source, timelineCutHash: 'a'.repeat(64) } }] };
    await retireFilmReleaseRenderStorage(releaseId, current.jobId, previous.jobId);
    expect(existsSync(previous.path)).toBe(true);
    releaseProof.current = correct;
    await retireFilmReleaseRenderStorage(releaseId, current.jobId, previous.jobId);
    expect(existsSync(previous.path)).toBe(false);
    expect(existsSync(unrelated.path)).toBe(true);
    expect(existsSync(current.path)).toBe(true);
    expect(existsSync(widePath)).toBe(true);
    expect((await listProjects()).map(project => project.id)).toEqual(expect.arrayContaining([previous.owner.id, unrelated.owner.id, current.owner.id]));
  } finally { releaseProof.current = null; }
}, 100000);

it.for([
  ['a take note lands in the script', () => {
    body += '\n[[TAKE alternate.png | Alternate]]';
    work.drafts[0].contentHash = sha256Text(body);
  }],
  ['the finishing settings are saved', () => { work.drafts[0].finishing = { ...work.drafts[0].finishing, shots: { a: { mirror: true } }, revision: 'v2' }; }],
])('publishes an earlier edit and retires nothing when %s during the encode', async ([label, change], { skip }) => {
  if (!await findFfmpeg() || !await findFfprobe()) skip();
  await newSource();
  const first = await renderFilm(label, setDraft(1));
  const previous = await finish(first.jobId);
  const second = await renderFilm(label, setDraft(2));
  // The encoder's exit is a later event-loop turn, so this always precedes publication.
  change();
  const published = await finish(second.jobId);
  expect(existsSync(published)).toBe(true);
  expect(existsSync(previous)).toBe(true);
}, 100000);

it('discards the output when a source file is replaced during the encode', async ({ skip }) => {
  if (!await findFfmpeg() || !await findFfprobe()) skip();
  const source = await newSource();
  const replace = () => utimes(source, new Date(), new Date(Date.now() + 60_000));
  const failure = async jobId => {
    await vi.waitFor(() => expect(getRenderJobStatus(jobId)?.status).toBe('error'), { timeout: 30000, interval: 100 });
    expect((await loadHistory()).some(row => row.id === jobId)).toBe(false);
    return getRenderJobStatus(jobId).error;
  };
  const unrendered = await renderFilm('replaced', setDraft(1));
  await replace();
  expect(await failure(unrendered.jobId)).toBe('Post-render failed: The new MP4 could not be verified.');
  const rendered = await renderFilm('replaced', setDraft(1));
  const previous = await finish(rendered.jobId);
  const next = await renderFilm('replaced', setDraft(2));
  await replace();
  expect(await failure(next.jobId)).toBe('Post-render failed: The new MP4 could not be verified. The previous MP4 is still available.');
  expect(existsSync(previous)).toBe(true);
}, 100000);
