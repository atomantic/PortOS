import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createWriteStream } from 'node:fs';
import { mkdtemp, mkdir, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

vi.mock('./hfToken.js', () => ({ getHfToken: async () => null }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal();
  return { ...fs, createWriteStream: vi.fn(fs.createWriteStream) };
});

const realFs = await vi.importActual('node:fs');

const { sweepOrphanedDownloadPartials, collectPartialSweepDirs } = await import('./orphanedPartialGc.js');
const { createDownloadSlot } = await import('../lib/downloadPreflight.js');
const { hubPresetFile } = await import('./specDecodeModels.js');
const { mkserveCheckpointsDir, mkserveInstallPaths } = await import('./mkserveRuntimeInstall.js');
const { splashRoot } = await import('./splashManagedRuntime.js');
const { SPEC_DECODE_PRESETS } = await import('../lib/specDecodePresets.js');
const { downloadSlotstreamModel, _resetSlotstreamDownloadsForTests } = await import('./slotstreamModelManager.js');

const REPO = 'mlx-community/Qwen3-30B-A3B-4bit';
const DIR_NAME = 'mlx-community__Qwen3-30B-A3B-4bit';
const SHARD = 'S'.repeat(4096);

const ANCIENT = Date.now() - 30 * 24 * 60 * 60 * 1000;

let sweepDir;

beforeEach(async () => {
  sweepDir = await mkdtemp(join(tmpdir(), 'partial-gc-'));
  _resetSlotstreamDownloadsForTests();
});

afterEach(async () => {
  await rm(sweepDir, { recursive: true, force: true });
  vi.mocked(createWriteStream).mockReset().mockImplementation(realFs.createWriteStream);
  vi.unstubAllGlobals();
});

const writeAgedPartial = async (path) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, 'leftover');
  await utimes(path, new Date(ANCIENT), new Date(ANCIENT));
};

describe('sweepOrphanedDownloadPartials', () => {
  it('unlinks an abandoned partial nobody is downloading', async () => {
    await writeAgedPartial(join(sweepDir, 'weights.gguf.partial'));
    expect(await sweepOrphanedDownloadPartials({ dirs: [sweepDir] })).toMatchObject({ deleted: 1 });
    expect(await readdir(sweepDir)).toEqual([]);
  });

  // The regression this uniquely catches: the sweep used to consult one
  // `isXDownloadInFlight` clause per runtime, so a runtime whose clause nobody
  // added had its live transfer unlinked mid-write. This proves the shared
  // predicate covers a slot the GC never names.
  it('protects a shard a live Slotstream download is writing, without naming Slotstream', async () => {
    const shardPartial = join(sweepDir, DIR_NAME, 'model.safetensors.partial');
    // Observe the real write callback: file creation or byte-count progress
    // can arrive before the write finishes and resets the mtime we age below.
    const firstWrite = new Promise((resolve, reject) => {
      vi.mocked(createWriteStream).mockImplementationOnce((path, options) => {
        expect(path).toBe(shardPartial);
        const stream = realFs.createWriteStream(path, options);
        const write = stream.write.bind(stream);
        stream.write = (chunk, encoding, callback) => {
          if (typeof encoding === 'function') {
            callback = encoding;
            encoding = undefined;
          }
          return write(chunk, encoding, (error) => {
            callback?.(error);
            if (error) reject(error);
            else resolve();
          });
        };
        stream.once('error', reject);
        return stream;
      });
    });
    let release;
    const gate = new Promise((r) => { release = r; });
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      const href = String(url);
      if (href.startsWith('https://huggingface.co/api/models/')) {
        return new Response(JSON.stringify({
          id: REPO,
          siblings: [{ rfilename: 'model.safetensors', lfs: { size: SHARD.length } }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(SHARD.slice(0, 512)));
          gate.then(() => controller.error(new Error('aborted')));
        },
      });
      return new Response(body, { status: 200, headers: { 'content-length': String(SHARD.length) } });
    }));

    const download = downloadSlotstreamModel({ model: REPO, cacheDir: sweepDir });
    try {
      await Promise.race([firstWrite, download.then((result) => {
        throw new Error(`Download settled before its first write: ${JSON.stringify(result)}`);
      })]);
      expect(await readdir(join(sweepDir, DIR_NAME))).toContain('model.safetensors.partial');
      // Age it past the gate so ONLY the in-flight protection can save it.
      await utimes(shardPartial, new Date(ANCIENT), new Date(ANCIENT));

      expect(await sweepOrphanedDownloadPartials({ dirs: [sweepDir] }))
        .toMatchObject({ deleted: 0, keptProtected: 1 });
      expect(await readdir(join(sweepDir, DIR_NAME))).toContain('model.safetensors.partial');
    } finally {
      release();
      await download;
    }
  });
});

describe('collectPartialSweepDirs', () => {
  it('names the PortOS hub snapshot, mkserve checkpoints and Splash cache', async () => {
    const dirs = await collectPartialSweepDirs();
    const shipped = SPEC_DECODE_PRESETS.flatMap((p) => ['model', 'draft'].map((r) => p[r]?.repo)).find(Boolean);
    expect(dirs).toContain(dirname(hubPresetFile(shipped, 'placeholder')));
    expect(dirs).toContain(mkserveCheckpointsDir());
    expect(dirs).toContain(splashRoot());
    // The sweep names the portos snapshot only, never the whole hub cache.
    expect(dirs.filter((d) => d.endsWith(join('snapshots', 'portos'))).length).toBeGreaterThan(0);
    expect(mkserveInstallPaths('a'.repeat(40), 'b'.repeat(40)).weights.startsWith(mkserveCheckpointsDir())).toBe(true);
  });
});

describe('protecting a destination outside the claim key', () => {
  it('reaps an aged hub-cache partial but spares the one a live claim protects', async () => {
    const slots = createDownloadSlot({ codePrefix: 'TEST' });
    const live = join(sweepDir, 'snapshots', 'portos', 'live.gguf');
    const dead = join(sweepDir, 'snapshots', 'portos', 'dead.gguf');
    for (const dest of [live, dead]) {
      await writeAgedPartial(`${dest}.partial`);
      await writeFile(`${dest}.partial.etag`, 'etag');
    }
    const claim = slots.claim(join('models', 'live.gguf'));
    claim.protect(live);
    try {
      expect(await sweepOrphanedDownloadPartials({ dirs: [sweepDir] }))
        .toMatchObject({ deleted: 1, keptProtected: 1 });
      expect((await readdir(join(sweepDir, 'snapshots', 'portos'))).sort())
        .toEqual(['live.gguf.partial', 'live.gguf.partial.etag']);
    } finally {
      claim.release();
      slots.reset();
    }
    expect(await sweepOrphanedDownloadPartials({ dirs: [sweepDir] })).toMatchObject({ deleted: 1 });
  });

  it('protects every partial under a claimed directory key (mkserve checkpoints)', async () => {
    const slots = createDownloadSlot({ codePrefix: 'TEST' });
    const weights = join(sweepDir, 'checkpoints', 'rev');
    await writeAgedPartial(join(weights, 'model.safetensors.partial'));
    const claim = slots.claim(weights);
    try {
      expect(await sweepOrphanedDownloadPartials({ dirs: [sweepDir] })).toMatchObject({ deleted: 0, keptProtected: 1 });
    } finally {
      claim.release();
      slots.reset();
    }
    expect(await sweepOrphanedDownloadPartials({ dirs: [sweepDir] })).toMatchObject({ deleted: 1 });
  });
});
