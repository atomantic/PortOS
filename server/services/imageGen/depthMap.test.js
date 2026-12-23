import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const fakeRuntime = vi.hoisted(() => ({
  paths: { venvDir: '/nonexistent/venv', fallbackVenvDir: '/nonexistent/fallback' },
  availablePython: vi.fn(() => '/venv/bin/python'),
  isRuntimeReady: vi.fn(async () => true),
  install: vi.fn(async () => ({ ok: true })),
  cancelInstall: vi.fn(),
  isInstallInFlight: () => false,
  getRuntimeIssue: () => null,
  getLastInstallFailure: () => null,
}));
const sidecar = vi.hoisted(() => ({ runs: [] }));

vi.mock('../offlinePythonRuntime.js', () => ({ createOfflinePythonRuntime: () => fakeRuntime }));
vi.mock('../../lib/runtimeEnv.js', async (original) => ({ ...await original(), usesInstallSidecars: () => true }));
vi.mock('../../lib/hfCache.js', () => ({ findCachedRepoFiles: vi.fn(async () => ['/hf/snapshot/config.json', '/hf/snapshot/model.safetensors']) }));
vi.mock('../../lib/sidecarProcess.js', async (original) => ({
  ...await original(),
  // Stand-in for scripts/ml/run_depth_map.py: a left-to-right ramp at the requested output size.
  runSidecarProcess: vi.fn(async ({ args }) => {
    const arg = (name) => args[args.indexOf(name) + 1];
    sidecar.runs.push(args);
    const width = Number(arg('--output-width'));
    const height = Number(arg('--output-height'));
    const out = Buffer.alloc(width * height * 2);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) out.writeUInt16LE(Math.round((x / (width - 1)) * 65535), (y * width + x) * 2);
    writeFileSync(arg('--output'), out);
    return { ok: true, stdout: `RESULT:${JSON.stringify({ ok: true, device: 'cpu' })}\n` };
  }),
}));

const { checkDepthMap, resolveDepthMap } = await import('./depthMap.js');

const dir = mkdtempSync(join(tmpdir(), 'depth-map-test-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const image = join(dir, 'concept.png');
const goodDepth = join(dir, 'good-depth.png');
const coloredDepth = join(dir, 'colored-depth.png');
const flatDepth = join(dir, 'flat-depth.png');
const squareDepth = join(dir, 'square-depth.png');

const gradient = (width, height, rgb = (v) => [v, v, v]) => {
  const data = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set(rgb(Math.round((y / (height - 1)) * 255)), (y * width + x) * 3);
  }
  return sharp(data, { raw: { width, height, channels: 3 } });
};

await gradient(400, 300, (v) => [v, 255 - v, 80]).png().toFile(image);
// Same aspect ratio, another size: image models round their output sizes.
await gradient(200, 150).png().toFile(goodDepth);
await gradient(200, 150, (v) => [v, 40, 255 - v]).png().toFile(coloredDepth);
await sharp({ create: { width: 200, height: 150, channels: 3, background: '#777' } }).png().toFile(flatDepth);
await gradient(200, 200).png().toFile(squareDepth);

beforeEach(() => {
  sidecar.runs.length = 0;
  fakeRuntime.install.mockClear();
});

describe('checkDepthMap', () => {
  it('accepts a grayscale map that lines up with the image', async () => {
    expect(await checkDepthMap({ imagePath: image, depthPath: goodDepth })).toMatchObject({ ok: true, reasons: [] });
  });

  it.each([
    ['a colored render', coloredDepth, /in color/],
    ['a flat map', flatDepth, /nearly flat/],
    ['a different aspect ratio', squareDepth, /do not line up/],
  ])('rejects %s', async (_label, depthPath, reason) => {
    const result = await checkDepthMap({ imagePath: image, depthPath });
    expect(result.ok).toBe(false);
    expect(result.reasons.join(' ')).toMatch(reason);
  });
});

describe('resolveDepthMap', () => {
  it('keeps a passing image-model map, written as 16-bit grayscale at the image size', async () => {
    const outPath = join(dir, 'out-image-model.png');
    const result = await resolveDepthMap({ imagePath: image, outPath, source: 'image-model', candidatePath: goodDepth });
    expect(result).toMatchObject({ ok: true, source: 'image-model', provenance: { source: 'image-model' } });
    expect(sidecar.runs).toHaveLength(0);
    expect(await sharp(outPath).metadata()).toMatchObject({ width: 400, height: 300, depth: 'ushort', channels: 1 });
  });

  it('falls back to the local model when the image-model map fails, and records why', async () => {
    const outPath = join(dir, 'out-fallback.png');
    const result = await resolveDepthMap({ imagePath: image, outPath, source: 'image-model', candidatePath: coloredDepth });
    expect(result).toMatchObject({ ok: true, source: 'local', provenance: { source: 'local', requested: 'image-model', device: 'cpu' } });
    expect(result.provenance.fallbackReasons.join(' ')).toMatch(/in color/);
    const args = sidecar.runs[0];
    // The model sees the image at its patch-aligned input size; the map comes back at the image size.
    expect(args.slice(args.indexOf('--input-width'), args.indexOf('--input-width') + 4)).toEqual(['--input-width', '518', '--input-height', '392']);
    expect(await sharp(outPath).metadata()).toMatchObject({ width: 400, height: 300, depth: 'ushort', channels: 1 });
    const { channels: [stats] } = await sharp(outPath).stats();
    expect(stats.min).toBe(0);
    expect(stats.max).toBe(65535);
  });

  it('runs the local model when the image model returned no map', async () => {
    const result = await resolveDepthMap({ imagePath: image, outPath: join(dir, 'out-missing.png'), source: 'image-model' });
    expect(result).toMatchObject({ ok: true, source: 'local', provenance: { fallbackReasons: ['The image model returned no depth map.'] } });
  });

  it('goes straight to the local model when the project picks it, ignoring a candidate', async () => {
    const result = await resolveDepthMap({ imagePath: image, outPath: join(dir, 'out-local.png'), source: 'local', candidatePath: goodDepth });
    expect(result).toMatchObject({ ok: true, source: 'local', provenance: { requested: 'local' } });
    expect(result.provenance.fallbackReasons).toBeUndefined();
  });

  it('installs the local runtime on first use and reports an install failure', async () => {
    fakeRuntime.isRuntimeReady.mockResolvedValueOnce(false);
    fakeRuntime.install.mockResolvedValueOnce({ ok: false, code: 'depth-map-python-unavailable' });
    const result = await resolveDepthMap({ imagePath: image, outPath: join(dir, 'out-fail.png'), source: 'local' });
    expect(fakeRuntime.install).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ ok: false, code: 'depth-map-python-unavailable' });
    expect(sidecar.runs).toHaveLength(0);
  });
});
