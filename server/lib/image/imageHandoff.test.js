/** Every seam that hands a picture to a model or stores an upload drops its camera and location tags. */
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../services/provider/providers.js', () => ({ getProviderById: vi.fn() }));
vi.mock('../../services/promptRunner.js', () => ({ runPromptThroughProvider: vi.fn(), assertVisionRunUsedImages: vi.fn() }));
vi.mock('../../services/provider/providerExecutionReadiness.js', () => ({ ensureManagedRuntimeReady: vi.fn(async () => ({ success: true })) }));
vi.mock('../fetchWithTimeout.js', () => ({ fetchWithTimeout: vi.fn() }));

import { getProviderById } from '../../services/provider/providers.js';
import { runPromptThroughProvider } from '../../services/promptRunner.js';
import { describeImageDataUrl } from '../../services/visionTest.js';
import { prepareCliVisionRun } from '../../services/visionCli.js';
import { fetchWithTimeout } from '../fetchWithTimeout.js';
import { saveImageUpload } from '../uploads.js';
import { stripImageMetadataOrRefuse } from './imageClean.js';

const SECRET = 'SyntheticCamera';
// Stored 40x20 with orientation 6, so it displays 20x40: red on top, blue below.
const WIDTH = 40;
const HEIGHT = 20;

async function taggedPhoto(format) {
  const raw = Buffer.alloc(WIDTH * HEIGHT * 3);
  for (let i = 0; i < WIDTH * HEIGHT; i += 1) raw[i * 3 + ((i % WIDTH) < WIDTH / 2 ? 0 : 2)] = 255;
  return sharp(raw, { raw: { width: WIDTH, height: HEIGHT, channels: 3 } })
    .withExif({ IFD0: { Make: SECRET }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '1/1 2/1 3/1' } })
    .withMetadata({ orientation: 6 })
    .toFormat(format)
    .toBuffer();
}

async function expectCleanAndUpright(bytes, format) {
  expect(bytes.includes(SECRET)).toBe(false);
  const meta = await sharp(bytes).metadata();
  expect(meta).toMatchObject({ format, width: HEIGHT, height: WIDTH });
  expect(meta.exif).toBeUndefined();
  expect(meta.orientation).toBeUndefined();
  const pixels = await sharp(bytes).removeAlpha().raw().toBuffer();
  expect(pixels[0]).toBeGreaterThan(200);
  expect(pixels[pixels.length - 1]).toBeGreaterThan(200);
}

const fromDataUrl = (url) => Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');

describe.each(['jpeg', 'png', 'webp'])('%s handoff', (format) => {
  let dir;
  let photo;
  let path;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'image-handoff-'));
    photo = await taggedPhoto(format);
    path = join(dir, `photo.${format}`);
    await writeFile(path, photo);
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  it('stages a clean, private copy for a CLI provider', async () => {
    const run = await prepareCliVisionRun({ provider: { id: 'codex', command: 'codex' }, imagePaths: [path], prompt: 'p' });
    const [name] = await readdir(run.invocation.cwd);
    await expectCleanAndUpright(await readFile(join(run.invocation.cwd, name)), format);
    await run.cleanup();
  });

  it('stores a clean upload', async () => {
    const saved = await saveImageUpload(join(dir, 'saved'), { filename: 'photo', data: photo.toString('base64') }, { maxBytes: 1024 * 1024 });
    const stored = await readFile(saved.filePath);
    await expectCleanAndUpright(stored, format);
    expect(saved).toMatchObject({ format, size: stored.length });
  });

  it('sends a clean data URL to an API vision provider, labelled by its bytes', async () => {
    getProviderById.mockResolvedValue({ id: 'api', type: 'api', endpoint: 'http://localhost:1/v1', defaultModel: 'm' });
    fetchWithTimeout.mockResolvedValue({ ok: true, json: async () => ({ choices: [{ message: { content: 'ok' } }] }) });
    await describeImageDataUrl({ dataUrl: `data:image/png;base64,${photo.toString('base64')}`, providerId: 'api' });
    const sent = JSON.parse(fetchWithTimeout.mock.lastCall[1].body).messages[0].content[0].image_url.url;
    expect(sent.startsWith(`data:image/${format};base64,`)).toBe(true);
    await expectCleanAndUpright(fromDataUrl(sent), format);
  });

  it('hands a CLI describe run a clean file', async () => {
    getProviderById.mockResolvedValue({ id: 'codex', type: 'cli', command: 'codex' });
    let staged;
    runPromptThroughProvider.mockImplementation(async ({ screenshots }) => {
      staged = { bytes: await readFile(screenshots[0]), dir: dirname(screenshots[0]) };
      return { text: 'ok' };
    });
    await describeImageDataUrl({ dataUrl: `data:image/png;base64,${photo.toString('base64')}`, providerId: 'codex', hasHostControl: () => true });
    await expectCleanAndUpright(staged.bytes, format);
  });
});

describe('stripImageMetadataOrRefuse', () => {
  const tagged = (color) => sharp({ create: { width: 8, height: 8, channels: 3, background: color } })
    .withExif({ IFD0: { Make: SECRET } }).jpeg().toBuffer();

  it.each(['jpeg', 'png', 'webp'])('drops pictures and clips appended behind a %s, tagged or clean', async (format) => {
    const clean = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#804020' } }).toFormat(format).toBuffer();
    const appended = Buffer.concat([await tagged('#204080'), Buffer.from(SECRET)]);
    expect((await stripImageMetadataOrRefuse(Buffer.concat([clean, appended]))).equals(clean)).toBe(true);
    const primary = await sharp(clean).withExif({ IFD0: { Make: SECRET } }).toFormat(format).toBuffer();
    const result = await stripImageMetadataOrRefuse(Buffer.concat([primary, appended]));
    expect(result.includes(SECRET)).toBe(false);
    expect((await sharp(result).raw().toBuffer()).length).toBe(8 * 8 * 3);
  });

  it('keeps every scan of a progressive JPEG', async () => {
    const noise = Buffer.from(Array.from({ length: 64 * 64 * 3 }, (_, i) => (i * 7919) % 256));
    const jpeg = await sharp(noise, { raw: { width: 64, height: 64, channels: 3 } }).jpeg({ progressive: true, quality: 95 }).toBuffer();
    expect((await stripImageMetadataOrRefuse(Buffer.concat([jpeg, Buffer.from(SECRET)]))).equals(jpeg)).toBe(true);
  });

  it('refuses a tagged image it cannot clean, naming no path', async () => {
    const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#123456' } })
      .withExif({ IFD0: { Make: SECRET } }).png().toBuffer();
    await expect(stripImageMetadataOrRefuse(png.subarray(0, png.length - 20)))
      .rejects.toMatchObject({ status: 400, code: 'INVALID_IMAGE' });
  });

  it('leaves GIF and unrecognized bytes as they are', async () => {
    const gif = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#000' } }).gif().toBuffer();
    expect(await stripImageMetadataOrRefuse(gif)).toBe(gif);
    const text = Buffer.from('not an image');
    expect(await stripImageMetadataOrRefuse(text)).toBe(text);
  });
});
