import { describe, it, expect, vi, beforeEach } from 'vitest';
import { acquireBackupSnapshotCut, _backupSnapshotWaitersForTests } from '../../lib/backupSnapshotBoundary.js';

// #2386 — exactly-once terminal handling for the timeline renderer that
// distinguishes a pre-spawn failure (finalize immediately) from a post-spawn
// error such as a failed kill (retain process + project-mutex ownership until
// 'close'). Drives a fake ffmpeg child process through error/close sequences
// before AND after 'spawn'.

const h = vi.hoisted(() => {
  const procs = [];
  const makeEmitter = () => {
    const listeners = {};
    return {
      on(ev, fn) { (listeners[ev] ||= []).push(fn); return this; },
      emit(ev, ...args) {
        const fns = listeners[ev] || [];
        for (const fn of fns) fn(...args);
        return fns.length > 0;
      },
    };
  };
  const spawn = vi.fn(() => {
    const p = makeEmitter();
    p.stdout = makeEmitter();
    p.stderr = makeEmitter();
    p.kill = () => {};
    procs.push(p);
    return p;
  });
  return { procs, spawn };
});

vi.mock('../../lib/childProcess.js', () => ({
  spawn: h.spawn,
  execFile: vi.fn((_bin, _args, _options, callback) => callback(null, { stdout: 'ffmpeg version 7.1' })),
}));
// The file mocks below cannot read a real maintenance journal.
vi.mock('../../lib/databaseMaintenanceJournal.js', async importOriginal => ({
  ...await importOriginal(),
  assertDatabaseAdmission: () => {},
}));
vi.mock('node:fs', () => ({ existsSync: vi.fn(() => true) }));
vi.mock('node:fs/promises', () => ({ unlink: vi.fn(async () => {}), writeFile: vi.fn(async () => {}) }));
vi.mock('../../lib/fileUtils.js', () => ({
  ensureDir: vi.fn(async () => {}),
  atomicWrite: vi.fn(async () => {}),
  readJSONFile: vi.fn(async () => []),
  PATHS: { videos: '/data/videos', videoThumbnails: '/data/thumbs', data: '/data' },
}));
vi.mock('../../lib/sseUtils.js', () => ({
  broadcastSse: vi.fn(),
  attachSseClient: vi.fn(),
  closeJobAfterDelay: vi.fn(),
}));
vi.mock('../../lib/ffmpeg.js', () => ({
  findFfmpeg: vi.fn(async () => '/usr/bin/ffmpeg'),
  hasAudioStream: vi.fn(async () => false),
  safeUnder: (root, name) => (name ? `${root}/${name}` : null),
  STRIP_METADATA_ARGS: ['-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1'],
  generateThumbnail: vi.fn(async () => 'thumb.jpg'),
  probeVideoDuration: vi.fn(async () => null), // no bed probing in these render-lifecycle cases
  bt709TagFilter: vi.fn(async () => null), // no setparams on this stub build
  BT709_CONTAINER_ARGS: ['-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709'],
}));
vi.mock('../../lib/processEnv.js', () => ({
  safeChildProcessOptions: (options = {}) => ({ ...options, env: {}, windowsHide: true }),
}));
vi.mock('../../lib/killWithEscalation.js', () => ({ killWithEscalation: vi.fn() }));
vi.mock('../mediaCollectionRules.js', () => ({ fileOwnedMediaBestEffort: vi.fn(async () => {}), videoItem: (id) => ({ kind: 'video', id }) }));
vi.mock('../videoGen/history.js', () => ({
  loadHistory: vi.fn(),
  mutateVideoHistory: vi.fn(async (fn) => fn([])),
}));

import { activeTimelineJob, getProject, renderProject, projectRenderState, getRenderJobStatus, cancelRender } from './local.js';
import { timelineCutHash } from '../../lib/video/timelineRenders.js';
import { unlink, writeFile } from 'node:fs/promises';
import { FILTER_GRAPH_ARG_LIMIT } from '../../lib/ffmpegFilterGraph.js';
import { CANCEL_ALREADY_TERMINAL } from '../../lib/cancelResponse.js';
import { findFfmpeg } from '../../lib/ffmpeg.js';
import { killWithEscalation } from '../../lib/killWithEscalation.js';
import { broadcastSse } from '../../lib/sseUtils.js';
import { readJSONFile } from '../../lib/fileUtils.js';
import { writersRoomEvents } from '../writersRoomEvents.js';
import { loadHistory, mutateVideoHistory } from '../videoGen/history.js';

const tick = () => new Promise((r) => setTimeout(r, 0));
const lastProc = () => h.procs[h.procs.length - 1];

const prime = (projectId) => {
  readJSONFile.mockResolvedValue([
    { id: projectId, name: 'P', clips: [{ clipId: 'c1', inSec: 0, outSec: 2 }] },
  ]);
  loadHistory.mockResolvedValue([
    { id: 'c1', filename: 'a.mp4', numFrames: 48, fps: 24, width: 768, height: 512 },
  ]);
};

beforeEach(() => {
  vi.clearAllMocks();
  h.procs.length = 0;
});

describe('timeline renders with long effect graphs', () => {
  const pid = 'timeline-long-graph';
  beforeEach(() => {
    prime(pid);
    const segments = [0.3, 0.5, 0.7, 1].map(strength => ({
      type: 'clip', clipId: 'c1', inSec: 0, outSec: 2,
      glitches: [{ atSec: 0.25, style: 'vhs-rewind', strength }],
    }));
    readJSONFile.mockResolvedValue([{ id: pid, name: 'P', segments }]);
  });

  it.each(['close', 'spawn failure'])('passes the graph by file and removes it on %s', async (terminal) => {
    const { jobId } = await renderProject(pid);
    expect(writeFile).toHaveBeenCalledOnce();
    const [path, graph] = writeFile.mock.lastCall;
    expect(Buffer.byteLength(graph)).toBeGreaterThan(FILTER_GRAPH_ARG_LIMIT);
    const [, args] = h.spawn.mock.lastCall;
    expect(args[args.indexOf('-/filter_complex') + 1]).toBe(path);
    expect(args).not.toContain(graph);
    expect(unlink).not.toHaveBeenCalled();
    if (terminal === 'close') {
      lastProc().emit('spawn');
      lastProc().emit('close', 0, null);
    } else {
      lastProc().emit('error', new Error('spawn ENOENT'));
    }
    await vi.waitFor(() => expect(getRenderJobStatus(jobId).status).toBe(terminal === 'close' ? 'complete' : 'error'));
    expect(unlink).toHaveBeenCalledExactlyOnceWith(path);
  });

  it('cleans up and skips spawn when canceled while writing the graph', async () => {
    writeFile.mockImplementationOnce(async () => {
      cancelRender((await projectRenderState(pid)).activeRenderJobId);
    });
    await expect(renderProject(pid)).rejects.toMatchObject({ code: 'RENDER_CANCELED' });
    expect(h.spawn).not.toHaveBeenCalled();
    expect(unlink).toHaveBeenCalledExactlyOnceWith(writeFile.mock.lastCall[0]);
  });

  it.each(['write', 'spawn'])('cleans up on %s exceptions before a child is available', async (stage) => {
    const failure = new Error(`${stage} failed`);
    if (stage === 'write') writeFile.mockRejectedValueOnce(failure);
    else h.spawn.mockImplementationOnce(() => { throw failure; });
    await expect(renderProject(pid)).rejects.toBe(failure);
    expect(unlink).toHaveBeenCalledExactlyOnceWith(writeFile.mock.lastCall[0]);
  });
});

describe('what a render does not draw (#28337)', () => {
  const cutEffect = { style: 'beat-toggle', enabled: true, overlapSec: 1, rate: 'beat' };
  const clip = { type: 'clip', clipId: 'c1', inSec: 0, outSec: 2 };
  // `lenghtSec` stands for a key saved before unknown keys were refused: the effect still renders.
  const glitches = [{ atSec: 0.25, style: 'color-split', lenghtSec: 1 }, { atSec: 500, style: 'vhs-rewind' }];

  const render = async (project) => {
    prime(project.id);
    readJSONFile.mockResolvedValue([project]);
    const { jobId } = await renderProject(project.id);
    lastProc().emit('close', 0, null);
    await vi.waitFor(() => expect(getRenderJobStatus(jobId).status).toBe('complete'));
    const [entry] = await mutateVideoHistory.mock.lastCall[0]([]);
    loadHistory.mockResolvedValue([entry]);
    return entry;
  };

  it('keeps the notes on the history entry and in lastRender, naming Film shots by id', async () => {
    const entry = await render({
      id: 'timeline-film-notes', name: 'P', source: { kind: 'film', workId: 'w1' },
      segments: [{ ...clip, placementId: 'shot-s1', cutEffect }, { ...clip, placementId: 'shot-s2', glitches, textEffect: { text: 'Harbor', startSec: 7 } }],
    });
    expect(entry.notes).toEqual([
      'Shot s1: the beat toggle into shot s2 is preview-only, so it plays as a cut.',
      'Shot s2: the vhs-rewind effect at 500 s starts after the shot ends (2 s), so it is not drawn.',
      'Shot s2: the text at 7 s starts after the shot ends (2 s), so it is not drawn.',
    ]);
    const [, args] = h.spawn.mock.lastCall;
    expect(args[args.indexOf('-filter_complex') + 1]).toContain("enable='between(n,54,54)'");
    expect((await projectRenderState('timeline-film-notes')).lastRender.notes).toEqual(entry.notes);
  });

  it('numbers the clips of a cut that Film did not make, and adds no notes when all is drawn', async () => {
    const numbered = await render({ id: 'timeline-own-notes', name: 'P', segments: [{ ...clip, glitches: [glitches[1]] }] });
    expect(numbered.notes).toEqual(['Clip 1: the vhs-rewind effect at 500 s starts after the clip ends (2 s), so it is not drawn.']);
    const clean = await render({ id: 'timeline-no-notes', name: 'P', segments: [clip] });
    expect(clean).not.toHaveProperty('notes');
  });
});

describe('renderProject admission and cancellation', () => {
  it('names the running job from the first moment, and cancels it while it is still being set up', async () => {
    const pid = 'timeline-concurrent';
    prime(pid);
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    findFfmpeg.mockImplementationOnce(() => {
      entered.resolve();
      return resume.promise;
    });

    const firstRender = renderProject(pid);
    await entered.promise;
    const { activeRenderJobId } = await projectRenderState(pid);
    expect(activeRenderJobId).toEqual(expect.any(String));
    await expect(renderProject(pid)).rejects.toMatchObject({ status: 409, code: 'RENDER_IN_PROGRESS', context: { jobId: activeRenderJobId } });
    expect(cancelRender(activeRenderJobId)).toBe(true);
    resume.resolve('/usr/bin/ffmpeg');
    await expect(firstRender).rejects.toMatchObject({ code: 'RENDER_CANCELED' });
    expect(h.procs).toHaveLength(0);
    expect(broadcastSse).toHaveBeenCalledWith(expect.objectContaining({ id: activeRenderJobId }), { type: 'canceled', error: 'Render cancelled' });
    expect(await projectRenderState(pid)).toEqual({});
  });

  it('refuses a second render of an unchanged cut unless it is asked for again', async () => {
    const pid = 'timeline-unchanged';
    prime(pid);
    const { jobId } = await renderProject(pid, { refuseUnchanged: true });
    lastProc().emit('close', 0, null);
    await vi.waitFor(() => expect(getRenderJobStatus(jobId).status).toBe('complete'));
    const [entry] = await mutateVideoHistory.mock.lastCall[0]([]);
    const [clip] = await loadHistory();
    const older = { id: 'older', timelineProjectId: pid, createdAt: '2026-01-01T00:00:00.000Z' };
    loadHistory.mockResolvedValue([older, entry, clip]);
    const lastRender = { historyId: jobId, at: entry.createdAt, filename: entry.filename, canvas: { width: 768, height: 512 } };
    expect(await projectRenderState(pid)).toEqual({ lastRender });
    expect(entry.filename).toMatch(/^timeline-.*\.mp4$/);
    expect(await projectRenderState(pid, { segments: [], overlays: [], audio: { tracks: [], clipVolume: 1 } }))
      .toEqual({ lastRender: { ...lastRender, olderCut: true } });

    // The name is not part of the picture.
    const [stored] = await readJSONFile();
    readJSONFile.mockResolvedValue([{ ...stored, name: 'Renamed', updatedAt: 'later' }]);
    await expect(renderProject(pid, { refuseUnchanged: true })).rejects.toMatchObject({ status: 409, code: 'RENDER_UNCHANGED', context: { lastRender } });
    expect(h.procs).toHaveLength(1);

    const finish = async (render) => {
      const { jobId: id } = await render;
      lastProc().emit('close', 0, null);
      await vi.waitFor(() => expect(getRenderJobStatus(id).status).toBe('complete'));
    };
    await finish(renderProject(pid));
    readJSONFile.mockResolvedValue([{ ...stored, clips: [{ clipId: 'c1', inSec: 0, outSec: 1.5 }] }]);
    await finish(renderProject(pid, { refuseUnchanged: true }));
    expect(h.procs).toHaveLength(3);
  });

  it('allows a fresh render when the saved MP4 size differs even with a matching cut hash', async () => {
    const pid = 'timeline-frame';
    prime(pid);
    const [stored] = await readJSONFile();
    const project = { ...stored, canvas: { width: 1440, height: 1080 } };
    readJSONFile.mockResolvedValue([project]);
    const render = async () => {
      const { jobId } = await renderProject(pid, { refuseUnchanged: true });
      lastProc().emit('close', 0, null);
      await vi.waitFor(() => expect(getRenderJobStatus(jobId).status).toBe('complete'));
    };
    await render();
    const [entry] = await mutateVideoHistory.mock.lastCall[0]([]);
    expect(entry).toMatchObject(project.canvas);
    const [clip] = await loadHistory();
    loadHistory.mockResolvedValue([{ ...entry, width: 1920 }, clip]);
    await render();
    expect(h.procs).toHaveLength(2);
  });

  it('renders an unchanged film again at 24 fps when its current MP4 has the rate of its first take (#28368)', async () => {
    const pid = 'timeline-film-rate';
    const source = { kind: 'film', workId: 'work-1', draftId: 'wr-draft-1', contentHash: 'a'.repeat(64), chapterId: null, independent: true };
    prime(pid);
    const [stored] = await readJSONFile();
    readJSONFile.mockResolvedValue([{ ...stored, source }]);
    const [clip] = await loadHistory();
    const project = await getProject(pid);
    expect(project.fps).toBe(24);
    const older = { id: 'older', timelineProjectId: pid, createdAt: '2026-01-01T00:00:00.000Z', filename: 'older.mp4', width: 768, height: 512, fps: 30,
      timelineCutHash: timelineCutHash({ ...project, fps: undefined }) };
    loadHistory.mockResolvedValue([older, clip]);
    expect((await projectRenderState(pid, project)).lastRender).toEqual({ historyId: 'older', at: older.createdAt, filename: 'older.mp4', canvas: { width: 768, height: 512 } });

    const { jobId } = await renderProject(pid, { refuseUnchanged: true });
    lastProc().emit('close', 0, null);
    await vi.waitFor(() => expect(getRenderJobStatus(jobId).status).toBe('complete'));
    const [entry] = await mutateVideoHistory.mock.lastCall[0]([]);
    expect(entry.fps).toBe(24);
    loadHistory.mockResolvedValue([older, entry, clip]);
    const { lastRender } = await projectRenderState(pid, project);
    expect(lastRender).toMatchObject({ historyId: jobId });
    expect(lastRender).not.toHaveProperty('olderCut');
    await expect(renderProject(pid, { refuseUnchanged: true })).rejects.toMatchObject({ code: 'RENDER_UNCHANGED' });
  });

  it('releases the reservation when setup fails before spawn', async () => {
    const pid = 'timeline-setup-error';
    prime(pid);
    findFfmpeg.mockResolvedValueOnce(null);
    await expect(renderProject(pid)).rejects.toMatchObject({ code: 'FFMPEG_MISSING' });

    const { jobId } = await renderProject(pid);
    expect(h.procs).toHaveLength(1);
    lastProc().emit('close', 0, null);
    await vi.waitFor(() => expect(getRenderJobStatus(jobId).status).toBe('complete'));
  });

  it('holds the project until ffmpeg exits and discards the canceled encode', async () => {
    const pid = 'timeline-cancel';
    prime(pid);
    const { jobId } = await renderProject(pid);
    const proc = lastProc();
    proc.emit('spawn');

    expect(cancelRender(jobId)).toBe(true);
    expect(killWithEscalation).toHaveBeenCalledWith(proc, expect.objectContaining({ stillRunning: expect.any(Function) }));
    await expect(renderProject(pid)).rejects.toMatchObject({ code: 'RENDER_IN_PROGRESS', context: { jobId } });
    proc.emit('close', 255, null); // ffmpeg handled SIGTERM and chose an exit code
    await vi.waitFor(() => expect(broadcastSse).toHaveBeenCalledWith(expect.objectContaining({ id: jobId }), { type: 'canceled', error: 'Render cancelled' }));
    expect(unlink).toHaveBeenCalledOnce();
    expect(mutateVideoHistory).not.toHaveBeenCalled();
    expect(cancelRender(jobId)).toBe(CANCEL_ALREADY_TERMINAL);
    expect(cancelRender('missing-job')).toBe(false);
  });
});

describe('renderProject terminal handling (#2386)', () => {
  it('notifies Film when a render becomes active and when the finished MP4 is available', async () => {
    const pid = 'timeline-film';
    const source = { kind: 'film', workId: 'work-1', draftId: 'wr-draft-1', contentHash: 'a'.repeat(64), chapterId: null };
    readJSONFile.mockResolvedValue([{ id: pid, name: 'P', clips: [{ clipId: 'c1', inSec: 0, outSec: 2 }], source }]);
    loadHistory.mockResolvedValue([{ id: 'c1', filename: 'a.mp4', numFrames: 48, fps: 24, width: 768, height: 512 }]);
    const seen = [];
    const listener = (event) => seen.push({ ...event, active: activeTimelineJob(pid) });
    writersRoomEvents.on('film-cuts', listener);
    try {
      const { jobId } = await renderProject(pid);
      const proc = lastProc();
      proc.emit('spawn');
      proc.emit('close', 0, null);
      await vi.waitFor(() => expect(getRenderJobStatus(jobId).status).toBe('complete'));
      expect(seen).toEqual([
        { workId: 'work-1', active: jobId },
        { workId: 'work-1', active: undefined },
      ]);
    } finally {
      writersRoomEvents.off('film-cuts', listener);
    }
  });
  it('keeps a finished encode pending through a long cut and records it after release', async () => {
    const pid = 'timeline-backup';
    prime(pid);
    const { jobId } = await renderProject(pid);
    const proc = lastProc();
    proc.emit('spawn');
    const release = await acquireBackupSnapshotCut();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      proc.emit('close', 0, null);
      await vi.waitFor(() => expect(_backupSnapshotWaitersForTests().publications).toBe(1));
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(mutateVideoHistory).not.toHaveBeenCalled();
      expect(getRenderJobStatus(jobId).status).toBe('running');
      expect(cancelRender(jobId)).toBe(CANCEL_ALREADY_TERMINAL);
    } finally {
      release();
      vi.useRealTimers();
    }
    await vi.waitFor(() => expect(getRenderJobStatus(jobId).status).toBe('complete'));
    expect(mutateVideoHistory).toHaveBeenCalledOnce();
  });
  it('finalizes immediately on a PRE-spawn error and releases the project slot', async () => {
    const pid = 'tpre-1';
    prime(pid);
    const { jobId } = await renderProject(pid);
    const proc = lastProc();

    proc.emit('error', new Error('spawn ENOENT')); // no 'spawn' first
    await tick();

    expect(getRenderJobStatus(jobId).status).toBe('error');
    expect(getRenderJobStatus(jobId).error).toMatch(/Failed to spawn ffmpeg/);

    // Slot released — a re-render reaches spawn again instead of 409ing.
    const again = await renderProject(pid);
    expect(again.jobId).toBeTruthy();
    expect(again.jobId).not.toBe(jobId);
  });

  it('retains the slot on a POST-spawn error until close (no overlapping render)', async () => {
    const pid = 'tpost-1';
    prime(pid);
    const { jobId } = await renderProject(pid);
    const proc = lastProc();

    proc.emit('spawn');
    proc.emit('error', new Error('kill EPERM')); // failed kill, process still running
    await tick();

    expect(getRenderJobStatus(jobId).status).toBe('running');
    await expect(renderProject(pid)).rejects.toMatchObject({
      status: 409, code: 'RENDER_IN_PROGRESS', context: { jobId },
    });

    proc.emit('close', 1, null); // sole terminal handler for the post-spawn error
    await tick();
    expect(getRenderJobStatus(jobId).status).toBe('error');

    const again = await renderProject(pid);
    expect(again.jobId).not.toBe(jobId);
  });

  it('handles terminal state exactly once (a stray close after a pre-spawn error is a no-op)', async () => {
    const pid = 'tonce-1';
    prime(pid);
    const { jobId } = await renderProject(pid);
    const proc = lastProc();

    proc.emit('error', new Error('spawn ENOENT'));
    await tick();
    const afterError = getRenderJobStatus(jobId);
    proc.emit('close', 1, null); // must not re-finalize
    await tick();

    // Status unchanged by the stray close; still the pre-spawn error outcome.
    expect(afterError.status).toBe('error');
    expect(getRenderJobStatus(jobId).status).toBe('error');
    expect(getRenderJobStatus(jobId).error).toMatch(/Failed to spawn ffmpeg/);
  });

  it('a late stray error after a successful close does not clobber the completed job', async () => {
    const pid = 'tlate-1';
    prime(pid);
    const { jobId } = await renderProject(pid);
    const proc = lastProc();

    proc.emit('spawn');
    proc.emit('close', 0, null); // clean success
    await expect.poll(() => getRenderJobStatus(jobId).status).toBe('complete');

    // A stray post-close 'error' (e.g. ESRCH from a kill on the dead pid) must
    // be a no-op — not overwrite lastError on the completed job.
    proc.emit('error', new Error('kill ESRCH'));
    await tick();
    expect(getRenderJobStatus(jobId).status).toBe('complete');
    expect(getRenderJobStatus(jobId).error).toBeUndefined();
  });
});
