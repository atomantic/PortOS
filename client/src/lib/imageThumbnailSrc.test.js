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
  it('names an MP4’s frame by the tenth of a second at or before it, and no frame of another file', () => {
    expect(videoFramePosterSrc('take #1.mp4', 1.26)).toBe('/data/video-poster-thumbnails/take%20%231.at-12.webp');
    expect(videoFramePosterSrc('a.b.MP4', 0)).toBe('/data/video-poster-thumbnails/a.b.at-0.webp');
    for (const filename of ['a.webm', 'a.mov', '.mp4', null, undefined]) expect(videoFramePosterSrc(filename, 1)).toBeNull();
  });

  // ffmpeg finds no frame past the start of a file's last one.
  it.each([16, 24, 25, 30, 60])('is never late and never more than a tenth early for the last frame at %i fps', (fps) => {
    const wrong = [];
    for (let frames = 1; frames <= 300; frames++) {
      const startSec = (frames - 1) / fps;
      const asked = Number(/\.at-(\d+)\.webp$/.exec(videoFramePosterSrc('a.mp4', startSec))[1]) / 10;
      if (asked > startSec + 1e-6 || asked <= startSec - 0.1) wrong.push({ frames, asked });
    }
    expect(wrong).toEqual([]);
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
