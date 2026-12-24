import { afterAll, describe, it, expect, vi, beforeEach } from 'vitest';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { acquireBackupSnapshotCut, _backupSnapshotWaitersForTests } from '../lib/backupSnapshotBoundary.js';

// Mock the history store so listDownloads/deleteDownload can be exercised
// without touching disk, and mock the owner-aware delete so deleteDownload's
// delegation is observable.
const { historyStore, deleteMediaAnywhere, inspectDownloadedVideo } = vi.hoisted(() => ({
  historyStore: { items: [] },
  deleteMediaAnywhere: vi.fn(async () => ({ ok: true, status: 'deleted' })),
  inspectDownloadedVideo: vi.fn(async () => ({
    media: { width: 1280, height: 720, frameRate: 24, durationSec: 12 },
    contactSheet: { url: '/data/video-thumbnails/download-analysis-abc-sheet.png', contentType: 'image/png', columns: 6, rows: 4, intervalSec: 0.5, timestampsSec: [0, 0.5] },
    stills: [{ kind: 'contact-sheet', url: '/data/video-thumbnails/download-analysis-abc-sheet.png', contentType: 'image/png', timestampsSec: [0, 0.5] }],
    cuts: { status: 'none', threshold: 0.3, count: 0, timestampsSec: [] },
    audio: { status: 'silent', hasAudioStream: false, durationSec: null, bpm: null, tempoSource: null, tempoConfidence: null, gridDecision: null, gridReason: null, beats: [], downbeats: [], sections: [], energy: null },
  })),
}));
const { assertMediaDeletable } = vi.hoisted(() => ({ assertMediaDeletable: vi.fn(async () => {}) }));
vi.mock('./mediaUsage.js', () => ({ assertMediaDeletable }));
vi.mock('node:fs/promises', async (importOriginal) => ({ ...await importOriginal(), access: vi.fn(async () => {}) }));
vi.mock('./videoGen/history.js', () => ({
  loadHistory: vi.fn(async () => historyStore.items),
  saveHistory: vi.fn(async (h) => { historyStore.items = h; }),
  mutateVideoHistory: vi.fn(async (mutate) => { historyStore.items = mutate(historyStore.items); }),
}));
vi.mock('../lib/fileUtils.js', async importOriginal => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('portos-video-download-backup-'),
}));
vi.mock('../lib/ytdlp.js', () => ({ findYtDlp: vi.fn(async () => 'yt-dlp') }));
vi.mock('../lib/ffmpeg.js', async importOriginal => ({
  ...await importOriginal(),
  findFfmpeg: vi.fn(async () => 'ffmpeg'),
  generateThumbnail: vi.fn(async () => 'download-test.jpg'),
  probeVideoDuration: vi.fn(async () => 42),
}));
vi.mock('./ytdlpVideoImport.js', async importOriginal => ({
  ...await importOriginal(),
  downloadVideoToDir: vi.fn(),
}));
vi.mock('./externalMediaCollection.js', () => ({ fileExternalMedia: vi.fn(async () => {}) }));
vi.mock('./mediaRemoteDelete.js', () => ({ deleteMediaAnywhere }));
vi.mock('./videoInspection.js', () => ({ inspectDownloadedVideo }));
vi.mock('./videoGen/events.js', () => ({ videoGenEvents: { emit: vi.fn() } }));

import { access, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { PATHS } from '../lib/fileUtils.js';
import { join } from 'node:path';

import {
  SUPPORTED_VIDEO_URL_RE,
  assertSupportedVideoUrl,
  listDownloads,
  deleteDownload,
  analyzeDownload,
  buildDownloadHistoryEntry,
  cancelVideoDownload,
  downloadVideoIntoLibrary,
  listActiveVideoDownloads,
  getVideoDownloadOutcome,
  startVideoDownload,
  __testing,
} from './videoDownload.js';
import { downloadVideoToDir } from './ytdlpVideoImport.js';
import { videoGenEvents } from './videoGen/events.js';
import { listActiveRenders } from './renderActivity.js';

afterAll(() => cleanupTempDataRoots());

it('keeps downloaded bytes through a long backup and then records exactly one history entry', async () => {
  vi.clearAllMocks();
  historyStore.items = [];
  const id = 'download-test';
  const filename = `downloaded-${id}.mp4`;
  const path = join(PATHS.videos, filename);
  downloadVideoToDir.mockImplementationOnce(async () => {
    await mkdir(PATHS.videos, { recursive: true });
    await writeFile(path, 'downloaded output');
    return { outcome: 'complete', filename, title: 'Example clip' };
  });
  const release = await acquireBackupSnapshotCut();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const settled = vi.fn();
  const publishing = downloadVideoIntoLibrary({
    id, url: 'https://youtu.be/example0001', ytDlp: 'yt-dlp', ffmpeg: 'ffmpeg',
  });
  void publishing.then(settled, settled);
  try {
    await vi.waitFor(() => expect(_backupSnapshotWaitersForTests().publications).toBe(1));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(settled).not.toHaveBeenCalled();
    expect(historyStore.items).toEqual([]);
    expect(await readFile(path, 'utf8')).toBe('downloaded output');
  } finally {
    vi.useRealTimers();
    release();
  }
  const result = await publishing;
  expect(result).toMatchObject({ outcome: 'complete', entry: { id, filename, source: 'download' } });
  expect(historyStore.items).toEqual([result.entry]);
  expect(videoGenEvents.emit).toHaveBeenCalledWith('completed', expect.objectContaining({ generationId: id, filename }));
  expect(await readdir(PATHS.videos)).toEqual([filename]);
  expect(await readFile(path, 'utf8')).toBe('downloaded output');
});

describe('videoDownload URL allowlist', () => {
  it('accepts YouTube watch, shorts, and youtu.be', () => {
    for (const url of [
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://m.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://youtube.com/shorts/abc123XYZ',
      'https://youtu.be/dQw4w9WgXcQ',
    ]) {
      expect(SUPPORTED_VIDEO_URL_RE.test(url)).toBe(true);
      expect(() => assertSupportedVideoUrl(url)).not.toThrow();
    }
  });

  it('accepts x.com and twitter.com status URLs', () => {
    expect(() => assertSupportedVideoUrl('https://x.com/someone/status/1234567890')).not.toThrow();
    expect(() => assertSupportedVideoUrl('https://twitter.com/someone/status/1234567890')).not.toThrow();
  });

  it('rejects other hosts and malformed URLs with a 400', () => {
    for (const url of ['https://vimeo.com/12345', 'https://example.com/x', 'not-a-url', '', null]) {
      expect(() => assertSupportedVideoUrl(url)).toThrow(/Unsupported video URL/);
    }
    // The thrown error carries the 400 status/code contract.
    expect(() => assertSupportedVideoUrl('https://vimeo.com/12345')).toThrow(expect.objectContaining({ status: 400, code: 'VIDEO_URL_INVALID' }));
  });
});

describe('listDownloads / deleteDownload', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    historyStore.items = [
      { id: 'gen-1', filename: 'abc.mp4' }, // a real generation — must be excluded
      { id: 'dl-1', filename: 'downloaded-dl-1.mp4', source: 'download', title: 'Clip' },
    ];
  });

  it('lists only the source:download slice of history', async () => {
    const list = await listDownloads();
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe('dl-1');
    expect(list[0].filePath).toBe(join(PATHS.videos, 'downloaded-dl-1.mp4'));
    expect(historyStore.items[1].filePath).toBeUndefined();
  });

  it('omits paths for missing or invalid local files', async () => {
    access.mockRejectedValueOnce(new Error('missing'));
    historyStore.items.push({ id: 'bad', source: 'download', filename: '../outside.mp4' });
    const list = await listDownloads();
    expect(list.every((item) => !item.filePath)).toBe(true);
    expect(access).toHaveBeenCalledTimes(1);
  });

  // Uniquely catches a download delete that tombstones a peer's row here
  // instead of asking its owner (the owner-aware path decides where it goes).
  it('deletes a download through the owner-aware media delete', async () => {
    const res = await deleteDownload('dl-1');
    expect(res).toEqual({ ok: true, status: 'deleted' });
    expect(deleteMediaAnywhere).toHaveBeenCalledWith('video', 'dl-1');
  });

  // Uniquely catches a download delete that removes a video a Video Timeline still cuts, leaving a broken clip there.
  it('refuses a download another record uses unless forced', async () => {
    assertMediaDeletable.mockRejectedValueOnce(Object.assign(new Error('In use by Video timeline "Cut A"'), { status: 409, code: 'MEDIA_IN_USE' }));
    await expect(deleteDownload('dl-1')).rejects.toMatchObject({ status: 409, code: 'MEDIA_IN_USE' });
    expect(assertMediaDeletable).toHaveBeenCalledWith('video:dl-1', { force: false });
    expect(deleteMediaAnywhere).not.toHaveBeenCalled();
    await deleteDownload('dl-1', { force: true });
    expect(assertMediaDeletable).toHaveBeenLastCalledWith('video:dl-1', { force: true });
    expect(deleteMediaAnywhere).toHaveBeenCalledWith('video', 'dl-1');
  });

  it('refuses to delete a non-download history id (404)', async () => {
    await expect(deleteDownload('gen-1')).rejects.toMatchObject({ status: 404 });
    expect(deleteMediaAnywhere).not.toHaveBeenCalled();
  });

  it('404s for an unknown id', async () => {
    await expect(deleteDownload('nope')).rejects.toMatchObject({ status: 404 });
  });
});

describe('analyzeDownload', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    historyStore.items = [
      { id: 'gen-1', filename: 'abc.mp4' },
      { id: 'dl-1', filename: 'downloaded-dl-1.mp4', source: 'download', title: 'Clip', sourceUrl: 'https://x.com/u/status/1' },
      { id: 'dl-bad', filename: '../outside.mp4', source: 'download', title: 'Traversal' },
    ];
  });

  it('resolves a download ID from history and returns inspection evidence without absolute paths', async () => {
    const res = await analyzeDownload('dl-1');
    expect(inspectDownloadedVideo).toHaveBeenCalledWith(join(PATHS.videos, 'downloaded-dl-1.mp4'));
    expect(res.downloadId).toBe('dl-1');
    expect(res.title).toBe('Clip');
    expect(res.sourceUrl).toBe('https://x.com/u/status/1');
    expect(res).not.toHaveProperty('filePath');
    expect(JSON.stringify(res)).not.toContain(PATHS.videos);
  });

  it('404s for missing or non-download IDs', async () => {
    await expect(analyzeDownload('missing')).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    await expect(analyzeDownload('gen-1')).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    expect(inspectDownloadedVideo).not.toHaveBeenCalled();
  });

  it('404s with VIDEO_FILE_MISSING for unsafe filenames or missing files on disk', async () => {
    await expect(analyzeDownload('dl-bad')).rejects.toMatchObject({ status: 404, code: 'VIDEO_FILE_MISSING' });
    access.mockRejectedValueOnce(new Error('ENOENT'));
    await expect(analyzeDownload('dl-1')).rejects.toMatchObject({ status: 404, code: 'VIDEO_FILE_MISSING' });
    expect(inspectDownloadedVideo).not.toHaveBeenCalled();
  });
});

describe('buildDownloadHistoryEntry (contract shape)', () => {
  it('pins the fields normalizeVideo / videoToRow / deleteHistoryItem depend on', () => {
    const entry = buildDownloadHistoryEntry({
      jobId: 'job-1',
      filename: 'downloaded-job-1.mp4',
      thumbnail: 'job-1.jpg',
      durationSec: 42,
      title: 'A Clip',
      sourceUrl: 'https://youtu.be/abc123XYZ',
    });
    // id === jobId so the media-index completed hook + deleteHistoryItem resolve;
    // thumbnail/filename are what deleteHistoryItem unlinks.
    expect(entry.id).toBe('job-1');
    expect(entry.filename).toBe('downloaded-job-1.mp4');
    expect(entry.thumbnail).toBe('job-1.jpg');
    expect(entry.source).toBe('download');
    expect(entry.sourceUrl).toBe('https://youtu.be/abc123XYZ');
    expect(entry.title).toBe('A Clip');
    expect(entry.durationSec).toBe(42);
    expect(typeof entry.createdAt).toBe('string');
    // No `mode` field — `source` is the marker; a bogus mode would confuse the
    // gallery Remix path.
    expect(entry).not.toHaveProperty('mode');
  });

  it('defaults a missing title and omits durationSec when unknown', () => {
    const entry = buildDownloadHistoryEntry({
      jobId: 'j', filename: 'downloaded-j.mp4', thumbnail: null, durationSec: null, title: '', sourceUrl: 'u',
    });
    expect(entry.title).toBe('Downloaded video');
    expect(entry).not.toHaveProperty('durationSec');
  });
});

describe('a running download', () => {
  it('is listed for a reloaded page and counts as live work until it ends', () => {
    const job = { id: 'live', url: 'https://youtu.be/example0001', status: 'running', clients: [], process: null };
    __testing.downloadJobs.set('live', job);
    expect(listActiveVideoDownloads()).toEqual([{ jobId: 'live', url: job.url }]);
    expect(listActiveRenders()).toContainEqual(expect.objectContaining({ kind: 'video-download', to: '/devtools/video-download' }));
    job.status = 'done';
    expect(listActiveVideoDownloads()).toEqual([]);
    __testing.downloadJobs.delete('live');
    expect(listActiveRenders()).toEqual([]);
  });
});

describe('cancelVideoDownload', () => {
  beforeEach(() => __testing.downloadJobs.clear());

  it('distinguishes an unknown job from an already-finished job', () => {
    expect(cancelVideoDownload('nope')).toBe(false);
    // A job past its download has no process to signal.
    __testing.downloadJobs.set('done', { id: 'done', status: 'done', clients: [], process: null });
    expect(cancelVideoDownload('done')).toEqual({ ok: false, code: 'ALREADY_TERMINAL' });
  });

  // Actually RUNS the cancel body. Without this the path had no coverage at all,
  // which is how a refactor shipped it calling an unimported killWithEscalation
  // — a ReferenceError on every cancel, with the whole suite green.
  it('signals the running child and escalates to SIGKILL if it survives the grace window', () => {
    vi.useFakeTimers();
    const proc = { exitCode: null, signalCode: null, kill: vi.fn() };
    const job = { id: 'live', status: 'running', clients: [], process: proc };
    __testing.downloadJobs.set('live', job);

    expect(cancelVideoDownload('live')).toBe(true);
    expect(proc.kill).toHaveBeenCalledWith('SIGTERM');

    vi.advanceTimersByTime(8000);
    expect(proc.kill).toHaveBeenCalledWith('SIGKILL');
    vi.useRealTimers();
  });

  it('does not escalate when the child already exited', () => {
    vi.useFakeTimers();
    const proc = { exitCode: null, signalCode: null, kill: vi.fn() };
    __testing.downloadJobs.set('live', { id: 'live', status: 'running', clients: [], process: proc });

    cancelVideoDownload('live');
    proc.exitCode = 0; // the child honored SIGTERM
    vi.advanceTimersByTime(8000);
    expect(proc.kill).toHaveBeenCalledTimes(1);
    expect(proc.kill).not.toHaveBeenCalledWith('SIGKILL');
    vi.useRealTimers();
  });
});

describe('a download caller following the job to its outcome', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    historyStore.items = [];
    __testing.downloadJobs.clear();
  });

  it('settles complete only after the library entry exists, and reports the same outcome afterwards', async () => {
    let finish;
    downloadVideoToDir.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    // Whether the library held the video at the moment the caller was told.
    const publishedWhenSettled = [];
    const onSettled = vi.fn((outcome, id) => { publishedWhenSettled.push(historyStore.items.some((entry) => entry.id === id)); });
    const { jobId } = await startVideoDownload('https://youtu.be/example0001', { onSettled });
    expect(await getVideoDownloadOutcome(jobId)).toEqual({ outcome: 'running' });
    finish({ outcome: 'complete', filename: `downloaded-${jobId}.mp4`, title: 'Example clip' });
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalledWith({ outcome: 'complete' }, jobId));
    expect(publishedWhenSettled).toEqual([true]);
    expect(await getVideoDownloadOutcome(jobId)).toEqual({ outcome: 'complete' });
    // After the retained job is gone (or after a restart) the library answers.
    __testing.downloadJobs.delete(jobId);
    expect(await getVideoDownloadOutcome(jobId)).toEqual({ outcome: 'complete' });
  });

  it('cancels a download before yt-dlp spawns, killing a child that registers late', async () => {
    let downloader;
    downloadVideoToDir.mockImplementationOnce((opts) => new Promise((resolve) => { downloader = { opts, resolve }; }));
    const onSettled = vi.fn();
    const { jobId } = await startVideoDownload('https://youtu.be/example0005', { onSettled });
    await vi.waitFor(() => expect(downloader).toBeDefined());
    const job = __testing.downloadJobs.get(jobId);
    expect(job.process).toBeNull();
    expect(cancelVideoDownload(jobId)).toBe(true);
    expect(job.canceled).toBe(true);
    expect(downloader.opts.isCanceled()).toBe(true);
    const proc = { exitCode: null, signalCode: null, kill: vi.fn() };
    downloader.opts.registerProcess(proc);
    expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
    downloader.opts.registerProcess(null);
    downloader.resolve({ outcome: 'canceled' });
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalledWith({ outcome: 'canceled' }, jobId));
    expect(historyStore.items).toEqual([]);
  });

  it('honors a cancel that lands after yt-dlp exits but before publication', async () => {
    let downloader;
    downloadVideoToDir.mockImplementationOnce((opts) => new Promise((resolve) => { downloader = { opts, resolve }; }));
    const onSettled = vi.fn();
    const { jobId } = await startVideoDownload('https://youtu.be/example0006', { onSettled });
    await vi.waitFor(() => expect(downloader).toBeDefined());
    expect(cancelVideoDownload(jobId)).toBe(true);
    downloader.resolve({ outcome: 'complete', filename: `downloaded-${jobId}.mp4`, title: 'Example clip' });
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalledWith({ outcome: 'canceled' }, jobId));
    expect(historyStore.items).toEqual([]);
  });

  it('refuses to cancel once the download is publishing', async () => {
    const release = await acquireBackupSnapshotCut();
    downloadVideoToDir.mockResolvedValueOnce({ outcome: 'complete', filename: 'downloaded-fin.mp4', title: 'Example clip' });
    const onSettled = vi.fn();
    const { jobId } = await startVideoDownload('https://youtu.be/example0007', { onSettled });
    try {
      await vi.waitFor(() => expect(__testing.downloadJobs.get(jobId).finalizing).toBe(true));
      expect(cancelVideoDownload(jobId)).toEqual({ ok: false, code: 'ALREADY_TERMINAL' });
    } finally {
      release();
    }
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalledWith({ outcome: 'complete' }, jobId));
  });

  it("settles a failed or canceled download with the downloader's reason, and a lost job as missing", async () => {
    downloadVideoToDir.mockResolvedValueOnce({ outcome: 'failed', reason: 'ERROR: Video unavailable' });
    const onFailed = vi.fn();
    const failed = await startVideoDownload('https://youtu.be/example0002', { onSettled: onFailed });
    await vi.waitFor(() => expect(onFailed).toHaveBeenCalledWith({ outcome: 'failed', error: 'ERROR: Video unavailable' }, failed.jobId));
    expect(await getVideoDownloadOutcome(failed.jobId)).toEqual({ outcome: 'failed', error: 'ERROR: Video unavailable' });

    downloadVideoToDir.mockResolvedValueOnce({ outcome: 'canceled' });
    const onCanceled = vi.fn();
    const canceled = await startVideoDownload('https://youtu.be/example0003', { onSettled: onCanceled });
    await vi.waitFor(() => expect(onCanceled).toHaveBeenCalledWith({ outcome: 'canceled' }, canceled.jobId));
    expect(historyStore.items).toEqual([]);

    expect(await getVideoDownloadOutcome('lost-job')).toEqual({ outcome: 'missing' });
  });

  it('keeps a crashing settle listener from failing the download', async () => {
    downloadVideoToDir.mockResolvedValueOnce({ outcome: 'complete', filename: 'downloaded-x.mp4', title: 'Example clip' });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { jobId } = await startVideoDownload('https://youtu.be/example0004', { onSettled: async () => { throw new Error('listener down'); } });
    await vi.waitFor(() => expect(__testing.downloadJobs.get(jobId)?.status).toBe('done'));
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringContaining('listener down')));
    expect(historyStore.items.map((entry) => entry.id)).toEqual([jobId]);
    error.mockRestore();
  });

  it('refuses an unreadable library rather than calling a download missing', async () => {
    const { loadHistory } = await import('./videoGen/history.js');
    loadHistory.mockRejectedValueOnce(new Error('history unreadable'));
    await expect(getVideoDownloadOutcome('lost-job')).rejects.toThrow('history unreadable');
  });
});
