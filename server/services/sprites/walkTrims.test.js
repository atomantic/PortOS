/**
 * Loop trimmer (#2897): non-destructive re-pack of enabled strip cells into
 * versioned strip + GIF + manifest, with all geometry derived from the run's
 * packaged manifest. ffmpeg is mocked (the GIF encode is a spawn); the pixel
 * re-pack is asserted for real via sharp.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import sharp from 'sharp';
import { writeFile, mkdir, readFile, readdir } from 'node:fs/promises';

const TEST_ROOT = mkdtempSync(join(tmpdir(), 'sprite-trim-test-'));

let beforeAssetWrite = async () => {};
let beforeScratchFrameWrite = async () => {};
let bypassAdmission = false;
vi.mock('../../lib/backupSnapshotBoundary.js', async importOriginal => {
  const actual = await importOriginal();
  return { ...actual, withBackupAssetPublication: work => bypassAdmission ? work() : actual.withBackupAssetPublication(work) };
});
vi.mock('../../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  Object.assign(actual.PATHS, {
    data: TEST_ROOT,
    sprites: join(TEST_ROOT, 'sprites'),
  });
  return { ...actual, atomicWrite: async (path, ...args) => {
    await beforeAssetWrite(path);
    return actual.atomicWrite(path, ...args);
  }, writeFileGuarded: async (path, ...args) => {
    await beforeScratchFrameWrite(path);
    return actual.writeFileGuarded(path, ...args);
  } };
});

const runFfmpegProcess = vi.fn(async ({ args }) => {
  await writeFile(args[args.length - 1], 'GIF89a-stub');
  return { ok: true };
});
vi.mock('../../lib/ffmpeg.js', () => ({
  FFMPEG_SCAN_TIMEOUT_MS: 900000,
  findFfmpeg: async () => '/fake/ffmpeg',
  runFfmpegProcess: (...args) => runFfmpegProcess(...args),
}));

const records = await import('./records.js');
const { saveLoopTrim } = await import('./walkTrims.js');

const CELL = 8;
// Four 8×8 cells with distinct solid colors in one row.
const CELL_COLORS = [
  [255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255], [255, 255, 0, 255],
];
const PHASES4 = ['left-contact', 'left-down', 'left-passing', 'left-up'];
const RUN_ID = 'walk-east-00000000';

let seq = 0;
const newId = () => `trimmer-${++seq}`;

async function characterWithRun(id) {
  await records.createRecord({ kind: 'character', name: 'Trimmer' }, id);
  const width = CELL * CELL_COLORS.length;
  const buf = Buffer.alloc(width * CELL * 4);
  for (let y = 0; y < CELL; y++) {
    for (let x = 0; x < width; x++) {
      buf.set(CELL_COLORS[Math.floor(x / CELL)], (y * width + x) * 4);
    }
  }
  const runDir = join(TEST_ROOT, 'sprites', id, 'grok', RUN_ID);
  await mkdir(join(runDir, 'generated'), { recursive: true });
  const stripRel = `grok/${RUN_ID}/generated/strip.png`;
  await sharp(buf, { raw: { width, height: CELL, channels: 4 } }).png()
    .toFile(join(runDir, 'generated', 'strip.png'));
  const manifestRel = `grok/${RUN_ID}/generated/manifest.json`;
  await writeFile(join(runDir, 'generated', 'manifest.json'), JSON.stringify({
    schemaVersion: 1,
    stripPath: stripRel,
    frameRate: 12,
    frameCount: 4,
    alignment: { cellSize: CELL },
    frames: PHASES4.map((phase, outputIndex) => ({ outputIndex, phase })),
  }));
  await writeFile(join(runDir, 'animation-run.json'), JSON.stringify({
    schemaVersion: 1, id: RUN_ID, status: 'candidate', direction: 'east', postprocessManifest: manifestRel,
  }));
  return id;
}

// An imagegen redraw run (source pipeline's video-first path): a real packed
// strip under imagegen/vN plus a redraw manifest and an approved selection
// entry — no grok/ run record. getWalkState synthesizes the run from these.
const REDRAW_CELL = 8;
const REDRAW_COLORS = [
  [255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255],
  [255, 255, 0, 255], [255, 0, 255, 255], [0, 255, 255, 255],
];
async function characterWithRedrawRun(id, { frameCount = 6 } = {}) {
  await records.createRecord({ kind: 'character', name: 'Redraw' }, id);
  const width = REDRAW_CELL * frameCount;
  const buf = Buffer.alloc(width * REDRAW_CELL * 4);
  for (let y = 0; y < REDRAW_CELL; y++) {
    for (let x = 0; x < width; x++) {
      buf.set(REDRAW_COLORS[Math.floor(x / REDRAW_CELL)], (y * width + x) * 4);
    }
  }
  const igDir = join(TEST_ROOT, 'sprites', id, 'imagegen', 'v1');
  await mkdir(igDir, { recursive: true });
  await sharp(buf, { raw: { width, height: REDRAW_CELL, channels: 4 } }).png()
    .toFile(join(igDir, 'clean-alpha.png'));
  const manifestRel = 'imagegen/v1/redraw-manifest.json';
  await writeFile(join(TEST_ROOT, 'sprites', id, manifestRel), JSON.stringify({
    schemaVersion: 1, characterId: id, direction: 'east', cellSize: REDRAW_CELL,
    cycle: { frameCount, referenceFps: 10, stripAlpha: 'imagegen/v1/clean-alpha.png' },
  }));
  await mkdir(join(TEST_ROOT, 'sprites', id, 'walk'), { recursive: true });
  await writeFile(join(TEST_ROOT, 'sprites', id, 'walk', `${id}-walk-selection-v1.json`), JSON.stringify({
    schemaVersion: 1, kind: 'reviewed-directional-walk-selection', characterId: id, status: 'in-progress',
    directions: { east: { status: 'approved', runId: `${id}-redraw-east`, runManifest: manifestRel, approvedAt: 'v1' } },
  }));
  return `${id}-redraw-east`;
}

// An IMPORTED source-pipeline run (#2978): the importer copies manifests
// byte-for-byte (their hashes are pinned against the source), so every embedded
// path stays anchored at the SOURCE repo root — `stripPreview.path`,
// `postprocessManifest`, and the manifest's own `stripPath`. Readers must
// re-anchor at read time; left raw they resolve to
// `data/sprites/<id>/art-source/sprites/<id>/…`, which is inside the record dir
// (so the traversal gate passes) but does not exist.
// `anchorPaths: false` writes the same fixture with RECORD-relative paths, so a
// test can exercise manifest handling (absent / malformed) in isolation from the
// re-anchoring — otherwise a malformed-manifest assertion passes for the wrong
// reason on a reverted fix (the anchored path 404s and throws the same code).
async function characterWithImportedRun(id, { manifest = 'valid', anchorPaths = true } = {}) {
  await records.createRecord({ kind: 'character', name: 'Imported' }, id);
  const width = CELL * CELL_COLORS.length;
  const buf = Buffer.alloc(width * CELL * 4);
  for (let y = 0; y < CELL; y++) {
    for (let x = 0; x < width; x++) {
      buf.set(CELL_COLORS[Math.floor(x / CELL)], (y * width + x) * 4);
    }
  }
  const runDir = join(TEST_ROOT, 'sprites', id, 'runs', RUN_ID);
  await mkdir(join(runDir, 'generated'), { recursive: true });
  await sharp(buf, { raw: { width, height: CELL, channels: 4 } }).png()
    .toFile(join(runDir, 'generated', 'strip.png'));
  const anchored = (rel) => (anchorPaths ? `art-source/sprites/${id}/${rel}` : rel);
  const stripRel = `runs/${RUN_ID}/generated/strip.png`;
  const manifestRel = `runs/${RUN_ID}/generated/manifest.json`;
  if (manifest !== 'absent') {
    await writeFile(join(runDir, 'generated', 'manifest.json'), manifest === 'malformed'
      ? JSON.stringify({ schemaVersion: 1, stripPath: anchored(stripRel) }) // no cellSize, no frames
      : JSON.stringify({
        schemaVersion: 1,
        stripPath: anchored(stripRel),
        frameRate: 12,
        frameCount: 4,
        alignment: { cellSize: CELL },
        frames: PHASES4.map((phase, outputIndex) => ({ outputIndex, phase })),
      }));
  }
  await writeFile(join(runDir, 'animation-run.json'), JSON.stringify({
    schemaVersion: 1,
    id: RUN_ID,
    status: 'candidate',
    direction: 'east',
    postprocessManifest: anchored(manifestRel),
    // The importer's shape: `path`, not `stripPath`, and repo-anchored.
    stripPreview: {
      path: anchored(stripRel), frameCount: 4, fps: 12, cellWidth: CELL, cellHeight: CELL, row: 0, startColumn: 0,
    },
  }));
  return id;
}

beforeEach(() => {
  beforeAssetWrite = async () => {}; beforeScratchFrameWrite = async () => {}; bypassAdmission = false;
  runFfmpegProcess.mockClear();
  rmSync(join(TEST_ROOT, 'sprite-records.json'), { force: true });
});
afterAll(() => rmSync(TEST_ROOT, { recursive: true, force: true }));

describe('saveLoopTrim', () => {
  it('re-packs only the enabled cells with manifest-derived geometry and labels', async () => {
    const id = await characterWithRun(newId());
    const result = await saveLoopTrim(id, { runId: RUN_ID, enabledColumns: [0, 2, 3] });
    expect(result).toMatchObject({
      strip: 'walk/trims/east-loop-v001-strip.png',
      loop: 'walk/trims/east-loop-v001.gif',
      manifest: 'walk/trims/east-loop-v001.json',
      frameCount: 3,
      disabledFrameCount: 1,
    });
    const { data, info } = await sharp(join(TEST_ROOT, 'sprites', id, result.strip))
      .raw().toBuffer({ resolveWithObject: true });
    expect(info.width).toBe(CELL * 3);
    expect(info.height).toBe(CELL);
    const px = (x) => [...data.subarray(x * 4, x * 4 + 4)];
    expect(px(0)).toEqual(CELL_COLORS[0]);         // column 0
    expect(px(CELL)).toEqual(CELL_COLORS[2]);      // column 2 (1 disabled)
    expect(px(CELL * 2)).toEqual(CELL_COLORS[3]);  // column 3

    const manifest = JSON.parse(await readFile(join(TEST_ROOT, 'sprites', id, result.manifest), 'utf8'));
    expect(manifest).toMatchObject({
      kind: 'animation-loop-trim',
      status: 'candidate',
      runId: RUN_ID,
      sourceAtlasPath: `grok/${RUN_ID}/generated/strip.png`,
      row: 0,
      cellWidth: CELL,
      fps: 12, // derived from the run manifest's frameRate
      allAtlasColumns: [0, 1, 2, 3],
      enabledAtlasColumns: [0, 2, 3],
      disabledAtlasColumns: [1],
    });
    expect(manifest.selectedFrames).toEqual([
      { outputIndex: 0, atlasColumn: 0, sourceFrameIndex: 0, sourceFrameLabel: 'left-contact' },
      { outputIndex: 1, atlasColumn: 2, sourceFrameIndex: 2, sourceFrameLabel: 'left-passing' },
      { outputIndex: 2, atlasColumn: 3, sourceFrameIndex: 3, sourceFrameLabel: 'left-up' },
    ]);
    expect(manifest.sourceAtlasSha256).toMatch(/^[0-9a-f]{64}$/);
    // GIF encoded through the ffmpeg primitive with the manifest fps.
    const gifArgs = runFfmpegProcess.mock.calls[0][0].args;
    expect(gifArgs[gifArgs.indexOf('-framerate') + 1]).toBe('12');
  });

  it('versions successive trims and honors fps/slug overrides', async () => {
    const id = await characterWithRun(newId());
    await saveLoopTrim(id, { runId: RUN_ID, enabledColumns: [0, 1] });
    const second = await saveLoopTrim(id, { runId: RUN_ID, enabledColumns: [0, 1], fps: 6, slug: 'custom' });
    expect(second.strip).toBe('walk/trims/custom-v001-strip.png');
    const gifArgs = runFfmpegProcess.mock.calls[1][0].args;
    expect(gifArgs[gifArgs.indexOf('-framerate') + 1]).toBe('6');
    const third = await saveLoopTrim(id, { runId: RUN_ID, enabledColumns: [0, 1] });
    expect(third.strip).toBe('walk/trims/east-loop-v002-strip.png');
  });

  // The whole point of the vendor-neutral trim path: a direction whose art came
  // from the source pipeline's imagegen redraw (e.g. pioneer's east) has no
  // grok/ run behind it, yet its packed strip is trimmable all the same —
  // geometry now comes from the run's stripPreview, resolved layout-agnostically.
  it('trims an imagegen-redraw run resolved by stripPreview (no grok/ dir)', async () => {
    const id = newId();
    const runId = await characterWithRedrawRun(id, { frameCount: 6 });

    const result = await saveLoopTrim(id, { runId, enabledColumns: [0, 2, 4] });
    expect(result).toMatchObject({
      strip: 'walk/trims/east-loop-v001-strip.png',
      frameCount: 3,
      disabledFrameCount: 3,
    });
    const { data, info } = await sharp(join(TEST_ROOT, 'sprites', id, result.strip))
      .raw().toBuffer({ resolveWithObject: true });
    expect(info.width).toBe(REDRAW_CELL * 3);
    const px = (x) => [...data.subarray(x * 4, x * 4 + 4)];
    expect(px(0)).toEqual(REDRAW_COLORS[0]);           // column 0
    expect(px(REDRAW_CELL)).toEqual(REDRAW_COLORS[2]); // column 2
    expect(px(REDRAW_CELL * 2)).toEqual(REDRAW_COLORS[4]); // column 4

    const manifest = JSON.parse(await readFile(join(TEST_ROOT, 'sprites', id, result.manifest), 'utf8'));
    expect(manifest).toMatchObject({
      runId, // the redraw run id round-trips (not a walk-<dir>-<hex> shape)
      sourceAtlasPath: 'imagegen/v1/clean-alpha.png',
      fps: 10, // from the redraw cycle's referenceFps
      allAtlasColumns: [0, 1, 2, 3, 4, 5],
      enabledAtlasColumns: [0, 2, 4],
    });
    // No named gait phases on a redraw cycle → columns label numerically.
    expect(manifest.selectedFrames.map((f) => f.sourceFrameLabel)).toEqual(['0', '2', '4']);
  });

  // #2978: every path an imported run carries is anchored at the SOURCE repo
  // root. Before the fix, resolving `postprocessManifest` raw produced a
  // doubled non-existent path and 409'd RUN_MANIFEST_INVALID on every save —
  // the whole trim feature was dead for imported records.
  it('trims an imported run whose paths are all art-source/-anchored', async () => {
    const id = await characterWithImportedRun(newId());
    const result = await saveLoopTrim(id, { runId: RUN_ID, enabledColumns: [0, 2, 3] });
    expect(result).toMatchObject({ frameCount: 3, disabledFrameCount: 1 });

    const { data, info } = await sharp(join(TEST_ROOT, 'sprites', id, result.strip))
      .raw().toBuffer({ resolveWithObject: true });
    expect(info.width).toBe(CELL * 3);
    const px = (x) => [...data.subarray(x * 4, x * 4 + 4)];
    expect(px(0)).toEqual(CELL_COLORS[0]);
    expect(px(CELL)).toEqual(CELL_COLORS[2]);
    expect(px(CELL * 2)).toEqual(CELL_COLORS[3]);

    const manifest = JSON.parse(await readFile(join(TEST_ROOT, 'sprites', id, result.manifest), 'utf8'));
    // The trim records a RECORD-relative source path, not the source repo's.
    expect(manifest.sourceAtlasPath).toBe(`runs/${RUN_ID}/generated/strip.png`);
    // Manifest read successfully → real gait-phase labels, not numeric fallbacks.
    expect(manifest.selectedFrames.map((f) => f.sourceFrameLabel))
      .toEqual(['left-contact', 'left-passing', 'left-up']);
  });

  // Absent vs. malformed must NOT collapse: a missing manifest file is a
  // degraded-but-trimmable run (stripPreview carries the geometry), while a
  // manifest that exists but is inconsistent is real corruption.
  it('falls back to stripPreview when the packaged manifest file is absent', async () => {
    const id = await characterWithImportedRun(newId(), { manifest: 'absent' });
    const result = await saveLoopTrim(id, { runId: RUN_ID, enabledColumns: [0, 1] });
    expect(result).toMatchObject({ frameCount: 2, disabledFrameCount: 2 });
    const manifest = JSON.parse(await readFile(join(TEST_ROOT, 'sprites', id, result.manifest), 'utf8'));
    expect(manifest.sourceAtlasPath).toBe(`runs/${RUN_ID}/generated/strip.png`);
    // No manifest → no phase labels; columns label numerically.
    expect(manifest.selectedFrames.map((f) => f.sourceFrameLabel)).toEqual(['0', '1']);
  });

  // Record-relative on purpose: the manifest is genuinely READ here (the path
  // resolves), so the throw can only come from the malformed-content guard — not
  // from a 404 the way an anchored path would on an unfixed reader. That isolates
  // this assertion to the absent-vs-malformed split it names.
  it('still rejects a manifest that exists but is inconsistent', async () => {
    const id = await characterWithImportedRun(newId(), { manifest: 'malformed', anchorPaths: false });
    await expect(saveLoopTrim(id, { runId: RUN_ID, enabledColumns: [0, 1] }))
      .rejects.toMatchObject({ code: 'RUN_MANIFEST_INVALID' });
    // The throw must be terminal — no half-written trim artifacts left behind.
    await expect(readFile(join(TEST_ROOT, 'sprites', id, 'walk/trims/east-loop-v001.json'), 'utf8'))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects unknown runs, unpackaged runs, and out-of-strip columns', async () => {
    const id = await characterWithRun(newId());
    await expect(saveLoopTrim(id, { runId: 'walk-east-deadbeef', enabledColumns: [0, 1] }))
      .rejects.toMatchObject({ code: 'RUN_NOT_FOUND' });
    await expect(saveLoopTrim(id, { runId: RUN_ID, enabledColumns: [0, 9] }))
      .rejects.toMatchObject({ code: 'TRIM_COLUMNS_INVALID' });
    const runDir = join(TEST_ROOT, 'sprites', id, 'grok', RUN_ID);
    await writeFile(join(runDir, 'animation-run.json'), JSON.stringify({
      schemaVersion: 1, id: RUN_ID, status: 'queued', direction: 'east',
    }));
    await expect(saveLoopTrim(id, { runId: RUN_ID, enabledColumns: [0, 1] }))
      .rejects.toMatchObject({ code: 'RUN_NOT_CANDIDATE' });
  });
});

const { acquireBackupSnapshotCut } = await import('../../lib/backupSnapshotBoundary.js');
const backupDeferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const backupSettle = () => new Promise(resolve => setImmediate(resolve));

describe('trim backup publication', () => {
  it('keeps strip, GIF and manifest behind an open cut', async () => {
    const id = await characterWithRun(newId());
    const release = await acquireBackupSnapshotCut();
    const writes = []; beforeAssetWrite = async path => { writes.push(path); };
    const work = saveLoopTrim(id, { runId: RUN_ID, enabledColumns: [0, 1] });
    try { await backupSettle(); await backupSettle(); expect(writes).toEqual([]); }
    finally { release(); }
    const result = await work;
    expect(await readFile(join(TEST_ROOT, 'sprites', id, result.loop), 'utf8')).toBe('GIF89a-stub');
  });
  it('drains the real strip and GIF writes through their manifest commit', async () => {
    const id = await characterWithRun(newId());
    const reached = backupDeferred(); const commit = backupDeferred();
    beforeAssetWrite = async path => { if (dirname(path) === join(TEST_ROOT, 'sprites', id, 'walk', 'trims') && path.endsWith('.json')) { reached.resolve(); await commit.promise; } };
    const work = saveLoopTrim(id, { runId: RUN_ID, enabledColumns: [0, 1] });
    await Promise.race([reached.promise, work.then(() => { throw new Error('missed trim seam'); })]);
    let ready = false; const cut = acquireBackupSnapshotCut().then(release => { ready = true; return release; });
    try { await backupSettle(); expect(ready).toBe(false); } finally { commit.resolve(); }
    const result = await work; const release = await cut;
    try {
      const manifest = JSON.parse(await readFile(join(TEST_ROOT, 'sprites', id, result.manifest), 'utf8'));
      expect(await readFile(join(TEST_ROOT, 'sprites', id, manifest.gifPath), 'utf8')).toBe('GIF89a-stub');
      expect(await readFile(join(TEST_ROOT, 'sprites', id, manifest.stripPath))).toBeTruthy();
    } finally { release(); }
  });
  it('negative control exposes a manifest absent from the earlier copied trim files', async () => {
    const id = await characterWithRun(newId()); bypassAdmission = true;
    const copiedTrimPaths = await readdir(join(TEST_ROOT, 'sprites', id, 'walk/trims')).catch(err => { if (err.code === 'ENOENT') return []; throw err; });
    const release = await acquireBackupSnapshotCut();
    try {
      const result = await saveLoopTrim(id, { runId: RUN_ID, enabledColumns: [0, 1] });
      const manifest = JSON.parse(await readFile(join(TEST_ROOT, 'sprites', id, result.manifest), 'utf8'));
      expect(copiedTrimPaths).not.toContain(manifest.stripPath.split('/').at(-1));
      expect(copiedTrimPaths).not.toContain(manifest.gifPath.split('/').at(-1));
    } finally { release(); }
  });
});

describe('saveLoopTrim scratch cleanup', () => {
  // encodeTrimGif's scratch dir is a tmpdir mkdtemp; capture it from the frame writes.
  it('removes the scratch frame dir when a frame write throws mid-loop', async () => {
    const id = await characterWithRun(newId());
    const dirs = new Set();
    beforeScratchFrameWrite = async path => {
      if (!/frame-\d+\.png$/.test(path)) return;
      dirs.add(dirname(path));
      if (path.endsWith('frame-001.png')) throw new Error('ENOSPC: simulated disk full');
    };
    await expect(saveLoopTrim(id, { runId: RUN_ID, enabledColumns: [0, 1, 2] }))
      .rejects.toThrow('ENOSPC');
    expect(dirs.size).toBe(1);
    for (const dir of dirs) expect(existsSync(dir)).toBe(false);
  });
  it('removes the scratch frame dir and keeps GIF_ENCODE_FAILED when ffmpeg reports failure', async () => {
    const id = await characterWithRun(newId());
    const dirs = new Set();
    beforeScratchFrameWrite = async path => { if (/frame-\d+\.png$/.test(path)) dirs.add(dirname(path)); };
    runFfmpegProcess.mockResolvedValueOnce({ ok: false, reason: 'boom' });
    await expect(saveLoopTrim(id, { runId: RUN_ID, enabledColumns: [0, 1] }))
      .rejects.toMatchObject({ code: 'GIF_ENCODE_FAILED' });
    expect(dirs.size).toBe(1);
    for (const dir of dirs) expect(existsSync(dir)).toBe(false);
  });
});
