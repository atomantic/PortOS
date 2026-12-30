import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PATHS } from '../../lib/fileUtils.js';
import { hydrateDraftAttachments, validateDraftAttachments } from './draftMedia.js';

function makePngBuffer(width, height) {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function makeGifBuffer(width, height) {
  const buf = Buffer.alloc(10);
  buf.write('GIF89a', 0, 'ascii');
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  return buf;
}

describe('xDraftMedia', () => {
  let root;
  const savedPaths = {};

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'portos-x-draft-media-'));
    for (const key of ['data', 'images', 'imageThumbnails', 'videos', 'videoThumbnails']) {
      savedPaths[key] = PATHS[key];
    }
    PATHS.data = root;
    PATHS.images = join(root, 'images');
    PATHS.imageThumbnails = join(root, 'image-thumbnails');
    PATHS.videos = join(root, 'videos');
    PATHS.videoThumbnails = join(root, 'video-thumbnails');
    await Promise.all([
      mkdir(PATHS.images, { recursive: true }),
      mkdir(PATHS.imageThumbnails, { recursive: true }),
      mkdir(PATHS.videos, { recursive: true }),
      mkdir(PATHS.videoThumbnails, { recursive: true }),
    ]);
  });

  afterEach(async () => {
    for (const [key, value] of Object.entries(savedPaths)) PATHS[key] = value;
    await rm(root, { recursive: true, force: true });
  });

  it('validates and hydrates local gallery images with measured dimensions and thumbnails', async () => {
    await writeFile(join(PATHS.images, 'hero.png'), makePngBuffer(1280, 720));
    await writeFile(join(PATHS.imageThumbnails, 'hero.webp'), Buffer.from('RIFF....WEBP'));
    await writeFile(join(PATHS.images, 'loop.gif'), makeGifBuffer(640, 360));

    const stored = await validateDraftAttachments([
      { kind: 'image', ref: 'hero.png' },
      { kind: 'image', ref: 'loop.gif' },
    ]);
    expect(stored).toEqual([
      { kind: 'image', ref: 'hero.png', mediaKey: 'image:hero.png', filename: 'hero.png' },
      { kind: 'image', ref: 'loop.gif', mediaKey: 'image:loop.gif', filename: 'loop.gif' },
    ]);

    const hydrated = await hydrateDraftAttachments(stored);
    expect(hydrated).toEqual([
      expect.objectContaining({
        kind: 'image',
        ref: 'hero.png',
        mediaKey: 'image:hero.png',
        filename: 'hero.png',
        mimeType: 'image/png',
        mediaUrl: '/data/images/hero.png',
        previewUrl: '/data/image-thumbnails/hero.webp',
        thumbnailUrl: '/data/image-thumbnails/hero.webp',
        width: 1280,
        height: 720,
        missing: false,
      }),
      expect.objectContaining({
        kind: 'image',
        ref: 'loop.gif',
        mediaKey: 'image:loop.gif',
        filename: 'loop.gif',
        mimeType: 'image/gif',
        mediaUrl: '/data/images/loop.gif',
        previewUrl: '/data/images/loop.gif',
        width: 640,
        height: 360,
        missing: false,
      }),
    ]);
  });

  it('retains manually authored image alt text with the local reference, including on missing media', async () => {
    await writeFile(join(PATHS.images, 'hero.png'), makePngBuffer(1280, 720));
    const stored = await validateDraftAttachments([{ kind: 'image', ref: 'hero.png', altText: ' Two figures in a frame. ' }]);
    expect(stored[0].altText).toBe('Two figures in a frame.');
    expect((await hydrateDraftAttachments(stored))[0].altText).toBe('Two figures in a frame.');
    await unlink(join(PATHS.images, 'hero.png'));
    expect((await hydrateDraftAttachments(stored))[0]).toMatchObject({ missing: true, altText: 'Two figures in a frame.' });
  });

  it('validates and hydrates local gallery videos with dimensions, duration, and thumbnail', async () => {
    await writeFile(join(PATHS.videos, 'cut-01.mp4'), Buffer.from('00000018ftypmp42', 'ascii'));
    await writeFile(join(PATHS.videoThumbnails, 'cut-01.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    await writeFile(join(PATHS.data, 'video-history.json'), JSON.stringify([
      { id: 'vid-cut-1', filename: 'cut-01.mp4', thumbnail: 'cut-01.jpg', width: 1920, height: 1080, numFrames: 120, fps: 24 },
    ]));

    const stored = await validateDraftAttachments([{ kind: 'video', ref: 'vid-cut-1' }]);
    expect(stored).toEqual([
      { kind: 'video', ref: 'vid-cut-1', mediaKey: 'video:vid-cut-1', filename: 'cut-01.mp4' },
    ]);

    const hydrated = await hydrateDraftAttachments(stored);
    expect(hydrated).toEqual([
      expect.objectContaining({
        kind: 'video',
        ref: 'vid-cut-1',
        mediaKey: 'video:vid-cut-1',
        filename: 'cut-01.mp4',
        mimeType: 'video/mp4',
        mediaUrl: '/data/videos/cut-01.mp4',
        previewUrl: '/data/video-thumbnails/cut-01.jpg',
        thumbnailUrl: '/data/video-thumbnails/cut-01.jpg',
        width: 1920,
        height: 1080,
        durationSec: 5,
        missing: false,
      }),
    ]);
  });

  it('rejects missing files, unsupported formats, and path traversal on validation', async () => {
    await writeFile(join(PATHS.images, 'vector.svg'), '<svg></svg>');
    await writeFile(join(PATHS.data, 'video-history.json'), JSON.stringify([
      { id: 'vid-missing-file', filename: 'gone.mp4' },
      { id: 'vid-bad-ext', filename: 'script.sh' },
    ]));

    await expect(validateDraftAttachments([{ kind: 'image', ref: 'missing.png' }])).rejects.toMatchObject({ status: 400, code: 'INVALID_DRAFT_ATTACHMENT' });
    await expect(validateDraftAttachments([{ kind: 'image', ref: 'vector.svg' }])).rejects.toMatchObject({ status: 400, code: 'INVALID_DRAFT_ATTACHMENT' });
    await expect(validateDraftAttachments([{ kind: 'image', ref: '../escape.png' }])).rejects.toMatchObject({ status: 400, code: 'INVALID_DRAFT_ATTACHMENT' });
    await expect(validateDraftAttachments([{ kind: 'video', ref: 'vid-unknown' }])).rejects.toMatchObject({ status: 400, code: 'INVALID_DRAFT_ATTACHMENT' });
    await expect(validateDraftAttachments([{ kind: 'video', ref: 'vid-missing-file' }])).rejects.toMatchObject({ status: 400, code: 'INVALID_DRAFT_ATTACHMENT' });
    await expect(validateDraftAttachments([{ kind: 'video', ref: 'vid-bad-ext' }])).rejects.toMatchObject({ status: 400, code: 'INVALID_DRAFT_ATTACHMENT' });
  });

  it('marks previously attached files as missing without throwing when deleted from disk', async () => {
    await writeFile(join(PATHS.images, 'ephemeral.png'), makePngBuffer(320, 240));
    const stored = await validateDraftAttachments([{ kind: 'image', ref: 'ephemeral.png' }]);
    await unlink(join(PATHS.images, 'ephemeral.png'));

    const hydrated = await hydrateDraftAttachments(stored);
    expect(hydrated).toEqual([
      expect.objectContaining({
        kind: 'image',
        ref: 'ephemeral.png',
        mediaKey: 'image:ephemeral.png',
        filename: 'ephemeral.png',
        mediaUrl: null,
        previewUrl: null,
        missing: true,
      }),
    ]);
  });
});
