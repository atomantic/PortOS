import { afterAll, expect, it, vi } from 'vitest';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import express from '../../lib/http/index.js';
import { errorEvents, errorMiddleware, ServerError } from '../../lib/errorHandler.js';
import { closeLoopbackServer, request, startLoopbackServer } from '../../lib/testHelper.js';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../../lib/mockPathsDataRoot.js';

const h = vi.hoisted(() => ({ renderCredits: null }));
vi.mock('../../services/musicVideo/statsOutro.js', () => ({ renderStatsOutroClip: options => h.renderCredits(options) }));
const ROOT = () => lazyTempDataRoot('portos-film-chapter-cut-');
const isolated = { dataRoot: ROOT };
vi.mock('../../lib/paths.js', async importOriginal => makePathsProxy(await importOriginal(), isolated));
vi.mock('../../lib/fileUtils.js', async importOriginal => makePathsProxy(await importOriginal(), isolated));
vi.mock('../../services/catalog/catalogExtraction.js', () => ({ scanProseForIngredientRefs: async () => [] }));
// The fixtures of the video takes are not videos. Each is five seconds long.
vi.mock('../../lib/ffmpeg.js', async importOriginal => {
  const actual = await importOriginal();
  // No test here gets as far as a render, so none needs the real program.
  return { ...actual, findFfmpeg: async () => 'ffmpeg', probeVideoDuration: async (path, ...options) => (path.endsWith('.mp4') ? 5 : actual.probeVideoDuration(path, ...options)) };
});

const { default: router } = await import('../writersRoom.js');
const { default: timelineRouter } = await import('../videoTimeline.js');
const { filmLookPreset } = await import('../../lib/film/filmLook.js');
const { filmCutChanges } = await import('../../lib/film/filmCutStatus.js');
const { selectTrackTake } = await import('../../lib/film/soundtrack/takes.js');
const { getProject, loadProjects, resolveTimeline } = await import('../../services/videoTimeline/local.js');
const { saveHistory } = await import('../../services/videoGen/history.js');
const { wrDraftPath } = await import('../../services/writersRoom/_shared.js');
const { timelineCutHash } = await import('../../lib/video/timelineRenders.js');
const app = express();
app.use(express.json());
app.use('/api/writers-room', router);
app.use('/api/video-timeline', timelineRouter);
app.use(errorMiddleware);
afterAll(cleanupTempDataRoots);

it('creates complete independent timeline projects for chapter and whole film using the saved revision', async () => {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example Film', kind: 'screenplay' })).body;
  const base = `/api/writers-room/works/${work.id}`;
  const body = '[[CHAPTER first | First]]\nINT. ROOM\n[[SHOT a 2s]]\n[[TAKE a.png]]\nWait.\n'
    + '[[CHAPTER second | Second]]\nEXT. FIELD\n[[SHOT b 3s]]\n[[TAKE b.png]]\nRun.';
  const saved = await request(app).put(`${base}/draft`).send({ body });
  const revision = saved.body.drafts.find(draft => draft.id === saved.body.activeDraftVersionId);
  const input = { draftId: revision.id, contentHash: revision.contentHash, soundtrackRevision: null };
  const cut = (scope) => request(app).post(`${base}/film-chapter-cut`).send({ ...input, ...scope });
  await mkdir(join(ROOT(), 'images'), { recursive: true });
  await writeFile(join(ROOT(), 'images', 'a.png'), 'fixture');
  expect((await cut({ target: 'film' })).status).toBe(404);
  expect(await loadProjects()).toEqual([]);
  await writeFile(join(ROOT(), 'images', 'b.png'), 'fixture');
  const chapter = await cut({ target: 'chapter', chapterId: 'second' });
  const film = await cut({ target: 'film' });
  expect(chapter.status).toBe(201);
  expect(film.status).toBe(201);
  expect(await getProject(chapter.body.id)).toMatchObject({ name: 'Example Film · Draft 1 · Second', segments: [{ assetFile: 'b.png', durationSec: 3 }] });
  expect(await getProject(film.body.id)).toMatchObject({ name: 'Example Film · Draft 1',
    segments: [{ assetFile: 'a.png', durationSec: 2 }, { assetFile: 'b.png', durationSec: 3 }] });
  expect((await cut({ target: 'film', contentHash: '0'.repeat(64) })).status).toBe(409);
  expect(await loadProjects()).toHaveLength(2);
  const copy = await request(app).post(`${base}/film-chapter-cut?independent=true`).send({ ...input, target: 'film' });
  expect(copy.status).toBe(201);
  expect(copy.body.source.independent).toBe(true);
  expect(copy.body.id).not.toBe(film.body.id);
  expect((await request(app).get(base)).body.activeDraftBody).toBe(body);
  const { createFilmChapterCut } = await import('../../services/writersRoom/filmChapterCut.js');
  const { nativeFilmContentHash, nativeFilmRenderMatches } = await import('../../lib/film/filmNativeRenderProof.js');
  const alternate = await createFilmChapterCut(work.id, { ...input, target: 'film', finishingRevision: null }, {
    independent: true, nativeReleaseId: 'mp-example', canvas: { width: 1080, height: 1920 },
  });
  expect(alternate.source).toMatchObject({ chapterId: null, nativeReleaseId: 'mp-example', nativeContentHash: nativeFilmContentHash(film.body), independent: true });
  expect(alternate.canvas).toEqual({ width: 1080, height: 1920 });
  expect(alternate.segments.map(segment => segment.assetFile)).toEqual(['a.png', 'b.png']);
  expect(nativeFilmRenderMatches({ timeline: alternate, activeDraft: revision, expectedWorkId: work.id, expectedContentHash: alternate.source.nativeContentHash,
    entry: { id: 'fictional-render', timelineProjectId: alternate.id, timelineCutHash: timelineCutHash(alternate), width: 1080, height: 1920, durationSec: 5, fps: 24 } })).toBe(true);
  // The public timeline patch cannot forge a new Film proof; changed shot order invalidates it.
  const reordered = await request(app).patch(`/api/video-timeline/projects/${alternate.id}`).send({ segments: [...alternate.segments].reverse() });
  expect(reordered.status).toBe(200);
  expect(reordered.body.source.nativeContentHash).toBe(alternate.source.nativeContentHash);
  expect(nativeFilmContentHash(reordered.body)).not.toBe(alternate.source.nativeContentHash);
});

it('keeps hidden credits on the draft and prepares only visible designs with their placement', async () => {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Credits', kind: 'screenplay' })).body;
  const base = `/api/writers-room/works/${work.id}`;
  const body = 'INT. ROOM\n[[SHOT a 2s]]\n[[TAKE card.png]]\nWait.\n[[SHOT b 2s]]\n[[TAKE card.png]]\nLeave.';
  const saved = (await request(app).put(`${base}/draft`).send({ body })).body;
  const draft = saved.drafts.find(item => item.id === saved.activeDraftVersionId);
  await mkdir(join(ROOT(), 'images'), { recursive: true });
  await writeFile(join(ROOT(), 'images', 'card.png'), 'fixture');
  const version = { id: 'v1', code: 'function render(ctx, env) { ctx.fillText(env.title, 0, 0); }' };
  const designPlacement = { x: 5, y: -7, scale: 90 };
  const textEffect = { text: 'Pier', design: { active: 'v1', versions: [version] }, designPlacement };
  const shots = { a: { textEffect: { ...textEffect, hidden: true } }, b: { textEffect } };
  const finish = await request(app).put(`${base}/versions/${draft.id}/finishing`).send({ baseRevision: null, shots });
  expect(finish.status).toBe(200);
  expect(finish.body.shots).toMatchObject(shots);
  const cut = await request(app).post(`${base}/film-chapter-cut`).send({
    target: 'film', draftId: draft.id, contentHash: draft.contentHash, soundtrackRevision: null, finishingRevision: finish.body.revision,
  });
  expect(cut.status).toBe(201);
  const { segments } = await getProject(cut.body.id);
  expect(segments[0]).not.toHaveProperty('textEffect');
  expect(segments[1].textEffect).toMatchObject(textEffect);
});

it('persists voiceover levels and prepares only the audible takes alongside the master', async () => {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Test narration', kind: 'screenplay' })).body;
  const base = `/api/writers-room/works/${work.id}`;
  const saved = (await request(app).put(`${base}/draft`).send({ body: 'INT. ROOM\n[[SHOT a 5s]]\n[[TAKE still.png]]\nWait.' })).body;
  const draft = saved.drafts.find(item => item.id === saved.activeDraftVersionId);
  const tracks = [
    { role: 'master', filename: 'mix.wav' },
    { role: 'voiceover', id: 'old', filename: 'old.wav', muted: true, offsetSec: 1.125 },
    { role: 'voiceover', id: 'new', filename: 'new.wav', offsetSec: 1.125, gain: 3.981 },
    { role: 'voiceover', id: 'quiet', filename: 'quiet.wav', offsetSec: 3, gain: 0.75 },
  ];
  await mkdir(join(ROOT(), 'images'), { recursive: true });
  await writeFile(join(ROOT(), 'images', 'still.png'), 'fixture');
  await mkdir(join(ROOT(), 'music'), { recursive: true });
  for (const track of tracks) await writeFile(join(ROOT(), 'music', track.filename), 'fixture');
  const bound = await request(app).put(`${base}/versions/${draft.id}/soundtrack`).send({ baseRevision: null, tracks });
  expect(bound.status).toBe(200);
  const reloaded = (await request(app).get(base)).body;
  expect(reloaded.activeDraftVersionId).toBe(draft.id);
  const { soundtrack } = reloaded.drafts.find(item => item.id === draft.id);
  expect(soundtrack.tracks).toMatchObject(tracks);
  const cut = await request(app).post(`${base}/film-chapter-cut`)
    .send({ target: 'film', draftId: draft.id, contentHash: draft.contentHash, soundtrackRevision: soundtrack.revision });
  expect(cut.status).toBe(201);
  expect((await getProject(cut.body.id)).audio.tracks).toMatchObject([
    { assetFile: 'mix.wav', startSec: 0, volume: 1 }, { assetFile: 'new.wav', startSec: 1.125, volume: 3.981 },
    { assetFile: 'quiet.wav', startSec: 3, volume: 0.75 },
  ]);
});

it('copies the Film Look onto the prepared cut and Remove clears it from that timeline only', async () => {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Graded Film', kind: 'screenplay' })).body;
  const base = `/api/writers-room/works/${work.id}`;
  const body = '[[CHAPTER first | First]]\nINT. ROOM\n[[SHOT a 2s]]\n[[TAKE a.png]]\nWait.\n'
    + '[[CHAPTER second | Second]]\nEXT. FIELD\n[[SHOT b 3s]]\n[[TAKE b.png]]\nRun.';
  const saved = await request(app).put(`${base}/draft`).send({ body });
  const revision = saved.body.drafts.find(draft => draft.id === saved.body.activeDraftVersionId);
  await mkdir(join(ROOT(), 'images'), { recursive: true });
  await writeFile(join(ROOT(), 'images', 'a.png'), 'fixture');
  await writeFile(join(ROOT(), 'images', 'b.png'), 'fixture');
  const look = filmLookPreset('kodak-double-x');
  const shotLook = filmLookPreset('polaroid');
  const finishing = await request(app).put(`${base}/versions/${revision.id}/finishing`)
    .send({ baseRevision: null, filmLook: look, shots: { b: { filmLook: shotLook } } });
  expect(finishing.status).toBe(200);
  const input = { draftId: revision.id, contentHash: revision.contentHash, soundtrackRevision: null };
  const cut = await request(app).post(`${base}/film-chapter-cut`).send({ ...input, target: 'chapter', chapterId: 'second' });
  expect(cut.status).toBe(201);
  const expected = { filmLook: look };
  const prepared = (await request(app).get(`/api/video-timeline/projects/${cut.body.id}`)).body;
  expect(prepared.finishing).toEqual(expected);
  expect(prepared.segments.map(segment => segment.filmLook)).toEqual([shotLook]);
  const other = (await request(app).post(`${base}/film-chapter-cut`).send({ ...input, target: 'film' })).body;

  const removed = await request(app).patch(`/api/video-timeline/projects/${cut.body.id}`)
    .send({ finishing: null, expectedUpdatedAt: cut.body.updatedAt });
  expect(removed.status).toBe(200);
  expect(removed.body).not.toHaveProperty('finishing');
  expect(await getProject(cut.body.id)).not.toHaveProperty('finishing');
  expect((await getProject(other.id)).finishing.filmLook).toEqual(look);
  // Undo puts the same finishing back; a malformed look is refused.
  const restored = await request(app).patch(`/api/video-timeline/projects/${cut.body.id}`).send({ finishing: expected });
  expect(restored.body.finishing).toEqual(expected);
  const bad = await request(app).patch(`/api/video-timeline/projects/${cut.body.id}`)
    .send({ finishing: { filmLook: { grain: 99 }, scenes: [] } });
  expect(bad.status).toBe(400);
});

it('refuses a cut or OTIO export from a finishing revision that has since been saved, and records the revisions a new cut was prepared from', async () => {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Revised Look', kind: 'screenplay' })).body;
  const base = `/api/writers-room/works/${work.id}`;
  const saved = await request(app).put(`${base}/draft`).send({ body: '[[CHAPTER first | First]]\nINT. ROOM\n[[SHOT a 2s]]\n[[TAKE a.png]]\nWait.\n' });
  const revision = saved.body.drafts.find(draft => draft.id === saved.body.activeDraftVersionId);
  await mkdir(join(ROOT(), 'images'), { recursive: true });
  await writeFile(join(ROOT(), 'images', 'a.png'), 'fixture');
  const first = await request(app).put(`${base}/versions/${revision.id}/finishing`)
    .send({ baseRevision: null, filmLook: filmLookPreset('polaroid') });
  expect(first.status).toBe(200);
  const finishingRevision = async () => (await request(app).get(base)).body.drafts.find(draft => draft.id === revision.id).finishing.revision;
  const firstRevision = await finishingRevision();
  const input = { draftId: revision.id, contentHash: revision.contentHash, soundtrackRevision: null };
  // A later finishing save moves the revision on; the stale handoff is refused on both exports.
  await request(app).put(`${base}/versions/${revision.id}/finishing`)
    .send({ baseRevision: firstRevision, filmLook: filmLookPreset('kodak-double-x') });
  expect((await request(app).post(`${base}/film-chapter-cut`).send({ ...input, target: 'film', finishingRevision: firstRevision })).status).toBe(409);
  expect((await request(app).post(`${base}/film-otio-export`).send({ ...input, target: 'film', finishingRevision: firstRevision })).status).toBe(409);
  expect((await request(app).post(`${base}/film-chapter-cut`).send({ ...input, target: 'film', finishingRevision: null })).status).toBe(409);
  const fresh = await finishingRevision();
  const cut = await request(app).post(`${base}/film-chapter-cut`).send({ ...input, target: 'film', finishingRevision: fresh });
  expect(cut.status).toBe(201);
  // A caller that omits the revision keeps the old behavior and its cut is not checked against finishing later.
  const legacy = await request(app).post(`${base}/film-chapter-cut`).send({ ...input, target: 'film' });
  expect(legacy.status).toBe(201);
  const listed = (await request(app).get(`${base}/film-cuts`)).body;
  expect(listed.find(item => item.projectId === cut.body.id)).toMatchObject({ soundtrackRevision: null, finishingRevision: fresh });
  expect(listed.find(item => item.projectId === legacy.body.id)).not.toHaveProperty('finishingRevision');
  expect(listed.find(item => item.projectId === legacy.body.id)).not.toHaveProperty('finishingFingerprint');
  expect(listed.find(item => item.projectId === legacy.body.id)).toHaveProperty('soundtrackRevision', null);

  // A change dates the cut, and the same settings saved again do not (#28730).
  const changesAfter = async filmLook => {
    await request(app).put(`${base}/versions/${revision.id}/finishing`).send({ baseRevision: await finishingRevision(), filmLook });
    const draft = (await request(app).get(base)).body.drafts.find(item => item.id === revision.id);
    expect(draft.finishing.revision).not.toBe(fresh);
    return filmCutChanges(listed.find(item => item.projectId === cut.body.id), draft);
  };
  expect(await changesAfter(filmLookPreset('polaroid'))).toEqual(['finishing settings']);
  expect(await changesAfter(filmLookPreset('kodak-double-x'))).toEqual([]);
});

it('keeps a prepared cut and its MP4 sizes distinct across changes of project frame', async () => {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Portraits', kind: 'screenplay' })).body;
  const base = `/api/writers-room/works/${work.id}`;
  const saved = (await request(app).put(`${base}/draft`).send({ body: 'INT. ROOM\n[[SHOT a 2s]]\n[[TAKE frame.png]]\nWait.' })).body;
  const draft = saved.drafts.find(item => item.id === saved.activeDraftVersionId);
  await mkdir(join(ROOT(), 'images'), { recursive: true });
  await writeFile(join(ROOT(), 'images', 'frame.png'), 'fixture');
  const input = { draftId: draft.id, contentHash: draft.contentHash, soundtrackRevision: null };
  const wide = { width: 1920, height: 1080 };
  const classic = { width: 1440, height: 1080 };
  const original = (await request(app).post(`${base}/film-chapter-cut`).send({ ...input, target: 'film', finishingRevision: null })).body;
  expect(original.canvas).toEqual(wide);
  // A legacy history row has dimensions but predates cut hashes.
  await saveHistory([{ id: 'wide', timelineProjectId: original.id, filename: 'wide.mp4', createdAt: '2026-01-02T00:00:00.000Z', ...wide }]);
  const settings = await request(app).put(`${base}/versions/${draft.id}/finishing`)
    .send({ baseRevision: null, frame: { aspect: '4:3', height: 1080 } });
  expect(settings.status).toBe(200);
  const listed = async () => (await request(app).get(`${base}/film-cuts`)).body[0];
  expect(await listed()).toMatchObject({ canvas: wide, lastRender: { canvas: wide } });
  const updated = await request(app).post(`${base}/film-cuts/${original.id}/update`)
    .send({ ...input, expectedUpdatedAt: original.updatedAt, finishingRevision: settings.body.revision });
  expect(updated.status).toBe(200);
  expect(updated.body.project.canvas).toEqual(classic);
  expect(updated.body.lastRender).toMatchObject({ canvas: wide, olderCut: true });
  expect(await listed()).toMatchObject({ canvas: classic, lastRender: { canvas: wide, olderCut: true } });

  // A new footage preference changes no existing pixels. Cropping changes pixels even on this same canvas.
  await saveHistory([{ id: 'classic', timelineProjectId: original.id, filename: 'classic.mp4', createdAt: '2026-01-03T00:00:00.000Z',
    ...classic, timelineCutHash: timelineCutHash(updated.body.project) }]);
  const change = async (prev, frame) => {
    const saved = await request(app).put(`${base}/versions/${draft.id}/finishing`)
      .send({ baseRevision: prev.source.finishingRevision, frame });
    expect(saved.status).toBe(200);
    const result = await request(app).post(`${base}/film-cuts/${original.id}/update`)
      .send({ ...input, expectedUpdatedAt: prev.updatedAt, finishingRevision: saved.body.revision });
    expect(result.status).toBe(200);
    return result.body;
  };
  const frame = { aspect: '4:3', height: 1080, sourceAspect: '16:9' };
  const pinned = await change(updated.body.project, frame);
  expect(pinned.lastRender.historyId).toBe('classic');
  expect(pinned.lastRender).not.toHaveProperty('olderCut');
  const cropped = await change(pinned.project, { ...frame, fit: 'crop' });
  expect(cropped.lastRender).toMatchObject({ historyId: 'classic', olderCut: true });
  expect(cropped.project.segments[0].crop).toEqual({ x: 50, y: 50 });
  const noRevision = await request(app).post(`${base}/film-chapter-cut`).send({ ...input, target: 'film' });
  expect(noRevision.status).toBe(201);
  expect(noRevision.body.source.finishingRevision).toBe(cropped.project.source.finishingRevision);
});

it('stores 24 fps with every cut of a film and exports at it, whatever rate the first take has (#28368)', async () => {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Mixed rates', kind: 'screenplay' })).body;
  const base = `/api/writers-room/works/${work.id}`;
  const body = 'INT. ROOM\n[[SHOT a 2s]]\n[[TAKE phone.mp4]]\nWait.\n[[SHOT b 2s]]\n[[TAKE wide.mp4]]\nRun.';
  const saved = (await request(app).put(`${base}/draft`).send({ body })).body;
  const draft = saved.drafts.find(item => item.id === saved.activeDraftVersionId);
  await mkdir(join(ROOT(), 'videos'), { recursive: true });
  for (const name of ['phone.mp4', 'wide.mp4']) await writeFile(join(ROOT(), 'videos', name), 'fixture');
  const takes = (firstFps) => [
    { id: 'phone', filename: 'phone.mp4', createdAt: '2026-01-01T00:00:00.000Z', width: 1080, height: 1920, fps: firstFps, numFrames: firstFps * 5 },
    { id: 'wide', filename: 'wide.mp4', createdAt: '2026-01-01T00:00:00.000Z', width: 1920, height: 1080, fps: 24, numFrames: 120 },
  ];
  await saveHistory(takes(60));
  const input = { draftId: draft.id, contentHash: draft.contentHash, soundtrackRevision: null };
  const cut = (query, scope) => request(app).post(`${base}/film-chapter-cut${query}`).send({ ...input, ...scope });
  const made = [
    await cut('', { target: 'film' }), await cut('?independent=true', { target: 'film' }),
    await cut('?independent=true', { target: 'shots', shotIds: ['a'] }),
  ];
  made.push(await request(app).post(`/api/video-timeline/projects/${made[0].body.id}/duplicate`).send({}));
  for (const { status, body: project } of made) {
    expect(status, JSON.stringify(project)).toBe(201);
    expect((await getProject(project.id)).fps).toBe(24);
    expect(await resolveTimeline(project, { pictureOnly: true })).toMatchObject({ canonW: 1920, canonH: 1080, fps: 24 });
  }

  // Cuts from before the rate was stored have it at once. Their last exports stay the current ones at the rate of the first take.
  const file = join(ROOT(), 'video-projects.json');
  const projects = JSON.parse(await readFile(file, 'utf8')).map(({ fps: _fps, ...project }) => project);
  // This one is older still: it has no size either.
  delete projects.find(project => project.id === made[1].body.id).canvas;
  await writeFile(file, JSON.stringify(projects));
  const exportOf = (project, over) => ({ id: `mp4-${project.id}`, timelineProjectId: project.id, filename: `${project.id}.mp4`, createdAt: '2026-01-02T00:00:00.000Z',
    width: 1920, height: 1080, fps: 30, timelineCutHash: timelineCutHash({ ...project, fps: undefined }), ...over });
  const older = async (id) => {
    const { lastRender } = (await request(app).get(`${base}/film-cuts`)).body.find(row => row.projectId === id);
    expect(lastRender).toMatchObject({ historyId: `mp4-${id}` });
    return lastRender.olderCut ?? false;
  };
  const [managed, independent] = made.map(({ body: project }) => project);
  const edit = (id, patch) => request(app).patch(`/api/video-timeline/projects/${id}`).send(patch);
  const phone = { width: 1080, height: 1920 };
  await saveHistory([...takes(30), exportOf(managed), exportOf({ ...independent, canvas: undefined }, phone)]);
  expect([await older(managed.id), await older(independent.id)]).toEqual([false, false]);
  expect(await resolveTimeline(await getProject(managed.id), { pictureOnly: true })).toMatchObject({ fps: 24 });

  // A rate that somebody chose counts.
  expect((await edit(independent.id, { fps: 60 })).status).toBe(200);
  expect(await older(independent.id)).toBe(true);
  await edit(independent.id, { fps: 24 });
  expect(await older(independent.id)).toBe(false);

  // So does the rate of an export made since. A new name, which stores the missing size, is no edit of the picture.
  const { canvas: _canvas, ...unsized } = { ...independent, fps: 24 };
  await saveHistory([...takes(30), exportOf(managed), exportOf(unsized, { ...phone, fps: 24, timelineCutHash: timelineCutHash(unsized) })]);
  await writeFile(file, JSON.stringify(projects));
  expect(await older(independent.id)).toBe(false);
  expect((await edit(independent.id, { name: 'Renamed' })).body.canvas).toEqual(phone);
  expect(await older(independent.id)).toBe(false);

  const { audio } = await getProject(managed.id);
  expect((await edit(managed.id, { audio: { ...audio, clipVolume: 0.5 } })).status).toBe(200);
  expect(await older(managed.id)).toBe(true);
});

it('lists the cuts prepared from one film, with their source, and never another film\'s', async () => {
  const make = async (title) => {
    const work = (await request(app).post('/api/writers-room/works').send({ title, kind: 'screenplay' })).body;
    const base = `/api/writers-room/works/${work.id}`;
    const saved = await request(app).put(`${base}/draft`).send({ body: '[[CHAPTER first | First]]\nINT. ROOM\n[[SHOT a 2s]]\n[[TAKE a.png]]\nWait.\n' });
    const revision = saved.body.drafts.find(draft => draft.id === saved.body.activeDraftVersionId);
    return { work, base, revision };
  };
  await mkdir(join(ROOT(), 'images'), { recursive: true });
  await writeFile(join(ROOT(), 'images', 'a.png'), 'fixture');
  const one = await make('Listed Film');
  const two = await make('Other Film');
  const input = rev => ({ draftId: rev.id, contentHash: rev.contentHash, soundtrackRevision: null });
  const chapter = await request(app).post(`${one.base}/film-chapter-cut`).send({ ...input(one.revision), target: 'chapter', chapterId: 'first' });
  await request(app).post(`${one.base}/film-chapter-cut`).send({ ...input(one.revision), target: 'film' });
  await request(app).post(`${two.base}/film-chapter-cut`).send({ ...input(two.revision), target: 'film' });
  const manual = await request(app).post('/api/video-timeline/projects').send({ name: 'Manual' });
  expect(await getProject(manual.body.id)).not.toHaveProperty('source');

  const list = () => request(app).get(`${one.base}/film-cuts`);
  const initial = await list();
  expect(initial.status).toBe(200);
  // Listing cut metadata must work even when the active draft body cannot be read.
  const draftPath = wrDraftPath(one.work.id, one.revision.id);
  await rename(draftPath, `${draftPath}.fixture`);
  await mkdir(draftPath);
  const after = await list();
  expect(after.status).toBe(200);
  expect(after.body).toEqual(initial.body);
  const listed = after.body;
  expect(listed).toHaveLength(2);
  expect(listed.find(item => item.projectId === chapter.body.id)).toMatchObject({
    chapterId: 'first', draftId: one.revision.id, contentHash: one.revision.contentHash,
  });
  expect(listed.find(item => item.projectId === chapter.body.id)).not.toHaveProperty('lastRender');
  expect((await request(app).get(`${two.base}/film-cuts`)).body).toHaveLength(1);
  // What the latest MP4 did not draw stays readable here; a render from before notes were kept has none.
  const rendered = { id: 'r1', filename: 'r.mp4', createdAt: '2026-01-01T00:00:00.000Z', timelineProjectId: chapter.body.id };
  const chapterRender = async () => (await list()).body.find(item => item.projectId === chapter.body.id).lastRender;
  await saveHistory([rendered]);
  expect(await chapterRender()).not.toHaveProperty('notes');
  await saveHistory([{ ...rendered, notes: ['Shot a: example note.'] }]);
  expect((await chapterRender()).notes).toEqual(['Shot a: example note.']);
  await saveHistory([]);
  expect((await request(app).get('/api/writers-room/works/wr-work-00000000-0000-0000-0000-000000000000/film-cuts')).status).toBe(404);
  const del = await request(app).delete(`/api/video-timeline/projects/${chapter.body.id}`);
  expect(del.status).toBe(200);
  expect((await request(app).get(`${one.base}/film-cuts`)).body).toHaveLength(1);
});

it('names a cut after its version, numbers a second cut of it, and renames on Update cut only what Film named', async () => {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Named Film', kind: 'screenplay' })).body;
  const base = `/api/writers-room/works/${work.id}`;
  await request(app).put(`${base}/draft`).send({ body: '[[CHAPTER first | First]]\nINT. ROOM\n[[SHOT a 2s]]\n[[TAKE a.png]]\nWait.\n' });
  const version = async (label) => {
    const { drafts, activeDraftVersionId } = (await request(app).post(`${base}/versions`).send({ label })).body;
    const { id, contentHash } = drafts.find(draft => draft.id === activeDraftVersionId);
    return { draftId: id, contentHash, soundtrackRevision: null };
  };
  await mkdir(join(ROOT(), 'images'), { recursive: true });
  await writeFile(join(ROOT(), 'images', 'a.png'), 'fixture');
  const cut = async (input, scope) => (await request(app).post(`${base}/film-chapter-cut`).send({ ...input, ...scope })).body;
  const film = { target: 'film' };
  const rough = await version('Rough cut');
  // Prepared at the same moment, they still get two names.
  const [one, two] = await Promise.all([cut(rough, film), cut(rough, film)]);
  expect([one.name, two.name].sort()).toEqual(['Named Film · Rough cut', 'Named Film · Rough cut (2)']);
  const chapter = await cut(rough, { target: 'chapter', chapterId: 'first' });
  const typed = await cut(rough, film);
  const lookalike = await cut(rough, film);
  const rename = (project, name) => request(app).patch(`/api/video-timeline/projects/${project.id}`).send({ name });
  await rename(typed, 'Cut for the review');
  await rename(lookalike, 'Named Film · Rough cut (9)');
  // Cuts from before the version was in the name: what Film wrote, and a number the user added to tell two apart.
  const [older, numbered] = [await cut(rough, film), await cut(rough, film)];
  const file = join(ROOT(), 'video-projects.json');
  await writeFile(file, JSON.stringify((await loadProjects()).map((project) => {
    const name = { [older.id]: 'Named Film · Full film', [numbered.id]: 'Named Film · Full film (2)' }[project.id];
    return name ? { ...project, name, source: { ...project.source, namedByFilm: undefined } } : project;
  })));

  const fine = await version('Fine cut');
  expect((await cut(fine, film)).name).toBe('Named Film · Fine cut');
  const update = async ({ id }) => {
    const { updatedAt } = await getProject(id);
    return (await request(app).post(`${base}/film-cuts/${id}/update`).send({ ...fine, expectedUpdatedAt: updatedAt })).body.project.name;
  };
  expect(await update(two)).toBe('Named Film · Fine cut (2)');
  expect(await update(two)).toBe('Named Film · Fine cut (2)');
  expect(await update(older)).toBe('Named Film · Fine cut (3)');
  expect(await update(chapter)).toBe('Named Film · Fine cut · First');
  for (const [project, name] of [[typed, 'Cut for the review'], [lookalike, 'Named Film · Rough cut (9)'], [numbered, 'Named Film · Full film (2)']]) {
    expect(await update(project)).toBe(name);
    expect(await update(project)).toBe(name);
  }
  expect((await getProject(one.id)).name).toBe('Named Film · Rough cut' + (one.name.endsWith(')') ? ' (2)' : ''));
});

it('updates a stale cut in place: Film lanes and soundtrack are replaced, overlays and extra audio stay, and a timeline edited meanwhile is refused', async () => {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Updated Film', kind: 'screenplay' })).body;
  const base = `/api/writers-room/works/${work.id}`;
  const script = shots => `[[CHAPTER first | First]]\nINT. ROOM\n${shots}`;
  const saved = await request(app).put(`${base}/draft`).send({ body: script('[[SHOT a 2s]]\n[[TAKE a.png]]\nWait.\n[[SHOT b 3s]]\n[[TAKE b.png]]\nRun.\n') });
  const revision = saved.body.drafts.find(draft => draft.id === saved.body.activeDraftVersionId);
  await mkdir(join(ROOT(), 'images'), { recursive: true });
  for (const name of ['a.png', 'b.png', 'logo.png']) await writeFile(join(ROOT(), 'images', name), 'fixture');
  const cut = await request(app).post(`${base}/film-chapter-cut`)
    .send({ draftId: revision.id, contentHash: revision.contentHash, soundtrackRevision: null, target: 'film' });
  expect(cut.status).toBe(201);
  const overlay = { assetKind: 'images', assetFile: 'logo.png', startSec: 3, durationSec: 2 };
  const bed = { assetKind: 'music', assetFile: 'bed.wav', label: 'Room tone', startSec: 0, durationSec: 4 };
  const edited = await request(app).patch(`/api/video-timeline/projects/${cut.body.id}`)
    .send({ overlays: [overlay], audio: { tracks: [bed] }, expectedUpdatedAt: cut.body.updatedAt });
  expect(edited.status).toBe(200);
  // Shorten the film so the overlay (3s to 5s) runs past the new 2s end.
  const next = await request(app).put(`${base}/draft`).send({ body: script('[[SHOT a 2s]]\n[[TAKE a.png]]\nWait.\n') });
  const fresh = next.body.drafts.find(draft => draft.id === next.body.activeDraftVersionId);
  const update = { draftId: fresh.id, contentHash: fresh.contentHash, soundtrackRevision: null };
  const url = `${base}/film-cuts/${cut.body.id}/update`;

  // A save in Video Timeline after the list loaded refuses the update and leaves the timeline alone.
  const behind = await request(app).post(url).send({ ...update, expectedUpdatedAt: cut.body.updatedAt });
  expect(behind.status).toBe(409);
  expect(behind.body.error).toMatch(/Reload the cuts/);
  expect((await getProject(cut.body.id)).segments).toHaveLength(2);

  const rendered = async (id, at) => ({ id, createdAt: at, filename: `timeline-${id}.mp4`, timelineProjectId: cut.body.id, timelineCutHash: timelineCutHash(await getProject(cut.body.id)) });
  const lastRender = async () => (await request(app).get(`${base}/film-cuts`)).body[0].lastRender;
  const before = await rendered('before', '2026-01-01T00:00:00.000Z');
  await saveHistory([before]);
  expect(await lastRender()).toEqual({ historyId: 'before', filename: 'timeline-before.mp4', at: '2026-01-01T00:00:00.000Z' });
  const done = await request(app).post(url).send({ ...update, expectedUpdatedAt: edited.body.updatedAt });
  expect(done.status).toBe(200);
  expect(done.body.overlaysPastEnd).toEqual([overlay]);
  // The render still shows the cut from before the update, until the updated cut is rendered.
  expect(await lastRender()).toEqual({ historyId: 'before', filename: 'timeline-before.mp4', at: '2026-01-01T00:00:00.000Z', olderCut: true });
  await saveHistory([await rendered('after', '2026-01-02T00:00:00.000Z'), before]);
  expect(await lastRender()).toEqual({ historyId: 'after', filename: 'timeline-after.mp4', at: '2026-01-02T00:00:00.000Z' });
  await saveHistory([]);
  const project = await getProject(cut.body.id);
  expect(project).toMatchObject({
    name: 'Updated Film · Draft 1', segments: [{ assetFile: 'a.png', durationSec: 2 }],
    overlays: [overlay], audio: { tracks: [{ assetFile: 'bed.wav', label: 'Room tone' }] }, source: { draftId: fresh.id, contentHash: fresh.contentHash },
  });
  const listed = (await request(app).get(`${base}/film-cuts`)).body;
  expect(listed).toHaveLength(1);
  expect(listed[0]).toMatchObject({ projectId: cut.body.id, draftId: fresh.id, contentHash: fresh.contentHash });
  // Another film's id or an unknown timeline is a 404, and a bad body is a 400.
  expect((await request(app).post(`${base}/film-cuts/absent/update`).send({ ...update, expectedUpdatedAt: 'x' })).status).toBe(404);
  expect((await request(app).post(url).send({ ...update, target: 'film', expectedUpdatedAt: 'x' })).status).toBe(400);
});

it('exports the take that plays, and an update after a switch leaves no lane for the old take (#25167)', async () => {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example takes', kind: 'screenplay' })).body;
  const base = `/api/writers-room/works/${work.id}`;
  const saved = (await request(app).put(`${base}/draft`).send({ body: 'INT. ROOM\n[[SHOT a 5s]]\n[[TAKE a.png]]\nWait.' })).body;
  const draft = saved.drafts.find(item => item.id === saved.activeDraftVersionId);
  await Promise.all([['images', 'a.png'], ['music', 'first.wav'], ['music', 'other.wav']].map(async ([area, name]) => {
    await mkdir(join(ROOT(), area), { recursive: true });
    await writeFile(join(ROOT(), area, name), 'fixture');
  }));
  const save = (track, baseRevision) => request(app).put(`${base}/versions/${draft.id}/soundtrack`).send({ tracks: [track], baseRevision });
  const cue = { role: 'effects', id: 'cue-1', filename: 'first.wav', label: 'First', durationSec: 4, offsetSec: 1, gain: 0.5, muted: false,
    anchorShotId: 'a', endSec: 3, takes: [{ filename: 'other.wav', label: 'Other', durationSec: 2 }] };
  const before = (await save(cue, null)).body;
  const input = { draftId: draft.id, contentHash: draft.contentHash, soundtrackRevision: before.revision };
  const cut = await request(app).post(`${base}/film-chapter-cut`).send({ ...input, target: 'film' });
  expect(cut.status, JSON.stringify(cut.body)).toBe(201);
  expect((await getProject(cut.body.id)).audio.tracks).toMatchObject([{ assetFile: 'first.wav', startSec: 1, durationSec: 3, volume: 0.5 }]);

  const after = (await save(selectTrackTake(before.tracks[0], before.tracks[0].takes[0]), before.revision)).body;
  const updated = await request(app).post(`${base}/film-cuts/${cut.body.id}/update`)
    .send({ ...input, soundtrackRevision: after.revision, expectedUpdatedAt: cut.body.updatedAt });
  expect(updated.status, JSON.stringify(updated.body)).toBe(200);
  const { tracks } = (await getProject(cut.body.id)).audio;
  expect(tracks).toHaveLength(1);
  expect(tracks[0]).toMatchObject({ assetFile: 'other.wav', startSec: 1, durationSec: 2, volume: 0.5 });
});

it('takes out the sound the film no longer has when a cut is updated, and keeps what was added in the timeline', async () => {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example sound', kind: 'screenplay' })).body;
  const base = `/api/writers-room/works/${work.id}`;
  const saved = (await request(app).put(`${base}/draft`).send({ body: 'INT. ROOM\n[[SHOT a 5s]]\n[[TAKE a.png]]\nWait.' })).body;
  const draft = saved.drafts.find(item => item.id === saved.activeDraftVersionId);
  await Promise.all([['images', 'a.png'], ['music', 'song.wav'], ['music', 'film-dialogue-1.wav'], ['music', 'film-dialogue-2.wav'], ['music', 'mine.wav']].map(async ([area, name]) => {
    await mkdir(join(ROOT(), area), { recursive: true });
    await writeFile(join(ROOT(), area, name), 'fixture');
  }));
  const save = async (tracks, baseRevision) => (await request(app).put(`${base}/versions/${draft.id}/soundtrack`).send({ tracks, baseRevision })).body;
  // A voice line render replaces its earlier stem, so the draft no longer names the old file.
  const stem = (filename) => ({ role: 'dialogue', filename, source: 'abc' });
  const before = await save([{ role: 'score', filename: 'song.wav' }, stem('film-dialogue-1.wav')], null);
  const input = { draftId: draft.id, contentHash: draft.contentHash, soundtrackRevision: before.revision };
  const cut = (await request(app).post(`${base}/film-chapter-cut`).send({ ...input, target: 'film' })).body;
  const mine = { assetKind: 'music', assetFile: 'mine.wav', startSec: 0, durationSec: 4 };
  const edited = (await request(app).patch(`/api/video-timeline/projects/${cut.id}`)
    .send({ audio: { tracks: [...cut.audio.tracks, mine] }, expectedUpdatedAt: cut.updatedAt })).body;

  const after = await save([stem('film-dialogue-2.wav')], before.revision);
  const updated = await request(app).post(`${base}/film-cuts/${cut.id}/update`)
    .send({ ...input, soundtrackRevision: after.revision, expectedUpdatedAt: edited.updatedAt });
  expect(updated.status, JSON.stringify(updated.body)).toBe(200);
  expect((await getProject(cut.id)).audio.tracks.map(track => track.assetFile)).toEqual(['film-dialogue-2.wav', 'mine.wav']);
});

it('keeps attachments to the shots that an updated cut still has, and reports the others (#27858)', async () => {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Attached Film', kind: 'screenplay' })).body;
  const base = `/api/writers-room/works/${work.id}`;
  const shot = (id, sec) => `[[SHOT ${id} ${sec}s]]\n[[TAKE ${id}.png]]\nWait.\n`;
  const draftOf = async (...shots) => {
    const { body } = await request(app).put(`${base}/draft`).send({ body: `INT. ROOM\n${shots.join('')}` });
    return body.drafts.find(item => item.id === body.activeDraftVersionId);
  };
  await Promise.all([...['a', 'b', 'c', 'logo'].map(name => ['images', `${name}.png`]), ...['score', 'cue', 'mine'].map(name => ['music', `${name}.wav`])].map(async ([area, name]) => {
    await mkdir(join(ROOT(), area), { recursive: true });
    await writeFile(join(ROOT(), area, name), 'fixture');
  }));
  const draft = await draftOf(shot('a', 2), shot('b', 3), shot('c', 2));
  const bind = async (id, tracks, baseRevision) => (await request(app).put(`${base}/versions/${id}/soundtrack`).send({ tracks, baseRevision })).body;
  const score = { role: 'score', filename: 'score.wav' };
  const cue = { role: 'effects', id: 'cue-1', filename: 'cue.wav', label: 'Door', durationSec: 1, offsetSec: 2.5, anchorShotId: 'b' };
  const sound = await bind(draft.id, [score, cue], null);
  const cut = (await request(app).post(`${base}/film-chapter-cut`)
    .send({ draftId: draft.id, contentHash: draft.contentHash, soundtrackRevision: sound.revision, target: 'film' })).body;
  // Film attaches nothing itself, and its shots keep their ids from one version to the next.
  expect(cut.segments.map(segment => segment.placementId)).toEqual(['shot-a', 'shot-b', 'shot-c']);
  expect(cut.audio.tracks.map(track => track.attachment)).toEqual([undefined, undefined]);

  const link = parentId => ({ attachment: { parentId, offsetSec: 0 } });
  const logo = { assetKind: 'images', assetFile: 'logo.png', durationSec: 1 };
  const [scoreTrack, cueTrack] = cut.audio.tracks;
  const mine = { assetKind: 'music', assetFile: 'mine.wav', label: 'Mine', startSec: 5.5, durationSec: 1 };
  const edited = await request(app).patch(`/api/video-timeline/projects/${cut.id}`).send({
    overlays: [{ ...logo, startSec: 2.4, ...link('shot-b') }, { ...logo, startSec: 0.5 }],
    audio: { tracks: [scoreTrack, { ...cueTrack, startSec: 2.75, ...link('shot-b') }, { ...mine, ...link('shot-c') }, { ...cueTrack, placementId: 'second-door', startSec: 6 }] },
    supportsAttachments: true, expectedUpdatedAt: cut.updatedAt,
  });
  expect(edited.status, JSON.stringify(edited.body)).toBe(200);

  const update = async (next, revision, expectedUpdatedAt) => {
    const res = await request(app).post(`${base}/film-cuts/${cut.id}/update`)
      .send({ draftId: next.id, contentHash: next.contentHash, soundtrackRevision: revision, expectedUpdatedAt });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body;
  };
  // Shot b now opens the film and shot c is out of it.
  const next = await draftOf(shot('b', 3), shot('a', 2));
  const { project, detached } = await update(next, (await bind(next.id, [score, cue], next.soundtrack?.revision ?? null)).revision, edited.body.updatedAt);
  expect(project.segments.map(segment => segment.placementId)).toEqual(['shot-b', 'shot-a']);
  expect(project.overlays).toMatchObject([{ startSec: 0.4, attachment: { parentId: 'shot-b', offsetSec: 0.4 } }, { startSec: 0.5 }]);
  expect(project.audio.tracks).toMatchObject([
    { assetFile: 'score.wav', startSec: 0, placementId: scoreTrack.placementId },
    { assetFile: 'cue.wav', startSec: 0.75, placementId: cueTrack.placementId, attachment: { parentId: 'shot-b', offsetSec: 0.75 } },
    { assetFile: 'mine.wav', startSec: 5.5 },
    { assetFile: 'cue.wav', startSec: 6, placementId: 'second-door' },
  ]);
  expect([project.overlays[1], project.audio.tracks[0], project.audio.tracks[2]].some(entry => entry.attachment)).toBe(false);
  expect(detached).toEqual([{ lane: 'audio', assetKind: 'music', assetFile: 'mine.wav', label: 'Mine', startSec: 5.5, durationSec: 1, reason: 'picture-gone' }]);

  // The film drops its own cue, which was attached by hand: it goes, and that is said.
  const silent = await update(next, (await bind(next.id, [score], (await request(app).get(base)).body.drafts.find(item => item.id === next.id).soundtrack.revision)).revision, project.updatedAt);
  expect(silent.project.audio.tracks.map(track => track.placementId)).toEqual([scoreTrack.placementId, project.audio.tracks[2].placementId, 'second-door']);
  expect(silent.detached).toMatchObject([{ assetFile: 'cue.wav', reason: 'removed' }]);
});

it('prepares a film longer than ten minutes with its score', async () => {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example feature', kind: 'screenplay' })).body;
  const base = `/api/writers-room/works/${work.id}`;
  const body = `INT. ROOM\n${['a', 'b', 'c'].map(id => `[[SHOT ${id} 250s]]\n[[TAKE a.png]]\nWait.`).join('\n')}`;
  const saved = (await request(app).put(`${base}/draft`).send({ body })).body;
  const draft = saved.drafts.find(item => item.id === saved.activeDraftVersionId);
  for (const [area, name] of [['images', 'a.png'], ['music', 'song.wav']]) {
    await mkdir(join(ROOT(), area), { recursive: true });
    await writeFile(join(ROOT(), area, name), 'fixture');
  }
  const { revision } = (await request(app).put(`${base}/versions/${draft.id}/soundtrack`).send({ tracks: [{ role: 'score', filename: 'song.wav' }], baseRevision: null })).body;
  const cut = await request(app).post(`${base}/film-chapter-cut`)
    .send({ draftId: draft.id, contentHash: draft.contentHash, soundtrackRevision: revision, target: 'film' });
  expect(cut.status, JSON.stringify(cut.body)).toBe(201);
  expect(cut.body.audio.tracks).toMatchObject([{ assetFile: 'song.wav', startSec: 0, durationSec: 750 }]);
  // The editor sends the whole lane back, so its save takes the same length.
  const edited = await request(app).patch(`/api/video-timeline/projects/${cut.body.id}`).send({ audio: cut.body.audio, expectedUpdatedAt: cut.body.updatedAt });
  expect(edited.status, JSON.stringify(edited.body)).toBe(200);
});

it('files a credits shot, edits its layout without moving other shots, and cuts it with the opener text', async () => {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Station', kind: 'screenplay' })).body;
  const base = `/api/writers-room/works/${work.id}`;
  const body = 'EXT. PLATFORM\r\n[[SHOT platform 3s]]\r\n[[TAKE platform.png]]\r\nA train departs.';
  const saved = (await request(app).put(`${base}/draft`).send({ body })).body;
  const baseFor = ({ drafts, activeDraftVersionId: id }) => ({ id, contentHash: drafts.find(draft => draft.id === id).contentHash });
  const revision = baseFor(saved);
  await mkdir(join(ROOT(), 'images'), { recursive: true });
  for (const image of ['platform.png', 'credits-one.png', 'credits-two.png']) await writeFile(join(ROOT(), 'images', image), 'fixture');
  const credits = {
    durationSec: 6, title: 'Last train [[SHOT fake 12s]]', layout: 'grid', socials: [{ platform: 'instagram', handle: '@rail' }],
    lines: [{ role: 'Director', name: 'A. Example\nB. Example' }],
  };
  const fileCredits = (payload) => request(app).put(`${base}/film/credits-shot`).send(payload);
  const input = { baseDraft: revision, credits, artworkImageId: 'credits-one.png' };
  expect((await fileCredits({ ...input, artworkImageId: '../bad.png' })).status).toBe(400);
  expect((await fileCredits({ ...input, artworkImageId: 'missing.png' })).status).toBe(404);
  const added = await fileCredits(input);
  expect(added.status, JSON.stringify(added.body)).toBe(200);
  expect(added.body.shotId).toBe('credits');
  expect(added.body.work.activeDraftBody.startsWith(body)).toBe(true);
  expect((await fileCredits(input)).status).toBe(409);
  // A mark at second 3 of the 6 second card.
  const mark = (at) => ({ at, position: [at, 0, 0], facingDegrees: 0, pose: 'walk' });
  const blocked = await request(app).put(`${base}/versions/${revision.id}/previz`).send({
    baseRevision: null, baseContentHash: baseFor(added.body.work).contentHash,
    previz: { cast: [{ id: 'ana', name: 'Ana' }], shots: { credits: { blocking: [{ instanceId: 'ana', keys: [mark(0), mark(0.5)] }] } } },
  });
  expect(blocked.status, JSON.stringify(blocked.body)).toBe(200);
  const edited = await fileCredits({
    baseDraft: baseFor(added.body.work), shotId: added.body.shotId,
    credits: { ...credits, durationSec: 8 }, artworkImageId: 'credits-two.png',
  });
  expect(edited.status).toBe(200);
  const draft = baseFor(edited.body.work);
  const { previz } = edited.body.work.drafts.find(item => item.id === draft.id);
  expect(previz.shots.credits.blocking[0].keys.map(key => key.at)).toEqual([0, 0.375]);
  expect(previz.revision).not.toBe(blocked.body.revision);
  const { filmScript } = await import('../../lib/film/filmScript.js');
  const scenes = filmScript(edited.body.work.activeDraftBody).scenes;
  expect(scenes.map(shot => [shot.sceneId, shot.startSec, shot.endSec])).toEqual([['platform', 0, 3], ['credits', 3, 11]]);
  expect(scenes[1].creditsCard).toMatchObject({ credits: { ...credits, durationSec: 8 }, artworkImageId: 'credits-two.png' });
  expect(scenes[1].takes.map(take => take.filename)).toEqual(['credits-two.png', 'credits-one.png']);
  expect(scenes[1].notes).toEqual([]);

  const textEffect = { text: 'A memory', font: 'mono', position: 'lower-left', entrance: 'type', size: 70, entranceSec: 0.8 };
  const finish = await request(app).put(`${base}/versions/${draft.id}/finishing`).send({ baseRevision: null, shots: { platform: { textEffect } } });
  expect(finish.status).toBe(200);
  expect(finish.body.shots).toEqual({ platform: { textEffect } });
  const cut = await request(app).post(`${base}/film-chapter-cut`).send({
    target: 'film', draftId: draft.id, contentHash: draft.contentHash, soundtrackRevision: null, finishingRevision: finish.body.revision,
  });
  expect(cut.status, JSON.stringify(cut.body)).toBe(201);
  expect((await getProject(cut.body.id)).segments).toMatchObject([
    { assetFile: 'platform.png', durationSec: 3, textEffect },
    { assetFile: 'credits-two.png', durationSec: 8 },
  ]);
});

it('stops a credits render quietly when the tab closes, leaving the draft and the lock free', async () => {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Closed Tab Film', kind: 'screenplay' })).body;
  const base = `/api/writers-room/works/${work.id}`;
  const body = 'INT. ROOM\n[[SHOT a 2s]]\nWait.';
  const saved = (await request(app).put(`${base}/draft`).send({ body })).body;
  const revision = saved.drafts.find(draft => draft.id === saved.activeDraftVersionId);
  const input = { baseDraft: { id: revision.id, contentHash: revision.contentHash }, credits: { durationSec: 6, title: 'Example' } };
  const rendering = Promise.withResolvers();
  // An encoder killed by the cancel reports its own failure, not an abort.
  h.renderCredits = ({ signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new ServerError('ffmpeg failed')), { once: true });
    rendering.resolve();
  });
  const log = vi.spyOn(console, 'log');
  const error = vi.spyOn(console, 'error');
  const event = vi.fn();
  errorEvents.on('error', event);
  const server = await startLoopbackServer(app);
  try {
    const client = new AbortController();
    const pending = fetch(`http://127.0.0.1:${server.address().port}${base}/film/credits-shot`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input), signal: client.signal,
    }).catch(err => err.name);
    await rendering.promise;
    client.abort();
    expect(await pending).toBe('AbortError');
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith(`🛑 Request canceled [PUT ${base}/film/credits-shot]: the client disconnected`));
    expect(error).not.toHaveBeenCalled();
    expect(event).not.toHaveBeenCalled();
    expect((await request(app).get(base)).body.activeDraftBody).toBe(body);
    await mkdir(join(ROOT(), 'images'), { recursive: true });
    await writeFile(join(ROOT(), 'images', 'card.png'), 'fixture');
    expect((await request(app).put(`${base}/film/credits-shot`).send({ ...input, artworkImageId: 'card.png' })).status).toBe(200);
  } finally {
    await closeLoopbackServer(server);
    errorEvents.off('error', event);
    log.mockRestore();
    error.mockRestore();
  }
});

it('cuts a teaser from chosen shots as its own timeline and leaves the film as it was (#28339)', async () => {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Teaser Film', kind: 'screenplay' })).body;
  const base = `/api/writers-room/works/${work.id}`;
  const names = ['a', 'b', 'c', 'd'];
  const body = `INT. ROOM\n${names.map((id, index) => `[[SHOT ${id} ${index + 2}s]]\n[[TAKE ${id}.png]]\nWait.`).join('\n')}`;
  const saved = (await request(app).put(`${base}/draft`).send({ body })).body;
  const draft = saved.drafts.find(item => item.id === saved.activeDraftVersionId);
  await Promise.all([...names.map(id => ['images', `${id}.png`]), ['music', 'song.wav']].map(async ([area, name]) => {
    await mkdir(join(ROOT(), area), { recursive: true });
    await writeFile(join(ROOT(), area, name), 'fixture');
  }));
  const sound = (await request(app).put(`${base}/versions/${draft.id}/soundtrack`).send({ baseRevision: null, tracks: [{ role: 'score', filename: 'song.wav' }] })).body;
  const filmLook = filmLookPreset('kodak-double-x');
  const textEffect = { text: 'Soon', font: 'mono', position: 'lower-left', entrance: 'type', size: 70, entranceSec: 0.8 };
  const dissolve = { style: 'dissolve', overlapSec: 0.5 };
  // c dissolved into d in the film; b, which ends the teaser, dissolved into c.
  const finishing = (await request(app).put(`${base}/versions/${draft.id}/finishing`)
    .send({ baseRevision: null, filmLook, shots: { c: { cutEffect: dissolve, textEffect }, b: { cutEffect: dissolve } } })).body;
  const input = { draftId: draft.id, contentHash: draft.contentHash, soundtrackRevision: sound.revision, finishingRevision: finishing.revision };
  const post = (query, scope) => request(app).post(`${base}/film-chapter-cut${query}`).send({ ...input, ...scope });
  const full = (await post('', { target: 'film' })).body;
  await saveHistory([{ id: 'full', filename: 'full.mp4', createdAt: '2026-01-01T00:00:00.000Z', timelineProjectId: full.id, timelineCutHash: timelineCutHash(await getProject(full.id)) }]);
  const filmBefore = (await request(app).get(base)).body;
  const cutsBefore = (await request(app).get(`${base}/film-cuts`)).body;
  const storedBefore = await getProject(full.id);

  const shotIds = ['c', 'a', 'b'];
  const refused = await post('', { target: 'shots', shotIds });
  expect(refused.status).toBe(400);
  expect(refused.body.error).toContain('?independent=true');
  const bad = await post('?independent=true', { target: 'shots', shotIds: ['a', 'zz', 'a'] });
  expect(bad.status).toBe(422);
  expect(bad.body.error).toContain('Unknown shot id: zz. Repeated shot id: a.');
  expect(bad.body.error).toContain('Valid ids: a, b, c, d.');
  expect((await post('?independent=true', { target: 'film', shotIds })).status).toBe(400);
  expect((await post('?independent=true', { target: 'shots' })).status).toBe(400);
  expect((await request(app).post(`${base}/film-render`).send({ ...input, target: 'shots', shotIds })).status).toBe(400);
  expect(await loadProjects()).toEqual(expect.not.arrayContaining([expect.objectContaining({ name: 'Teaser Film teaser' })]));

  const made = await post('?independent=true', { target: 'shots', shotIds });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  expect(made.body.notes).toEqual([expect.stringContaining('sound was left out')]);
  const teaser = await getProject(made.body.id);
  expect(teaser).toMatchObject({
    name: 'Teaser Film teaser', finishing: { filmLook },
    source: { independent: true, copy: true, chapterId: null, shotIds },
    segments: [
      { assetFile: 'c.png', durationSec: 4, cutEffect: dissolve, textEffect },
      { assetFile: 'a.png', durationSec: 2 },
      { assetFile: 'b.png', durationSec: 3, cutEffect: dissolve },
    ],
  });
  expect(teaser.audio.tracks).toEqual([]);
  // The first shot's way out now leads into a new neighbour; the last shot has nothing to dissolve into.
  const { planTimelineFinish } = await import('../../services/videoTimeline/finish.js');
  const plan = planTimelineFinish(teaser.segments, { bounds: [0, 96, 144, 216], fps: 24, width: 640, height: 360 });
  expect(plan.dissolves.map(entry => entry.cutFrame)).toEqual([96]);

  expect((await post('?independent=true', { target: 'shots', shotIds: ['d'] })).body.name).toBe('Teaser Film teaser (2)');
  expect((await request(app).get(base)).body).toEqual(filmBefore);
  expect(await getProject(full.id)).toEqual(storedBefore);
  const cutsAfter = (await request(app).get(`${base}/film-cuts`)).body;
  expect(cutsAfter.filter(row => !row.shotIds)).toEqual(cutsBefore);
  expect(cutsAfter.find(row => row.projectId === teaser.id)).toMatchObject({ copy: true, independent: true, shotIds });

  // A video take keeps its trim, speed and level.
  const { filmChapterCutPlan } = await import('../../services/writersRoom/filmChapterCut.js');
  const clipBody = 'INT. ROOM\n[[SHOT a 2s]]\n[[TAKE a.png]]\nWait.\n[[SHOT b 2s]]\n[[TAKE b.mp4]]\nRun.';
  const clipDraft = (await request(app).put(`${base}/draft`).send({ body: clipBody })).body;
  const version = clipDraft.drafts.find(item => item.id === clipDraft.activeDraftVersionId);
  const manifest = { ...clipDraft, drafts: [{ ...version, soundtrack: null, finishing: { shots: { b: { clipStartSec: 1, speedFps: 12, clipVolume: 0.5 } } } }] };
  const lanes = filmChapterCutPlan(manifest, clipBody, { target: 'shots', shotIds: ['b', 'a'], draftId: version.id, contentHash: version.contentHash, soundtrackRevision: null },
    [{ id: 'clip-b', filename: 'b.mp4' }]);
  expect(lanes.segments).toMatchObject([{ type: 'clip', clipId: 'clip-b', inSec: 1, speedFps: 12, volume: 0.5 }, { type: 'still', assetFile: 'a.png' }]);
});

it('names the shot, the take or the sound track whose file is not here, and lists those files with the work until they are back (#28729)', async () => {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example files', kind: 'screenplay' })).body;
  const base = `/api/writers-room/works/${work.id}`;
  const ids = ['door', 'hands', 'face', 'road', 'sea'];
  const body = `INT. ROOM\n${ids.map(id => `[[SHOT ${id} 2s]]\n[[TAKE files-${id}.mp4 | Take of ${id}]]\n[[TAKE unused-${id}.mp4]]\nWait.`).join('\n')}`;
  const saved = (await request(app).put(`${base}/draft`).send({ body })).body;
  const draft = saved.drafts.find(item => item.id === saved.activeDraftVersionId);
  const at = (area, name) => join(ROOT(), area, name);
  const lose = (area, name) => rename(at(area, name), `${at(area, name)}.held`);
  const bringBack = (area, name) => rename(`${at(area, name)}.held`, at(area, name));
  for (const area of ['videos', 'music']) await mkdir(join(ROOT(), area), { recursive: true });
  for (const id of ids) await writeFile(at('videos', `files-${id}.mp4`), 'fixture');
  for (const name of ['files-voice.wav', 'files-score.wav', 'files-never.wav']) await writeFile(at('music', name), 'fixture');
  await saveHistory(ids.map(id => ({ id: `clip-${id}`, filename: `files-${id}.mp4` })));
  const sound = (await request(app).put(`${base}/versions/${draft.id}/soundtrack`).send({ baseRevision: null, tracks: [
    { role: 'voiceover', id: 'voice', filename: 'files-voice.wav' }, { role: 'score', filename: 'files-score.wav' },
    { role: 'effects', id: 'off', filename: 'files-never.wav', muted: true },
  ] })).body;
  const input = { draftId: draft.id, contentHash: draft.contentHash, soundtrackRevision: sound.revision, target: 'film' };
  const cut = () => request(app).post(`${base}/film-chapter-cut`).send(input);
  const files = async () => (await request(app).get(`${base}?slotsFor=active`)).body.missingFiles;

  // A take that the film does not play and a muted track are not looked for.
  await lose('music', 'files-never.wav');
  expect(await files()).toEqual([]);
  expect((await request(app).get(base)).body).not.toHaveProperty('missingFiles');
  const made = await cut();
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const render = () => request(app).post(`/api/video-timeline/projects/${made.body.id}/render`).send({});

  await lose('videos', 'files-hands.mp4');
  const oneClip = { error: 'Shot 2 (hands): the clip "Take of hands" is missing. Choose another take or bring the file back.',
    code: 'MISSING_CLIPS', context: { missingShotIds: ['hands'], missingClipIds: ['clip-hands'] } };
  for (const refused of [await cut(), await render()]) {
    expect(refused.status).toBe(404);
    expect(refused.body).toMatchObject(oneClip);
  }
  expect(await files()).toEqual([{ kind: 'video', filename: 'files-hands.mp4' }]);

  // The same clip on another machine of the owner is not lost. This machine still cannot render it.
  const { dropHostedEntry, hostFileOn } = await import('../../services/peer/peerHostedMedia.js');
  await hostFileOn('video', 'files-hands.mp4', 'example-peer');
  expect((await cut()).body).toMatchObject({
    error: 'Shot 2 (hands): the clip "Take of hands" is only on another machine. Copy the file to this machine or choose another take.',
    context: { missingShotIds: ['hands'] },
  });
  expect(await files()).toEqual([{ kind: 'video', filename: 'files-hands.mp4', elsewhere: true }]);
  await dropHostedEntry('video', 'files-hands.mp4');

  for (const id of ['door', 'face', 'sea']) await lose('videos', `files-${id}.mp4`);
  const four = (await cut()).body;
  expect(four.error).toBe('Shot 1 (door): the clip "Take of door" is missing. Shot 2 (hands): the clip "Take of hands" is missing. '
    + 'Shot 3 (face): the clip "Take of face" is missing. 1 more shot has the same problem. Choose another take or bring the files back.');
  expect(four.context.missingShotIds).toEqual(['door', 'hands', 'face', 'sea']);
  for (const id of ['door', 'hands', 'face', 'sea']) await bringBack('videos', `files-${id}.mp4`);

  // A delete in Media History takes the clip's row with the file.
  await saveHistory(ids.filter(id => id !== 'road').map(id => ({ id: `clip-${id}`, filename: `files-${id}.mp4` })));
  expect((await cut()).body).toMatchObject({ context: { missingShotIds: ['road'] },
    error: 'Shot 4 (road): the clip "Take of road" is missing from Media History. Choose another take or add the clip again.' });
  await saveHistory(ids.map(id => ({ id: `clip-${id}`, filename: `files-${id}.mp4` })));

  await lose('music', 'files-voice.wav');
  for (const refused of [await cut(), await render()]) {
    expect(refused.status).toBe(404);
    expect(refused.body).toMatchObject({ context: { missingShotIds: [], missingAssets: ['music/files-voice.wav'] },
      error: 'Voiceover: the sound file "files-voice.wav" is missing. Bring the file back or choose another sound in Soundtrack.' });
  }
  expect(await files()).toEqual([{ kind: 'music', filename: 'files-voice.wav' }]);
  await bringBack('music', 'files-voice.wav');

  expect(await files()).toEqual([]);
  expect((await cut()).status).toBe(201);
});
