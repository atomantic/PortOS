import { describe, it, expect, vi, beforeEach } from 'vitest';

// A Film cut's finishing on a Video Timeline render (#24565): after a clean
// ffmpeg exit the footage film-look pass (stubbed here; the browser suite
// renders it for real) grades the output before the thumbnail and history
// write, and a failed or cancelled pass leaves no output and no history entry.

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
  const spawn = () => {
    const p = makeEmitter();
    p.stdout = makeEmitter();
    p.stderr = makeEmitter();
    p.kill = () => {};
    procs.push(p);
    return p;
  };
  return { procs, spawn };
});

vi.mock('../../lib/childProcess.js', () => ({ spawn: h.spawn, execFile: vi.fn() }));
// The file mocks below cannot read a real maintenance journal.
vi.mock('../../lib/databaseMaintenanceJournal.js', async importOriginal => ({
  ...await importOriginal(),
  assertDatabaseAdmission: () => {},
}));
vi.mock('node:fs', () => ({ existsSync: vi.fn(() => true) }));
vi.mock('node:fs/promises', () => ({ unlink: vi.fn(async () => {}) }));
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
vi.mock('../videoGen/history.js', () => ({
  loadHistory: vi.fn(),
  mutateVideoHistory: vi.fn(async (fn) => fn([])),
}));

vi.mock('../musicVideo/filmLookFinish.js', async (importOriginal) => ({
  ...await importOriginal(),
  applyFilmLookFinish: vi.fn(async () => true),
}));

import { renderProject, getRenderJobStatus, cancelRender } from './local.js';
import { unlink } from 'node:fs/promises';
import { generateThumbnail } from '../../lib/ffmpeg.js';
import { readJSONFile } from '../../lib/fileUtils.js';
import { loadHistory, mutateVideoHistory } from '../videoGen/history.js';
import { applyFilmLookFinish } from '../musicVideo/filmLookFinish.js';
import { filmLookPreset } from '../../lib/film/filmLook.js';

const lastProc = () => h.procs[h.procs.length - 1];
const LOOK = filmLookPreset('kodak-double-x');

const prime = (projectId, finishing) => {
  readJSONFile.mockResolvedValue([
    { id: projectId, name: 'P', clips: [{ clipId: 'c1', inSec: 0, outSec: 2 }], ...(finishing ? { finishing } : {}) },
  ]);
  loadHistory.mockResolvedValue([
    { id: 'c1', filename: 'a.mp4', numFrames: 48, fps: 24, width: 768, height: 512 },
  ]);
};

// Start a render and let ffmpeg exit cleanly.
const encode = async (projectId) => {
  const { jobId } = await renderProject(projectId);
  const proc = lastProc();
  proc.emit('spawn');
  proc.emit('close', 0, null);
  return jobId;
};

beforeEach(() => {
  vi.clearAllMocks();
  h.procs.length = 0;
});

describe('Video Timeline render with a Film cut look', () => {
  it('grades the finished encode before its thumbnail and history entry', async () => {
    const finishing = { filmLook: LOOK, scenes: [{ startSec: 1, endSec: 2, filmLook: filmLookPreset('polaroid') }] };
    prime('graded', finishing);
    const jobId = await encode('graded');
    await vi.waitFor(() => expect(getRenderJobStatus(jobId).status).toBe('complete'));
    expect(applyFilmLookFinish).toHaveBeenCalledOnce();
    const [options] = applyFilmLookFinish.mock.calls[0];
    expect(options).toMatchObject({ project: finishing, shotLooks: true, jobId, path: expect.stringMatching(/^\/data\/videos\/timeline-.*\.mp4$/) });
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(applyFilmLookFinish.mock.invocationCallOrder[0]).toBeLessThan(generateThumbnail.mock.invocationCallOrder[0]);
    expect(mutateVideoHistory).toHaveBeenCalledOnce();
  });

  it('skips the pass for a neutral look and for a timeline whose look was removed', async () => {
    prime('neutral', { filmLook: null, scenes: [{ startSec: 0, endSec: 2, filmLook: filmLookPreset('none') }] });
    const neutral = await encode('neutral');
    await vi.waitFor(() => expect(getRenderJobStatus(neutral).status).toBe('complete'));
    prime('removed');
    const removed = await encode('removed');
    await vi.waitFor(() => expect(getRenderJobStatus(removed).status).toBe('complete'));
    expect(applyFilmLookFinish).not.toHaveBeenCalled();
    expect(mutateVideoHistory).toHaveBeenCalledTimes(2);
  });

  it('a render cancelled during the pass leaves no output and no history entry', async () => {
    prime('cancel-look', { filmLook: LOOK, scenes: [] });
    const started = Promise.withResolvers();
    applyFilmLookFinish.mockImplementationOnce(({ signal }) => new Promise((_resolve, reject) => {
      started.resolve();
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
    const jobId = await encode('cancel-look');
    await started.promise;
    expect(cancelRender(jobId)).toBe(true);
    await vi.waitFor(() => expect(getRenderJobStatus(jobId).status).toBe('canceled'));
    expect(unlink).toHaveBeenCalledWith(applyFilmLookFinish.mock.calls[0][0].path);
    expect(generateThumbnail).not.toHaveBeenCalled();
    expect(mutateVideoHistory).not.toHaveBeenCalled();
    // The slot is free again once the cancelled pass settles.
    prime('cancel-look');
    const again = await encode('cancel-look');
    await vi.waitFor(() => expect(getRenderJobStatus(again).status).toBe('complete'));
  });

  it('a failed pass fails the render with no output or history entry', async () => {
    prime('failed-look', { filmLook: LOOK, scenes: [] });
    applyFilmLookFinish.mockRejectedValueOnce(new Error('browser crashed'));
    const jobId = await encode('failed-look');
    await vi.waitFor(() => expect(getRenderJobStatus(jobId)).toEqual({ status: 'error', error: 'Film look failed: browser crashed' }));
    expect(unlink).toHaveBeenCalledOnce();
    expect(mutateVideoHistory).not.toHaveBeenCalled();
  });
});
