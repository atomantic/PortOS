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
  invalidateCache: vi.fn(),
  markRuntimeVerified: vi.fn(),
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

const { estimateDepthLocal } = await import('./depthMap.js');

const dir = mkdtempSync(join(tmpdir(), 'depth-map-test-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const image = join(dir, 'concept.png');

const gradient = (width, height, rgb = (v) => [v, v, v]) => {
  const data = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set(rgb(Math.round((y / (height - 1)) * 255)), (y * width + x) * 3);
  }
  return sharp(data, { raw: { width, height, channels: 3 } });
};

await gradient(400, 300, (v) => [v, 255 - v, 80]).png().toFile(image);

beforeEach(() => {
  sidecar.runs.length = 0;
  fakeRuntime.install.mockClear();
  fakeRuntime.isRuntimeReady.mockReset();
  fakeRuntime.isRuntimeReady.mockResolvedValue(true);
});

describe('estimateDepthLocal', () => {
  it('passes patch-aligned model input sizing and writes a normalized 16-bit grayscale PNG at the image size', async () => {
    const outPath = join(dir, 'out-local.png');
    const result = await estimateDepthLocal({ imagePath: image, outPath });
    expect(result).toEqual({ ok: true, path: outPath, width: 400, height: 300, device: 'cpu' });
    expect(sidecar.runs).toHaveLength(1);
    const args = sidecar.runs[0];
    // The model sees the image at its patch-aligned input size; the map comes back at the image size.
    expect(args.slice(args.indexOf('--model-dir'), args.indexOf('--model-dir') + 2)).toEqual(['--model-dir', '/hf/snapshot']);
    expect(args.slice(args.indexOf('--input-width'), args.indexOf('--input-width') + 4)).toEqual(['--input-width', '518', '--input-height', '392']);
    expect(args.slice(args.indexOf('--output-width'), args.indexOf('--output-width') + 4)).toEqual(['--output-width', '400', '--output-height', '300']);
    expect(await sharp(outPath).metadata()).toMatchObject({ width: 400, height: 300, depth: 'ushort', channels: 1 });
    const { channels: [stats] } = await sharp(outPath).stats();
    expect(stats.min).toBe(0);
    expect(stats.max).toBe(65535);
  });

  it('installs the local runtime on demand before estimating when not yet ready', async () => {
    fakeRuntime.isRuntimeReady.mockResolvedValueOnce(false);
    const outPath = join(dir, 'out-on-demand.png');
    const result = await estimateDepthLocal({ imagePath: image, outPath });
    expect(fakeRuntime.install).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ ok: true, path: outPath, width: 400, height: 300, device: 'cpu' });
    expect(sidecar.runs).toHaveLength(1);
  });

  it('installs the local runtime on first use and reports an install failure', async () => {
    fakeRuntime.isRuntimeReady.mockResolvedValueOnce(false);
    fakeRuntime.install.mockResolvedValueOnce({ ok: false, code: 'depth-map-python-unavailable' });
    const result = await estimateDepthLocal({ imagePath: image, outPath: join(dir, 'out-fail.png') });
    expect(fakeRuntime.install).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ ok: false, code: 'depth-map-python-unavailable' });
    expect(sidecar.runs).toHaveLength(0);
  });
});
