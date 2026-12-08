import { describe, expect, it, vi } from 'vitest';

vi.mock('../settings.js', () => ({ getSettings: vi.fn(async () => ({})) }));

import { dispatchCodeAnimationCreativeTool } from './creativeTools.js';

const deps = () => ({
  queueMusicGeneration: vi.fn(async () => ({ jobId: 'audio-1' })),
  enqueueJob: vi.fn(async () => ({ jobId: 'media-1' })),
  startSunoImport: vi.fn(async () => ({ trackId: 'suno-1' })),
  searchCatalog: vi.fn(async () => ({ results: [] })),
  resolveSheetMode: vi.fn(async () => 'local'),
  renderCatalogSheet: vi.fn(async () => ({ jobId: 'sheet-1' })),
});

describe('code animation creative tools', () => {
  it('allows music tools on the benchmark and still refuses picture tools', async () => {
    const doubles = deps();
    const song = await dispatchCodeAnimationCreativeTool('music_create', { prompt: 'dusty oscillators', engine: 'acestep' }, { assetMode: 'music', deps: doubles });
    expect(song.result.jobId).toBe('audio-1');
    await expect(dispatchCodeAnimationCreativeTool('image_generate', { prompt: 'a terminal' }, { assetMode: 'music', deps: doubles }))
      .rejects.toMatchObject({ code: 'ASSET_MODE_FORBIDDEN' });
    expect(doubles.enqueueJob).not.toHaveBeenCalled();
  });

  it('refuses every tool for the pure-code benchmark before calling a service', async () => {
    const doubles = deps();
    await expect(dispatchCodeAnimationCreativeTool('music_create', { prompt: 'a drone' }, { assetMode: 'pure-code', deps: doubles }))
      .rejects.toMatchObject({ code: 'ASSET_MODE_FORBIDDEN' });
    expect(doubles.queueMusicGeneration).not.toHaveBeenCalled();
  });

  it('queues a local song and refuses Suno and fal under the default policy', async () => {
    const doubles = deps();
    const song = await dispatchCodeAnimationCreativeTool('music_create', { prompt: 'dusty oscillators', engine: 'acestep' }, { deps: doubles });
    expect(song.result.jobId).toBe('audio-1');
    expect(doubles.queueMusicGeneration).toHaveBeenCalledWith(expect.objectContaining({
      engine: 'acestep',
      creativeProviderPolicy: 'local-free',
    }));
    await expect(dispatchCodeAnimationCreativeTool('music_import_suno', { url: 'https://suno.com/song/example' }, { deps: doubles }))
      .rejects.toMatchObject({ code: 'PROVIDER_POLICY' });
    expect(doubles.startSunoImport).not.toHaveBeenCalled();
    await expect(dispatchCodeAnimationCreativeTool('image_generate', { prompt: 'a terminal', mode: 'fal' }, { deps: doubles }))
      .rejects.toMatchObject({ code: 'PROVIDER_POLICY' });
    const image = await dispatchCodeAnimationCreativeTool('image_generate', { prompt: 'a terminal', mode: 'fal' }, {
      providerPolicy: 'allow-paid',
      deps: doubles,
    });
    expect(image.result).toMatchObject({ mode: 'fal', jobId: 'media-1' });
    expect(doubles.enqueueJob).toHaveBeenCalledWith(expect.objectContaining({ creativeProviderPolicy: 'allow-paid', params: expect.objectContaining({ mode: 'fal' }) }));
  });

  it('checks the sheet backend the catalog renderer will actually use', async () => {
    const doubles = deps();
    doubles.resolveSheetMode.mockResolvedValue('higgsfield');
    await expect(dispatchCodeAnimationCreativeTool('catalog_sheet', { id: 'cat-1' }, { deps: doubles }))
      .rejects.toMatchObject({ code: 'PROVIDER_POLICY' });
    expect(doubles.renderCatalogSheet).not.toHaveBeenCalled();
    doubles.resolveSheetMode.mockResolvedValue('grok');
    const sheet = await dispatchCodeAnimationCreativeTool('catalog_sheet', { id: 'cat-1' }, { deps: doubles });
    expect(sheet.result.mode).toBe('grok');
    expect(doubles.renderCatalogSheet).toHaveBeenCalledWith('cat-1', {});
  });
});
