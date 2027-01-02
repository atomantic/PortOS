import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';

const state = vi.hoisted(() => ({ root: null, onReadImageSize: null }));
vi.mock('../../lib/paths.js', async (importOriginal) => {
  const original = await importOriginal();
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  state.root = await mkdtemp(join(tmpdir(), 'picture-sizes-test-'));
  const under = (name) => join(state.root, name);
  return { ...original, PATHS: { ...original.PATHS, images: under('images'), videoThumbnails: under('video-thumbnails') } };
});
vi.mock('../../lib/reactorStartingFrame.js', async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    readImageSize: (...args) => (state.onReadImageSize
      ? state.onReadImageSize(() => original.readImageSize(...args), ...args)
      : original.readImageSize(...args)),
  };
});

const { PICTURE_SIZE_CONCURRENCY } = await import('../moodBoard/pinSizes.js');
const { withPictureSizes } = await import('./pictureSizes.js');

const picture = (path, width, height, orientation) => sharp({ create: { width, height, channels: 3, background: '#446' } })
  .withMetadata(orientation ? { orientation } : {}).jpeg().toFile(join(state.root, path));

beforeAll(async () => {
  for (const dir of ['images', 'video-thumbnails']) await mkdir(join(state.root, dir), { recursive: true });
  await picture('images/still.jpg', 160, 90);
  await picture('images/phone.jpg', 40, 30, 6);
  await picture('video-thumbnails/clip.jpg', 64, 36);
});
afterAll(() => rm(state.root, { recursive: true, force: true }));

it('sizes local sketch pictures and video posters and leaves missing or non-media sketches unchanged', async () => {
  const sketches = [
    { id: 'img', media_key: 'image:still.jpg' },
    { id: 'rotated', media_key: 'image:phone.jpg' },
    { id: 'vid', media_key: 'video:clip' },
    { id: 'missing', media_key: 'image:gone.jpg' },
    { id: 'none', media_key: null },
    { id: 'unknown', media_key: 'audio:track.mp3' },
  ];
  const sized = await withPictureSizes(sketches);
  expect(sized.map(({ id, width, height }) => [id, width, height])).toEqual([
    ['img', 160, 90],
    ['rotated', 30, 40],
    ['vid', 64, 36],
    ['missing', undefined, undefined],
    ['none', undefined, undefined],
    ['unknown', undefined, undefined],
  ]);
  expect(sketches[0]).toEqual({ id: 'img', media_key: 'image:still.jpg' });
  expect(await withPictureSizes([])).toEqual([]);
});

it('bounds in-flight picture metadata reads to PICTURE_SIZE_CONCURRENCY while preserving order', async () => {
  const count = PICTURE_SIZE_CONCURRENCY * 3;
  const sketches = await Promise.all(Array.from({ length: count }, async (_, i) => {
    const filename = `batch-${i}.jpg`;
    await picture(`images/${filename}`, 20 + i, 40 + i);
    return { id: `sk-${i}`, media_key: `image:${filename}` };
  }));

  let inFlight = 0;
  let peakInFlight = 0;
  state.onReadImageSize = async (next) => {
    inFlight += 1;
    peakInFlight = Math.max(peakInFlight, inFlight);
    try {
      await delay(5);
      return await next();
    } finally {
      inFlight -= 1;
    }
  };

  try {
    const sized = await withPictureSizes(sketches);
    expect(peakInFlight).toBeLessThanOrEqual(PICTURE_SIZE_CONCURRENCY);
    expect(peakInFlight).toBe(PICTURE_SIZE_CONCURRENCY);
    expect(sized.map(({ id, width, height }) => [id, width, height])).toEqual(
      Array.from({ length: count }, (_, i) => [`sk-${i}`, 20 + i, 40 + i]),
    );
  } finally {
    state.onReadImageSize = null;
  }
});
