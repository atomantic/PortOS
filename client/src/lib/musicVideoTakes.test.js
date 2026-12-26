// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { selectTakePatch, takeImageUrl, takeThumbUrl } from './musicVideoTakes.js';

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

describe('using a clip of a shot with code', () => {
  const fork = { files: ['shot-versions/a/'], run: 'draw {out}', note: null, version: { id: 'a', number: 2, from: 'v1' } };
  const first = { files: ['scenes/s1/'], run: 'draw {out}', note: null };
  const video = (takeId, code) => ({ takeId, kind: 'video', assetId: `clip-${takeId}`, status: 'candidate', ...(code ? { code: { version: code } } : {}) });
  const takes = [video('old'), video('forked', 'a'), video('filmed')];

  it('brings the version that drew it, and remembers which one drew the clip it takes the place of', () => {
    const scene = { videoHistoryId: 'clip-old', codeClip: true, takes, code: { ...first, versions: [fork] } };
    expect(selectTakePatch(scene, takes[1])).toEqual({
      videoHistoryId: 'clip-forked', codeClip: true, code: { ...fork, versions: [first] }, takes: [video('old', 'v1'), takes[1], takes[2]],
    });
  });

  it('leaves the code alone for a clip that was not drawn from it', () => {
    const scene = { videoHistoryId: 'clip-forked', codeClip: true, takes, code: { ...fork, versions: [first] } };
    const patch = selectTakePatch(scene, takes[2]);
    expect(patch).toEqual({ videoHistoryId: 'clip-filmed', takes });
    expect(patch.codeClip).toBeUndefined();
  });
});
