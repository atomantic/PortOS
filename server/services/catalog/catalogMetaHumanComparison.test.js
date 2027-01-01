import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { CAST_METAHUMAN_BUILD_STALE } from '../../lib/catalog/catalogMetaHumanBuildContract.js';
import { CAST_COMPARISON_RECEIPT, CAST_COMPARISON_SHEET, canonicalComparisonRows, prepareCastMetaHumanComparison } from './catalogMetaHumanComparison.js';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const pixel = (width, height, background) => sharp({ create: { width, height, channels: 3, background } }).png().toBuffer();
const staged = (mediaKey, file, sha256, view, kind = 'reference') => ({ mediaKey, file, sha256, kind, ...(view && { view: { slot: view } }) });
let directory, manifest, check, deps;
const manifestSha256 = 'a'.repeat(64);
const prepare = opts => prepareCastMetaHumanComparison({ directory, manifest, manifestSha256 }, { deps, pollMs: 0, ...opts });

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'cast-comparison-fixture-'));
  const front = await pixel(100, 200, '#ff0000');
  const side = await pixel(80, 200, '#00ff00');
  const face = await pixel(100, 100, '#ffff00');
  const render = await pixel(512, 512, '#0000ff');
  for (const [name, content] of Object.entries({ 'front.png': front, 'side.png': side, 'portrait.png': face, 'render.png': render })) {
    await writeFile(join(directory, name), content);
  }
  manifest = {
    runId: 'example-run', castIngredientId: 'example-cast', base: { avatarId: 'selected-current', revision: 'current-revision', sha256: 'b'.repeat(64), file: 'base.glb' },
    refinement: { avatarId: 'selected-current', builtFrom: { front: 'old.png' }, rootAvatarId: 'older-model' },
    builtFrom: { front: 'current-front', side: 'current-side' },
    references: [
      staged('old.png', 'old.png', 'old', 'front'),
      staged('current-front', 'front.png', sha(front), 'front'),
      staged('current-side', 'side.png', sha(side), 'side'),
      staged('canonical-portrait', 'portrait.png', sha(face), null, 'portrait'),
      staged('inspiration', 'extra.png', 'extra'),
    ],
    maps: [{ mediaKey: 'unrelated-map' }],
  };
  check = { id: 'example-check', status: 'done', input: { sha256: manifest.base.sha256, runId: manifest.runId, manifestSha256 },
    previews: ['front', 'side', 'face'].map(view => ({ file: `${view}.png`, view, sha256: sha(render) })),
    recipe: { views: ['front', 'side', 'face'], size: 512 }, report: { faceFraming: 'head-bone' }, tool: { name: 'Blender' }, driver: { sha256: 'c'.repeat(64) } };
  deps = { start: vi.fn(async () => check), get: vi.fn(async () => check),
    preview: vi.fn(async () => join(directory, 'render.png')), cancel: vi.fn(async () => true) };
});

afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

describe('Cast refinement comparison evidence', () => {
  it('renders only exact selected GLB and canonical current views/portrait, assembling a genuine labeled grid without cropping sources', async () => {
    expect(canonicalComparisonRows(manifest).map(row => row.reference.mediaKey)).toEqual(['current-front', 'current-side', 'canonical-portrait']);
    const receipt = await prepare();
    expect(receipt).toMatchObject({ status: 'ready', model: { avatarId: 'selected-current', revision: 'current-revision' },
      rows: [{ view: 'front', source: { mediaKey: 'current-front' } }, { view: 'side', source: { mediaKey: 'current-side' } }, { view: 'face', source: { mediaKey: 'canonical-portrait' } }],
      nativeCheck: { id: check.id, faceFraming: 'head-bone' }, manifestSha256 });
    expect(deps.start).toHaveBeenCalledWith({ root: directory, name: 'base.glb', input: {
      kind: 'cast-metahuman-comparison', runId: 'example-run', castIngredientId: 'example-cast', manifestSha256,
    } }, { views: ['front', 'side', 'face'], expressions: [], size: 512 });
    const sheet = await readFile(join(directory, CAST_COMPARISON_SHEET));
    expect(sha(sheet)).toBe(receipt.sha256);
    expect(await sharp(sheet).metadata()).toMatchObject({ width: 1060, height: 1698, format: 'png' });
    const { data, info } = await sharp(sheet).raw().toBuffer({ resolveWithObject: true });
    const at = (x, y) => [...data.subarray((y * info.width + x) * info.channels, (y * info.width + x) * info.channels + 3)];
    expect(at(268, 300)).toEqual([255, 0, 0]);
    expect(at(20, 300)).toEqual([35, 41, 52]); // image fits, not cropped/stretched to a square
    expect(at(792, 300)).toEqual([0, 0, 255]);
    expect(at(268, 860)).toEqual([0, 255, 0]);
    expect(JSON.parse(await readFile(join(directory, CAST_COMPARISON_RECEIPT)))).toEqual(receipt);
    if (process.platform !== 'win32') expect((await stat(join(directory, CAST_COMPARISON_SHEET))).mode & 0o222).toBe(0);
  });

  it('records native unavailability, changed snapshot or invalid render honestly; a retry removes the old sheet', async () => {
    await prepare();
    deps.start.mockRejectedValueOnce(new Error('Blender is not available in trusted local mode'));
    expect(await prepare()).toMatchObject({ status: 'unavailable', reason: 'Blender is not available in trusted local mode' });
    await expect(stat(join(directory, CAST_COMPARISON_SHEET))).rejects.toMatchObject({ code: 'ENOENT' });
    deps.start.mockResolvedValueOnce({ ...check, input: { ...check.input, sha256: 'wrong-model' } });
    expect(await prepare()).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('selected model snapshot') });
    await writeFile(join(directory, 'render.png'), await pixel(512, 512, '#abcdef'));
    expect(await prepare()).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('changed') });
    expect(JSON.parse(await readFile(join(directory, CAST_COMPARISON_RECEIPT))).status).toBe('unavailable');
  });


  it('omits an unsupported face estimate and records how native framing was determined', async () => {
    deps.start.mockResolvedValueOnce({ ...check, report: { faceFraming: 'top-of-model' } });
    const receipt = await prepare();
    expect(receipt).toMatchObject({ status: 'ready', rows: [{ view: 'front' }, { view: 'side' }],
      omitted: [{ view: 'face', reason: expect.stringContaining('estimated face crop') }],
      nativeCheck: { faceFraming: 'top-of-model' },
    });
    expect(deps.preview).not.toHaveBeenCalledWith(check.id, 'face.png');
    expect(await sharp(await readFile(join(directory, CAST_COMPARISON_SHEET))).metadata()).toMatchObject({ width: 1060, height: 1136 });
  });

  it('cancels a known active check on polling failure or timeout and late admission on start timeout', async () => {
    const queued = { id: check.id, status: 'queued' };
    deps.start.mockResolvedValueOnce(queued);
    deps.get.mockRejectedValueOnce(new Error('Check polling failed'));
    expect(await prepare()).toMatchObject({ status: 'unavailable', reason: 'Check polling failed' });
    expect(deps.cancel).toHaveBeenCalledWith(check.id);
    deps.cancel.mockClear();
    deps.start.mockResolvedValueOnce(queued);
    deps.get.mockImplementationOnce(() => new Promise(() => {}));
    expect(await prepare({ maxWaitMs: 20 })).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('preparation window') });
    expect(deps.cancel).toHaveBeenCalledWith(check.id);
    deps.cancel.mockClear();
    let admit;
    deps.start.mockImplementationOnce(() => new Promise(resolve => { admit = resolve; }));
    expect(await prepare({ maxWaitMs: 20 })).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('preparation window') });
    admit(queued);
    await vi.waitFor(() => expect(deps.cancel).toHaveBeenCalledWith(check.id));
    expect(deps.preview).not.toHaveBeenCalled();
  });

  it('cancels a known native check promptly and refuses workspace preparation when the task is no longer current', async () => {
    let current = true;
    deps.start.mockResolvedValueOnce({ id: check.id, status: 'queued' });
    deps.get.mockImplementationOnce(async () => { current = false; return { id: check.id, status: 'queued' }; });
    await expect(prepare({ isCurrent: async () => current })).rejects.toMatchObject({ code: CAST_METAHUMAN_BUILD_STALE });
    expect(deps.cancel).toHaveBeenCalledWith(check.id);
    await expect(stat(join(directory, CAST_COMPARISON_RECEIPT))).rejects.toMatchObject({ code: 'ENOENT' });
    deps.start.mockClear();
    await expect(prepare({ isCurrent: async () => false })).rejects.toMatchObject({ code: CAST_METAHUMAN_BUILD_STALE });
    expect(deps.start).not.toHaveBeenCalled();
  });

  it('bounds a pending check instead of holding the modeling agent indefinitely', async () => {
    deps.start.mockResolvedValueOnce({ id: check.id, status: 'queued' });
    expect(await prepare({ maxWaitMs: 0 })).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('preparation window') });
    expect(deps.cancel).toHaveBeenCalledWith(check.id);
    expect(deps.preview).not.toHaveBeenCalled();
  });
});
