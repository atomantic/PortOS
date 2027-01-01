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

const { estimateDepthLocal, checkSurfaceMap } = await import('./depthMap.js');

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

// Synthetic inset silhouette (head, torso and legs) on neutral solid or alpha background.
async function silhouette(file, { width = 120, height = 180, type = 'source', scale = 1, offset = 0, alpha = false, textured = false, highKey = false } = {}) {
  const pixels = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const u = (x / width - .5 - offset) / scale + .5;
      const v = (y / height - .5) / scale + .5;
      const foreground = (Math.abs(u - .5) < .12 && v > .12 && v < .28)
        || (Math.abs(u - .5) < .23 && v >= .27 && v < .58)
        || (u > .31 && u < .45 || u > .55 && u < .69) && v >= .58 && v < .86;
      const rgb = type === 'mask' ? (foreground ? [255,255,255] : [0,0,0])
        : type === 'normals' ? (foreground ? [52,128,229] : [128,128,255])
          : foreground && !(highKey && v < .58) ? [55, 65, 90] : textured ? [(x*31+y*13)%255,(x*7+y*19)%255,(x*11+y*3)%255] : [220,220,220];
      pixels.set([...rgb, alpha && !foreground ? 0 : 255], (y*width+x)*4);
    }
  }
  await sharp(pixels, { raw: { width, height, channels: 4 } }).png().toFile(file);
  return file;
}

describe('checkSurfaceMap registration', () => {
  it.each(['mask', 'normals'])('rejects a same-aspect zoomed / cropped %s even when format passes', async (type) => {
    const source = await silhouette(join(dir, 'source-inset.png'), { alpha: true });
    const map = await silhouette(join(dir, `crop-${type}.png`), { type, scale: 1.7 });
    const result = await checkSurfaceMap({ type, imagePath: source, mapPath: map });
    expect(result.ok).toBe(true);
    expect(result.registration).toMatchObject({ status: 'mismatch', reasons: [expect.stringContaining('outline disagrees')] });
    // Where each outline sits in its own frame: the map runs past the head and feet the source keeps inside.
    const { source: [, , sourceTop, sourceBottom], map: [, , mapTop, mapBottom] } = result.registration.evidence;
    expect([sourceTop, sourceBottom]).toEqual([expect.closeTo(.12, 1), expect.closeTo(.86, 1)]);
    expect([mapTop, mapBottom]).toEqual([0, 1]);
  });

  it.each(['mask', 'normals'])('accepts lower-resolution registered %s with the complete subject frame', async (type) => {
    const source = await silhouette(join(dir, 'source-alpha.png'), { alpha: true });
    const map = await silhouette(join(dir, `aligned-${type}.png`), { type, width: 60, height: 90 });
    expect(await checkSurfaceMap({ type, imagePath: source, mapPath: map })).toMatchObject({ ok: true, registration: { status: 'aligned' } });
  });

  it.each(['mask', 'normals'])('keeps a correctly aligned %s advisory when pale source foreground blends into its opaque backdrop', async (type) => {
    const source = await silhouette(join(dir, 'high-key.png'), { highKey: true });
    const map = await silhouette(join(dir, `high-key-${type}.png`), { type });
    expect(await checkSurfaceMap({ type, imagePath: source, mapPath: map })).toMatchObject({
      ok: true, registration: { status: 'uncertain', reasons: [expect.stringContaining('foreground that matches its background')] },
    });
  });

  it('detects horizontal shift and wrong aspect without interpreting opaque textured reference as ground truth', async () => {
    const source = await silhouette(join(dir, 'source-solid.png'));
    const shifted = await silhouette(join(dir, 'shifted.png'), { type: 'mask', offset: .22 });
    const shiftedNormals = await silhouette(join(dir, 'shifted-normal.png'), { type: 'normals', offset: .22 });
    const wide = await silhouette(join(dir, 'wide.png'), { type: 'mask', width: 180 });
    const textured = await silhouette(join(dir, 'textured.png'), { textured: true });
    expect(await checkSurfaceMap({ type: 'mask', imagePath: source, mapPath: shifted })).toMatchObject({ ok: true, registration: { status: 'mismatch' } });
    expect(await checkSurfaceMap({ type: 'normals', imagePath: source, mapPath: shiftedNormals })).toMatchObject({ ok: true, registration: { status: 'mismatch' } });
    expect(await checkSurfaceMap({ type: 'mask', imagePath: source, mapPath: wide })).toMatchObject({ ok: false, registration: { status: 'mismatch' } });
    expect(await checkSurfaceMap({ type: 'mask', imagePath: textured, mapPath: shifted })).toMatchObject({ registration: { status: 'uncertain' } });
  });

  it('reports a fully transparent source as uncertain, without outline evidence', async () => {
    const source = join(dir, 'clear.png');
    await sharp({ create: { width: 120, height: 180, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toFile(source);
    const map = await silhouette(join(dir, 'clear-mask.png'), { type: 'mask' });
    const { ok, registration } = await checkSurfaceMap({ type: 'mask', imagePath: source, mapPath: map });
    expect(ok).toBe(true);
    expect(registration).toEqual({ status: 'uncertain', method: 'normalized-frame-v1', reasons: [expect.stringContaining('no reliable isolated foreground contour')] });
  });

  it('does not infer depth silhouette from gray intensity or an opaque alpha plane', async () => {
    const source = await silhouette(join(dir, 'depth-source.png'));
    const map = join(dir, 'gray-depth.png');
    await gradient(120, 180).png().toFile(map);
    expect(await checkSurfaceMap({ type: 'depth', imagePath: source, mapPath: map })).toMatchObject({ registration: { status: 'uncertain' } });
  });
});
