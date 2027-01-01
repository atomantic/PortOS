import { beforeEach, describe, expect, it, vi } from 'vitest';

const pathMocks = vi.hoisted(() => ({
  resolveGalleryImageAsync: vi.fn(async () => null),
  resolveImageRefAsync: vi.fn(async () => null),
}));

vi.mock('../../lib/db.js', () => ({ query: vi.fn() }));
vi.mock('../../lib/pathSafety.js', () => pathMocks);

import { query } from '../../lib/db.js';
import { listRelatedImages } from './catalogRelatedImages.js';

describe('related image provenance', () => {
  beforeEach(() => {
    pathMocks.resolveGalleryImageAsync.mockReset().mockResolvedValue(null);
    pathMocks.resolveImageRefAsync.mockReset().mockResolvedValue(null);
  });

  it('does not present CLI driver inputs as verified provider inputs, including older sidecars', async () => {
    query.mockResolvedValueOnce({ rows: [{ total: 7, items: [
      { filename: 'old-codex.png', _mode: 'codex', association: 'reference-input', provenanceStatus: 'recorded' },
      { filename: 'new-codex.png', _mode: 'codex', association: 'reference-input', provenanceStatus: 'legacy-unverified' },
      { filename: 'old-grok.png', _mode: 'grok', association: 'reference-input', provenanceStatus: 'recorded' },
      { filename: 'new-agy.png', _mode: 'agy', association: 'reference-input', provenanceStatus: 'legacy-unverified' },
      { filename: 'codex-derived.png', _mode: 'codex', association: 'derived-image', provenanceStatus: 'recorded' },
      { filename: 'codex-omitted.png', _mode: 'codex', association: 'reference-input', provenanceStatus: 'not-supplied' },
      { filename: 'other-provider.png', _mode: 'fal', association: 'reference-input', provenanceStatus: 'recorded' },
    ] }] });

    const result = await listRelatedImages({ payload: { primaryImageRef: 'source.png' } }, [], { limit: 10, offset: 0 });
    expect(result.items.map(({ filename, provenanceStatus }) => [filename, provenanceStatus])).toEqual([
      ['old-codex.png', 'provider-use-unverified'],
      ['new-codex.png', 'provider-use-unverified'],
      ['old-grok.png', 'provider-use-unverified'],
      ['new-agy.png', 'provider-use-unverified'],
      ['codex-derived.png', 'recorded'],
      ['codex-omitted.png', 'not-supplied'],
      ['other-provider.png', 'recorded'],
    ]);
    expect(result.items.every(item => !('_mode' in item))).toBe(true);
    expect(result.items.every(item => item.missing === true)).toBe(true);
  });

  it('resolves missing flags asynchronously via gallery and image-ref resolvers while preserving item order', async () => {
    pathMocks.resolveGalleryImageAsync.mockImplementation(async (name) => (name === 'in-gallery.png' ? `/images/${name}` : null));
    pathMocks.resolveImageRefAsync.mockImplementation(async (name) => (name === 'in-refs.png' ? `/image-refs/${name}` : null));
    query.mockResolvedValueOnce({ rows: [{ total: 3, items: [
      { filename: 'in-gallery.png', _mode: 'fal', association: 'reference-input', provenanceStatus: 'recorded' },
      { filename: 'gone.png', _mode: 'fal', association: 'reference-input', provenanceStatus: 'recorded' },
      { filename: 'in-refs.png', _mode: 'fal', association: 'derived-image', provenanceStatus: 'recorded' },
    ] }] });

    const result = await listRelatedImages({ payload: { primaryImageRef: 'source.png' } }, [], { limit: 10, offset: 0 });
    expect(result.items.map(({ filename, missing }) => [filename, missing])).toEqual([
      ['in-gallery.png', false],
      ['gone.png', true],
      ['in-refs.png', false],
    ]);
    // Gallery hit short-circuits without checking image-refs.
    expect(pathMocks.resolveImageRefAsync).not.toHaveBeenCalledWith('in-gallery.png');
    expect(pathMocks.resolveImageRefAsync).toHaveBeenCalledWith('gone.png');
    expect(pathMocks.resolveImageRefAsync).toHaveBeenCalledWith('in-refs.png');
  });
});
