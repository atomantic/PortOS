// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { imageCoverSrc, imageThumbnailSrc } from './imageThumbnailSrc.js';

describe('imageThumbnailSrc', () => {
  it('maps gallery PNGs to image thumbnails', () => {
    expect(imageThumbnailSrc('/data/images/a.png')).toBe('/data/image-thumbnails/a.webp');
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

describe('imageCoverSrc', () => {
  it('maps gallery PNGs to image covers and leaves everything else unmapped', () => {
    expect(imageCoverSrc('/data/images/a.png')).toBe('/data/image-covers/a.webp');
    for (const src of ['/data/video-thumbnails/a.jpg', '/data/images/a.png?x=1', '/data/images/n/a.png', null, undefined]) {
      expect(imageCoverSrc(src)).toBeNull();
    }
  });
});
