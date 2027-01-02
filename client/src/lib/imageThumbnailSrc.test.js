// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { imageCoverSrc, imageThumbnailSrc, videoFramePosterSrc } from './imageThumbnailSrc.js';

describe('imageThumbnailSrc', () => {
  it('maps gallery PNGs to image thumbnails', () => {
    expect(imageThumbnailSrc('/data/images/a.png')).toBe('/data/image-thumbnails/a.webp');
  });

  it('maps gallery JPEG and WebP originals to image thumbnails', () => {
    expect(imageThumbnailSrc('/data/images/photo.jpg')).toBe('/data/image-thumbnails/photo.webp');
    expect(imageThumbnailSrc('/data/images/photo.jpeg')).toBe('/data/image-thumbnails/photo.webp');
    expect(imageThumbnailSrc('/data/images/photo.webp')).toBe('/data/image-thumbnails/photo.webp');
  });

  it('maps video-thumbnails PNG frames (publish kit, contact sheets) to poster thumbnails', () => {
    expect(imageThumbnailSrc('/data/video-thumbnails/example.png')).toBe('/data/video-poster-thumbnails/example.webp');
  });

  it('maps video poster JPEGs to video poster thumbnails, keeping the encoded stem', () => {
    expect(imageThumbnailSrc('/data/video-thumbnails/job-1.jpg')).toBe('/data/video-poster-thumbnails/job-1.webp');
    expect(imageThumbnailSrc('/data/video-thumbnails/a%20b.jpg')).toBe('/data/video-poster-thumbnails/a%20b.webp');
  });

  it('leaves other sources, nested paths and queries unmapped', () => {
    for (const src of ['/data/video-thumbnails/a.gif', '/data/video-thumbnails/a.jpg?x=1', '/data/video-thumbnails/n/a.jpg', '/data/videos/a.mp4', null, undefined]) {
      expect(imageThumbnailSrc(src)).toBeNull();
    }
  });
});

describe('videoFramePosterSrc', () => {
  const asked = (...args) => Number(/\.at-(\d+)\.webp$/.exec(videoFramePosterSrc('a.mp4', ...args))[1]) / 10;

  it('names an MP4’s frame, and no frame of another file', () => {
    expect(videoFramePosterSrc('take #1.mp4', 1.26)).toBe('/data/video-poster-thumbnails/take%20%231.at-13.webp');
    expect(videoFramePosterSrc('a.b.MP4', 0)).toBe('/data/video-poster-thumbnails/a.b.at-0.webp');
    for (const filename of ['a.webm', 'a.mov', '.mp4', null, undefined]) expect(videoFramePosterSrc(filename, 1)).toBeNull();
  });

  it.each([
    ['between two tenths', 1.26, 4, 1.3],
    ['on a tenth', 1.2, 4, 1.2],
    ['on a tenth that is the last frame', 1.2, 1.2, 1.2],
    ['in a part without a tenth in it', 1.22, 1.28, 1.2],
    ['0.02 s before the end of the file', 4.98, 5 - 1 / 24, 4.9],
  ])('asks for a tenth inside what is played from a start %s', (_, sec, lastSec, expected) => {
    expect(asked(sec, lastSec)).toBe(expected);
  });

  it.each([24, 30])('is never before a start and never more than a tenth after it at %i fps', (fps) => {
    const starts = Array.from({ length: 5 * fps + 1 }, (_, frame) => frame / fps);
    expect(starts.filter((sec) => asked(sec, 6 - 1 / fps) < sec - 1e-6 || asked(sec, 6 - 1 / fps) >= sec + 0.1)).toEqual([]);
  });

  // ffmpeg finds no frame past the start of a file's last one.
  it.each([16, 24, 25, 30, 60])('is never late and never more than a tenth early for the last frame at %i fps', (fps) => {
    const lasts = Array.from({ length: 300 }, (_, frame) => frame / fps);
    expect(lasts.filter((sec) => asked(sec, sec) > sec + 1e-6 || asked(sec, sec) <= sec - 0.1)).toEqual([]);
  });
});

describe('imageCoverSrc', () => {
  it('maps gallery PNGs, JPEGs and WebPs to image covers and leaves everything else unmapped', () => {
    expect(imageCoverSrc('/data/images/a.png')).toBe('/data/image-covers/a.webp');
    expect(imageCoverSrc('/data/images/a.jpg')).toBe('/data/image-covers/a.webp');
    expect(imageCoverSrc('/data/images/a.jpeg')).toBe('/data/image-covers/a.webp');
    expect(imageCoverSrc('/data/images/a.webp')).toBe('/data/image-covers/a.webp');
    for (const src of ['/data/video-thumbnails/a.jpg', '/data/images/a.png?x=1', '/data/images/n/a.png', null, undefined]) {
      expect(imageCoverSrc(src)).toBeNull();
    }
  });
});
