import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';

const state = vi.hoisted(() => ({ root: null, onReadImageSize: null }));
vi.mock('../../lib/paths.js', async (importOriginal) => {
  const original = await importOriginal();
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  state.root = await mkdtemp(join(tmpdir(), 'pin-sizes-test-'));
  const under = (name) => join(state.root, name);
  return { ...original, PATHS: { ...original.PATHS, images: under('images'), imageRefs: under('image-refs'), videoThumbnails: under('video-thumbnails') } };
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

const { PICTURE_SIZE_CONCURRENCY, withPinSizes } = await import('./pinSizes.js');

const picture = (path, width, height, orientation) => sharp({ create: { width, height, channels: 3, background: '#446' } })
  .withMetadata(orientation ? { orientation } : {}).jpeg().toFile(join(state.root, path));

beforeAll(async () => {
  for (const dir of ['images', 'image-refs', 'video-thumbnails']) await mkdir(join(state.root, dir), { recursive: true });
  await picture('images/still.jpg', 160, 90);
  await picture('images/phone.jpg', 40, 30, 6);
  await picture('image-refs/sheet.jpg', 30, 60);
  await picture('video-thumbnails/clip.jpg', 64, 36);
});
afterAll(() => rm(state.root, { recursive: true, force: true }));

it('sizes local pictures and video posters as a viewer sees them and leaves the rest unsized', async () => {
  const items = [
    { id: 'key', type: 'image', mediaKey: 'image:still.jpg' },
    { id: 'rotated', type: 'image', imageUrl: '/data/images/phone.jpg' },
    { id: 'ref', type: 'image', imageUrl: '/data/image-refs/sheet.jpg' },
    { id: 'poster', type: 'video', mediaKey: 'video:other.mp4', imageUrl: '/data/video-thumbnails/clip.jpg' },
    { id: 'stem', type: 'video', mediaKey: 'video:clip.mp4' },
    { id: 'missing', type: 'image', mediaKey: 'image:gone.png' },
    { id: 'external', type: 'image', imageUrl: 'https://example.com/a.png' },
    { id: 'note', type: 'text', text: 'Palette' },
  ];
  const board = { id: 'mb-1', items };
  const sized = await withPinSizes(board);
  expect(sized.items.map(({ id, width, height }) => [id, width, height])).toEqual([
    ['key', 160, 90], ['rotated', 30, 40], ['ref', 30, 60], ['poster', 64, 36], ['stem', 64, 36],
    ['missing', undefined, undefined], ['external', undefined, undefined], ['note', undefined, undefined],
  ]);
  expect(board.items[0]).toEqual(items[0]);
});

it('skips a broken picture and measures a replaced file again', async () => {
  await writeFile(join(state.root, 'images/late.jpg'), 'half a picture');
  await picture('images/swap.jpg', 160, 90);
  const board = { id: 'mb-1', items: ['late', 'swap', 'still'].map((name) => ({ id: name, type: 'image', mediaKey: `image:${name}.jpg` })) };
  const shapes = async () => (await withPinSizes(board)).items.map(({ width, height }) => width && `${width}x${height}`);
  expect(await shapes()).toEqual([undefined, '160x90', '160x90']);
  await picture('images/late.jpg', 50, 70);
  await picture('images/swap.jpg', 30, 80);
  expect(await shapes()).toEqual(['50x70', '30x80', '160x90']);
});

it('bounds in-flight picture metadata reads to PICTURE_SIZE_CONCURRENCY while preserving order', async () => {
  expect(await withPinSizes({ id: 'empty', items: [] })).toEqual({ id: 'empty', items: [] });
  expect(await withPinSizes({ id: 'missing-items' })).toEqual({ id: 'missing-items', items: [] });

  const count = PICTURE_SIZE_CONCURRENCY * 3;
  const items = await Promise.all(Array.from({ length: count }, async (_, i) => {
    const filename = `batch-${i}.jpg`;
    await picture(`images/${filename}`, 20 + i, 40 + i);
    return { id: `pin-${i}`, type: 'image', mediaKey: `image:${filename}` };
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
    const sized = await withPinSizes({ id: 'mb-batch', items });
    expect(peakInFlight).toBeLessThanOrEqual(PICTURE_SIZE_CONCURRENCY);
    expect(peakInFlight).toBe(PICTURE_SIZE_CONCURRENCY);
    expect(sized.items.map(({ id, width, height }) => [id, width, height])).toEqual(
      Array.from({ length: count }, (_, i) => [`pin-${i}`, 20 + i, 40 + i]),
    );
  } finally {
    state.onReadImageSize = null;
  }
});
