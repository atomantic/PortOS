import { describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ model: null }));
vi.mock('./catalogPrimitives.js', () => ({ getPrimitiveContext: async () => ({ status: 'unowned' }) }));
vi.mock('../settings.js', () => ({ getSettings: async () => ({ imageGen: { mode: 'local' } }) }));
vi.mock('../imageGen/prepareParams.js', () => ({ selectLocalImageModelFromSettings: () => m.model }));
vi.mock('../imageGen/promptPreview.js', () => ({}));
vi.mock('../imageGen/regen.js', () => ({}));
vi.mock('../mediaJobQueue/index.js', () => ({}));
vi.mock('../catalogDB/ingredients.js', () => ({}));
vi.mock('../catalogDB/media.js', () => ({}));
vi.mock('../catalogDB/identityAccess.js', () => ({}));
vi.mock('../universeBuilder/crud.js', () => ({}));

const { resolveCatalogImageTarget } = await import('./catalogMediaRefinement.js');

describe('resolveCatalogImageTarget on a local model', () => {
  it.each([
    // FLUX.2 refuses guides beside the edited image, but takes seeds without one.
    [{ id: 'example-flux2', runner: 'flux2' }, { maxGuides: 0, maxSeeds: 3 }],
    [{ id: 'example-qwen', runner: 'qwen', pipelineClass: 'QwenImage21Pipeline' }, { maxGuides: 3, maxSeeds: 3 }],
    [{ id: 'example-mflux', runner: 'mflux' }, { maxGuides: 0, maxSeeds: 0 }],
  ])('counts the guide and seed images %j takes', async (model, expected) => {
    m.model = model;
    expect(await resolveCatalogImageTarget('example-id')).toMatchObject(expected);
  });
});
