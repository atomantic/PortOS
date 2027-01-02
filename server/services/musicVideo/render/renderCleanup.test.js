import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../../lib/mockPathsDataRoot.js';
import { isAssembledVideo } from '../../../lib/video/assembledVideo.js';

const root = () => lazyTempDataRoot('mv-render-cleanup-');
vi.mock('../../../lib/paths.js', async load => makePathsProxy(await load(), { dataRoot: root }));
const state = { project: null, usedElsewhere: [], others: [], collections: [], timelines: [], director: [], boards: [], active: false, failHistory: false, failAfterHistory: false, failJournal: false, observeHistory: null, beforeStat: null, beforeUnlink: null, kitActive: false, dcpActive: false, usageError: null, jobs: [] };
vi.mock('node:fs/promises', async load => {
  const actual = await load();
  return { ...actual,
    stat: async path => { await state.beforeStat?.(path); return actual.stat(path); },
    unlink: async path => {
      if (state.failJournal && path.endsWith('.music-video-render-cleanup.json')) throw new Error('Journal settlement failed');
      await state.beforeUnlink?.(path);
      return actual.unlink(path);
    } };
});
vi.mock('../../../lib/fileUtils.js', async load => {
  const actual = await load();
  return { ...actual, atomicWrite: async (path, data) => {
    if (state.failHistory && path.endsWith('video-history.json')) throw new Error('History write failed');
    if (state.failJournal && path.endsWith('.music-video-render-cleanup.json')) throw new Error('Journal settlement failed');
    if (path.endsWith('video-history.json')) await state.observeHistory?.();
    await actual.atomicWrite(path, data);
    if (state.failAfterHistory && path.endsWith('video-history.json')) throw new Error('History acknowledgment lost');
  } };
});
// The usage index reads PostgreSQL; only its answer matters here.
vi.mock('../../mediaUsage.js', () => ({ assertMediaDeletable: async key => {
  if (state.usageError) throw state.usageError;
  if (state.usedElsewhere.includes(key)) throw Object.assign(new Error('In use by X draft'), { code: 'MEDIA_IN_USE' });
} }));
vi.mock('../publishKit.js', () => ({ isPublishKitBuildActive: () => state.kitActive }));
vi.mock('../dcp.js', async load => ({ ...await load(), isDcpActive: () => state.dcpActive }));
vi.mock('../../mediaJobQueue/index.js', () => ({ listJobs: () => state.jobs }));
vi.mock('../projects/projects.js', async original => ({
  ...await original(),
  getProject: vi.fn(async () => state.project), listProjects: vi.fn(async () => [state.project, ...state.others]),
}));
vi.mock('../../mediaCollections.js', () => ({
  listCollections: async () => state.collections,
  musicVideoCollectionId: (id) => `mvc-${id}`,
  bulkUpdateCollectionItems: vi.fn(async () => ({})),
}));
vi.mock('../../videoTimeline/local.js', () => ({ listProjects: async () => state.timelines }));
vi.mock('../../creativeDirector/local.js', () => ({ listProjects: async () => state.director }));
vi.mock('../../moodBoard/db.js', () => {
  const listBoards = vi.fn(async () => state.boards);
  return { listBoards, withBoardMediaReferences: async work => work(await listBoards()) };
});
vi.mock('../../mediaAssetIndex/index.js', () => ({ unindexVideo: vi.fn(async () => {}) }));
vi.mock('../../instanceIdentity.js', () => ({ UNKNOWN_INSTANCE_ID: 'unknown', getInstanceId: async () => 'unknown' }));
vi.mock('./renderActivityState.js', () => ({ isProjectRenderActive: () => state.active }));
vi.mock('./shotSegmentActivity.js', async (load) => ({ ...(await load()), assertSegmentCleanupIdle: vi.fn() }));
vi.mock('./shotSegmentCleanup.js', () => ({
  cleanupShotSegments: vi.fn(async () => {}),
  getSegmentCleanup: async () => ({ stale: [], unusedLooks: [] }),
}));

const renderCleanup = await import('./renderCleanup.js');
const { getRenderCleanup, assertRenderCleanupIdle } = renderCleanup;
// Retirement mechanics include the previous final; the suite below covers that replacement policy.
const cleanupSupersededFinals = (id, options) => renderCleanup.cleanupSupersededFinals(id, { includePrevious: true, ...options });
const cleanupRenders = (id, input, options) => renderCleanup.cleanupRenders(id, { previousFinal: true, ...input }, options);
const { withRenderCleanupReservation } = await import('./renderCleanupActivity.js');
const { PATHS } = await import('../../../lib/fileUtils.js');
const { saveHistory, loadHistory, getHistoryItem, mutateVideoHistory } = await import('../../videoGen/history.js');
const { holdsBackupAssetPublication } = await import('../../../lib/backupSnapshotBoundary.js');
const { unindexVideo } = await import('../../mediaAssetIndex/index.js');
const { assertSegmentCleanupIdle } = await import('./shotSegmentActivity.js');
const { createProject, updateProject, listProjects } = await import('../projects/projects.js');
const { listBoards } = await import('../../moodBoard/db.js');
const { insertCut } = await import('../cuts/cutStore.js');
const loomStore = await import('../../fableLoom/store.js');
const { SEEKED_RENDERERS } = await import('../seekedRenderers.js');
afterAll(cleanupTempDataRoots);
beforeEach(async () => {
  rmSync(root(), { recursive: true, force: true });
  mkdirSync(PATHS.videos, { recursive: true });
  mkdirSync(PATHS.videoThumbnails, { recursive: true });
  state.project = { id: 'example-project', renderHistoryId: 'current' };
  state.usedElsewhere = []; state.others = []; state.collections = []; state.timelines = []; state.director = []; state.active = false; state.failHistory = false; state.kitActive = false; state.dcpActive = false; state.usageError = null; state.jobs = [];
  state.boards = [];
  state.failAfterHistory = false; state.failJournal = false; state.observeHistory = null; state.beforeStat = null; state.beforeUnlink = null;
  vi.clearAllMocks();
  assertSegmentCleanupIdle.mockReset();
  await saveHistory([]);
});
const entry = (id, over = {}) => ({ id, filename: `${id}.mp4`, thumbnail: `${id}.jpg`, modelId: 'music-video', musicVideoProjectId: 'example-project', ...over });
async function seed(entries) {
  for (const item of entries) {
    writeFileSync(join(PATHS.videos, item.filename), 'video');
    writeFileSync(join(PATHS.videoThumbnails, item.thumbnail), 'poster');
  }
  await saveHistory(entries);
}
const journalPath = () => join(PATHS.videos, '.music-video-render-cleanup.json');
const seedPending = entries => writeFileSync(journalPath(), JSON.stringify({ version: 1, entries }));
const readPending = () => JSON.parse(readFileSync(journalPath(), 'utf8')).entries;

describe('derived render retention', () => {
  it('reports local bytes and distinguishes missing videos from empty files', async () => {
    await seed(['current', 'missing', 'thumbnail-only', 'empty', 'present'].map(id => entry(id)));
    rmSync(join(PATHS.videos, 'missing.mp4'));
    rmSync(join(PATHS.videoThumbnails, 'missing.jpg'));
    rmSync(join(PATHS.videos, 'thumbnail-only.mp4'));
    writeFileSync(join(PATHS.videos, 'empty.mp4'), '');
    rmSync(join(PATHS.videoThumbnails, 'empty.jpg'));

    expect((await getRenderCleanup('example-project')).finals).toEqual([
      expect.objectContaining({ id: 'missing', videoStatus: 'missing', bytes: 0 }),
      expect.objectContaining({ id: 'thumbnail-only', videoStatus: 'missing', bytes: 6 }),
      expect.objectContaining({ id: 'empty', videoStatus: 'present', bytes: 0 }),
      expect.objectContaining({ id: 'present', videoStatus: 'present', bytes: 11 }),
    ]);
  });

  it('does not offer a render with an invalid filename for cleanup', async () => {
    await seed([entry('current')]);
    await saveHistory([entry('current'), entry('invalid', { filename: '../invalid.mp4' })]);
    expect((await getRenderCleanup('example-project')).finals).toEqual([
      expect.objectContaining({ id: 'invalid', videoStatus: 'invalid', reason: 'Invalid render filename' }),
    ]);
  });

  it('reads no cross-store owners when a project has no superseded finals', async () => {
    await seed([entry('current')]);
    expect((await getRenderCleanup('example-project')).finals).toEqual([]);
    expect(listProjects).not.toHaveBeenCalled();
    expect(listBoards).not.toHaveBeenCalled();
  });

  it('reads no cross-store owners when every superseded final is decided before the reference check', async () => {
    await seed([entry('current'), entry('invalid-old', { filename: '../invalid.mp4' })]);
    await saveHistory([entry('current'), entry('invalid-old', { filename: '../invalid.mp4' })]);
    expect((await getRenderCleanup('example-project')).finals).toEqual([
      expect.objectContaining({ id: 'invalid-old', reason: 'Invalid render filename' }),
    ]);
    expect(listProjects).not.toHaveBeenCalled();
    expect(listBoards).not.toHaveBeenCalled();
  });

  it('retains upscaled deliverables while retiring obsolete final renders', async () => {
    await seed([entry('current'), entry('old'), entry('topaz', { upscaledFrom: 'current', upscaleMethod: 'topaz' }), entry('lanczos', { upscaledFrom: 'current', upscaleMethod: 'lanczos' })]);
    expect((await getRenderCleanup('example-project')).finals.map(item => item.id)).toEqual(['old']);
    expect(await cleanupSupersededFinals('example-project', { replacementId: 'current' })).toBe(1);
    expect((await loadHistory()).map(item => item.id)).toEqual(['current', 'topaz', 'lanczos']);
    expect(existsSync(join(PATHS.videos, 'topaz.mp4'))).toBe(true);
    expect(existsSync(join(PATHS.videos, 'lanczos.mp4'))).toBe(true);
  });

  it('restores a journal-only upscale with its provenance and downloadable bytes while retiring unrelated finals', async () => {
    const saved = entry('saved-upscale', { upscaledFrom: 'source-master', upscaleMethod: 'topaz', upscaleRuntime: 'example-runtime', createdAt: '2026-01-01T00:00:00Z', width: 3840, prompt: 'Example prompt', seed: 42 });
    await seed([entry('current'), entry('source-master'), entry('old'), saved]);
    await saveHistory([entry('current'), entry('source-master'), entry('old')]);
    seedPending([saved]);
    expect((await getRenderCleanup('example-project')).finals).toContainEqual(expect.objectContaining({ id: saved.id, pending: true, recoverable: true }));
    state.observeHistory = () => {
      expect(holdsBackupAssetPublication()).toBe(true);
      expect(readPending()).toContainEqual(saved);
    };
    expect(await cleanupSupersededFinals('example-project')).toBe(1);
    expect(await getHistoryItem(saved.id)).toEqual(saved);
    expect(readFileSync(join(PATHS.videos, (await getHistoryItem(saved.id)).filename), 'utf8')).toBe('video');
    expect((await loadHistory()).map(item => item.id)).toEqual([saved.id, 'current', 'source-master']);
    expect(existsSync(join(PATHS.videos, 'old.mp4'))).toBe(false);
    expect(existsSync(journalPath())).toBe(false);
    expect((await cleanupRenders('example-project')).finals.map(item => item.id)).toEqual(['source-master']);
  });

  it.each(['history-write', 'history-acknowledgment', 'journal-rewrite', 'journal-remove'])('retries recovery after a failed %s without losing its evidence or duplicating history', async boundary => {
    const saved = entry('saved-upscale', { upscaledFrom: 'current', upscaleMethod: 'topaz' });
    const otherProject = entry('other-pending', { musicVideoProjectId: 'other-project' });
    const pending = boundary === 'journal-rewrite' ? [saved, otherProject] : [saved];
    await seed([entry('current'), saved]);
    await saveHistory([entry('current')]);
    seedPending(pending);
    state.failHistory = boundary === 'history-write';
    state.failAfterHistory = boundary === 'history-acknowledgment';
    state.failJournal = boundary.startsWith('journal-');
    await expect(cleanupSupersededFinals('example-project')).rejects.toThrow(/History|Journal/);
    expect(readPending()).toEqual(pending);
    expect(readFileSync(join(PATHS.videos, saved.filename), 'utf8')).toBe('video');
    expect(await getHistoryItem(saved.id)).toEqual(boundary === 'history-write' ? null : saved);
    state.failHistory = false; state.failAfterHistory = false; state.failJournal = false;
    // Already-published rows settle without rewriting the history on replay.
    state.observeHistory = vi.fn();
    expect(await cleanupSupersededFinals('example-project')).toBe(0);
    expect((await loadHistory()).filter(item => item.id === saved.id)).toEqual([saved]);
    expect(state.observeHistory).toHaveBeenCalledTimes(boundary === 'history-write' ? 1 : 0);
    if (boundary === 'journal-rewrite') expect(readPending()).toEqual([otherProject]);
    else expect(existsSync(journalPath())).toBe(false);
  });

  it.each(['history-id', 'history-filename', 'journal-id', 'journal-filename'])('preserves every row and file on a %s collision', async collision => {
    const saved = entry('saved-upscale', { upscaledFrom: 'current', upscaleMethod: 'topaz' });
    const conflicting = collision.endsWith('-id') ? entry(saved.id, { filename: 'different.mp4' }) : entry('different', { filename: saved.filename.toUpperCase() });
    await seed([entry('current'), saved, conflicting]);
    const history = collision.startsWith('history-') ? [entry('current'), conflicting] : [entry('current')];
    const pending = collision.startsWith('journal-') ? [saved, conflicting] : [saved];
    await saveHistory(history);
    seedPending(pending);
    const inventory = await cleanupRenders('example-project');
    expect(inventory.finals).toContainEqual(expect.objectContaining({ id: saved.id, pending: true, recoverable: false, reason: expect.stringMatching(/Conflicting/) }));
    expect(await loadHistory()).toEqual(history);
    expect(readPending()).toEqual(pending);
    for (const item of [saved, conflicting]) expect(existsSync(join(PATHS.videos, item.filename))).toBe(true);
    expect(unindexVideo).not.toHaveBeenCalled();
  });

  it.each(['missing', 'empty', 'directory', 'symlink', 'unowned'])('retains recovery evidence when the video is %s', async condition => {
    const saved = entry('saved-upscale', { upscaledFrom: 'current', modelId: condition === 'unowned' ? 'video-model' : 'music-video' });
    await seed([entry('current'), saved]);
    await saveHistory([entry('current')]);
    seedPending([saved]);
    const path = join(PATHS.videos, saved.filename);
    if (condition !== 'unowned') rmSync(path);
    if (condition === 'empty') writeFileSync(path, '');
    if (condition === 'directory') mkdirSync(path);
    if (condition === 'symlink') symlinkSync(join(PATHS.videos, 'current.mp4'), path);
    const inventory = await cleanupRenders('example-project');
    expect(inventory.finals).toEqual([expect.objectContaining({ id: saved.id, recoverable: false, reason: expect.stringMatching(/missing|nonempty regular file|ownership/) })]);
    expect(await getHistoryItem(saved.id)).toBeNull();
    expect(readPending()).toEqual([saved]);
    expect(existsSync(path)).toBe(condition !== 'missing');
    expect(readFileSync(join(PATHS.videos, 'current.mp4'), 'utf8')).toBe('video');
  });

  it('rechecks a competing history publication inside the shared history queue', async () => {
    const saved = entry('saved-upscale', { upscaledFrom: 'current' });
    await seed([entry('current'), saved]);
    await saveHistory([entry('current')]);
    seedPending([saved]);
    let publish;
    const ready = new Promise(resolve => { publish = resolve; });
    const other = entry(saved.id, { filename: 'competing.mp4' });
    const writer = mutateVideoHistory(async history => { await ready; return [...history, other]; });
    const cleanup = cleanupSupersededFinals('example-project');
    publish();
    await Promise.all([writer, cleanup]);
    expect(await getHistoryItem(saved.id)).toEqual(other);
    expect(readPending()).toEqual([saved]);
    expect(existsSync(join(PATHS.videos, saved.filename))).toBe(true);
  });

  it('allows project saves during both final inventory and byte removal', async () => {
    const other = await createProject({ name: 'Unrelated project' });
    await seed([entry('current'), entry('old')]);
    const old = join(PATHS.videos, 'old.mp4');
    const inventory = Promise.withResolvers();
    const inventoried = Promise.withResolvers();
    const removal = Promise.withResolvers();
    const removed = Promise.withResolvers();
    state.beforeStat = async path => { if (path === old) { inventory.resolve(); await inventoried.promise; } };
    state.beforeUnlink = async path => { if (path === old) { removal.resolve(); await removed.promise; } };
    const cleanup = cleanupSupersededFinals('example-project');
    const writes = [];
    const saveWhileHeld = async name => {
      let saved;
      writes.push(updateProject(other.id, { name }).then(project => { saved = project; }));
      await vi.waitFor(() => expect(saved?.name).toBe(name));
    };
    try {
      await inventory.promise;
      await saveWhileHeld('Saved during inventory');
      inventoried.resolve();
      await removal.promise;
      expect(await getHistoryItem('old')).toBeNull();
      await saveWhileHeld('Saved during removal');
    } finally {
      inventoried.resolve();
      removed.resolve();
      await Promise.all([cleanup, ...writes]);
    }
    expect(await cleanup).toBe(1);
    expect(existsSync(old)).toBe(false);
  });

  it('retains FableLoom scene and playback videos until their saved owner is deleted', async () => {
    const protectedIds = ['scene', 'entry', 'hold', 'exit'];
    await seed(['current', ...protectedIds, 'unused'].map(id => entry(id)));
    const loom = {
      id: 'loom-example', episodes: [{ nodes: [{ videoHistoryId: 'scene', playbackAssets: {
        entryVideoHistoryId: 'entry', holdLoopVideoHistoryIds: ['hold'], exitByTransition: { next: 'exit' },
      } }] }],
    };
    await loomStore.writeRaw(loom.id, loom);

    expect((await getRenderCleanup('example-project')).finals.filter(item => !item.reason).map(item => item.id)).toEqual(['unused']);
    expect(await cleanupSupersededFinals('example-project', { replacementId: 'current' })).toBe(1);
    expect((await cleanupRenders('example-project')).finals.every(item => item.reason)).toBe(true);
    expect((await loadHistory()).map(item => item.id)).toEqual(['current', ...protectedIds]);
    for (const id of protectedIds) expect(existsSync(join(PATHS.videos, `${id}.mp4`))).toBe(true);
    await loomStore.writeRaw(loom.id, { ...loom, deleted: true });
    expect(await cleanupSupersededFinals('example-project')).toBe(protectedIds.length);
  });

  it('keeps history and video bytes when FableLoom ownership cannot be read', async () => {
    await seed([entry('current'), entry('old')]);
    const read = vi.spyOn(loomStore, 'withLoomMediaReferences').mockRejectedValueOnce(new Error('Loom store unavailable'));
    try {
      await expect(cleanupSupersededFinals('example-project')).rejects.toThrow('Loom store unavailable');
      expect((await loadHistory()).map(item => item.id)).toEqual(['current', 'old']);
      expect(existsSync(join(PATHS.videos, 'old.mp4'))).toBe(true);
      expect(unindexVideo).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
    expect(await cleanupSupersededFinals('example-project')).toBe(1);
  });

  it('removes superseded composites, posters, proof sheets and index rows, preserving sources and referenced renders', async () => {
    const ids = ['current', 'previous', 'old', 'take', 'clone', 'collection', 'timeline', 'director', 'cut', 'derived'];
    await seed([...ids.map(id => entry(id)), entry('source', { modelId: 'video-model' }), entry('other', { musicVideoProjectId: 'another-project' }), entry('child', { sourceId: 'derived', musicVideoProjectId: null })]);
    state.project.scenes = [{ takes: [{ assetId: 'take' }] }];
    state.project.productionRuns = [{ status: 'completed', finalRender: { jobId: 'old' } }];
    state.project.autonomousRun = { status: 'completed', output: { renderJobId: 'old', finalReviewedJobId: 'old' } };
    state.others = [{ revision: { sourceRenderId: 'clone' } }];
    state.collections = [{ items: [{ ref: 'collection' }] }];
    state.timelines = [{ clips: [{ videoHistoryId: 'timeline' }] }];
    state.director = [{ finalVideoId: 'director' }];
    await insertCut({ id: 'cut-1', projectId: 'example-project', label: 'Released', note: null, createdAt: '2026-01-01T00:00:00.000Z', data: { scenes: [], renderHistoryId: 'cut' } });
    writeFileSync(join(PATHS.videoThumbnails, 'old-proof.png'), 'proof');
    const inventory = await getRenderCleanup('example-project');
    expect(inventory.finals.filter(item => !item.reason).map(item => item.id)).toEqual(['previous', 'old']);
    expect(await renderCleanup.cleanupSupersededFinals('example-project', { replacementId: 'current' })).toBe(2);
    expect((await loadHistory()).map(item => item.id)).not.toContain('old');
    expect((await loadHistory()).map(item => item.id)).not.toContain('previous');
    expect(unindexVideo).toHaveBeenCalledWith('old', { strict: true });
    for (const file of ['old.mp4', 'previous.mp4']) expect(existsSync(join(PATHS.videos, file))).toBe(false);
    for (const file of ['old.jpg', 'old-proof.png']) expect(existsSync(join(PATHS.videoThumbnails, file))).toBe(false);
    for (const id of [...ids.filter(id => id !== 'old' && id !== 'previous'), 'source', 'other']) expect(existsSync(join(PATHS.videos, `${id}.mp4`))).toBe(true);
  });

  it('preserves canonical render URLs during automatic and explicit cleanup', async () => {
    await seed([entry('current'), entry('path'), entry('url'), entry('proof'), entry('poster', { thumbnail: 'poster sample.jpg' }), entry('unused')]);
    writeFileSync(join(PATHS.videoThumbnails, 'proof-proof.png'), 'proof');
    state.others = [{ composition: { media: '/data/videos/path.mp4' }, proof: '/data/video-thumbnails/proof-proof.png' }];
    state.collections = [{ items: [{ url: 'https://example.test/data/videos/url.mp4?download=1' }, { poster: 'https://example.test/data/video-thumbnails/poster%20sample.jpg' }] }];
    expect(await cleanupSupersededFinals('example-project', { replacementId: 'current' })).toBe(1);
    const result = await cleanupRenders('example-project');
    expect(result.finals.map(item => [item.id, !!item.reason])).toEqual([['path', true], ['url', true], ['proof', true], ['poster', true]]);
    expect(existsSync(join(PATHS.videoThumbnails, 'proof-proof.png'))).toBe(true);
    expect(existsSync(join(PATHS.videoThumbnails, 'poster sample.jpg'))).toBe(true);
    for (const id of ['current', 'path', 'url', 'proof', 'poster']) expect(existsSync(join(PATHS.videos, `${id}.mp4`))).toBe(true);
    expect(existsSync(join(PATHS.videos, 'unused.mp4'))).toBe(false);
  });

  it('a render cleanup also clears the shot cache, passing its look choice on', async () => {
    await seed([entry('current'), entry('old')]);
    const { cleanupShotSegments } = await import('./shotSegmentCleanup.js');
    await cleanupRenders('example-project', { unusedLooks: true });
    expect(cleanupShotSegments).toHaveBeenCalledWith('example-project', { unusedLooks: true, reserved: true }, undefined);
  });

  it('retains finals consumed by active publishing-kit and cinema-package builds, open runs and waiting or running media jobs', async () => {
    await seed([entry('current'), entry('old')]);
    state.kitActive = true;
    expect(await cleanupSupersededFinals('example-project', { replacementId: 'current' })).toBe(0);
    expect((await getRenderCleanup('example-project')).finals[0].reason).toMatch(/publishing-kit/);
    state.kitActive = false;
    state.dcpActive = true;
    expect(await cleanupSupersededFinals('example-project')).toBe(0);
    state.dcpActive = false;
    state.project.productionRuns = [{ status: 'running', finalRender: { jobId: 'old' } }];
    expect(await cleanupSupersededFinals('example-project')).toBe(0);
    delete state.project.productionRuns;
    state.project.autonomousRun = { status: 'running', output: { renderJobId: 'old' } };
    expect(await cleanupSupersededFinals('example-project')).toBe(0);
    delete state.project.autonomousRun;
    for (const status of ['queued', 'running']) {
      state.jobs = [{ status, params: { sourceId: 'old' } }];
      expect(await cleanupSupersededFinals('example-project')).toBe(0);
    }
    expect(existsSync(join(PATHS.videos, 'old.mp4'))).toBe(true);
    state.jobs = [];
    expect(await cleanupSupersededFinals('example-project')).toBe(1);
  });

  it('preserves mood-board video keys and poster URLs through automatic and manual cleanup', async () => {
    await seed([entry('current'), entry('pinned', { filename: 'pinned final.mp4' }), entry('poster'), entry('unused')]);
    state.boards = [{ id: 'example-board', items: [
      { type: 'video', mediaKey: 'video:pinned final.mp4' },
      { type: 'image', imageUrl: 'https://example.test/data/video-thumbnails/poster.jpg?preview=1' },
    ] }];
    const reason = 'Referenced by saved media or production records';
    expect((await getRenderCleanup('example-project')).finals.map(item => [item.id, item.reason]))
      .toEqual([['pinned', reason], ['poster', reason], ['unused', null]]);
    expect(await cleanupSupersededFinals('example-project', { replacementId: 'current' })).toBe(1);
    expect((await cleanupRenders('example-project')).finals.map(item => item.id)).toEqual(['pinned', 'poster']);
    expect((await loadHistory()).map(item => item.id)).toEqual(['current', 'pinned', 'poster']);
    expect(existsSync(join(PATHS.videos, 'pinned final.mp4'))).toBe(true);
    expect(existsSync(join(PATHS.videoThumbnails, 'poster.jpg'))).toBe(true);
    expect(unindexVideo.mock.calls.map(([id]) => id)).toEqual(['unused']);
  });

  it('frees a final named only by its own history row, and keeps one another row or a versioned URL names', async () => {
    await seed([
      entry('current'),
      entry('self', { previewUrl: '/data/videos/self.mp4?v=2' }),
      entry('by-row'),
      entry('by-url'),
      entry('clip', { modelId: 'video-model', musicVideoProjectId: null, sourceId: 'by-row' }),
    ]);
    state.others = [{ composition: { media: '/data/videos/by-url.mp4?v=3' } }];
    const reason = 'Referenced by saved media or production records';
    expect((await getRenderCleanup('example-project')).finals.map(item => [item.id, item.reason]))
      .toEqual([['self', null], ['by-row', reason], ['by-url', reason]]);
  });

  it('keeps a final that a pending journal row names', async () => {
    await seed([entry('current'), entry('old')]);
    seedPending([entry('other-pending', { musicVideoProjectId: 'other-project', proof: 'old.mp4' })]);
    expect((await getRenderCleanup('example-project')).finals).toEqual([
      expect.objectContaining({ id: 'old', reason: 'Referenced by saved media or production records' }),
    ]);
  });

  it('reads and walks each owner record once, however many finals there are', async () => {
    await seed([entry('current'), entry('old-a'), entry('old-b'), entry('old-c')]);
    const visits = {};
    const probe = name => ({ get nested() { visits[name] = (visits[name] ?? 0) + 1; return null; } });
    state.others = [{ wrapper: probe('project') }];
    state.collections = [probe('collection')];
    state.timelines = [probe('timeline')];
    state.director = [probe('director')];
    state.boards = [probe('board')];

    expect((await getRenderCleanup('example-project')).finals.map(item => item.reason)).toEqual([null, null, null]);
    expect(visits).toEqual({ project: 1, collection: 1, timeline: 1, director: 1, board: 1 });
    expect(listProjects).toHaveBeenCalledTimes(1);
    expect(listBoards).toHaveBeenCalledTimes(1);
  });

  it('keeps a final that any other record uses, such as a post draft or a film', async () => {
    await seed([entry('current'), entry('attached'), entry('unused')]);
    state.usedElsewhere = ['video:attached'];
    expect((await getRenderCleanup('example-project')).finals.find(final => final.id === 'attached').reason).toBe('Referenced by saved media or production records');
    expect(await cleanupSupersededFinals('example-project')).toBe(1);
    expect((await loadHistory()).map(item => item.id)).toEqual(['current', 'attached']);
    expect([existsSync(join(PATHS.videos, 'attached.mp4')), existsSync(join(PATHS.videos, 'unused.mp4'))]).toEqual([true, false]);
  });

  it('retires nothing when the usage of a final cannot be read', async () => {
    await seed([entry('current'), entry('old')]);
    state.usageError = new Error('Usage index unavailable');
    await expect(cleanupSupersededFinals('example-project')).rejects.toThrow('Usage index unavailable');
    expect((await loadHistory()).map(item => item.id)).toEqual(['current', 'old']);
    expect(existsSync(join(PATHS.videos, 'old.mp4'))).toBe(true);
  });

  it('retires nothing when mood-board ownership cannot be read, then rechecks on retry', async () => {
    await seed([entry('current'), entry('old')]);
    listBoards.mockRejectedValueOnce(new Error('Mood board store unavailable'));
    await expect(cleanupSupersededFinals('example-project')).rejects.toThrow('Mood board store unavailable');
    expect((await loadHistory()).map(item => item.id)).toEqual(['current', 'old']);
    expect(existsSync(join(PATHS.videos, 'old.mp4'))).toBe(true);
    expect(unindexVideo).not.toHaveBeenCalled();
    state.boards = [{ items: [{ type: 'video', mediaKey: 'video:old.mp4' }] }];
    expect(await cleanupSupersededFinals('example-project')).toBe(0);
    state.boards = [];
    expect(await cleanupSupersededFinals('example-project')).toBe(1);
  });

  it('keeps a pending retirement when a mood-board pin arrives before its retry', async () => {
    await seed([entry('current'), entry('old')]);
    state.failHistory = true;
    await expect(cleanupSupersededFinals('example-project')).rejects.toThrow('History write failed');
    state.failHistory = false;
    state.boards = [{ items: [{ type: 'video', mediaKey: 'video:old.mp4' }] }];
    expect(await cleanupSupersededFinals('example-project')).toBe(0);
    expect((await loadHistory()).map(item => item.id)).toEqual(['current', 'old']);
    expect(existsSync(join(PATHS.videos, 'old.mp4'))).toBe(true);
    expect((await getRenderCleanup('example-project')).finals[0]).toMatchObject({ id: 'old', pending: true, reason: 'Referenced by saved media or production records' });
    state.boards = [];
    expect(await cleanupSupersededFinals('example-project')).toBe(1);
    expect(existsSync(join(PATHS.videos, '.music-video-render-cleanup.json'))).toBe(false);
  });

  it('keeps history and bytes retryable when index removal fails, then settles them on retry', async () => {
    await seed([entry('current'), entry('old')]);
    unindexVideo.mockRejectedValueOnce(new Error('Index temporarily unavailable'));
    await expect(cleanupSupersededFinals('example-project')).rejects.toThrow('Index temporarily unavailable');
    expect((await loadHistory()).map(item => item.id)).toContain('old');
    expect(existsSync(join(PATHS.videos, 'old.mp4'))).toBe(true);
    expect(await cleanupSupersededFinals('example-project')).toBe(1);
    expect((await loadHistory()).map(item => item.id)).not.toContain('old');
    expect(existsSync(join(PATHS.videos, 'old.mp4'))).toBe(false);
    expect(unindexVideo).toHaveBeenCalledTimes(2);
  });

  it('retains recovery metadata and all video bytes if history publication fails', async () => {
    await seed([entry('current'), entry('old')]);
    state.failHistory = true;
    await expect(cleanupSupersededFinals('example-project')).rejects.toThrow('History write failed');
    expect((await loadHistory()).map(item => item.id)).toContain('old');
    expect(existsSync(join(PATHS.videos, 'old.mp4'))).toBe(true);
    expect((await getRenderCleanup('example-project')).finals).toEqual([expect.objectContaining({ id: 'old', pending: true })]);
    state.failHistory = false;
    expect(await cleanupSupersededFinals('example-project')).toBe(1);
    expect(existsSync(join(PATHS.videos, '.music-video-render-cleanup.json'))).toBe(false);
    expect((await loadHistory()).map(item => item.id)).toEqual(['current']);
  });

  it('keeps the previous final when its replacement failed to become the current render, or its file is missing', async () => {
    await seed([entry('current'), entry('new')]);
    expect(await cleanupSupersededFinals('example-project', { replacementId: 'new' })).toBe(0);
    expect(existsSync(join(PATHS.videos, 'new.mp4'))).toBe(true);
    state.project.renderHistoryId = 'new';
    rmSync(join(PATHS.videos, 'new.mp4'));
    expect(await cleanupSupersededFinals('example-project', { replacementId: 'new' })).toBe(0);
    expect(existsSync(join(PATHS.videos, 'current.mp4'))).toBe(true);
  });

  it('refuses cleanup while renders are active and fences new starts until cleanup settles', async () => {
    await seed([entry('current'), entry('old')]);
    state.active = true;
    await expect(cleanupRenders('example-project')).rejects.toMatchObject({ code: 'RENDER_IN_PROGRESS' });
    state.active = false;
    assertSegmentCleanupIdle.mockImplementationOnce(() => { throw Object.assign(new Error('busy'), { code: 'SHOT_RENDER_ACTIVE' }); });
    await expect(cleanupRenders('example-project')).rejects.toMatchObject({ code: 'SHOT_RENDER_ACTIVE' });
    expect(existsSync(join(PATHS.videos, 'old.mp4'))).toBe(true);
    await withRenderCleanupReservation('example-project', async () => {
      expect(() => assertRenderCleanupIdle('example-project')).toThrow(/cleanup is in progress/);
      await expect(cleanupRenders('example-project')).rejects.toMatchObject({ code: 'RENDER_CLEANUP_ACTIVE' });
    });
    expect(() => assertRenderCleanupIdle('example-project')).not.toThrow();
  });

  it('ends quietly, keeping every render, when the project is deleted while cleanup is in flight', async () => {
    const { getProject } = await import('../projects/projects.js');
    await seed([entry('current'), entry('old')]);
    // The first read (before the history queue) finds the project; the recheck inside it finds it gone.
    getProject.mockImplementationOnce(async () => { const found = state.project; state.project = null; return found; });
    const unhandled = [];
    const onUnhandled = reason => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(cleanupSupersededFinals('example-project')).resolves.toBe(0);
      await new Promise(resolve => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('no longer exists'));
      expect(warn).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', onUnhandled);
      log.mockRestore(); warn.mockRestore(); error.mockRestore();
    }
    expect((await loadHistory()).map(item => item.id)).toEqual(['current', 'old']);
    expect(existsSync(join(PATHS.videos, 'old.mp4'))).toBe(true);
    // Other failures from the project read still surface.
    getProject.mockRejectedValueOnce(new Error('Project store unreadable'));
    await expect(cleanupSupersededFinals('example-project')).rejects.toThrow('Project store unreadable');
  });

  it('reconciles a partially deleted batch without leaving broken history rows, and reports unreadable history', async () => {
    await seed([entry('current'), entry('retired'), entry('old')]);
    rmSync(join(PATHS.videoThumbnails, 'old.jpg'));
    mkdirSync(join(PATHS.videoThumbnails, 'old.jpg'));
    await expect(cleanupSupersededFinals('example-project')).rejects.toThrow();
    expect((await loadHistory()).map(item => item.id)).toEqual(['current']);
    expect(existsSync(join(PATHS.videos, 'retired.mp4'))).toBe(false);
    expect((await getRenderCleanup('example-project')).finals).toEqual([expect.objectContaining({ id: 'old', pending: true })]);
    expect(existsSync(join(PATHS.videos, 'current.mp4'))).toBe(true);
    rmSync(join(PATHS.videoThumbnails, 'old.jpg'), { recursive: true });
    expect(await cleanupSupersededFinals('example-project')).toBe(1);
    expect((await getRenderCleanup('example-project')).finals).toEqual([]);
    writeFileSync(join(PATHS.data, 'video-history.json'), '{invalid');
    await expect(cleanupSupersededFinals('example-project')).rejects.toThrow();
    expect(existsSync(join(PATHS.videos, 'current.mp4'))).toBe(true);
  });
});

describe('previous final retention', () => {
  const finalIds = async () => (await loadHistory()).map(item => item.id);
  const onDisk = id => existsSync(join(PATHS.videos, `${id}.mp4`));

  it('retires every earlier final, including the previous one', async () => {
    await seed([entry('current'), entry('previous'), entry('oldest')]);
    const inventory = await getRenderCleanup('example-project');
    expect(inventory.finals).toEqual([
      expect.objectContaining({ id: 'previous', previous: true, reason: null }),
      expect.objectContaining({ id: 'oldest', reason: null }),
    ]);
    expect(await renderCleanup.cleanupSupersededFinals('example-project', { replacementId: 'current' })).toBe(2);
    expect(await finalIds()).toEqual(['current']);
    expect(onDisk('previous')).toBe(false);
    expect(onDisk('oldest')).toBe(false);
  });

  it('retires the earlier final after a replacement render', async () => {
    await seed([entry('current'), entry('previous')]);
    expect(await renderCleanup.cleanupSupersededFinals('example-project', { replacementId: 'current' })).toBe(1);
    expect(await finalIds()).toEqual(['current']);
    expect(onDisk('previous')).toBe(false);
  });

  it('a project with one final has nothing to retire or hold', async () => {
    await seed([entry('current')]);
    expect((await getRenderCleanup('example-project')).finals).toEqual([]);
    expect(await renderCleanup.cleanupSupersededFinals('example-project', { replacementId: 'current' })).toBe(0);
  });

  it('after switching back, cleanup retires the swapped-out finals', async () => {
    await seed([entry('newer'), entry('older'), entry('oldest')]);
    state.project = { id: 'example-project', renderHistoryId: 'older' };
    await renderCleanup.cleanupSupersededFinals('example-project');
    expect(await finalIds()).toEqual(['older']);
  });

  it('removes earlier finals on an ordinary cleanup', async () => {
    await seed([entry('current'), entry('previous'), entry('oldest')]);
    const after = await renderCleanup.cleanupRenders('example-project');
    expect(await finalIds()).toEqual(['current']);
    expect(onDisk('previous')).toBe(false);
    expect(after.finals).toEqual([]);
  });

  it('retires a missing earlier final and the previous one together', async () => {
    await seed([entry('current'), entry('lost'), entry('previous')]);
    rmSync(join(PATHS.videos, 'lost.mp4'));
    expect(await renderCleanup.cleanupSupersededFinals('example-project', { replacementId: 'current' })).toBe(2);
    expect(await finalIds()).toEqual(['current']);
    expect(onDisk('previous')).toBe(false);
  });

  it('never lets a finished retirement or an upscale occupy the previous slot', async () => {
    await seed([entry('current'), entry('upscaled', { upscaledFrom: 'current' }), entry('previous')]);
    expect((await getRenderCleanup('example-project')).finals).toEqual([expect.objectContaining({ id: 'previous', previous: true, reason: null })]);
  });

  it('does not offer to switch back to a final that is waiting for its removal', async () => {
    const leaving = entry('leaving');
    await seed([entry('current'), leaving, entry('previous')]);
    seedPending([leaving]);
    expect((await renderCleanup.getPreviousFinal('example-project')).id).toBe('previous');
  });

  it('never offers a festival variant render as the previous master, and keeps the variant', async () => {
    state.project = { id: 'example-project', renderHistoryId: 'current', festivalVariants: [{ id: 'variant-1', render: { historyId: 'festival' } }] };
    await seed([entry('festival', { festivalVariantId: 'variant-1' }), entry('current'), entry('previous')]);
    expect((await renderCleanup.getPreviousFinal('example-project')).id).toBe('previous');
    expect(await renderCleanup.cleanupSupersededFinals('example-project', { replacementId: 'current' })).toBe(1);
    expect(await finalIds()).toEqual(['festival', 'current']);
    expect(onDisk('previous')).toBe(false);
    expect(onDisk('festival')).toBe(true);
  });

  it('names the previous final for the switch-back control, and none for a lone final', async () => {
    await seed([entry('current'), entry('previous', { createdAt: '2026-01-02T00:00:00Z' }), entry('oldest')]);
    expect(await renderCleanup.getPreviousFinal('example-project')).toEqual({ id: 'previous', createdAt: '2026-01-02T00:00:00Z' });
    await seed([entry('current')]);
    expect(await renderCleanup.getPreviousFinal('example-project')).toBeNull();
  });

  it('retires a final filed only in the project collection and leaves one filed elsewhere', async () => {
    await seed([entry('current'), entry('own'), entry('kept')]);
    state.collections = [
      { id: 'mvc-example-project', items: [{ kind: 'video', ref: 'own' }] },
      { id: 'user-collection', items: [{ kind: 'video', ref: 'kept' }] },
    ];
    expect((await getRenderCleanup('example-project')).finals.map(item => [item.id, item.reason])).toEqual([
      ['own', null],
      ['kept', 'Referenced by saved media or production records'],
    ]);
    expect(await renderCleanup.cleanupSupersededFinals('example-project', { replacementId: 'current' })).toBe(1);
    expect(await finalIds()).toEqual(['current', 'kept']);
    const { bulkUpdateCollectionItems } = await import('../../mediaCollections.js');
    expect(bulkUpdateCollectionItems).toHaveBeenCalledWith('mvc-example-project', { remove: ['video:own'] });
  });

  it('retires an adopted upload after a later final replaces it', async () => {
    await seed([entry('current'), entry('adopted', { modelId: undefined, source: 'upload' }), entry('clip', { modelId: 'video-model' })]);
    expect((await getRenderCleanup('example-project')).finals.map(item => item.id)).toEqual(['adopted']);
    expect(await renderCleanup.cleanupSupersededFinals('example-project', { replacementId: 'current' })).toBe(1);
    expect(await finalIds()).toEqual(['current', 'clip']);
    expect(onDisk('adopted')).toBe(false);
    expect(onDisk('clip')).toBe(true);
  });

  it('retires a final filed only in a deleted project collection', async () => {
    await seed([entry('current'), entry('orphan')]);
    state.collections = [
      { id: 'mvc-gone-project', items: [{ kind: 'video', ref: 'orphan' }] },
    ];
    expect((await getRenderCleanup('example-project')).finals).toEqual([
      expect.objectContaining({ id: 'orphan', reason: null }),
    ]);
    expect(await renderCleanup.cleanupSupersededFinals('example-project', { replacementId: 'current' })).toBe(1);
    expect(await finalIds()).toEqual(['current']);
  });
});

describe('seeked mode final renders', () => {
  const onDisk = id => existsSync(join(PATHS.videos, `${id}.mp4`));
  const finalIds = async () => (await loadHistory()).map(item => item.id);

  it('recognizes the final model of every seeked mode', () => {
    for (const renderer of Object.values(SEEKED_RENDERERS)) expect(renderCleanup.FINAL_MODELS.has(renderer.modelId)).toBe(true);
  });

  it.each(Object.values(SEEKED_RENDERERS).map(renderer => renderer.modelId))(
    '%s retires every superseded final, including the previous one',
    async (modelId) => {
      await seed([entry('current', { modelId }), entry('previous', { modelId }), entry('oldest', { modelId })]);
      expect((await getRenderCleanup('example-project')).finals).toEqual([
        expect.objectContaining({ id: 'previous', previous: true, reason: null }),
        expect.objectContaining({ id: 'oldest', reason: null }),
      ]);
      expect(await renderCleanup.cleanupSupersededFinals('example-project', { replacementId: 'current' })).toBe(2);
      expect(await finalIds()).toEqual(['current']);
      expect(onDisk('previous')).toBe(false);
      expect(onDisk('oldest')).toBe(false);
      expect(await renderCleanup.getPreviousFinal('example-project')).toBeNull();
    },
  );
});

// The client offers no Remix for a video that a renderer put together: its prompt is only a file label.
it('has the client know every renderer whose videos no model made from a prompt', () => {
  const writers = ['videoTimeline/local.js', 'htmlComposition/index.js', 'codeAnimation/publishVideo.js', 'codeAnimation/blenderRender.js', 'creativeDirector/videoComposition.js'];
  const fixed = writers.map((file) => /modelId: '([^']+)'/.exec(readFileSync(join(import.meta.dirname, '../..', file), 'utf8'))?.[1]);
  expect(renderCleanup.FINAL_MODELS.size).toBeGreaterThan(1);
  for (const modelId of [...renderCleanup.FINAL_MODELS, ...fixed]) {
    expect(isAssembledVideo({ kind: 'video', modelId }), String(modelId)).toBe(true);
  }
});
