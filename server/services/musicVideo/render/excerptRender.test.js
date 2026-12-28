import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { waitForMusicVideoRenderDrain } from '../../../test/musicVideoRenderDrain.js';

const h = vi.hoisted(() => {
  const emitter = () => {
    const listeners = {};
    return {
      on(event, fn) { (listeners[event] ||= []).push(fn); return this; },
      emit(event, ...args) { for (const fn of listeners[event] || []) fn(...args); },
    };
  };
  const procs = [];
  const spawn = () => {
    if (h.spawnError) { const err = h.spawnError; h.spawnError = null; throw err; }
    const proc = { ...emitter(), stderr: emitter(), kill: vi.fn() };
    procs.push(proc);
    return proc;
  };
  const store = new Map();
  return { procs, spawn, store, spawnError: null };
});

vi.mock('../../../lib/childProcess.js', () => ({ spawn: h.spawn, execFile: vi.fn(), exec: vi.fn() }));
vi.mock('../../../lib/processEnv.js', () => ({ safeChildProcessOptions: (options) => ({ ...options, env: {} }) }));
vi.mock('node:fs/promises', () => ({ unlink: vi.fn(async () => {}), rm: vi.fn(async () => {}) }));
vi.mock('../../../lib/fileUtils.js', () => ({
  ensureDir: vi.fn(async () => {}),
  PATHS: { videos: '/test/videos', videoThumbnails: '/test/thumbnails' },
}));
vi.mock('../../../lib/sseUtils.js', () => ({ broadcastSse: vi.fn(), attachSseClient: vi.fn(), closeJobAfterDelay: vi.fn() }));
vi.mock('../../../lib/killWithEscalation.js', () => ({ killWithEscalation: vi.fn() }));
vi.mock('../../instanceIdentity.js', () => ({ ensureInstanceId: vi.fn(async () => 'test-instance') }));
vi.mock('../../htmlComposition/encode.js', () => ({ encodeFileContactSheetAtTimes: vi.fn(async () => {}) }));
vi.mock('../projects/projects.js', () => ({
  getProject: vi.fn(async (id) => h.store.get(id)),
  listProjects: vi.fn(async () => []),
  mutateProjectRecord: vi.fn(async (id, transform) => {
    if (!h.store.has(id)) throw Object.assign(new Error('Project not found'), { status: 404, code: 'NOT_FOUND' });
    const outcome = transform(h.store.get(id));
    h.store.set(id, outcome.project);
    return outcome;
  }),
}));
vi.mock('./render.js', () => ({
  planMusicVideoRender: vi.fn(async (project) => ({ ffmpeg: 'ffmpeg', audioPath: '/test/song.wav', clips: [], composed: !!project.composition, audioDurationSec: 4, soundBed: null })),
  buildMusicVideoFfmpegArgs: vi.fn(() => ({ args: [], totalDuration: 4, canonW: 64, canonH: 64, fps: 24, sections: [] })),
  excerptBoundaryTimes: vi.fn(() => [0]),
  isLocalRenderMark: vi.fn(() => true),
  resolveMasterAudioPath: vi.fn(),
  resolveSoundBedPath: vi.fn(),
}));
// The film look finishing pass (filmLookFinish.js) runs between a zero-exit
// encode and the excerpt's completion: controllable so the window can be
// settled, cancelled or failed while it is under way.
const look = vi.hoisted(() => ({ calls: [], resolve: null, reject: null }));
vi.mock('../filmLookFinish.js', () => ({
  filmLookFinishNeeded: (project) => !!project?.filmLook,
  applyFilmLookFinish: (options) => new Promise((resolve, reject) => {
    look.calls.push(options);
    look.resolve = resolve;
    look.reject = reject;
    options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  }),
}));
// A composed excerpt is cut from the shot segments (#21616): the shot work is
// held open until a case resolves it or the excerpt's abort signal fires.
const seg = vi.hoisted(() => ({ plan: null, render: null }));
vi.mock('./shotSegmentPlan.js', () => ({
  planShotSegments: vi.fn(async (project) => ({ ...seg.plan, project })),
}));
vi.mock('./shotSegmentRender.js', () => ({
  renderMissingSegments: vi.fn((plan, { signal }) => new Promise((resolve, reject) => {
    seg.render = { resolve, signal };
    signal.addEventListener('abort', () => reject(Object.assign(new Error('Render cancelled'), { code: 'CANCELED' })), { once: true });
  })),
  stitchSegments: vi.fn(async () => ({ durationSec: 1, songSec: 1, leadSec: 0 })),
}));
vi.mock('../../../lib/ffmpeg.js', async (importOriginal) => ({ ...(await importOriginal()), runFfmpegProcess: vi.fn(async () => ({ ok: true })) }));
vi.mock('../frameHold.js', () => ({
  projectFrameHold: (project) => (project?.productionMedium === 'stepped' ? { performanceSceneIds: [] } : null),
  applyFrameHold: vi.fn(async () => ({ held: true })),
}));
vi.mock('../titleCardFinish.js', () => ({ applyTitleCardFinish: vi.fn(async () => true) }));

import { startExcerptRender, cancelExcerptRender } from './excerptRender.js';
import { unlink } from 'node:fs/promises';
import { killWithEscalation } from '../../../lib/killWithEscalation.js';
import { broadcastSse } from '../../../lib/sseUtils.js';
import { planMusicVideoRender, buildMusicVideoFfmpegArgs, excerptBoundaryTimes } from './render.js';
import { encodeFileContactSheetAtTimes } from '../../htmlComposition/encode.js';
import { planShotSegments } from './shotSegmentPlan.js';
import { renderMissingSegments, stitchSegments } from './shotSegmentRender.js';
import { runFfmpegProcess } from '../../../lib/ffmpeg.js';
import { applyFrameHold } from '../frameHold.js';
import { applyTitleCardFinish } from '../titleCardFinish.js';
import { musicVideoEvents } from '../events.js';
import { listActiveRenders } from '../../renderActivity.js';

const prime = (id, composition = null) => h.store.set(id, { id, name: 'Test', scenes: [], excerpts: [], composition });
const lastProc = () => h.procs.at(-1);
const excerpt = (id, excerptId) => h.store.get(id).excerpts.find((record) => record.id === excerptId);
const terminalFrames = (jobId) => broadcastSse.mock.calls.filter(([job, frame]) => job.id === jobId && ['canceled', 'error', 'complete'].includes(frame.type)).map(([, frame]) => frame);

beforeEach(() => {
  vi.clearAllMocks();
  h.procs.length = 0;
  h.store.clear();
  look.calls.length = 0;
});

afterEach(waitForMusicVideoRenderDrain);

describe('excerpt render cancellation', () => {
  it('keeps deferred update admission blocked through the final record write', async () => {
    const { maintenance } = await import('../../../lib/maintenanceAdmission.js');
    const { mutateProjectRecord } = await import('../projects/projects.js');
    const id = 'excerpt-update-race';
    prime(id);
    const { jobId } = await startExcerptRender(id, { startSec: 0, endSec: 2 });
    const pending = maintenance.deferredUpdate.request();
    const { promise: writeAllowed, resolve: releaseWrite } = Promise.withResolvers();
    const finalWrite = vi.fn(async (projectId, transform) => {
      await writeAllowed;
      const outcome = transform(h.store.get(projectId));
      h.store.set(projectId, outcome.project);
      return outcome;
    });
    mutateProjectRecord.mockImplementationOnce(finalWrite);
    try {
      lastProc().emit('close', 0, null);
      await vi.waitFor(() => expect(finalWrite).toHaveBeenCalledOnce());
      expect(maintenance.deferredUpdate.acquire(pending.id)).toBe(false);
      releaseWrite();
      await vi.waitFor(() => expect(terminalFrames(jobId)).toHaveLength(1));
      // The terminal frame can arrive before the journal releases the render permit.
      await maintenance.startedSettlements();
      expect(maintenance.deferredUpdate.acquire(pending.id)).toBe(true);
      prime('held-render');
      await expect(startExcerptRender('held-render', { startSec: 0, endSec: 2 })).rejects.toMatchObject({ code: 'MAINTENANCE_HELD' });
    } finally {
      releaseWrite();
      maintenance.deferredUpdate.finish(pending.id, false);
    }
  });

  it('keeps a canceled encode owned until close, removes partial output, and settles once', async () => {
    const id = 'excerpt-cancel';
    prime(id);
    const events = [];
    const onRender = (event) => events.push(event);
    musicVideoEvents.on('excerpt-render', onRender);
    const { jobId, excerptId } = await startExcerptRender(id, { startSec: 0, endSec: 2 });
    const partialFilename = excerpt(id, excerptId).partialFilename;
    const proc = lastProc();
    proc.emit('spawn');
    expect(cancelExcerptRender(jobId)).toBe(true);
    proc.emit('error', new Error('kill EPERM'));
    expect(excerpt(id, excerptId).status).toBe('rendering');
    await expect(startExcerptRender(id, { startSec: 0, endSec: 2 })).rejects.toMatchObject({ code: 'EXCERPT_RENDER_IN_PROGRESS' });
    proc.emit('close', 255, null);
    await vi.waitFor(() => expect(terminalFrames(jobId)).toHaveLength(1));
    proc.emit('close', 255, null);
    musicVideoEvents.off('excerpt-render', onRender);
    expect(terminalFrames(jobId)).toEqual([{ type: 'canceled', error: 'Render cancelled' }]);
    expect(excerpt(id, excerptId)).toMatchObject({ status: 'canceled', filename: null, partialFilename: null, jobId: null, renderingOn: null, error: null });
    expect(unlink.mock.calls).toEqual([[join('/test/videos', partialFilename)]]);
    expect(events).toEqual([{ projectId: id, excerptId, status: 'canceled' }]);
    expect(cancelExcerptRender(jobId)).toEqual({ ok: false, code: 'ALREADY_TERMINAL' });
    const again = await startExcerptRender(id, { startSec: 0, endSec: 2 });
    lastProc().emit('close', 1, null);
    await vi.waitFor(() => expect(terminalFrames(again.jobId)).toHaveLength(1));
  });

  it.each([{ code: 255, status: 'error' }, { code: 0, status: 'complete' }])('retains $status for an uncanceled close($code, null)', async ({ code, status }) => {
    const id = `excerpt-close-${code}`;
    prime(id);
    const { jobId, excerptId } = await startExcerptRender(id, { startSec: 0, endSec: 2 });
    lastProc().emit('spawn');
    lastProc().emit('close', code, null);
    await vi.waitFor(() => expect(terminalFrames(jobId)).toHaveLength(1));
    expect(excerpt(id, excerptId).status).toBe(status);
    expect(terminalFrames(jobId)[0].type).toBe(status);
  });

  it('frees the project slot before the completion event, so an immediate next render is admitted and keeps its own lock (#14862)', async () => {
    const id = 'excerpt-immediate-restart';
    prime(id);
    const slotsHeld = () => listActiveRenders().filter((r) => r.kind === 'music-video-excerpt').length;
    let heldAtEvent = null;
    let next = null;
    const onRender = () => {
      heldAtEvent = slotsHeld();
      next = startExcerptRender(id, { startSec: 0, endSec: 2 });
    };
    musicVideoEvents.on('excerpt-render', onRender);
    const first = await startExcerptRender(id, { startSec: 0, endSec: 2 });
    lastProc().emit('spawn');
    lastProc().emit('close', 0, null);
    await vi.waitFor(() => expect(terminalFrames(first.jobId)).toHaveLength(1));
    musicVideoEvents.off('excerpt-render', onRender);
    expect(heldAtEvent).toBe(0);
    const second = await next;
    // The finishing job's trailing release must not drop the newer job's lock.
    await new Promise((resolve) => setImmediate(resolve));
    expect(slotsHeld()).toBe(1);
    await expect(startExcerptRender(id, { startSec: 0, endSec: 2 })).rejects.toMatchObject({ code: 'EXCERPT_RENDER_IN_PROGRESS', context: { jobId: second.jobId } });
    lastProc().emit('close', 1, null);
    await vi.waitFor(() => expect(terminalFrames(second.jobId)).toHaveLength(1));
  });

  it('keeps a finished excerpt through a backup cut longer than the default wait, then publishes it once the cut releases (#18718)', async () => {
    const { acquireBackupSnapshotCut } = await import('../../../lib/backupSnapshotBoundary.js');
    const id = 'excerpt-backup-cut';
    prime(id);
    const { jobId, excerptId } = await startExcerptRender(id, { startSec: 0, endSec: 2 });
    lastProc().emit('spawn');
    const releaseCut = await acquireBackupSnapshotCut();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      lastProc().emit('close', 0, null);
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
      expect(excerpt(id, excerptId).status).toBe('rendering');
      expect(terminalFrames(jobId)).toHaveLength(0);
      expect(unlink).not.toHaveBeenCalledWith(expect.stringContaining(excerpt(id, excerptId).filename ?? 'no-output-yet'));
      releaseCut();
      await vi.advanceTimersByTimeAsync(1000);
    } finally {
      vi.useRealTimers();
      releaseCut();
    }
    await vi.waitFor(() => expect(terminalFrames(jobId)).toHaveLength(1));
    expect(terminalFrames(jobId)[0].type).toBe('complete');
    expect(excerpt(id, excerptId).status).toBe('complete');
  });

  it('honors a cancellation that raced a clean ffmpeg exit: no completion, settles as canceled', async () => {
    const id = 'excerpt-cancel-success';
    prime(id);
    const { jobId, excerptId } = await startExcerptRender(id, { startSec: 0, endSec: 2 });
    lastProc().emit('spawn');
    expect(cancelExcerptRender(jobId)).toBe(true);
    lastProc().emit('close', 0, null);
    await vi.waitFor(() => expect(terminalFrames(jobId)).toHaveLength(1));
    expect(excerpt(id, excerptId).status).toBe('canceled');
    expect(terminalFrames(jobId)).toEqual([{ type: 'canceled', error: 'Render cancelled' }]);
    expect(cancelExcerptRender(jobId)).toEqual({ ok: false, code: 'ALREADY_TERMINAL' });
  });

  it('accepts a cancel in the gap after ffmpeg exits and skips the film look pass', async () => {
    const id = 'excerpt-cancel-gap';
    prime(id);
    h.store.get(id).filmLook = true;
    const { jobId, excerptId } = await startExcerptRender(id, { startSec: 0, endSec: 2 });
    lastProc().emit('spawn');
    // Same tick as the close: process is already cleared, no overlay in flight.
    lastProc().emit('close', 0, null);
    expect(cancelExcerptRender(jobId)).toBe(true);
    await vi.waitFor(() => expect(terminalFrames(jobId)).toHaveLength(1));
    expect(look.calls).toHaveLength(0);
    expect(excerpt(id, excerptId).status).toBe('canceled');
  });

});

describe('draft excerpt whose ffmpeg cannot start', () => {
  it('ends as an error that names the spawn failure, and frees the project for the next render', async () => {
    const id = 'excerpt-spawn-throws';
    prime(id);
    h.spawnError = new Error('spawn ENOENT');
    const { jobId, excerptId } = await startExcerptRender(id, { startSec: 0, endSec: 2 });
    await vi.waitFor(() => expect(terminalFrames(jobId)).toHaveLength(1));
    expect(terminalFrames(jobId)).toEqual([{ type: 'error', error: 'Failed to spawn ffmpeg: spawn ENOENT' }]);
    expect(excerpt(id, excerptId)).toMatchObject({ status: 'error', error: 'Failed to spawn ffmpeg: spawn ENOENT', filename: null, jobId: null });

    await waitForMusicVideoRenderDrain();
    const next = await startExcerptRender(id, { startSec: 0, endSec: 2 });
    lastProc().emit('spawn');
    lastProc().emit('close', 0, null);
    await vi.waitFor(() => expect(terminalFrames(next.jobId)).toHaveLength(1));
    expect(terminalFrames(next.jobId)[0].type).toBe('complete');
  });
});

describe('excerpt range', () => {
  // Uniquely catches a full-film review (ending on the analysed song length) refused by the frame-rounded render.
  it('accepts an end under one frame past the render and refuses one beyond it', async () => {
    prime('excerpt-range');
    const { excerptId } = await startExcerptRender('excerpt-range', { startSec: 0, endSec: 4.014 });
    expect(excerpt('excerpt-range', excerptId)).toMatchObject({ status: 'rendering', endSec: 4 });
    lastProc().emit('close', 1, null);
    await vi.waitFor(() => expect(excerpt('excerpt-range', excerptId).status).toBe('error'));
    await waitForMusicVideoRenderDrain(); // the record settles just before the project is freed
    await expect(startExcerptRender('excerpt-range', { startSec: 0, endSec: 4.1 })).rejects.toMatchObject({ code: 'INVALID_EXCERPT_RANGE' });
  });
});


describe('a finished draft of the same window', () => {
  const finish = async (id) => {
    const { jobId, excerptId } = await startExcerptRender(id, { startSec: 0, endSec: 2 });
    lastProc().emit('spawn');
    lastProc().emit('close', 0, null);
    await vi.waitFor(() => expect(terminalFrames(jobId)).toHaveLength(1));
    return excerpt(id, excerptId);
  };
  const drafts = (id) => h.store.get(id).excerpts.map((record) => record.id);

  it('replaces the older one with its files, but keeps a draft that a revision started from', async () => {
    const id = 'excerpt-replaced';
    prime(id);
    const first = await finish(id);
    expect(first).toMatchObject({ filename: expect.any(String), contactSheetFilename: expect.any(String) });
    const second = await finish(id);
    await vi.waitFor(() => expect(drafts(id)).toEqual([second.id]));
    await vi.waitFor(() => {
      expect(unlink).toHaveBeenCalledWith(join('/test/videos', first.filename));
      expect(unlink).toHaveBeenCalledWith(join('/test/thumbnails', first.contactSheetFilename));
    });

    h.store.get(id).revisions = [{ id: 'revision-1', status: 'complete', excerptId: second.id }];
    const third = await finish(id);
    await waitForMusicVideoRenderDrain();
    expect(drafts(id)).toEqual([second.id, third.id]);
  });
});

describe('film look finishing pass on a footage excerpt', () => {
  const primeLook = (id) => h.store.set(id, { id, name: 'Test', scenes: [], excerpts: [], composition: null, filmLook: { preset: 'super8', grain: 0.5 } });
  const progressFrames = (jobId) => broadcastSse.mock.calls.filter(([job, frame]) => job.id === jobId && frame.type === 'progress').map(([, frame]) => frame.progress);
  const encodeDone = async (id) => {
    primeLook(id);
    const started = await startExcerptRender(id, { startSec: 1, endSec: 3 });
    lastProc().emit('spawn');
    lastProc().stderr.emit('data', 'progress=end\n');
    lastProc().emit('close', 0, null);
    await vi.waitFor(() => expect(look.calls).toHaveLength(1));
    return started;
  };

  it('runs the pass on the excerpt window after a zero exit and completes only once it resolves', async () => {
    const id = 'excerpt-look';
    const { jobId, excerptId } = await encodeDone(id);
    // The encode's end is the middle of the bar; the pass fills the rest, on song time.
    expect(progressFrames(jobId)).toEqual([0.5]);
    expect(look.calls[0]).toMatchObject({ jobId, offsetSec: 1, path: join('/test/videos', excerpt(id, excerptId).partialFilename), project: expect.objectContaining({ id }) });
    expect(excerpt(id, excerptId).status).toBe('rendering');
    expect(terminalFrames(jobId)).toEqual([]);
    look.calls[0].onProgress(0.5);
    expect(progressFrames(jobId)).toEqual([0.5, 0.75]);
    look.resolve(true);
    await vi.waitFor(() => expect(terminalFrames(jobId)).toHaveLength(1));
    expect(terminalFrames(jobId)[0].type).toBe('complete');
    expect(excerpt(id, excerptId)).toMatchObject({ status: 'complete', jobId: null, error: null });
    expect(excerpt(id, excerptId).filename).toBeTruthy();
    expect(unlink).not.toHaveBeenCalled();
  });

  it('cancels during the pass: the partial output goes and the excerpt settles as canceled', async () => {
    const id = 'excerpt-look-cancel';
    const { jobId, excerptId } = await encodeDone(id);
    const partialFilename = excerpt(id, excerptId).partialFilename;
    expect(cancelExcerptRender(jobId)).toBe(true);
    expect(look.calls[0].signal.aborted).toBe(true);
    await vi.waitFor(() => expect(terminalFrames(jobId)).toHaveLength(1));
    expect(terminalFrames(jobId)).toEqual([{ type: 'canceled', error: 'Render cancelled' }]);
    expect(excerpt(id, excerptId)).toMatchObject({ status: 'canceled', filename: null, partialFilename: null, jobId: null, error: null });
    expect(unlink.mock.calls).toEqual([[join('/test/videos', partialFilename)]]);
    expect(cancelExcerptRender(jobId)).toEqual({ ok: false, code: 'ALREADY_TERMINAL' });
  });

  it('settles a failed pass as an error that names it, with the window removed', async () => {
    const id = 'excerpt-look-fail';
    const { jobId, excerptId } = await encodeDone(id);
    const partialFilename = excerpt(id, excerptId).partialFilename;
    look.reject(new Error('no browser'));
    await vi.waitFor(() => expect(terminalFrames(jobId)).toHaveLength(1));
    expect(terminalFrames(jobId)).toEqual([{ type: 'error', error: 'Film look pass failed: no browser' }]);
    expect(excerpt(id, excerptId)).toMatchObject({ status: 'error', filename: null, jobId: null, error: 'Film look pass failed: no browser' });
    expect(unlink.mock.calls).toEqual([[join('/test/videos', partialFilename)]]);
  });
});

describe('excerpt setup failure after the rendering mark (#11777)', () => {
  it('settles the excerpt, reopens the linked revision, rethrows, and lets the revision render again', async () => {
    const id = 'excerpt-graph-write-fails';
    prime(id);
    h.store.get(id).revisions = [{ id: 'rev-1', status: 'open', sections: [], renderAttempts: 0 }];
    const failure = new Error('ENOSPC: no space left on device');
    const spy = vi.spyOn(await import('../../../lib/ffmpegFilterGraph.js'), 'filterGraphViaFile').mockRejectedValueOnce(failure);
    await expect(startExcerptRender(id, { startSec: 0, endSec: 2 }, { revisionId: 'rev-1' })).rejects.toBe(failure);
    const [record] = h.store.get(id).excerpts;
    expect(record.status).toBe('error');
    expect(record.error).toBe(failure.message);
    expect(h.store.get(id).revisions[0].status).toBe('open');
    spy.mockRestore();
    const retry = await startExcerptRender(id, { startSec: 0, endSec: 2 }, { revisionId: 'rev-1' });
    expect(retry.jobId).toBeTruthy();
    expect(h.store.get(id).revisions[0].status).toBe('rendering');
    lastProc().emit('close', 1, null);
    await vi.waitFor(() => expect(terminalFrames(retry.jobId)).toHaveLength(1));
  });
});

describe('composed excerpt from shot segments (#21616)', () => {
  // Three one-second shots at 24 fps; the window [1.25, 1.75) lies inside shot b.
  const shot = (sceneId, index) => ({ index, sceneId, layer: 'footage', startSec: index, endSec: index + 1, frames: 24, path: `/cache/${sceneId}.mp4` });
  const primeComposed = (id, over = {}) => {
    prime(id, { mode: 'composed' });
    Object.assign(h.store.get(id), over);
    seg.plan = {
      ffmpeg: 'ffmpeg', fps: 24, width: 64, height: 64, totalDuration: 3, songSec: 3, outro: null, deferredTitleCard: null,
      segments: [shot('a', 0), shot('b', 1), shot('c', 2)],
      sections: ['a', 'b', 'c'].map((sceneId, index) => ({ sceneId, layer: 'footage', startSec: index, endSec: index + 1 })),
      cues: [{ id: 'cue', startSec: 1.5, endSec: 2.5 }],
    };
  };
  const shotsStarted = () => vi.waitFor(() => expect(seg.render).not.toBeNull());
  beforeEach(() => { seg.render = null; });

  it("renders the window's shots into the segment cache and cuts it from them, never through the single graph", async () => {
    const { maintenance } = await import('../../../lib/maintenanceAdmission.js');
    const id = 'composed-excerpt';
    // A video-wide look is drawn into each segment, so no whole-window look pass follows.
    primeComposed(id, { filmLook: { preset: 'vhs' } });
    const { jobId, excerptId } = await startExcerptRender(id, { startSec: 1.25, endSec: 1.75 });
    const output = join('/test/videos', excerpt(id, excerptId).partialFilename);
    expect(planShotSegments).toHaveBeenCalledWith(expect.objectContaining({ id }), { draft: true });
    expect(excerpt(id, excerptId)).toMatchObject({ status: 'rendering', sections: [{ sceneId: 'b', layer: 'footage', startSec: 1.25, endSec: 1.75 }] });
    await shotsStarted();
    const plan = renderMissingSegments.mock.calls[0][0];
    expect(renderMissingSegments.mock.calls[0][1].segments.map((s) => s.sceneId)).toEqual(['b']);
    seg.render.resolve(0);
    await vi.waitFor(() => expect(terminalFrames(jobId)).toHaveLength(1));
    expect(terminalFrames(jobId)[0].type).toBe('complete');
    // Only shot b is stitched, with the song from its first frame (1s) under it.
    expect(stitchSegments).toHaveBeenCalledExactlyOnceWith(plan, `${output}.stitched.mp4`, expect.objectContaining({ fromSec: 1, segments: [plan.segments[1]] }));
    // Then trimmed to the window's frames, picture and audio together.
    const cut = runFfmpegProcess.mock.calls[0][0].args;
    expect(cut[cut.indexOf('-filter_complex') + 1]).toBe('[0:v]trim=start_frame=6:end_frame=18,setpts=PTS-STARTPTS[v];[0:a]atrim=start=0.25:end=0.75,asetpts=PTS-STARTPTS[a]');
    expect(cut.at(-1)).toBe(output);
    expect(buildMusicVideoFfmpegArgs).not.toHaveBeenCalled();
    expect(planMusicVideoRender).not.toHaveBeenCalled();
    expect(h.procs).toHaveLength(0);
    expect(look.calls).toHaveLength(0);
    expect(excerptBoundaryTimes).toHaveBeenCalledWith(plan.sections, plan.cues, 1.25, 1.75, { fps: 24 });
    expect(encodeFileContactSheetAtTimes).toHaveBeenCalledWith(output, expect.any(String), [0], { width: 64, height: 64, fps: 24 });
    expect(excerpt(id, excerptId)).toMatchObject({ status: 'complete', filename: excerpt(id, excerptId).filename, width: 64, height: 64, partialFilename: null });
    // The settled job holds no maintenance admission. It is released just after the terminal frame.
    const update = maintenance.deferredUpdate.request();
    try { await vi.waitFor(() => expect(maintenance.deferredUpdate.acquire(update.id)).toBe(true)); }
    finally { maintenance.deferredUpdate.finish(update.id, false); }
  });

  it('replaces the older finished draft of the same window', async () => {
    const id = 'composed-excerpt-replaced';
    primeComposed(id);
    const finish = async () => {
      seg.render = null;
      const { jobId, excerptId } = await startExcerptRender(id, { startSec: 1.25, endSec: 1.75 });
      await shotsStarted();
      seg.render.resolve(0);
      await vi.waitFor(() => expect(terminalFrames(jobId)).toHaveLength(1));
      return excerpt(id, excerptId);
    };
    const first = await finish();
    const second = await finish();
    await vi.waitFor(() => expect(h.store.get(id).excerpts.map((record) => record.id)).toEqual([second.id]));
    await vi.waitFor(() => expect(unlink).toHaveBeenCalledWith(join('/test/videos', first.filename)));
  });

  it('cancels mid-shot: the shot work is aborted, nothing is stitched, the output goes and the slot frees', async () => {
    const id = 'composed-excerpt-cancel';
    primeComposed(id);
    const { jobId, excerptId } = await startExcerptRender(id, { startSec: 0.5, endSec: 2.5 });
    const partialFilename = excerpt(id, excerptId).partialFilename;
    await shotsStarted();
    expect(renderMissingSegments.mock.calls[0][1].segments.map((s) => s.sceneId)).toEqual(['a', 'b', 'c']);
    expect(cancelExcerptRender(jobId)).toBe(true);
    expect(seg.render.signal.aborted).toBe(true);
    await vi.waitFor(() => expect(terminalFrames(jobId)).toHaveLength(1));
    expect(terminalFrames(jobId)).toEqual([{ type: 'canceled', error: 'Render cancelled' }]);
    expect(excerpt(id, excerptId)).toMatchObject({ status: 'canceled', filename: null, partialFilename: null, jobId: null, renderingOn: null, error: null });
    expect(unlink.mock.calls).toEqual([[join('/test/videos', partialFilename)]]);
    expect(stitchSegments).not.toHaveBeenCalled();
    expect(cancelExcerptRender(jobId)).toEqual({ ok: false, code: 'ALREADY_TERMINAL' });
    seg.render = null;
    const again = await startExcerptRender(id, { startSec: 0.5, endSec: 2.5 });
    await shotsStarted();
    cancelExcerptRender(again.jobId);
    await vi.waitFor(() => expect(terminalFrames(again.jobId)).toHaveLength(1));
  });

  it('honors a cancel that lands as the shots finish: nothing is stitched or published', async () => {
    const id = 'composed-excerpt-cancel-race';
    primeComposed(id);
    const { jobId, excerptId } = await startExcerptRender(id, { startSec: 1, endSec: 2 });
    await shotsStarted();
    seg.render.resolve(0);
    expect(cancelExcerptRender(jobId)).toBe(true);
    await vi.waitFor(() => expect(terminalFrames(jobId)).toHaveLength(1));
    expect(excerpt(id, excerptId).status).toBe('canceled');
    expect(stitchSegments).not.toHaveBeenCalled();
  });

  it('holds the stepped frames and draws the deferred title card over the window, on song time', async () => {
    const id = 'composed-excerpt-finish';
    primeComposed(id, { productionMedium: 'stepped' });
    seg.plan.deferredTitleCard = { enabled: true, steady: true };
    const { jobId, excerptId } = await startExcerptRender(id, { startSec: 1.25, endSec: 1.75 });
    const output = join('/test/videos', excerpt(id, excerptId).partialFilename);
    await shotsStarted();
    seg.render.resolve(0);
    await vi.waitFor(() => expect(terminalFrames(jobId)).toHaveLength(1));
    expect(terminalFrames(jobId)[0].type).toBe('complete');
    // The hold runs over the window and the frame before it (song frame 29), on
    // the song's clock, so the first frame pairs as in the final; that frame is cut off after.
    const cuts = runFfmpegProcess.mock.calls.map(([{ args }]) => ({ from: args[args.indexOf('-i') + 1], graph: args[args.indexOf('-filter_complex') + 1], to: args.at(-1) }));
    expect(cuts).toEqual([
      { from: `${output}.stitched.mp4`, graph: expect.stringContaining('trim=start_frame=5:end_frame=18'), to: `${output}.lead.mp4` },
      { from: `${output}.lead.mp4`, graph: expect.stringContaining('trim=start_frame=1:end_frame=13'), to: output },
    ]);
    expect(applyFrameHold).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: `${output}.lead.mp4`, sections: seg.plan.sections, leadSec: -29 / 24 }));
    expect(applyTitleCardFinish).toHaveBeenCalledWith(expect.objectContaining({ path: output, songSec: 3, window: { startFrame: 30, endFrame: 42 } }));
    expect(applyFrameHold.mock.invocationCallOrder[0]).toBeLessThan(applyTitleCardFinish.mock.invocationCallOrder[0]);
  });

  it('tracks the shot a stepped hold carries into the first frame as a dependency', async () => {
    const scenes = ['a', 'b', 'c'].map((sceneId, index) => ({ sceneId, order: index, startSec: index, endSec: index + 1, visualLayer: 'card' }));
    const shownScenes = (record) => [...new Set(record.dependencies.references.map((ref) => ref.sceneId).filter(Boolean))].sort();
    for (const [productionMedium, expected] of [['stepped', ['a', 'b']], [undefined, ['b']]]) {
      const id = `composed-excerpt-carried-${productionMedium}`;
      primeComposed(id, { scenes, productionMedium });
      // Song frame 24 opens shot b; held, it may pair with frame 23, shot a's last.
      const { jobId, excerptId } = await startExcerptRender(id, { startSec: 1, endSec: 2 });
      expect(excerpt(id, excerptId).sections.map((section) => section.sceneId)).toEqual(['b']);
      expect(shownScenes(excerpt(id, excerptId))).toEqual(expected);
      await shotsStarted();
      cancelExcerptRender(jobId);
      await vi.waitFor(() => expect(terminalFrames(jobId)).toHaveLength(1));
      seg.render = null;
    }
  });

  it('settles a failed stitch as an error that names it, with the output removed', async () => {
    const id = 'composed-excerpt-fail';
    primeComposed(id);
    stitchSegments.mockRejectedValueOnce(new Error('A shot segment went missing before stitching — render again'));
    const { jobId, excerptId } = await startExcerptRender(id, { startSec: 1, endSec: 2 });
    const partialFilename = excerpt(id, excerptId).partialFilename;
    await shotsStarted();
    seg.render.resolve(0);
    await vi.waitFor(() => expect(terminalFrames(jobId)).toHaveLength(1));
    expect(terminalFrames(jobId)).toEqual([{ type: 'error', error: 'Composed excerpt failed: A shot segment went missing before stitching — render again' }]);
    expect(excerpt(id, excerptId)).toMatchObject({ status: 'error', filename: null, partialFilename: null });
    expect(unlink).toHaveBeenCalledWith(join('/test/videos', partialFilename));
  });

  it('records only the shots whose frames the draft holds', async () => {
    const id = 'composed-excerpt-sections';
    primeComposed(id);
    // 0.99s rounds to song frame 24, shot b's first: shot a has no frame in the draft.
    const { jobId, excerptId } = await startExcerptRender(id, { startSec: 0.99, endSec: 2.5 });
    // The record's bounds are the frames the file holds, so file time 0 is song time 1.
    expect(excerpt(id, excerptId)).toMatchObject({ startSec: 1, endSec: 2.5 });
    expect(excerpt(id, excerptId).sections.map((section) => section.sceneId)).toEqual(['b', 'c']);
    expect(excerpt(id, excerptId).sections[0]).toMatchObject({ startSec: 1, endSec: 2 });
    await shotsStarted();
    expect(renderMissingSegments.mock.calls[0][1].segments.map((s) => s.sceneId)).toEqual(['b', 'c']);
    cancelExcerptRender(jobId);
    await vi.waitFor(() => expect(terminalFrames(jobId)).toHaveLength(1));
  });

  it('refuses a range past the frame-rounded render before any record is made', async () => {
    const id = 'composed-excerpt-range';
    primeComposed(id);
    await expect(startExcerptRender(id, { startSec: 1, endSec: 3.1 })).rejects.toMatchObject({ code: 'INVALID_EXCERPT_RANGE' });
    expect(h.store.get(id).excerpts).toEqual([]);
    expect(renderMissingSegments).not.toHaveBeenCalled();
  });
});

// A deleted project has no record to settle: its excerpt ends as an expected abort (stdout, no
// unsettled maintenance permit, nothing announced), and its partial output goes.
describe('excerpt render of a deleted project', () => {
  const deleteProject = (id) => {
    h.store.delete(id);
    musicVideoEvents.emit('project-deleted', { projectId: id });
  };
  const quietly = () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const events = [];
    const onRender = (event) => events.push(event);
    musicVideoEvents.on('excerpt-render', onRender);
    return { events, stop: () => musicVideoEvents.off('excerpt-render', onRender) };
  };

  it('kills the running encode, removes its output and settles as canceled without an error', async () => {
    const id = 'excerpt-deleted-mid-encode';
    prime(id);
    const watch = quietly();
    const { jobId } = await startExcerptRender(id, { startSec: 0, endSec: 2 });
    const partialFilename = h.store.get(id).excerpts[0].partialFilename;
    const proc = lastProc();
    proc.emit('spawn');
    deleteProject(id);
    expect(killWithEscalation).toHaveBeenCalledOnce();
    proc.emit('close', 255, null);
    await vi.waitFor(() => expect(terminalFrames(jobId)).toHaveLength(1));
    watch.stop();
    expect(terminalFrames(jobId)).toEqual([{ type: 'canceled', error: 'Render cancelled' }]);
    expect(unlink.mock.calls).toEqual([[join('/test/videos', partialFilename)]]);
    expect(console.error).not.toHaveBeenCalled();
    expect(watch.events).toEqual([]);
  });

  it('cancels a composed excerpt mid-shot through its abort signal', async () => {
    const id = 'excerpt-deleted-mid-shot';
    prime(id, { mode: 'composed' });
    seg.render = null;
    seg.plan = {
      ffmpeg: 'ffmpeg', fps: 24, width: 64, height: 64, totalDuration: 3, songSec: 3, outro: null, deferredTitleCard: null,
      segments: [{ index: 0, sceneId: 'a', layer: 'footage', startSec: 0, endSec: 3, frames: 72, path: '/cache/a.mp4' }],
      sections: [{ sceneId: 'a', layer: 'footage', startSec: 0, endSec: 3 }], cues: [],
    };
    const watch = quietly();
    const { jobId } = await startExcerptRender(id, { startSec: 0.5, endSec: 2.5 });
    await vi.waitFor(() => expect(seg.render).not.toBeNull());
    deleteProject(id);
    expect(seg.render.signal.aborted).toBe(true);
    await vi.waitFor(() => expect(terminalFrames(jobId)).toHaveLength(1));
    watch.stop();
    expect(terminalFrames(jobId)).toEqual([{ type: 'canceled', error: 'Render cancelled' }]);
    expect(stitchSegments).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
    expect(watch.events).toEqual([]);
  });

  it('removes a finished encode and its sheet, and settles as canceled, when the project went before the save', async () => {
    const id = 'excerpt-deleted-before-save';
    prime(id);
    const watch = quietly();
    const { jobId } = await startExcerptRender(id, { startSec: 0, endSec: 2 });
    const partialFilename = h.store.get(id).excerpts[0].partialFilename;
    lastProc().emit('spawn');
    // The encode finished cleanly; only the record is gone.
    h.store.delete(id);
    lastProc().emit('close', 0, null);
    await vi.waitFor(() => expect(terminalFrames(jobId)).toHaveLength(1));
    watch.stop();
    expect(terminalFrames(jobId)).toEqual([{ type: 'canceled' }]);
    expect(unlink).toHaveBeenCalledWith(join('/test/videos', partialFilename));
    expect(console.error).not.toHaveBeenCalled();
    expect(watch.events).toEqual([]);
  });
});

describe('footage excerpt frame grid (#24254)', () => {
  it('uses the cumulative frame grid for both the footage excerpt probe and encode', async () => {
    const id = 'excerpt-footage-frame-grid';
    prime(id);
    const { jobId } = await startExcerptRender(id, { startSec: 1, endSec: 3 });
    lastProc().emit('spawn');
    lastProc().emit('close', 0, null);
    await vi.waitFor(() => expect(terminalFrames(jobId)).toHaveLength(1));
    expect(buildMusicVideoFfmpegArgs).toHaveBeenCalledTimes(2);
    expect(buildMusicVideoFfmpegArgs.mock.calls[1][3]).toMatchObject({ excerpt: { startSec: 1, endSec: 3 } });
  });
});

describe('footage excerpt draft problems (#24588)', () => {
  it('stores the held and stand-in shots the draft plan reported, narrowed to the window', async () => {
    const id = 'excerpt-footage-problems';
    prime(id);
    planMusicVideoRender.mockResolvedValueOnce({
      ffmpeg: 'ffmpeg', audioPath: '/test/song.wav', clips: [], composed: false, audioDurationSec: 4, soundBed: null,
      problems: [{ sceneId: 'a', kind: 'held', shortBySec: 1.2 }, { sceneId: 'b', kind: 'still' }, { sceneId: 'far', kind: 'missing' }],
    });
    buildMusicVideoFfmpegArgs.mockReturnValueOnce({ args: [], totalDuration: 4, canonW: 64, canonH: 64, fps: 24,
      sections: [{ sceneId: 'a', startSec: 0, endSec: 2 }, { sceneId: 'b', startSec: 2, endSec: 3 }, { sceneId: 'far', startSec: 3, endSec: 4 }] });
    const { jobId, excerptId } = await startExcerptRender(id, { startSec: 0, endSec: 2.5 });
    expect(excerpt(id, excerptId).problems).toEqual([{ sceneId: 'a', kind: 'held', shortBySec: 1.2 }, { sceneId: 'b', kind: 'still' }]);
    lastProc().emit('close', 1, null);
    await vi.waitFor(() => expect(terminalFrames(jobId)).toHaveLength(1));
  });
});
