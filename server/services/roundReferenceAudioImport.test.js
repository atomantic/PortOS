import { describe, it, expect, vi, beforeEach } from 'vitest';
import net from 'node:net';
import { ServerError } from '../lib/errorHandler.js';
import { acquireBackupSnapshotCut, _backupSnapshotWaitersForTests } from '../lib/backupSnapshotBoundary.js';

vi.mock('../lib/safeUrlFetch.js', async (importOriginal) => ({
  ...(await importOriginal()),
  assertPublicHttpUrl: vi.fn(async () => {}),
}));
vi.mock('../lib/sseUtils.js', () => ({
  broadcastSse: vi.fn(),
  attachSseClient: vi.fn(() => true),
  closeJobAfterDelay: vi.fn(),
}));
vi.mock('../lib/killWithEscalation.js', () => ({ killWithEscalation: vi.fn() }));
vi.mock('./ytdlpAudioImport.js', () => ({
  resolveYtDlpBinaries: vi.fn(async () => ({ ytDlp: '/yt', ffmpeg: '/ff' })),
  downloadAudioToTempMp3: vi.fn(),
  cleanupYtDlpTemp: vi.fn(async () => {}),
}));
vi.mock('./rounds.js', () => ({ attachReferenceAudio: vi.fn() }));
vi.mock('../lib/uploads.js', async (importOriginal) => ({
  ...(await importOriginal()),
  importFileToUploads: vi.fn(async () => ({ filename: 'ab12cd34-Reference_Audio.mp3', sizeBytes: 100 })),
}));

const { assertPublicHttpUrl } = await import('../lib/safeUrlFetch.js');
const { broadcastSse } = await import('../lib/sseUtils.js');
const { resolveYtDlpBinaries, downloadAudioToTempMp3, cleanupYtDlpTemp } = await import('./ytdlpAudioImport.js');
const { importFileToUploads } = await import('../lib/uploads.js');
const { killWithEscalation } = await import('../lib/killWithEscalation.js');
const { attachReferenceAudio } = await import('./rounds.js');
const {
  startReferenceAudioImport, cancelReferenceAudioImport, __testing,
} = await import('./roundReferenceAudioImport.js');

// Let the detached kickoff IIFE run to its terminal broadcast.
const flush = async () => {
  for (let i = 0; i < 4; i += 1) await new Promise((r) => setImmediate(r));
};

beforeEach(() => {
  vi.clearAllMocks();
  assertPublicHttpUrl.mockResolvedValue(undefined);
  resolveYtDlpBinaries.mockResolvedValue({ ytDlp: '/yt', ffmpeg: '/ff' });
});

describe('startReferenceAudioImport — pre-kickoff guards', () => {
  it('rejects an unsafe URL before touching yt-dlp discovery', async () => {
    assertPublicHttpUrl.mockRejectedValue(new ServerError('unsafe', { status: 400, code: 'UNSAFE_URL' }));
    await expect(startReferenceAudioImport('http://127.0.0.1/x'))
      .rejects.toMatchObject({ status: 400, code: 'UNSAFE_URL' });
    expect(resolveYtDlpBinaries).not.toHaveBeenCalled();
  });

  it('applies the strict SSRF posture (blockPrivate) so LAN hosts are rejected', async () => {
    downloadAudioToTempMp3.mockResolvedValue({ outcome: 'canceled' });
    await startReferenceAudioImport('https://example.com/clip');
    await flush();
    expect(assertPublicHttpUrl).toHaveBeenCalledWith('https://example.com/clip', { blockPrivate: true });
  });
});

// #23782: the first-hop check alone let redirects, playlists and ffmpeg
// sub-fetches reach loopback/LAN, so every fetch goes through a per-job proxy.
describe('startReferenceAudioImport — egress confinement', () => {
  const canConnect = (port) => new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port }, () => { s.destroy(); resolve(true); });
    s.on('error', () => resolve(false));
  });

  it('runs yt-dlp through a live loopback egress proxy and closes it when the job ends', async () => {
    let proxyUrl = null;
    let liveDuringDownload = null;
    downloadAudioToTempMp3.mockImplementationOnce(async ({ egressProxyUrl }) => {
      proxyUrl = egressProxyUrl;
      liveDuringDownload = await canConnect(Number(new URL(egressProxyUrl).port));
      return { outcome: 'failed', reason: 'nope' };
    });
    await startReferenceAudioImport('https://example.com/clip');
    await vi.waitFor(() => expect(broadcastSse).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ type: 'error' })));

    expect(proxyUrl).toMatch(/^http:\/\/portos:[0-9a-f]+@127\.0\.0\.1:\d+$/);
    expect(liveDuringDownload).toBe(true);
    await vi.waitFor(async () => expect(await canConnect(Number(new URL(proxyUrl).port))).toBe(false));
  });

  it('never logs the URL\'s query, fragment or credentials', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const url = 'https://alice:hunter2@cdn.example.com/v/clip.mp4?sig=SIGNEDTOKEN&exp=1#t=30';
      // yt-dlp's own failure output commonly echoes the URL it was given.
      downloadAudioToTempMp3.mockResolvedValueOnce({ outcome: 'failed', reason: `ERROR: [generic] Unable to download ${url}: HTTP Error 404` });
      await startReferenceAudioImport(url);
      await vi.waitFor(() => expect(error).toHaveBeenCalled());

      const logged = [...log.mock.calls, ...error.mock.calls].flat().join('\n');
      expect(logged).toContain('https://cdn.example.com/v/clip.mp4');
      for (const leak of ['SIGNEDTOKEN', 'exp=1', 't=30', 'alice', 'hunter2']) expect(logged).not.toContain(leak);
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });
});

describe('startReferenceAudioImport — outcomes', () => {
  it('lands the mp3 in uploads and broadcasts complete with the filename', async () => {
    downloadAudioToTempMp3.mockResolvedValue({ outcome: 'complete', outPath: '/tmp/x.mp3', title: 'My Clip' });
    const { jobId } = await startReferenceAudioImport('https://example.com/clip');
    expect(jobId).toBeTruthy();
    await flush();

    expect(importFileToUploads).toHaveBeenCalledWith('/tmp/x.mp3', 'My Clip.mp3');
    expect(broadcastSse).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ type: 'complete', filename: 'ab12cd34-Reference_Audio.mp3' }),
    );
  });

  // #9943: the file lands on the saved reference at download time, so a reload
  // between the download and Save no longer orphans it.
  describe('attaching to the saved reference', () => {
    const FILE = 'ab12cd34-Reference_Audio.mp3';
    const target = { roundId: 'round-1', referenceId: 'ref-1' };
    const completeFrame = () => broadcastSse.mock.calls.map(([, frame]) => frame).find((f) => f.type === 'complete');
    beforeEach(() => {
      downloadAudioToTempMp3.mockResolvedValue({ outcome: 'complete', outPath: '/tmp/x.mp3', title: 'My Clip' });
    });

    it('attaches the finished file after a long backup and reports it on the complete frame', async () => {
      attachReferenceAudio.mockResolvedValue(true);
      const release = await acquireBackupSnapshotCut();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        await startReferenceAudioImport('https://example.com/clip', target);
        await vi.waitFor(() => expect(_backupSnapshotWaitersForTests().publications).toBe(1));
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(attachReferenceAudio).not.toHaveBeenCalled();
        expect(completeFrame()).toBeUndefined();
      } finally {
        release();
        vi.useRealTimers();
      }
      await vi.waitFor(() => expect(completeFrame()).toMatchObject({ filename: FILE, attached: true }));
      expect(attachReferenceAudio).toHaveBeenCalledWith('round-1', 'ref-1', FILE);
    });

    it('leaves attaching to the client when no target was given (an unsaved reference)', async () => {
      await startReferenceAudioImport('https://example.com/clip');
      await flush();
      expect(attachReferenceAudio).not.toHaveBeenCalled();
      expect(completeFrame()).toMatchObject({ filename: FILE, attached: false });
    });

    it('still completes with the filename when the attach fails', async () => {
      attachReferenceAudio.mockRejectedValue(new Error('disk full'));
      await startReferenceAudioImport('https://example.com/clip', target);
      await vi.waitFor(() => expect(completeFrame()).toMatchObject({ filename: FILE, attached: false }));
      expect(broadcastSse).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ type: 'error' }));
    });
  });

  it('falls back to a default title when yt-dlp reported none', async () => {
    downloadAudioToTempMp3.mockResolvedValue({ outcome: 'complete', outPath: '/tmp/x.mp3', title: '' });
    await startReferenceAudioImport('https://example.com/clip');
    await flush();
    expect(importFileToUploads).toHaveBeenCalledWith('/tmp/x.mp3', 'Reference Audio.mp3');
  });

  it('broadcasts error and cleans temp on a failed download', async () => {
    downloadAudioToTempMp3.mockResolvedValue({ outcome: 'failed', reason: 'no audio was produced' });
    await startReferenceAudioImport('https://example.com/clip');
    await flush();
    expect(broadcastSse).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ type: 'error', error: 'no audio was produced' }));
    expect(cleanupYtDlpTemp).toHaveBeenCalled();
    expect(importFileToUploads).not.toHaveBeenCalled();
  });

  it('broadcasts canceled when the download was cancelled', async () => {
    downloadAudioToTempMp3.mockResolvedValue({ outcome: 'canceled' });
    await startReferenceAudioImport('https://example.com/clip');
    await flush();
    expect(broadcastSse).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ type: 'canceled' }));
    expect(importFileToUploads).not.toHaveBeenCalled();
  });
});

describe('cancelReferenceAudioImport', () => {
  it('returns false for an unknown job id', () => {
    expect(cancelReferenceAudioImport('nope')).toBe(false);
    expect(killWithEscalation).not.toHaveBeenCalled();
  });

  it('records the cancel and returns true even when no child has spawned yet', () => {
    const job = { id: 'j1', status: 'running', clients: [], process: null, canceled: false };
    __testing.importJobs.set('j1', job);
    expect(cancelReferenceAudioImport('j1')).toBe(true);
    expect(job.canceled).toBe(true);
    expect(killWithEscalation).not.toHaveBeenCalled();
    __testing.importJobs.delete('j1');
  });

  it('reports a conflict while the finished job remains in the map', () => {
    // closeJobAfterDelay evicts on a timer, so a finished job is still present —
    // cancelling it must not report an accepted cancel to the client.
    __testing.importJobs.set('j3', { id: 'j3', status: 'done', clients: [], process: null, canceled: false });
    expect(cancelReferenceAudioImport('j3')).toEqual({ ok: false, code: 'ALREADY_TERMINAL' });
    __testing.importJobs.delete('j3');
  });

  it('signals a running child and refuses a second cancel', () => {
    const proc = { pid: 4321 };
    const job = { id: 'j2', status: 'running', clients: [], process: proc, canceled: false };
    __testing.importJobs.set('j2', job);
    expect(cancelReferenceAudioImport('j2')).toBe(true);
    expect(killWithEscalation).toHaveBeenCalledWith(proc, expect.objectContaining({ label: 'yt-dlp reference audio' }));
    expect(cancelReferenceAudioImport('j2')).toEqual({ ok: false, code: 'ALREADY_TERMINAL' });
    expect(killWithEscalation).toHaveBeenCalledOnce();
    __testing.importJobs.delete('j2');
  });
});

describe('startReferenceAudioImport — cancellation windows', () => {
  it('emits canceled and persists nothing when cancelled after the download finished', async () => {
    // The child has already exited by post-processing time (job.process is back
    // to null), so only the canceled flag can carry the cancel.
    // An assertion thrown inside the detached kickoff would be swallowed by its
    // catch, so record the result and assert it out here.
    let canceledOk = null;
    downloadAudioToTempMp3.mockImplementationOnce(async () => {
      const jobId = [...__testing.importJobs.keys()].pop();
      canceledOk = cancelReferenceAudioImport(jobId);
      return { outcome: 'complete', outPath: '/tmp/x.mp3', title: 'Clip' };
    });

    await startReferenceAudioImport('https://example.com/clip');
    await flush();

    expect(canceledOk).toBe(true);
    expect(broadcastSse).toHaveBeenCalledWith(expect.anything(), { type: 'canceled' });
    expect(importFileToUploads).not.toHaveBeenCalled();
    expect(cleanupYtDlpTemp).toHaveBeenCalled();
  });

  it('kills a child process that registers after cancel already landed before spawn', async () => {
    let downloader;
    downloadAudioToTempMp3.mockImplementationOnce((opts) => new Promise((resolve) => { downloader = { opts, resolve }; }));

    const { jobId } = await startReferenceAudioImport('https://example.com/clip');
    await vi.waitFor(() => expect(downloader).toBeDefined());

    expect(cancelReferenceAudioImport(jobId)).toBe(true);
    expect(killWithEscalation).not.toHaveBeenCalled();

    const proc = { pid: 9001 };
    downloader.opts.registerProcess(proc);
    expect(killWithEscalation).toHaveBeenCalledWith(proc, expect.objectContaining({ label: 'yt-dlp reference audio' }));

    downloader.opts.registerProcess(null);
    downloader.resolve({ outcome: 'canceled' });
    await flush();

    expect(broadcastSse).toHaveBeenCalledWith(expect.anything(), { type: 'canceled' });
    expect(importFileToUploads).not.toHaveBeenCalled();
    expect(cleanupYtDlpTemp).toHaveBeenCalled();
  });
});
