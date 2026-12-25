// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { normalizeImage } from './normalize.js';
import { buildLightboxMeta, describeCleanedLineage, describeImageExecution, extractVideoSourceImages, formatSpeedProfileLabel } from './lightboxMeta.js';

describe('lightboxMeta', () => {
  it('drops empty rows and keeps populated ones', () => {
    const meta = buildLightboxMeta({ modelId: 'm1', steps: 20, width: 512, height: 768, kind: 'image' }, false);
    expect(Object.fromEntries(meta)).toMatchObject({ Model: 'm1', Steps: 20, Resolution: '512×768' });
    expect(meta.some(([k]) => k === 'Universe')).toBe(false);
    expect(meta.some(([k]) => k === 'Duration')).toBe(false);
  });

  it('includes Duration for videos, preferring probed container length over frame-derived length, and omits it when unknown', () => {
    expect(Object.fromEntries(buildLightboxMeta({ kind: 'video', durationSec: 0.04 }, true)).Duration).toBe('<0.1s');
    expect(Object.fromEntries(buildLightboxMeta({ kind: 'video', durationSec: 2.34 }, true)).Duration).toBe('2.3s');
    expect(Object.fromEntries(buildLightboxMeta({ kind: 'video', durationSec: 125 }, true)).Duration).toBe('2:05');
    expect(Object.fromEntries(buildLightboxMeta({ kind: 'video', numFrames: 120, fps: 24 }, true)).Duration).toBe('5.0s');
    expect(Object.fromEntries(buildLightboxMeta({ kind: 'video', durationSec: 6.4, numFrames: 120, fps: 24 }, true)).Duration).toBe('6.4s');
    expect(Object.fromEntries(buildLightboxMeta({ kind: 'video' }, true)).Duration).toBeUndefined();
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

describe('describeImageExecution', () => {
  const confirmed = { version: 1, state: 'confirmed', requestedDevice: 'auto', effectiveDevice: 'mps', placement: 'mps', cpuFallback: false };

  it('reads the provenance a normalized gallery record keeps under raw', () => {
    const item = normalizeImage({ filename: 'a.png', modelId: 'qwen-image-2.1', executionProvenance: confirmed });
    expect(describeImageExecution(item)).toBe('Confirmed · mps');
    expect(Object.fromEntries(buildLightboxMeta(item, false)).Execution).toBe('Confirmed · mps');
  });

  it('reads a degraded provenance from a normalized gallery record', () => {
    const item = normalizeImage({ filename: 'a.png', executionProvenance: { state: 'degraded', requestedDevice: 'mps', effectiveDevice: 'cpu', placement: 'cpu' } });
    expect(describeImageExecution(item)).toBe('Degraded · CPU fallback (requested mps)');
  });

  it('still reads top-level and media-job result provenance', () => {
    expect(describeImageExecution({ kind: 'image', executionProvenance: confirmed })).toBe('Confirmed · mps');
    expect(describeImageExecution({ kind: 'image', raw: { result: { executionProvenance: confirmed } } })).toBe('Confirmed · mps');
  });

  it('labels an image whose record has no provenance as unknown', () => {
    expect(describeImageExecution(normalizeImage({ filename: 'old.png' }))).toBe('Unknown (legacy runner)');
  });
});
