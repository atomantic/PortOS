import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const fixture = vi.hoisted(() => ({
  directory: null, project: null, history: [], collections: [], held: [], candidates: {}, jobs: [],
  active: false, stamp: 'current', playable: true, beforeRecheck: null, deleted: [], frames: 24, duration: 1, sourcePlayable: true, galleryWidth: 320,
}));
const newId = 'upload-00000003';
const oldIds = ['upload-00000001', 'upload-00000002'];
const sourceId = 'upload-00000004';
const currentStamp = { version: 'v2', files: 'current', shared: 'shared' };
vi.mock('../../lib/paths.js', () => ({ PATHS: { get videos() { return fixture.directory; } } }));
vi.mock('../../lib/ffmpeg.js', () => ({ safeUnder: (dir, name) => join(dir, name) }));
vi.mock('../../lib/ffmpeg/probe.js', () => ({ probeDecodedVideoGeometry: async path => ((!fixture.playable && path.endsWith(newId + '.mp4')) || (!fixture.sourcePlayable && path.endsWith('source.mp4'))) ? null : ({ width: path.endsWith(newId + '.mp4') ? fixture.galleryWidth : 320, height: 180, fps: 24, numFrames: fixture.frames, durationSec: fixture.duration }) }));
vi.mock('../videoUpload.js', () => ({ saveUploadedGalleryVideoFile: async () => {
  const item = { id: newId, filename: newId + '.mp4' };
  writeFileSync(join(fixture.directory, item.filename), 'new verified fixture');
  return item;
} }));
vi.mock('../videoGen/historyOps.js', () => ({ deleteHistoryItem: async id => {
  fixture.deleted.push(id); rmSync(join(fixture.directory, id + '.mp4'), { force: true });
} }));
vi.mock('./events.js', () => ({ musicVideoEvents: { emit: vi.fn() } }));
vi.mock('./shotCodeStore.js', () => ({ holdShotCode: async (_id, action) => action() }));
vi.mock('./shotCodeStamp.js', () => ({ readShotCodeStamps: async () => () => ({ files: fixture.stamp, shared: 'shared' }) }));
vi.mock('./requireProject.js', () => ({ requireProject: async () => fixture.project }));
vi.mock('./projects/projectBoardEdits.js', () => ({ appendSceneTakes: async (_id, _scene, inputs, { selectIf }) => {
  const scene = fixture.project.scenes[0];
  const allowed = !selectIf || await selectIf(fixture.project, scene);
  const [input] = inputs;
  const take = { ...input, takeId: 'new-take' };
  scene.takes.push(take);
  if (allowed) scene.videoHistoryId = input.assetId;
  return { scene, appended: [take] };
} }));
vi.mock('./mediaPoolDelete.js', () => ({
  deleteSceneTakeMedia: vi.fn(),
  deleteAdmittedAssets: async (admit, { recheck }) => {
    for (const item of await admit()) {
      fixture.beforeRecheck?.();
      if (!await recheck(item)) continue;
      fixture.deleted.push(item.assetId);
      rmSync(join(fixture.directory, item.assetId + '.mp4'), { force: true });
      const scene = fixture.project.scenes[0];
      scene.takes = scene.takes.filter(t => t.assetId !== item.assetId);
    }
  },
}));
vi.mock('../instanceIdentity.js', () => ({ getInstanceId: async () => 'local', UNKNOWN_INSTANCE_ID: 'unknown' }));
vi.mock('../../lib/pgFileFacade.js', () => ({ isFileBackend: () => false }));
vi.mock('../mediaUsage.js', () => ({
  readUsage: async () => ({ unreadFilmTitles: [], unreadableTitles: [], candidates: fixture.candidates }),
  assertMediaKeysDeletable: async keys => {
    if (keys.some(key => fixture.held.includes(key))) throw Object.assign(new Error('Held by saved cut'), { code: 'MEDIA_IN_USE' });
  },
}));
vi.mock('./mediaPoolWriteGuard.js', () => ({ isPoolDeletionReserved: () => false }));
vi.mock('./render/renderActivityState.js', () => ({ isProjectRenderActive: () => fixture.active }));
vi.mock('./render/shotSegmentActivity.js', () => ({ segmentCleanupBusy: () => false }));
vi.mock('../videoGen/history.js', () => ({ readHistorySnapshot: async () => fixture.history }));
vi.mock('../mediaCollections.js', () => ({ listCollections: async () => fixture.collections, musicVideoCollectionId: id => id }));
vi.mock('../mediaJobQueue/state.js', () => ({ listJobs: () => fixture.jobs }));
import { fileShotCodeClip } from './shotCodeClips.js';

const scene = () => fixture.project.scenes[0];
const render = () => fileShotCodeClip('mv-test', 'shot', { movie: path('source'), title: 'Synthetic shot', code: currentStamp });
const path = id => join(fixture.directory, id + '.mp4');

beforeEach(() => {
  fixture.directory = mkdtempSync(join(tmpdir(), 'shot-code-retention-'));
  fixture.project = { scenes: [{
    sceneId: 'shot', startSec: 0, endSec: 1, videoHistoryId: oldIds[1],
    code: { files: ['draw.js'], run: 'node draw.js', version: { id: 'v2', number: 2 }, versions: [{ files: ['draw.js'], run: 'node draw.js' }] },
    takes: [...oldIds.map((assetId, i) => ({ takeId: 'take' + i, kind: 'video', assetId, source: 'code', provider: 'portos', code: { version: 'v' + (i + 1) } })),
      { takeId: 'source', kind: 'video', assetId: sourceId, source: 'imported' }],
  }] };
  fixture.history = [...oldIds, sourceId].map(id => ({ id, filename: id + '.mp4', source: 'upload', originInstanceId: 'local' }));
  for (const item of fixture.history) writeFileSync(path(item.id), 'earlier fixture');
  writeFileSync(path('source'), 'source render fixture');
  Object.assign(fixture, { collections: [], held: [], candidates: {}, jobs: [], active: false, stamp: 'current', playable: true, beforeRecheck: null, deleted: [], frames: 24, duration: 1, sourcePlayable: true, galleryWidth: 320 });
});
afterEach(() => rmSync(fixture.directory, { recursive: true, force: true }));

describe('verified shot code replacement', () => {
  it('retires superseded local code movies across versions, not source or version settings', async () => {
    const previousCode = structuredClone(scene().code);
    await render();
    expect(scene().videoHistoryId).toBe(newId);
    expect(fixture.deleted).toEqual(oldIds);
    expect(existsSync(path(newId))).toBe(true);
    expect(existsSync(path(sourceId))).toBe(true);
    expect(scene().code).toEqual(previousCode);
  });
  it('keeps previous selected output if code changed during rendering', async () => {
    fixture.stamp = 'changed';
    await render();
    expect(scene().videoHistoryId).toBe(oldIds[1]);
    expect(fixture.deleted).toEqual([]);
  });
  it('keeps previous bytes if new gallery video failed verification', async () => {
    fixture.playable = false;
    await expect(render()).rejects.toThrow(/could not be verified/);
    expect(scene().videoHistoryId).toBe(oldIds[1]);
    expect(fixture.deleted).toEqual([newId]);
  });
  it('refuses missing decoded proof before filing and retains all earlier bytes', async () => {
    fixture.sourcePlayable = false;
    await expect(render()).rejects.toThrow(/could not be verified/);
    expect(fixture.deleted).toEqual([]);
    expect(existsSync(path(newId))).toBe(false);
  });
  it('refuses a copied gallery file with a mismatched actual raster', async () => {
    fixture.galleryWidth = 160;
    await expect(render()).rejects.toThrow(/could not be verified/);
    expect(fixture.deleted).toEqual([newId]);
    expect(existsSync(path(oldIds[1]))).toBe(true);
  });
  it('keeps a valid but short output as a candidate without replacing the existing selected clip', async () => {
    fixture.frames = 6;
    fixture.duration = 0.25;
    await render();
    expect(scene().videoHistoryId).toBe(oldIds[1]);
    expect(fixture.deleted).toEqual([]);
    expect(existsSync(path(newId))).toBe(true);
  });
  it.each(['saved cut', 'thumbnail reference', 'shared thumbnail', 'shared candidate', 'collection', 'peer', 'active render', 'queued job', 'selection changed', 'replacement disappeared'])('holds old media for %s', async reason => {
    const id = oldIds[0], key = 'video:' + id;
    if (reason === 'saved cut') fixture.held = [key];
    if (reason === 'thumbnail reference') fixture.held = ['image:' + id + '.jpg'];
    if (reason === 'shared thumbnail') { fixture.history[0].thumbnail = id + '.jpg'; fixture.history[1].thumbnail = id + '.jpg'; }
    if (reason === 'shared candidate') fixture.candidates[key] = [{ source: 'music-video', id: 'other' }];
    if (reason === 'collection') fixture.collections = [{ id: 'other', items: [{ kind: 'video', ref: id }] }];
    if (reason === 'peer') fixture.history[0].originInstanceId = 'peer';
    if (reason === 'active render') fixture.active = true;
    if (reason === 'queued job') fixture.jobs = [{ assetId: id }];
    if (reason === 'selection changed') fixture.beforeRecheck = () => { scene().videoHistoryId = oldIds[1]; };
    if (reason === 'replacement disappeared') fixture.beforeRecheck = () => { rmSync(path(newId), { force: true }); };
    await render();
    expect(existsSync(path(id))).toBe(true);
    expect(fixture.deleted).not.toContain(id);
  });
});
