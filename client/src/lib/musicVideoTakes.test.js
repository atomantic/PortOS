// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { takeImageUrl, takeThumbUrl } from './musicVideoTakes.js';

describe('take thumbnail URLs', () => {
  it.each(['image', 'endImage'])('derives the WebP for a PNG %s take and keeps its original URL', (kind) => {
    const take = { kind, assetId: 'example still.png' };
    expect(takeThumbUrl(take)).toBe('/data/image-thumbnails/example%20still.webp');
    expect(takeImageUrl(take)).toBe('/data/images/example%20still.png');
  });

  it('uses the existing poster for a video take', () => {
    const take = { kind: 'video', assetId: 'example-clip' };
    expect(takeThumbUrl(take)).toBe('/data/video-thumbnails/example-clip.jpg');
    expect(takeImageUrl(take)).toBeNull();
  });

  it('uses the WebP derivative for a JPEG image take', () => {
    expect(takeThumbUrl({ kind: 'image', assetId: 'example.jpg' })).toBe('/data/image-thumbnails/example.webp');
  });
});
