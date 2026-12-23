// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { buildLightboxMeta, describeCleanedLineage, extractVideoSourceImages, formatSpeedProfileLabel } from './lightboxMeta.js';

describe('lightboxMeta', () => {
  it('drops empty rows and keeps populated ones', () => {
    const meta = buildLightboxMeta({ modelId: 'm1', steps: 20, width: 512, height: 768, kind: 'image' }, false);
    expect(Object.fromEntries(meta)).toMatchObject({ Model: 'm1', Steps: 20, Resolution: '512×768' });
    expect(meta.some(([k]) => k === 'Universe')).toBe(false);
  });

  it('shows the Runway credits a clip was quoted, or that it was not quoted', () => {
    const rows = (raw) => Object.fromEntries(buildLightboxMeta({ raw }, true))['Runway credits'];
    expect(rows({ runwayCredits: 40 })).toBe('40 (quoted)');
    expect(rows({ runwayCredits: null })).toBe('Not quoted');
    expect(rows({})).toBeUndefined();
  });

  it('never presents an unreported speed profile as applied', () => {
    expect(formatSpeedProfileLabel({ raw: { speedProfileId: 'fast' } })).toBe('fast — outcome not reported');
  });

  it('describes cleaned lineage variants', () => {
    expect(describeCleanedLineage({ autoCleaned: true, c2paStripped: true })).toBe('Auto-cleaned (aggressive) · C2PA stripped');
    expect(describeCleanedLineage({ watermarkRemoved: true, cleanedFrom: 'a.png' })).toBe('Watermark removed from a.png');
    expect(describeCleanedLineage({ regenerated: true, regenMethod: 'light-spatial', cleanedFrom: 'a.png' }))
      .toBe('Regenerated (light) from a.png');
    expect(describeCleanedLineage({ cleanedFrom: 'a.png', filmLookFrom: 'b.png' })).toBe('Film look from b.png');
    expect(describeCleanedLineage({ cleanedFrom: 'a.png', filmLookFrom: 'b.png', cleanLevel: 'resize-squeeze' }))
      .toBe('Cleaned (resize-squeeze) from a.png');
    expect(describeCleanedLineage({})).toBeNull();
  });

  it('extracts start frame, end frame, guidance, and deduped reference images for videos while flagging ephemeral uploads', () => {
    const images = extractVideoSourceImages({
      kind: 'video',
      raw: {
        sourceImageFile: 'start.png',
        lastImageFile: 'video-last-12345678-1234-4123-8123-1234567890ab.png',
        icReferenceNames: ['hero.png', 'control.mp4', 'video-ic-ref-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.webp'],
        castReferenceFiles: ['hero.png', 'party.jpg'],
        storyboardGuidance: { guidanceImageFile: 'board.png', referenceImageFiles: ['set.png'] },
      },
    });
    expect(images).toEqual([
      { filename: 'start.png', role: 'Start frame', ephemeralUpload: false },
      { filename: 'video-last-12345678-1234-4123-8123-1234567890ab.png', role: 'End frame', ephemeralUpload: true },
      { filename: 'board.png', role: 'Guidance', ephemeralUpload: false },
      { filename: 'hero.png', role: 'Reference 1', ephemeralUpload: false },
      { filename: 'video-ic-ref-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.webp', role: 'Reference 2', ephemeralUpload: true },
      { filename: 'party.jpg', role: 'Reference 3', ephemeralUpload: false },
      { filename: 'set.png', role: 'Reference 4', ephemeralUpload: false },
    ]);
    expect(extractVideoSourceImages({ kind: 'image', raw: { sourceImageFile: 'start.png' } })).toEqual([]);
  });
});
