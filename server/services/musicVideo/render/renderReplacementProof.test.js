import { mkdtempSync, rmSync, writeFileSync, renameSync, utimesSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ probe: vi.fn() }));
vi.mock('../../../lib/ffmpeg/probe.js', () => ({ probeDecodedVideoGeometry: fixture.probe }));
import { verifiedRenderFile, renderProofCurrent, segmentReplacementMatches } from './renderReplacementProof.js';

let dir, file;
const geometry = { width: 320, height: 180, fps: 24, numFrames: 24, durationSec: 1 };
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'render-proof-fixture-'));
  file = join(dir, 'shot.mp4');
  writeFileSync(file, 'render bytes');
  fixture.probe.mockReset();
  fixture.probe.mockResolvedValue(geometry);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('strict replacement evidence', () => {
  it('caches only verified exact immutable identities and rejects a replaced inode with preserved mtime', async () => {
    const proof = await verifiedRenderFile(file);
    expect(proof.geometry).toEqual(geometry);
    expect(await verifiedRenderFile(file)).toBe(proof);
    expect(fixture.probe).toHaveBeenCalledTimes(1);
    const { mtime, atime } = statSync(file);
    const next = join(dir, 'next.mp4');
    writeFileSync(next, 'render bytes');
    utimesSync(next, atime, mtime);
    renameSync(next, file);
    expect(await renderProofCurrent(proof)).toBe(false);
    expect(await verifiedRenderFile(file)).not.toBe(proof);
    expect(fixture.probe).toHaveBeenCalledTimes(2);
  });
  it('does not cache missing or inconclusive evidence, including a mid-probe swap', async () => {
    fixture.probe.mockResolvedValueOnce(null);
    expect(await verifiedRenderFile(file)).toBeNull();
    fixture.probe.mockImplementationOnce(async () => {
      writeFileSync(file, 'new length');
      return geometry;
    });
    expect(await verifiedRenderFile(file)).toBeNull();
    expect(await verifiedRenderFile(file)).not.toBeNull();
    expect(fixture.probe).toHaveBeenCalledTimes(3);
  });
  it('requires the planned actual pixel dimensions, rate, decoded frame count and duration', () => {
    const plan = { width: 320, height: 180, fps: 24 }, segment = { frames: 24 };
    expect(segmentReplacementMatches(geometry, plan, segment)).toBe(true);
    expect(segmentReplacementMatches({ ...geometry, numFrames: 1 }, plan, segment)).toBe(false);
    expect(segmentReplacementMatches({ ...geometry, durationSec: 0.5 }, plan, segment)).toBe(false);
  });
});
