/**
 * Music Video scene split route (#8977), through the real router and the real
 * file-backed project store: an over-long performance shot (fal lip-sync) and
 * an over-long Grok cutaway become contiguous scenes cut on lyric boundaries,
 * the original keeps its id and takes, new pieces carry the direction and the
 * selected frame but no clip, and a shot that fits one take is refused.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import express from '../lib/http/index.js';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../lib/mockPathsDataRoot.js';

const ROOT = () => lazyTempDataRoot('mv-split-route-test-');
vi.mock('../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: ROOT }));
vi.mock('../services/settings.js', () => ({ getSettings: vi.fn(async () => ({})) }));

const { default: musicVideoRoutes } = await import('./musicVideo/index.js');
const projects = await import('../services/musicVideo/projects/projects.js');

const app = express();
app.use(express.json());
app.use('/api/music-video', musicVideoRoutes);
app.use(errorMiddleware);

const LYRICS = [
  { text: 'first line', startSec: 30, endSec: 45 },
  { text: 'second line', startSec: 47, endSec: 68 },
  { text: 'third line', startSec: 70, endSec: 85 },
];

let project;
beforeEach(async () => {
  rmSync(join(ROOT(), 'music-video-projects.json'), { force: true });
  mkdirSync(join(ROOT(), 'images'), { recursive: true });
  writeFileSync(join(ROOT(), 'images', 'singer.png'), 'png-bytes');
  writeFileSync(join(ROOT(), 'video-history.json'), JSON.stringify(['clip-whole-verse', 'clip-bridge'].map(id => ({ id, filename: `${id}.mp4` }))));
  project = await projects.createProject({ name: 'Example Video' });
  await projects.updateProject(project.id, { lyricCues: LYRICS, videoSettings: { backend: 'fal' } });
});
afterAll(cleanupTempDataRoots);

const split = (sceneId, body = {}) => request(app).post(`/api/music-video/${project.id}/scenes/${sceneId}/split`).send(body);
const readiness = async () => {
  const res = await request(app).get(`/api/music-video/${project.id}/production-review/readiness`);
  expect(res.status).toBe(200);
  return res.body.readiness;
};

const approver = { approvedAt: '2026-01-01T00:00:00.000Z', approvedBy: 'director', reviewer: { model: 'example' } };
async function approveBoardFixture() {
  const { productionReviewBasis } = await import('../services/musicVideo/productionReview.js');
  await projects.mutateProjectRecord(project.id, (current) => {
    const basis = productionReviewBasis(current);
    return { project: { ...current, productionReview: { ...current.productionReview, approvals: { storyboard: {
      ...approver, stage: 'storyboard', basis: basis.storyboard, shotsBasis: basis.storyboardShots,
      values: Object.fromEntries(current.scenes.map((_, i) => [`scene ${i + 1} still direction`, 'Example storyboard direction. '.repeat(80)])),
    } } } } };
  });
}

describe('POST /:id/scenes/:sceneId/split', () => {
  it('cuts an opening take at film time, rolls its cut, moves the music start and undoes without shifting song edits', async () => {
    const { scenes: [first, second, third, fourth, song] } = await projects.addProjectScenes(project.id, [
      { preMusic: { durationSec: 8 } }, { preMusic: { durationSec: 3 } }, { preMusic: { durationSec: 3.5 } },
      { preMusic: { durationSec: 4.5, clipVolume: 0.7, layers: [{ effect: 'mains-hum' }, { effect: 'play-button', atSec: 2.4 }] } },
      { startSec: 0, endSec: 6, lyricText: 'Song intro' },
    ]);
    const post = (action, body = {}) => request(app).post(`/api/music-video/${project.id}/scenes/${action}`).send(body);
    await projects.updateScene(project.id, fourth.sceneId, { videoHistoryId: 'clip-bridge', speedFps: 6, offsetFrames: 3 });
    const original = await projects.getProject(project.id);
    const stored = async () => (await projects.getProject(project.id)).scenes;
    expect((await split(fourth.sceneId, { atSec: 2 })).body.code).toBe('MUSIC_VIDEO_SPLIT_OUT_OF_RANGE');
    expect((await split(fourth.sceneId, { atSec: 14.9 })).body.code).toBe('MUSIC_VIDEO_SPLIT_OUT_OF_RANGE');
    expect((await post(`${first.sceneId}/start`, { startSec: 1 })).status).toBe(400);
    expect((await post(`${fourth.sceneId}/merge-next`)).body.code).toBe('MUSIC_VIDEO_MERGE_PRE_MUSIC');
    const res = await split(fourth.sceneId, { atSec: 16.5 });
    expect(res.status).toBe(200);
    const [left, right] = res.body.scenes;
    expect(left).toMatchObject({ sceneId: fourth.sceneId, videoHistoryId: 'clip-bridge', offsetFrames: 3,
      preMusic: { durationSec: 2, layers: [{ effect: 'mains-hum', durationSec: 2 }] } });
    expect(right).toMatchObject({ startSec: null, endSec: null, videoHistoryId: 'clip-bridge', speedFps: 6, offsetFrames: 63,
      preMusic: { durationSec: 2.5, clipVolume: 0.7, layers: [{ sourceInSec: 2, atSec: 0 }, { effect: 'play-button', atSec: 0.4 }] } });
    const rolled = await post(`${right.sceneId}/start`, { startSec: 17 });
    expect(rolled.status).toBe(200);
    expect(rolled.body.previous.preMusic.durationSec).toBe(2.5);
    expect(rolled.body.scene).toMatchObject({ offsetFrames: 78, preMusic: { durationSec: 2, layers: [
      { sourceInSec: 2.5 }, { effect: 'play-button', atSec: 0, sourceInSec: 0.1 },
    ] } });
    const joined = await post(`${right.sceneId}/merge-previous`);
    expect(joined.status).toBe(200);
    expect(joined.body.scene).toMatchObject({ sceneId: right.sceneId, offsetFrames: 3, preMusic: {
      durationSec: 4.5, layers: [{ effect: 'mains-hum' }, { effect: 'play-button', atSec: 2.4 }],
    } });
    const cue = await post(`${right.sceneId}/end`, { endSec: 20 });
    expect(cue.status).toBe(200);
    expect(cue.body).toMatchObject({ next: null, scene: { preMusic: { durationSec: 5.5 } } });
    const reorder = await post('reorder', { sceneIds: [right, second, third, first, song].map(scene => scene.sceneId) });
    expect(reorder.status).toBe(200);
    expect((await stored()).map(scene => scene.preMusic?.durationSec ?? null)).toEqual([5.5, 3, 3.5, 8, null]);
    expect((await stored()).at(-1)).toMatchObject({ sceneId: song.sceneId, startSec: 0, endSec: 6, lyricText: 'Song intro' });
    for (const label of ['reorder shots', 'change shot length', 'merge over previous', 'move shot start', 'split shot']) {
      expect((await post('undo')).body.undone).toBe(label);
    }
    expect(await stored()).toEqual(original.scenes);
  });

  it('splits an over-long performance shot at the lyric pauses, keeping the original id, takes and neighbours', async () => {
    const { scenes: [before] } = await projects.addProjectScenes(project.id, [{ label: 'Intro', startSec: 0, endSec: 30 }]);
    const { scenes: [shot] } = await projects.addProjectScenes(project.id, [{
      label: 'Verse', prompt: 'singer at the mic', startSec: 30, endSec: 86, shotMode: 'performance', performanceSpeaker: 'Example Singer', loop: false,
    }]);
    const { scenes: [after] } = await projects.addProjectScenes(project.id, [{ label: 'Outro', startSec: 86, endSec: 100 }]);
    await projects.updateScene(project.id, shot.sceneId, { referenceImageId: 'singer.png', videoHistoryId: 'clip-whole-verse' });

    // No backend in the body: the project's pinned fal lane bounds the take.
    const res = await split(shot.sceneId);
    expect(res.status).toBe(200);
    const pieces = res.body.scenes;
    // 56s over the ~29.95s lip-sync take fits two takes, but any two-way cut
    // lands inside "second line" — so it takes a third and cuts in both pauses.
    expect(pieces.map((p) => [p.startSec, p.endSec])).toEqual([[30, 46], [46, 69], [69, 86]]);
    expect(pieces[0].sceneId).toBe(shot.sceneId);
    expect(pieces.map((p) => p.label)).toEqual(['Verse · 1/3', 'Verse · 2/3', 'Verse · 3/3']);
    expect(pieces.map((p) => p.lyricText)).toEqual(['first line', 'second line', 'third line']);
    expect(pieces[1]).toMatchObject({ shotMode: 'performance', performanceSpeaker: 'Example Singer', prompt: 'singer at the mic', loop: false, referenceImageId: 'singer.png', videoHistoryId: null });
    expect(pieces[1].takes.map((t) => [t.kind, t.assetId])).toEqual([['image', 'singer.png']]);

    const stored = await projects.getProject(project.id);
    expect(stored.scenes.map((s) => [s.sceneId, s.order])).toEqual([
      [before.sceneId, 0], [shot.sceneId, 1], [pieces[1].sceneId, 2], [pieces[2].sceneId, 3], [after.sceneId, 4],
    ]);
    // The lip-synced clip was generated for 30–86s: it stays a candidate take
    // but is no longer selected, so the render never re-cuts it.
    expect(stored.scenes[1].videoHistoryId).toBeNull();
    expect(stored.scenes[1].takes.map((t) => t.assetId)).toEqual(['singer.png', 'clip-whole-verse']);
  });

  it('splits a Grok cutaway at its 15-second clip limit when the director renders on Grok', async () => {
    const { scenes: [shot] } = await projects.addProjectScenes(project.id, [{ label: 'Bridge', startSec: 30, endSec: 70 }]);
    await projects.updateScene(project.id, shot.sceneId, { videoHistoryId: 'clip-bridge' });
    const res = await split(shot.sceneId, { backend: 'grok' });
    expect(res.status).toBe(200);
    const pieces = res.body.scenes;
    // A cutaway clip still starts where the first piece does: it stays selected.
    expect(pieces.map((p) => p.videoHistoryId)).toEqual(['clip-bridge', null, null]);
    expect(pieces).toHaveLength(3);
    for (const p of pieces) expect(p.endSec - p.startSec).toBeLessThanOrEqual(15);
    expect(pieces[0].startSec).toBe(30);
    expect(pieces.at(-1).endSec).toBe(70);
  });

  it('gives a sung line held across an unavoidable cut to both pieces', async () => {
    await projects.updateProject(project.id, { lyricCues: [{ text: 'held note', startSec: 30, endSec: 50 }] });
    const { scenes: [shot] } = await projects.addProjectScenes(project.id, [{ startSec: 30, endSec: 50 }]);
    const res = await split(shot.sceneId, { backend: 'grok' });
    expect(res.body.scenes.map((p) => [p.startSec, p.endSec, p.lyricText])).toEqual([[30, 40, 'held note'], [40, 50, 'held note']]);
  });

  it('refuses a shot that fits one take, a lane with no per-take limit, a bad backend and an unknown scene', async () => {
    const { scenes: [fits] } = await projects.addProjectScenes(project.id, [{ startSec: 30, endSec: 40, shotMode: 'performance' }]);
    expect((await split(fits.sceneId)).body.code).toBe('MUSIC_VIDEO_SPLIT_NOT_NEEDED');
    const { scenes: [cutaway] } = await projects.addProjectScenes(project.id, [{ startSec: 0, endSec: 60 }]);
    const unbounded = await split(cutaway.sceneId);
    expect(unbounded.status).toBe(400);
    expect(unbounded.body.code).toBe('MUSIC_VIDEO_SPLIT_NOT_NEEDED');
    expect((await split(cutaway.sceneId, { backend: 'sora' })).status).toBe(400);
    expect((await split('mvs-missing')).status).toBe(404);
    expect((await projects.getProject(project.id)).scenes).toHaveLength(2);
  });

  // Uniquely catches a cut at a chosen time losing the director's still locks, or a new mid-song shot landing at the end of the board.
  it('cuts a shot in two at a chosen time, keeping its still locked on both pieces and the board in song order', async () => {
    const { shotLocks } = await import('../services/musicVideo/productionReview.js');
    const { scenes: [intro] } = await projects.addProjectScenes(project.id, [{ label: 'Intro', startSec: 0, endSec: 10, prompt: 'Wide room' }]);
    const { scenes: [outro] } = await projects.addProjectScenes(project.id, [{ label: 'Outro', startSec: 20, endSec: 30, prompt: 'Door' }]);
    // Added after the outro but timed between the two: it goes in between.
    const { scenes: [middle] } = await projects.addProjectScenes(project.id, [{ label: 'Middle', startSec: 10, endSec: 20, prompt: 'Close-up' }]);
    expect((await projects.getProject(project.id)).scenes.map((s) => [s.sceneId, s.order])).toEqual([[intro.sceneId, 0], [middle.sceneId, 1], [outro.sceneId, 2]]);
    await projects.updateScene(project.id, middle.sceneId, { referenceImageId: 'singer.png' });
    // A board approved before lock removal reads every shot it covers as locked.
    await approveBoardFixture();
    expect((await readiness()).storyboard.shotLocks).toEqual(Object.fromEntries([intro, middle, outro].map(s => [s.sceneId, 'locked'])));
    const before = (await projects.getProject(project.id)).productionReview;
    expect(before.shotApprovals).toBeUndefined();

    expect((await split(middle.sceneId, { atSec: 25 })).body.code).toBe('MUSIC_VIDEO_SPLIT_OUT_OF_RANGE');
    const res = await split(middle.sceneId, { atSec: 13.5 });
    expect(res.status).toBe(200);
    const [first, second] = res.body.scenes;
    expect([first.sceneId, first.startSec, first.endSec, second.startSec, second.endSec]).toEqual([middle.sceneId, 10, 13.5, 13.5, 20]);
    expect(second).toMatchObject({ prompt: 'Close-up', referenceImageId: 'singer.png', videoHistoryId: null });
    const review = (await projects.getProject(project.id)).productionReview;
    expect(Buffer.byteLength(JSON.stringify(review)) - Buffer.byteLength(JSON.stringify(before))).toBeLessThan(1024 * res.body.edit.sceneIds.length);
    expect(Object.keys(review.shotApprovals)).toHaveLength(4);
    for (const approval of Object.values(review.shotApprovals)) {
      expect(approval).toMatchObject({ ...approver, fromBoardApproval: true, basis: expect.any(String), v: 2 });
      expect(approval).not.toHaveProperty('shotsBasis');
      expect(approval).not.toHaveProperty('values');
    }

    // A shot added after the split, mid-song, keeps every lock in place.
    const { scenes: [insert] } = await projects.addProjectScenes(project.id, [{ label: 'Insert', startSec: 5, endSec: 6 }]);
    const stored = await projects.getProject(project.id);
    expect(stored.scenes.map((s) => s.sceneId)).toEqual([intro.sceneId, insert.sceneId, middle.sceneId, second.sceneId, outro.sceneId]);
    expect(stored.scenes.map((s) => s.order)).toEqual([0, 1, 2, 3, 4]);
    const locks = shotLocks(stored);
    expect([locks[intro.sceneId], locks[middle.sceneId], locks[second.sceneId], locks[outro.sceneId], locks[insert.sceneId]])
      .toEqual(['locked', 'locked', 'locked', 'locked', 'open']);
  });

  it('opens the new piece when its borrowed still is replaced, while an original shot reads changed', async () => {
    const { scenes: [shot] } = await projects.addProjectScenes(project.id, [{ startSec: 0, endSec: 10 }]);
    await projects.updateScene(project.id, shot.sceneId, { referenceImageId: 'singer.png' });
    await approveBoardFixture();
    const cut = await split(shot.sceneId, { atSec: 5 });
    expect(cut.status).toBe(200);
    const [, piece] = cut.body.scenes;
    expect((await readiness()).storyboard.shotLocks).toEqual({ [shot.sceneId]: 'locked', [piece.sceneId]: 'locked' });

    writeFileSync(join(ROOT(), 'images', 'replacement.png'), 'png-bytes');
    for (const sceneId of [piece.sceneId, shot.sceneId]) {
      const edit = await request(app).patch(`/api/music-video/${project.id}/scenes/${sceneId}`).send({ referenceImageId: 'replacement.png' });
      expect(edit.status).toBe(200);
    }
    expect((await readiness()).storyboard.shotLocks).toEqual({ [shot.sceneId]: 'changed', [piece.sceneId]: 'open' });
  });

  it('compacts persisted legacy board-derived locks on the next write while retaining their lock states', async () => {
    const { scenes: [shot] } = await projects.addProjectScenes(project.id, [{ startSec: 0, endSec: 10, prompt: 'Original direction' }]);
    await approveBoardFixture();
    const cut = await split(shot.sceneId, { atSec: 5 });
    expect(cut.status).toBe(200);
    const [, piece] = cut.body.scenes;
    const file = join(ROOT(), 'music-video-projects.json');
    const records = JSON.parse(readFileSync(file, 'utf8'));
    const review = records.find(record => record.id === project.id).productionReview;
    const board = review.approvals.storyboard;
    const compact = { ...approver, fromBoardApproval: true, v: 2 };
    for (const [id, approval] of Object.entries(review.shotApprovals)) {
      // Older splits copied the board approval and knew nothing about borrowed stills.
      review.shotApprovals[id] = { ...board, ...compact, basis: id === piece.sceneId ? 'stale-basis' : approval.basis };
    }
    writeFileSync(file, JSON.stringify(records));

    const states = { [shot.sceneId]: 'locked', [piece.sceneId]: 'changed' };
    expect((await readiness()).storyboard.shotLocks).toEqual(states);
    const edit = await request(app).patch(`/api/music-video/${project.id}/scenes/${shot.sceneId}`).send({ label: 'Renamed shot' });
    expect(edit.status).toBe(200);
    expect((await readiness()).storyboard.shotLocks).toEqual(states);
    const saved = JSON.parse(readFileSync(file, 'utf8')).find(record => record.id === project.id).productionReview;
    expect(saved.shotApprovals).toEqual({
      [shot.sceneId]: { ...compact, basis: review.shotApprovals[shot.sceneId].basis },
      [piece.sceneId]: { ...compact, basis: 'stale-basis' },
    });
    expect(saved.approvals.storyboard.values).toEqual(board.values);
  });
});

describe('timing patches against the cut moves', () => {
  const patch = (sceneId, body) => request(app).patch(`/api/music-video/${project.id}/scenes/${sceneId}`).send(body);
  const follow = () => projects.mutateProjectRecord(project.id, (current) => ({ project: { ...current, storyboardId: 'board-example', storyboardSync: true } }));

  // Uniquely catches a bare end patch on a storyboard-following video, which leaves a gap and that the next board edit undoes.
  it('refuses a bare start or end on a video whose shots follow its storyboard and leaves the shots as they were', async () => {
    const { scenes: [first, second] } = await projects.addProjectScenes(project.id, [{ startSec: 0, endSec: 5 }, { startSec: 5, endSec: 10 }]);
    await follow();
    const before = await projects.getProject(project.id);
    for (const body of [{ endSec: 4 }, { startSec: 1 }, { startSec: 0, endSec: 4 }]) {
      const refused = await patch(first.sceneId, body);
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('MUSIC_VIDEO_TIMING_VIA_CUT');
      expect(refused.body.error).toContain('Start/End fields');
    }
    expect(await projects.getProject(project.id)).toEqual(before);
    // Fields that are not timing still save, and the cut-move write is the way to change the cut.
    expect((await patch(second.sceneId, { label: 'Renamed' })).status).toBe(200);
  });

  // Catches the guard reaching video that does not follow a storyboard, where Auto-arrange and the beat timeline send timing.
  it('still takes a bare end on a plain video, and the cut move keeps the next shot joined', async () => {
    const { scenes: [first, second] } = await projects.addProjectScenes(project.id, [{ startSec: 0, endSec: 5 }, { startSec: 5, endSec: 10 }]);
    expect((await patch(first.sceneId, { endSec: 4 })).status).toBe(200);
    await patch(first.sceneId, { endSec: 5 });
    const moved = await request(app).post(`/api/music-video/${project.id}/scenes/${first.sceneId}/end`).send({ endSec: 4 });
    expect(moved.status).toBe(200);
    const [a, b] = (await projects.getProject(project.id)).scenes;
    expect([a.sceneId, a.endSec, b.sceneId, b.startSec, b.endSec]).toEqual([first.sceneId, 4, second.sceneId, 4, 10]);
  });
});
