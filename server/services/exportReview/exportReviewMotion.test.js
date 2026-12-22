import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';

const { makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'export-review-motion-' });
vi.mock('../../lib/fileUtils.js', async () => makeProxy(await vi.importActual('../../lib/fileUtils.js')));
afterAll(cleanup);

// The scan's bookkeeping over a decoder double: real decoding is covered by routes/exportReview/exportReview.test.js.
const h = vi.hoisted(() => ({ repeatEvery: 0, fps: 24, calls: [], onStills: null, revision: 'a'.repeat(64) }));
vi.mock('../../lib/ffmpeg.js', () => ({
  FFMPEG_FRAME_TIMEOUT_MS: 120_000,
  findFfmpeg: async () => '/bin/ffmpeg',
  vfrSyncArgs: async () => ['-fps_mode', 'vfr'],
  runFfmpegProcess: async ({ args, onStdout }) => {
    const value = (flag) => Number(args[args.indexOf(flag) + 1]);
    const fromSec = value('-ss');
    h.calls.push(fromSec);
    if (!onStdout) return h.onStills(fromSec);
    const lines = [];
    // Irregular repeats, so none of them group.
    for (let n = Math.ceil(fromSec * h.fps - 1e-6); n < (fromSec + value('-t')) * h.fps - 1e-6; n++) {
      const cycle = Math.floor(n / h.repeatEvery);
      const shift = h.repeatEvery && n % h.repeatEvery === 8 + ((cycle * cycle * 7) % 13) ? n - 1 : n;
      onStdout(Buffer.from(Array.from({ length: 64 * 36 }, (_, i) => 128 + 100 * Math.sin(((i % 64) + shift) / 6))));
      lines.push(`[Parsed_showinfo] n: ${lines.length} pts: ${n} pts_time:${(n / h.fps - fromSec).toFixed(6)} duration: 1`);
    }
    return { ok: true, stderr: lines.join('\n') };
  },
}));
vi.mock('./exportReviewMedia.js', () => ({ MAX_MEASURE_SEC: 30, mediaRevisionOf: async () => h.revision }));
const { motionFrameStills, scanExportMotion } = await import('./exportReviewMotion.js');

beforeEach(() => { h.repeatEvery = 0; h.calls = []; h.revision = 'a'.repeat(64); });

describe('scanExportMotion', () => {
  it('stops its coverage at the finding limit without dropping what earlier scans read', async () => {
    h.repeatEvery = 30;
    const later = { startSec: 80, endSec: 90 };
    const first = await scanExportMotion('/export.mp4', { durationSec: 90, covered: [later] });
    expect(first).toMatchObject({ status: 'partial', reason: 'many-findings' });
    expect(first.covered.at(-1)).toEqual(later);
    const stopSec = first.covered[0].endSec;
    expect(stopSec).toBeLessThan(80);
    expect(first.findings.every((finding) => finding.startSec < stopSec)).toBe(true);
    // The next scan starts there and finds the rest, each once.
    const second = await scanExportMotion('/export.mp4', { durationSec: 90, covered: first.covered });
    expect(second.status).toBe('complete');
    const starts = [...first.findings, ...second.findings].map((finding) => finding.startSec);
    expect(new Set(starts).size).toBe(starts.length);
    expect(second.findings[0].startSec).toBe(stopSec);
  });
});

describe('motionFrameStills', () => {
  const frames = [{ role: 'before', atSec: 1 }, { role: 'during', atSec: 1.01 }, { role: 'after', atSec: 1.05 }];
  const log = (fromSec, times) => ({ ok: true, stderr: times.map((time, n) => `n: ${n} pts: ${n} pts_time:${(time - fromSec).toFixed(6)}`).join('\n') });

  it('returns nothing when the decoded frames are not the ones it was asked for', async () => {
    h.onStills = (fromSec) => log(fromSec, [0.995, 1, 1.01]);
    expect(await motionFrameStills('/export.mp4', { mediaRevision: h.revision, frames })).toBeNull();
    // Starts just before the first frame however unevenly the frames are spaced.
    expect(h.calls).toEqual([0.999]);
  });

  it('refuses frames cut while the export was being replaced', async () => {
    const mediaRevision = h.revision;
    h.onStills = (fromSec) => { h.revision = 'b'.repeat(64); return log(fromSec, [1, 1.01, 1.05]); };
    await expect(motionFrameStills('/export.mp4', { mediaRevision, frames })).rejects.toMatchObject({ status: 409, code: 'EXPORT_REVIEW_STALE' });
  });
});
