import { tempDataDir, mediaJobQueue, stubs, waitFor } from '../services/mediaJobQueue/index.test.fixture.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { crc32 } from 'node:zlib';
import sharp from 'sharp';
import { request } from '../lib/testHelper.js';
import { hostControlApp } from '../test/helpers/hostControlTestHarness.js';
import { makePathsProxy } from '../lib/mockPathsDataRoot.js';

const mocks = vi.hoisted(() => ({
  describeRuntime: vi.fn(),
  resolveInvocation: vi.fn(),
  run: vi.fn(),
  actual: null,
}));

vi.mock('../lib/paths.js', async original => makePathsProxy(await original(), { dataRoot: () => tempDataDir }));
vi.mock('../services/imageGen/index.js', async original => ({
  ...await original(),
  local: await import('../services/imageGen/localGallery.js'),
}));
vi.mock('../services/videoGen/realesrganRuntime.js', async original => {
  const actual = await original();
  mocks.actual = actual;
  return {
    ...actual,
    describeRealesrganRuntime: mocks.describeRuntime,
    resolveRealesrganInvocation: mocks.resolveInvocation,
  };
});
vi.mock('../lib/ffmpeg/process.js', async original => ({ ...await original(), runFfmpegProcess: mocks.run }));
vi.mock('../services/mediaCollections.js', () => ({
  listCollections: async () => [], addItem: async () => {}, ERR_DUPLICATE: 'DUPLICATE',
}));
vi.mock('../services/instanceIdentity.js', async original => ({
  ...await original(), getInstanceId: async () => 'example-origin',
}));
vi.mock('../services/userActions.js', () => ({ recordUserAction: vi.fn() }));

const imageRoute = '/api/image-gen';
const jobsRoute = '/api/media-jobs';
const quietHoursRoute = '/api/system/gpu-quiet-hours';
const sourceFilename = 'source.jpg';
const planPath = `${imageRoute}/${sourceFilename}/upscale-plan`;
const submitPath = `${imageRoute}/${sourceFilename}/upscale`;
const invocation = { bin: 'fixture-realesrgan', modelDir: 'fixture-models', network: 'realesrgan-x4plus', nativeScale: 4 };
const imageFixture = (width, height) => sharp({ create: { width, height, channels: 3, background: '#586d72' } });
const terminal = (id, status) => waitFor(() => mediaJobQueue.getJob(id)?.status === status, { timeoutMs: 8000 });

describe('Image Gen gallery upscale', () => {
  let api;
  let images;
  let sourceBytes;
  beforeEach(async () => {
    mocks.run.mockReset();
    mocks.describeRuntime.mockReset().mockResolvedValue({ supported: true, installed: true, verified: true });
    mocks.resolveInvocation.mockReset().mockResolvedValue(invocation);
    const [{ default: imageGen }, { default: mediaJobs }, { default: quietHours }] = await Promise.all([
      import('./imageGen.js'), import('./mediaJobs.js'), import('./gpuQuietHours.js'),
    ]);
    api = request(await hostControlApp('127.0.0.1', [[imageRoute, imageGen], [jobsRoute, mediaJobs], [quietHoursRoute, quietHours]]));
    images = join(tempDataDir, 'images');
    await mkdir(images, { recursive: true });
    const path = join(images, sourceFilename);
    await imageFixture(19, 31).withMetadata({ orientation: 6 }).jpeg().toFile(path);
    sourceBytes = await readFile(path);
  });

  it('plans read-only, reports unavailable runtime, and rejects invalid or excessive input before enqueue', async () => {
    mocks.describeRuntime.mockResolvedValue({ supported: true, installed: false, reason: 'Install Real-ESRGAN first.' });
    const plan = await api.get(planPath);
    expect(plan.status).toBe(200);
    expect(plan.body.plan).toMatchObject({
      source: { width: 31, height: 19 }, target: { width: 62, height: 38 }, method: 'realesrgan',
      runtime: { installed: false, reason: 'Install Real-ESRGAN first.' },
    });
    expect((await api.post(submitPath)).body.code).toBe('REALESRGAN_NOT_READY');
    expect((await api.get(`${imageRoute}/missing.png/upscale-plan`)).status).toBe(404);
    expect((await api.get(`${imageRoute}/..%2fsource.jpg/upscale-plan`)).status).toBe(400);
    await imageFixture(2049, 32).png().toFile(join(images, 'wide.png'));
    expect((await api.post(`${imageRoute}/wide.png/upscale`)).body.code).toBe('IMAGE_UPSCALE_SOURCE_TOO_LARGE');
    const still = await imageFixture(32, 24).png().toBuffer();
    const animation = Buffer.alloc(20);
    animation.writeUInt32BE(8, 0);
    animation.write('acTL', 4);
    animation.writeUInt32BE(2, 8);
    animation.writeUInt32BE(crc32(animation.subarray(4, 16)), 16);
    await writeFile(join(images, 'animated.png'), Buffer.concat([still.subarray(0, 33), animation, still.subarray(33)]));
    expect((await api.post(`${imageRoute}/animated.png/upscale`)).body.code).toBe('IMAGE_UPSCALE_SOURCE_INVALID');
    expect(mocks.resolveInvocation).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
    expect((await api.get(jobsRoute)).body).toEqual([]);
  });

  it('omits host installDir from runtime.installTarget on GET upscale-plan', async () => {
    mocks.describeRuntime.mockImplementationOnce(mocks.actual.describeRealesrganRuntime);
    const target = mocks.actual.realesrganInstallTarget();
    const res = await api.get(planPath);
    expect(res.status).toBe(200);
    if (res.body.plan.runtime.supported) {
      expect(res.body.plan.runtime.installTarget).toEqual({
        version: target.version,
        archive: target.archive,
        url: target.url,
        releasePage: target.releasePage,
        sha256: target.sha256,
        sizeBytes: target.sizeBytes,
      });
      expect(res.body.plan.runtime.installTarget).not.toHaveProperty('installDir');
      expect(JSON.stringify(res.body)).not.toContain(target.installDir);
    } else {
      expect(res.body.plan.runtime.installTarget).toBeNull();
    }
  });

  it('waits for GPU quiet hours, runs one native image, and publishes the measured gallery variant', async () => {
    mocks.run.mockImplementation(async ({ args }) => {
      const normalized = await sharp(args[1]).metadata();
      expect(normalized).toMatchObject({ width: 31, height: 19, format: 'png' });
      await imageFixture(124, 76).png().toFile(args[3]);
      return { ok: true };
    });
    const reservedUntil = new Date(Date.now() + 60_000).toISOString();
    expect((await api.post(`${quietHoursRoute}/reserve`).send({ reservedUntil })).status).toBe(200);
    const queued = await api.post(submitPath).send({});
    expect(queued.status).toBe(202);
    const { jobId } = queued.body;
    expect((await api.get(`${jobsRoute}/${jobId}`)).body).toMatchObject({ status: 'queued', executionLane: 'gpu' });
    expect(mocks.run).not.toHaveBeenCalled();
    expect((await api.post(`${quietHoursRoute}/resume`).send({})).status).toBe(200);
    await terminal(jobId, 'completed');
    expect(stubs.getVerifierSettings).not.toHaveBeenCalled();

    expect(mocks.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      bin: invocation.bin,
      args: ['-i', expect.stringMatching(/input\.png$/), '-o', expect.stringMatching(/native\.png$/),
        '-n', invocation.network, '-s', '4', '-m', invocation.modelDir, '-f', 'png'],
    }));
    const { filename } = (await api.get(`${jobsRoute}/${jobId}`)).body.result;
    const variants = await api.get(`${imageRoute}/${sourceFilename}/variants`);
    expect(variants.body.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ filename: sourceFilename }),
      expect.objectContaining({
        filename, cleanedFrom: sourceFilename, upscaledFrom: sourceFilename, upscaleMethod: 'realesrgan',
        upscaleModel: invocation.network, width: 62, height: 38,
      }),
    ]));
    expect(await sharp(join(images, filename)).metadata()).toMatchObject({ width: 62, height: 38 });
    expect(await readFile(join(images, sourceFilename))).toEqual(sourceBytes);
    await expect(stat(dirname(mocks.run.mock.calls[0][0].args[1]))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['canceled', 'failed'])('cleans the native scratch and keeps the source when %s', async (outcome) => {
    mocks.run.mockImplementation(async ({ args, signal }) => {
      if (outcome === 'canceled') {
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        return { ok: false, reason: 'canceled' };
      }
      await imageFixture(10, 10).png().toFile(args[3]);
      return { ok: true };
    });
    const { body: { jobId } } = await api.post(submitPath);
    if (outcome === 'canceled') {
      await waitFor(() => mocks.run.mock.calls.length === 1);
      expect((await api.post(`${jobsRoute}/${jobId}/cancel`)).status).toBe(200);
    }
    await terminal(jobId, outcome);
    expect((await api.get(`${jobsRoute}/${jobId}`)).body.result).toBeFalsy();
    expect(await readdir(images)).toEqual([sourceFilename]);
    expect(await readFile(join(images, sourceFilename))).toEqual(sourceBytes);
    await expect(stat(dirname(mocks.run.mock.calls[0][0].args[1]))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
