import { describe, expect, it } from 'vitest';
import { imageTreatmentDefaults } from '../../../../../server/lib/musicVideo/musicVideoImageTreatments.js';
import { shotImageUrl, shotPreviewImageUrl } from './sceneImageTreatmentUrls.js';

describe('shotPreviewImageUrl', () => {
  it('draws an untreated gallery still from its cover derivative, while the original URL stays the original', () => {
    const scene = { sceneId: 's1' };
    expect(shotPreviewImageUrl('p1', scene, 'a b.png')).toBe('/data/image-covers/a%20b.webp');
    expect(shotImageUrl('p1', scene, 'a b.png')).toBe('/data/images/a%20b.png');
  });

  it('asks the treatment route for the cover size of a treated still', () => {
    const scene = { sceneId: 's1', imageTreatments: [imageTreatmentDefaults('quartz', 'a.png')] };
    const preview = new URL(shotPreviewImageUrl('p1', scene, 'a.png'), 'http://x');
    expect(preview.pathname).toBe('/api/music-video/p1/scenes/s1/image-treatment');
    expect(preview.searchParams.get('size')).toBe('cover');
    expect(new URL(shotImageUrl('p1', scene, 'a.png'), 'http://x').searchParams.has('size')).toBe(false);
  });

  it('keeps a non-gallery source as is', () => {
    expect(shotPreviewImageUrl('p1', { sceneId: 's1' }, 'x.gif')).toBe('/data/images/x.gif');
  });
});
