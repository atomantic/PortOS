import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tracker = vi.hoisted(() => ({
  inFlight: 0,
  maxInFlight: 0,
  spawnCount: 0,
  failOnSpawn: null,
  reset() {
    this.inFlight = 0;
    this.maxInFlight = 0;
    this.spawnCount = 0;
    this.failOnSpawn = null;
  },
}));

// Execute our synthetic Node shim via process.execPath on every OS (including Windows where POSIX
// shebangs cannot be spawned directly) while keeping real child process execution and tracking live
// subprocess concurrency.
vi.mock('../../lib/childProcess.js', async (importOriginal) => {
  const actual = await importOriginal();
  const spawn = (bin, args, ...rest) => {
    const isTestShim = String(bin).includes('export-review-media-test-') && existsSync(bin);
    if (isTestShim) {
      tracker.spawnCount += 1;
      const injectedError = tracker.failOnSpawn?.(args);
      if (injectedError) throw injectedError;
    }
    const child = isTestShim
      ? actual.spawn(process.execPath, [bin, ...args], ...rest)
      : actual.spawn(bin, args, ...rest);
    if (isTestShim) {
      tracker.inFlight += 1;
      if (tracker.inFlight > tracker.maxInFlight) tracker.maxInFlight = tracker.inFlight;
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        tracker.inFlight -= 1;
      };
      child.once('close', done);
      child.once('error', done);
    }
    return child;
  };
  return { ...actual, spawn };
});

const { __setPlatformCandidatesForTest, resetFfmpegCache } = await import('../../lib/ffmpeg.js');
const { measureReviewItems } = await import('./exportReviewMedia.js');

const AT = '2026-04-01T12:00:00.000Z';

function createFfmpegShim(dir, { delayMs = 35, varyDelay = false } = {}) {
  const shimPath = join(dir, 'ffmpeg-shim.mjs');
  const script = `#!/usr/bin/env node
const args = process.argv.slice(2);
const ssIdx = args.indexOf('-ss');
const startSec = ssIdx >= 0 ? Number(args[ssIdx + 1]) : 0;
const afIdx = args.indexOf('-af');
const vfIdx = args.indexOf('-vf');
const isAudio = afIdx >= 0 && String(args[afIdx + 1]).includes('volumedetect');
const isFreeze = vfIdx >= 0 && String(args[vfIdx + 1]).includes('freezedetect');
const baseDelay = ${Number(delayMs)};
const extraDelay = ${varyDelay ? '((Math.round(startSec) * 7) % 5) * 6' : '0'};

setTimeout(() => {
  // Deterministic failure on startSec === 999 to exercise unreadable-window handling.
  if (Math.round(startSec) === 999) {
    process.stderr.write('simulated decode error\\n');
    process.exit(1);
  }
  if (isAudio) {
    const bucket = Math.round(startSec) % 3;
    if (bucket === 0) {
      process.stderr.write('[Parsed_volumedetect_0] mean_volume: -18.4 dB\\n[Parsed_volumedetect_0] max_volume: -3.2 dB\\n');
    } else if (bucket === 1) {
      process.stderr.write('[Parsed_volumedetect_0] mean_volume: -72.0 dB\\n[Parsed_volumedetect_0] max_volume: -61.5 dB\\n');
    } else {
      process.stderr.write('[Parsed_volumedetect_0] mean_volume: -inf dB\\n[Parsed_volumedetect_0] max_volume: -inf dB\\n');
    }
    process.exit(0);
  }
  if (isFreeze) {
    const frozenDur = Math.round(startSec) % 2 === 0 ? 1.5 : 0.4;
    process.stderr.write(\`[freezedetect @ 0x1] lavfi.freezedetect.freeze_start: 0\\n[freezedetect @ 0x1] lavfi.freezedetect.freeze_end: \${frozenDur}\\n\`);
    process.exit(0);
  }
  process.exit(0);
}, baseDelay + extraDelay);
`;
  writeFileSync(shimPath, script);
  chmodSync(shimPath, 0o755);
  return shimPath;
}

function buildMixedItems(signalCount) {
  const items = [];
  for (let i = 0; i < signalCount; i += 1) {
    const kind = i % 3 === 0 ? 'cue' : i % 3 === 1 ? 'silence' : 'hold';
    const startSec = i === 4 ? 999 : i * 2;
    const endSec = startSec + 1.5;
    const status = i % 7 === 0 ? 'partial' : i % 11 === 0 ? 'repeated' : 'mapped';
    const ranges = status === 'repeated'
      ? [{ startSec, endSec }, { startSec: startSec + 0.5, endSec: endSec + 0.5 }]
      : [{ startSec, endSec }];
    items.push({
      id: `${kind}:${i}`,
      kind,
      ...(kind === 'hold' ? { expectedSec: 1.5 } : {}),
      mapping: { status, ranges },
      evidence: i % 5 === 0
        ? [
            { kind: 'visual', note: 'Director note', at: '2026-04-01T11:00:00.000Z' },
            { kind: 'measurement', note: 'Stale measurement', at: '2026-04-01T10:00:00.000Z' },
          ]
        : [],
    });
    if (i % 10 === 0) {
      items.push({
        id: `action:${i}`,
        kind: 'action',
        mapping: { status: 'trimmed-out', ranges: [] },
        evidence: [],
      });
      items.push({
        id: `join:${i}`,
        kind: 'join',
        repeat: { takeFile: 'take-a.mp4', sourceStartSec: 1, sourceEndSec: 2 },
        mapping: { status: 'mapped', ranges: [{ startSec: i, endSec: i + 1 }] },
        evidence: [],
      });
    }
  }
  return items;
}

describe('measureReviewItems', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'export-review-media-test-'));
    resetFfmpegCache();
    tracker.reset();
  });

  afterEach(() => {
    resetFfmpegCache();
    tracker.reset();
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  it('bounds concurrent ffmpeg subprocesses to at most 4 and runs in parallel', async () => {
    const shim = createFfmpegShim(tmpDir, { delayMs: 45 });
    __setPlatformCandidatesForTest([shim]);

    const items = buildMixedItems(12);
    const result = await measureReviewItems(items, { path: '/fake/export.mp4', hasAudio: true, at: AT });

    expect(result).toEqual({ ffmpeg: 'available' });
    expect(tracker.spawnCount).toBe(12);
    expect(tracker.maxInFlight).toBeGreaterThan(1);
    expect(tracker.maxInFlight).toBeLessThanOrEqual(4);
  });

  it.each([10, 30, 65])('produces byte-for-byte identical evidence to serial execution for %i signal items', async (count) => {
    const shim = createFfmpegShim(tmpDir, { delayMs: 8, varyDelay: true });
    __setPlatformCandidatesForTest([shim]);

    const parallelItems = buildMixedItems(count);
    const serialItems = structuredClone(parallelItems);

    tracker.reset();
    const parallelResult = await measureReviewItems(parallelItems, { path: '/fake/export.mp4', hasAudio: true, at: AT });
    const parallelSpawns = tracker.spawnCount;
    const parallelMaxInFlight = tracker.maxInFlight;

    tracker.reset();
    const serialResult = await measureReviewItems(serialItems, { path: '/fake/export.mp4', hasAudio: true, at: AT, concurrency: 1 });

    expect(parallelResult).toEqual(serialResult);
    expect(JSON.stringify(parallelItems)).toBe(JSON.stringify(serialItems));
    expect(parallelMaxInFlight).toBeGreaterThan(1);
    expect(parallelMaxInFlight).toBeLessThanOrEqual(4);
    expect(parallelSpawns).toBe(Math.min(count, 60));

    // Pre-existing non-measurement evidence and timestamps are preserved.
    const withDirectorNote = parallelItems.find((entry) => entry.id === 'cue:0');
    expect(withDirectorNote.evidence[0]).toEqual({ kind: 'visual', note: 'Director note', at: '2026-04-01T11:00:00.000Z' });
    expect(withDirectorNote.evidence.slice(1).every((entry) => entry.kind === 'measurement' && entry.at === AT)).toBe(true);

    // Items beyond MAX_MEASURED_ITEMS = 60 keep edit-map notes and mark signal unavailable.
    if (count > 60) {
      const beyondCap = parallelItems.filter((entry) => entry.kind === 'cue' || entry.kind === 'silence' || entry.kind === 'hold').slice(60);
      expect(beyondCap).toHaveLength(count - 60);
      for (const item of beyondCap) {
        const signalEntry = item.evidence.find((entry) => entry.metric);
        expect(signalEntry.metric).toEqual(item.kind === 'hold' ? { hold: 'unavailable' } : { audio: 'unavailable' });
      }
    }
  });

  it('shares the 4-worker host bound across overlapping measureReviewItems calls and preserves per-review order', async () => {
    const shim = createFfmpegShim(tmpDir, { delayMs: 30, varyDelay: true });
    __setPlatformCandidatesForTest([shim]);

    const reviewA = buildMixedItems(8);
    const reviewB = buildMixedItems(8);
    const reviewC = buildMixedItems(8);
    const serialA = structuredClone(reviewA);
    const serialB = structuredClone(reviewB);
    const serialC = structuredClone(reviewC);

    tracker.reset();
    const results = await Promise.all([
      measureReviewItems(reviewA, { path: '/fake/export-a.mp4', hasAudio: true, at: AT }),
      measureReviewItems(reviewB, { path: '/fake/export-b.mp4', hasAudio: true, at: AT }),
      measureReviewItems(reviewC, { path: '/fake/export-c.mp4', hasAudio: true, at: AT }),
    ]);

    expect(results).toEqual([{ ffmpeg: 'available' }, { ffmpeg: 'available' }, { ffmpeg: 'available' }]);
    expect(tracker.spawnCount).toBe(24);
    expect(tracker.maxInFlight).toBeGreaterThan(1);
    expect(tracker.maxInFlight).toBeLessThanOrEqual(4);
    expect(tracker.inFlight).toBe(0);

    await measureReviewItems(serialA, { path: '/fake/export-a.mp4', hasAudio: true, at: AT, concurrency: 1 });
    await measureReviewItems(serialB, { path: '/fake/export-b.mp4', hasAudio: true, at: AT, concurrency: 1 });
    await measureReviewItems(serialC, { path: '/fake/export-c.mp4', hasAudio: true, at: AT, concurrency: 1 });

    expect(JSON.stringify(reviewA)).toBe(JSON.stringify(serialA));
    expect(JSON.stringify(reviewB)).toBe(JSON.stringify(serialB));
    expect(JSON.stringify(reviewC)).toBe(JSON.stringify(serialC));
  });

  it('stops scheduling remaining items on rejection and does not leak shared gate capacity', async () => {
    const shim = createFfmpegShim(tmpDir, { delayMs: 40 });
    __setPlatformCandidatesForTest([shim]);

    const failingItems = buildMixedItems(20);
    const beforeSnapshot = JSON.stringify(failingItems);
    tracker.failOnSpawn = (args) => {
      const ssIdx = args.indexOf('-ss');
      return ssIdx >= 0 && Number(args[ssIdx + 1]) === 0 ? new Error('simulated spawn failure') : null;
    };

    await expect(
      measureReviewItems(failingItems, { path: '/fake/failing.mp4', hasAudio: true, at: AT }),
    ).rejects.toThrow('simulated spawn failure');

    // Wait for any already-started sibling subprocesses to exit before asserting final counts.
    const deadline = Date.now() + 2000;
    while (tracker.inFlight > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(tracker.inFlight).toBe(0);
    // At most the initial 4 worker slots could have been attempted before sibling workers stopped.
    expect(tracker.spawnCount).toBeLessThanOrEqual(4);
    // Items are not partially mutated when measurement rejects.
    expect(JSON.stringify(failingItems)).toBe(beforeSnapshot);

    // Follow-up review must still be able to use all 4 slots of the shared gate (zero leaked capacity).
    tracker.reset();
    const followUp = buildMixedItems(12);
    const result = await measureReviewItems(followUp, { path: '/fake/followup.mp4', hasAudio: true, at: AT });
    expect(result).toEqual({ ffmpeg: 'available' });
    expect(tracker.spawnCount).toBe(12);
    expect(tracker.maxInFlight).toBe(4);
    expect(tracker.inFlight).toBe(0);
  });

  it('lets an overlapping healthy review finish with full order when a sibling review rejects', async () => {
    const shim = createFfmpegShim(tmpDir, { delayMs: 25, varyDelay: true });
    __setPlatformCandidatesForTest([shim]);

    const failingItems = buildMixedItems(10);
    const healthyItems = buildMixedItems(10);
    const serialHealthy = structuredClone(healthyItems);

    tracker.failOnSpawn = (args) => (
      args.includes('/fake/failing.mp4') ? new Error('boom on failing export') : null
    );

    const [failingOutcome, healthyOutcome] = await Promise.allSettled([
      measureReviewItems(failingItems, { path: '/fake/failing.mp4', hasAudio: true, at: AT }),
      measureReviewItems(healthyItems, { path: '/fake/healthy.mp4', hasAudio: true, at: AT }),
    ]);

    expect(failingOutcome.status).toBe('rejected');
    expect(failingOutcome.reason?.message).toBe('boom on failing export');
    expect(healthyOutcome).toEqual({ status: 'fulfilled', value: { ffmpeg: 'available' } });
    expect(tracker.maxInFlight).toBeLessThanOrEqual(4);
    expect(tracker.inFlight).toBe(0);

    tracker.reset();
    await measureReviewItems(serialHealthy, { path: '/fake/healthy.mp4', hasAudio: true, at: AT, concurrency: 1 });
    expect(JSON.stringify(healthyItems)).toBe(JSON.stringify(serialHealthy));
  });

  it('reports unavailable without spawning when ffmpeg is missing', async () => {
    __setPlatformCandidatesForTest([]);

    const items = buildMixedItems(4);
    const result = await measureReviewItems(items, { path: '/fake/export.mp4', hasAudio: true, at: AT });

    expect(result).toEqual({ ffmpeg: 'unavailable' });
    expect(tracker.spawnCount).toBe(0);
    const signalItems = items.filter((entry) => entry.kind === 'cue' || entry.kind === 'silence' || entry.kind === 'hold');
    for (const item of signalItems) {
      const signalEntry = item.evidence.find((entry) => entry.metric);
      expect(signalEntry.metric).toEqual(item.kind === 'hold' ? { hold: 'unavailable' } : { audio: 'unavailable' });
    }
  });
});
