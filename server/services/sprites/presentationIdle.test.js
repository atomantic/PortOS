import { afterAll, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { deriveTrackFields } from './animationTracks.js';

const TEST_ROOT = mkdtempSync(join(tmpdir(), 'sprite-presentation-idle-test-'));
afterAll(() => rmSync(TEST_ROOT, { recursive: true, force: true }));

vi.mock('../../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  Object.assign(actual.PATHS, {
    data: TEST_ROOT,
    sprites: join(TEST_ROOT, 'sprites'),
    images: join(TEST_ROOT, 'images'),
  });
  return actual;
});

// The registry this module consults, pinned to an install that never authored an
// `idle-loop` track — the default state of every install, since #3152 made every
// non-walk track user-defined. Reading the real table would make the assertion
// below depend on whichever tracks THIS machine happens to have authored.
//
// `effectiveTrack` is mocked ALONGSIDE the table, not just the table: it is the
// call the guard protects (getTrackState resolves the id through it), and
// spreading `importOriginal()` would otherwise hand back the real function
// closed over the real module-scope registry — so on a machine that HAS authored
// `idle-loop` the un-guarded path would resolve, fall through to the
// not-yet-approved branch, and throw the SAME status+code, leaving the test
// green with the guard deleted. That is the exact machine-dependence this
// suite's sibling fixes exist to remove.
const NO_IDLE_LOOP = { walk: { id: 'walk' } };
const WITH_IDLE_LOOP = {
  walk: { id: 'walk', directional: true },
  'idle-loop': {
    id: 'idle-loop',
    label: 'Idle loop',
    directional: false,
    kinds: ['character'],
    minFrameCount: 4,
    maxFrameCount: 12,
    defaultFrameCount: 6,
    minFps: 4,
    maxFps: 12,
    defaultFps: 6,
    ...deriveTrackFields('idle-loop'),
    standaloneContract: false,
    builtin: false,
    promptTemplate: 'Subtle idle breathing loop',
  },
};
let currentTracks = NO_IDLE_LOOP;
vi.mock('./animationTrackStore.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getEffectiveAnimationTracks: () => currentTracks,
  effectiveTrack: (id) => {
    if (!currentTracks[id]) {
      throw new Error(`Unknown animation track '${id}' — known tracks: ${Object.keys(currentTracks).join(', ')}.`);
    }
    return currentTracks[id];
  },
}));

const { trackColumnLabels } = await import('./atlasGrid.js');
const records = await import('./records.js');
const {
  buildPresentationIdle,
  buildPresentationIdleLayout,
  composePresentationIdleStrip,
  PRESENTATION_IDLE_CELL_SIZE,
  PRESENTATION_IDLE_LAYOUT_KIND,
  presentationIdleSidecarPath,
} = await import('./presentationIdle.js');

const chromaFrame = async (offset) => {
  const width = 32;
  const height = 24;
  const pixels = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = ((y * width) + x) * 3;
      const subject = x >= 8 + offset && x < 18 + offset && y >= 4 && y < 22;
      pixels[index] = subject ? 20 : 255;
      pixels[index + 1] = subject ? 90 : 0;
      pixels[index + 2] = subject ? 110 : 255;
    }
  }
  return sharp(pixels, { raw: { width, height, channels: 3 } }).png().toBuffer();
};

describe('presentation idle strip', () => {
  it('preserves approved frame order in transparent presentation-size cells', async () => {
    const strip = await composePresentationIdleStrip(
      await Promise.all([chromaFrame(0), chromaFrame(2), chromaFrame(4)]),
      '#FF00FF',
    );
    const metadata = await sharp(strip).metadata();
    expect(metadata).toMatchObject({
      width: PRESENTATION_IDLE_CELL_SIZE * 3,
      height: PRESENTATION_IDLE_CELL_SIZE,
      channels: 4,
    });
    const raw = await sharp(strip).ensureAlpha().raw().toBuffer();
    expect(raw[3]).toBe(0);
    expect(raw[((256 * metadata.width + 256) * 4) + 3]).toBeGreaterThan(0);
  });

  it('describes the strip with a deterministic consumer sidecar', () => {
    const path = 'assets/presentation/hero-idle.png';
    const layout = buildPresentationIdleLayout({
      sha256: 'a'.repeat(64),
      frameCount: 6,
      frameRate: 6,
      cellSize: 512,
      sourceManifestPath: 'idle-loop/approved.json',
      sourceManifestSha256: 'b'.repeat(64),
      sourceFrameSha256s: ['c'.repeat(64)],
    }, path);
    expect(presentationIdleSidecarPath(path)).toBe('assets/presentation/hero-idle.presentation.json');
    expect(layout).toMatchObject({
      kind: PRESENTATION_IDLE_LAYOUT_KIND,
      imageFile: 'hero-idle.png',
      frameCount: 6,
      frameRate: 6,
      cellSize: 512,
    });
  });

  it('answers a missing idle-loop track as a prerequisite, not an internal registry error', async () => {
    // The publish form offers the picker-idle path unconditionally, so an
    // install that never created the track reaches here. Resolving the id
    // through the registry throws a bare Error naming the known tracks — a 500
    // about internals. It must arrive as the same 422 the not-yet-approved case
    // gets, so the UI can tell the user what to create.
    // The MESSAGE is asserted, not just status+code: the not-yet-approved branch
    // below the guard throws an identical 422/PRESENTATION_IDLE_TRACK_REQUIRED,
    // so status+code alone cannot tell "the track does not exist" from "it exists
    // but isn't approved" — and would pass with the guard removed.
    await expect(buildPresentationIdle('rec-1')).rejects.toMatchObject({
      status: 422,
      code: 'PRESENTATION_IDLE_TRACK_REQUIRED',
      message: expect.stringContaining("Create an animation track named 'idle-loop'"),
    });
  });

  it('rejects a stale anchorSha256 with 422 while accepting matching or legacy manifests', async () => {
    const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
    const recordId = 'idle-evidence-hero';
    const dir = join(TEST_ROOT, 'sprites', recordId);
    const refDir = join(dir, 'reference');
    const runRel = 'runs/idle-loop-00000001';
    const framesDir = join(dir, runRel, 'frames');
    const trackDir = join(dir, 'idle-loop');
    await Promise.all([
      mkdir(refDir, { recursive: true }),
      mkdir(framesDir, { recursive: true }),
      mkdir(trackDir, { recursive: true }),
    ]);

    const mainPng = await chromaFrame(0);
    const mainSha = sha256(mainPng);
    const mainRel = `reference/${recordId}-main-v1.png`;
    await writeFile(join(dir, mainRel), mainPng);
    await records.createRecord({ kind: 'character', name: 'Idle Hero', chromaKey: '#FF00FF' }, recordId);
    const writeRefManifest = (includeSha) => writeFile(join(refDir, `${recordId}-reference-set-v1.json`), JSON.stringify({
      schemaVersion: 1,
      characterId: recordId,
      status: 'complete',
      chromaKey: '#FF00FF',
      mainReference: {
        locked: true,
        path: mainRel,
        ...(includeSha ? { sha256: mainSha } : {}),
      },
      anchors: [],
    }));
    await writeRefManifest(true);

    const phases = trackColumnLabels('idle-loop', 4);
    const frameEntries = [];
    for (let i = 0; i < phases.length; i++) {
      const bytes = await chromaFrame(i);
      const frameRel = `${runRel}/frames/frame-${i}.png`;
      await writeFile(join(dir, frameRel), bytes);
      frameEntries.push({ outputIndex: i, phase: phases[i], path: frameRel, sha256: sha256(bytes) });
    }

    const writeFinalizedIdleLoop = async (anchorSha256) => {
      const manifestRel = `${runRel}/manifest.json`;
      const manifestBody = JSON.stringify({
        schemaVersion: 1,
        track: 'idle-loop',
        characterId: recordId,
        direction: 'south',
        frameCount: frameEntries.length,
        frameRate: 6,
        ...(anchorSha256 !== undefined ? { anchorSha256 } : {}),
        frames: frameEntries,
      });
      await writeFile(join(dir, manifestRel), manifestBody);
      const manifestSha = sha256(Buffer.from(manifestBody));
      const directions = {
        south: {
          status: 'approved',
          runId: 'idle-loop-00000001',
          runPath: runRel,
          runManifest: manifestRel,
          runManifestSha256: manifestSha,
          approvedAt: new Date().toISOString(),
        },
      };
      const selectionRel = `idle-loop/${recordId}-idle-loop-selection-v1.json`;
      const selectionBody = JSON.stringify({
        schemaVersion: 1,
        kind: WITH_IDLE_LOOP['idle-loop'].selectionKind,
        track: 'idle-loop',
        characterId: recordId,
        status: 'complete',
        directions,
      });
      await writeFile(join(dir, selectionRel), selectionBody);
      await writeFile(join(dir, `idle-loop/${recordId}-idle-loop-set-v1.json`), JSON.stringify({
        schemaVersion: 1,
        kind: WITH_IDLE_LOOP['idle-loop'].setKind,
        track: 'idle-loop',
        characterId: recordId,
        status: 'final',
        directionOrder: ['south'],
        selectionPath: selectionRel,
        selectionSha256: sha256(Buffer.from(selectionBody)),
        directions,
        finalizedAt: new Date().toISOString(),
      }));
    };

    currentTracks = WITH_IDLE_LOOP;
    try {
      // Mismatched anchorSha256 is rejected with 422.
      await writeFinalizedIdleLoop('0'.repeat(64));
      await expect(buildPresentationIdle(recordId)).rejects.toMatchObject({
        status: 422,
        code: 'PRESENTATION_IDLE_TRACK_INVALID',
        message: expect.stringMatching(/reopen and regenerate/i),
      });

      // Legacy manifest omitting anchorSha256 is accepted.
      await writeFinalizedIdleLoop(undefined);
      await expect(buildPresentationIdle(recordId)).resolves.toMatchObject({
        frameCount: 4,
        frameRate: 6,
      });

      // Matching anchorSha256 is accepted, including fallback to sha256File when lock entry omits sha256.
      await writeRefManifest(false);
      await writeFinalizedIdleLoop(mainSha);
      await expect(buildPresentationIdle(recordId)).resolves.toMatchObject({
        frameCount: 4,
        frameRate: 6,
      });
    } finally {
      currentTracks = NO_IDLE_LOOP;
    }
  });
});
