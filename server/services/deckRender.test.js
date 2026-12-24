import { describe, it, expect, vi, beforeEach } from 'vitest';

const enqueueJob = vi.fn(async () => ({ jobId: 'job-1', position: 1, status: 'queued' }));
const getSettings = vi.fn();
const getDeck = vi.fn();
const markCardsRenderQueued = vi.fn(async () => ({}));
const resolveLocalImageModel = vi.fn(() => ({ pythonPath: '/py', selectedModel: { id: 'flux2-klein-4b' } }));
const assertMediaQueueRoom = vi.fn();
vi.mock('./mediaJobQueue/index.js', () => ({ enqueueJob, assertMediaQueueRoom }));
vi.mock('./settings.js', () => ({ getSettings }));
vi.mock('./decks.js', () => ({ getDeck, markCardsRenderQueued }));
vi.mock('../lib/image/imageCleanDefaults.js', () => ({ resolveImageCleaners: () => ({ cleanC2PA: false, denoise: false }) }));
vi.mock('./imageGen/prepareParams.js', () => ({
  resolveLocalImageModel,
}));
const resolveRenderTargetConfig = vi.fn();
vi.mock('./imageGen/cloudProviderConfig.js', () => ({ resolveRenderTargetConfig }));

const { renderDeckCards, selectCardsToRender } = await import('./deckRender.js');

const cards = [
  { id: 'a', key: 'spades-A', name: 'Ace of Spades', prompt: 'one spade', negativePrompt: '', imageRefs: [] },
  { id: 'b', key: 'spades-2', name: 'Two of Spades', prompt: 'two spades', negativePrompt: 'text', imageRefs: ['done.png'] },
  { id: 'c', key: 'spades-3', name: 'Three of Spades', prompt: '', negativePrompt: '', imageRefs: [] },
];
const deck = {
  id: 'd1', name: 'Deck', kind: 'playing', imageMode: null, imageModelId: null,
  influences: { embrace: ['engraving'], avoid: ['blurry'] }, layoutPrompt: 'Full card',
  cardSize: { width: 1024, height: 1536 }, cards,
};

describe('selectCardsToRender', () => {
  it('always skips prompt-less cards, honors an id list, and onlyMissing drops rendered cards', () => {
    expect(selectCardsToRender(cards).map((c) => c.id)).toEqual(['a', 'b']);
    expect(selectCardsToRender(cards, { onlyMissing: true }).map((c) => c.id)).toEqual(['a']);
    expect(selectCardsToRender(cards, { cardIds: ['b', 'c'] }).map((c) => c.id)).toEqual(['b']);
  });
});

describe('renderDeckCards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getDeck.mockResolvedValue(deck);
    getSettings.mockResolvedValue({ imageGen: { mode: 'local', local: { pythonPath: '/py' } } });
  });

  it('rejects an unconfigured External backend before touching the queue', async () => {
    resolveRenderTargetConfig.mockReturnValue({ mode: 'external', cloud: null });
    await expect(renderDeckCards('d1', {})).rejects.toMatchObject({ code: 'IMAGE_GEN_NOT_CONFIGURED', status: 400 });
    expect(enqueueJob).not.toHaveBeenCalled();
  });

  it('refuses a backend that cannot queue with the deck message, a 400', async () => {
    resolveRenderTargetConfig.mockReturnValue({ mode: 'bogus', cloud: null });
    await expect(renderDeckCards('d1', {})).rejects.toMatchObject({
      status: 400, code: 'DECK_EXTERNAL_UNSUPPORTED', message: expect.stringMatching(/^Deck rendering requires a queueable image backend/),
    });
    expect(enqueueJob).not.toHaveBeenCalled();
  });

  it('refuses an unpinned render on an unconfigured install through the real resolver, queueing nothing (#23018)', async () => {
    const actual = await vi.importActual('./imageGen/cloudProviderConfig.js');
    resolveRenderTargetConfig.mockImplementation(actual.resolveRenderTargetConfig);
    getSettings.mockResolvedValue({ imageGen: {} });
    await expect(renderDeckCards('d1', {})).rejects.toMatchObject({ code: 'IMAGE_GEN_NOT_CONFIGURED', status: 400 });
    expect(enqueueJob).not.toHaveBeenCalled();
    expect(markCardsRenderQueued).not.toHaveBeenCalled();
  });

  it('queues External text renders with the destination tag and endpoint binding', async () => {
    resolveRenderTargetConfig.mockReturnValue({ mode: 'external', cloud: null });
    getSettings.mockResolvedValue({ imageGen: { external: { sdapiUrl: 'https://example.test' } } });
    const result = await renderDeckCards('d1', { mode: 'external', onlyMissing: true });
    expect(result).toMatchObject({ mode: 'external', jobs: [{ jobId: 'job-1' }] });
    expect(enqueueJob).toHaveBeenCalledOnce();
    expect(enqueueJob.mock.calls[0][0].params).toMatchObject({
      mode: 'external', sdTarget: expect.stringMatching(/^[a-f0-9]{64}$/), deckCard: { deckId: 'd1', cardId: 'a' },
    });
    expect(resolveLocalImageModel).not.toHaveBeenCalled();
  });

  it('queues one tagged local job per renderable card with the composed prompt and stamps the card', async () => {
    resolveRenderTargetConfig.mockReturnValue({ mode: 'local', cloud: null });
    const result = await renderDeckCards('d1', { onlyMissing: true, seed: 7 });
    expect(resolveRenderTargetConfig).toHaveBeenCalledWith(expect.anything(), 'deck', expect.objectContaining({ recordMode: null, fallbackMode: 'external' }));
    expect(result).toEqual({ mode: 'local', jobs: [{ cardId: 'a', key: 'spades-A', jobId: 'job-1' }], skipped: 2 });
    expect(enqueueJob).toHaveBeenCalledTimes(1);
    const { kind, params, owner } = enqueueJob.mock.calls[0][0];
    expect(kind).toBe('image');
    expect(owner).toBe('decks');
    expect(params).toMatchObject({
      mode: 'local', pythonPath: '/py', modelId: 'flux2-klein-4b', width: 1024, height: 1536, seed: 7,
      prompt: expect.stringContaining('Standard two-way playing-card face'),
      negativePrompt: expect.stringContaining('six rendered as nine'),
      deckCard: { deckId: 'd1', cardId: 'a', key: 'spades-A' },
    });
    expect(markCardsRenderQueued).toHaveBeenCalledTimes(1);
    expect(markCardsRenderQueued).toHaveBeenCalledWith('d1', [{ cardId: 'a', render: expect.objectContaining({ jobId: 'job-1', status: 'queued', mode: 'local', model: 'flux2-klein-4b' }) }]);
  });

  // #8326: another producer can fill the queue between the batch preflight and
  // the last enqueue. The cards that DID queue must still be stamped, and the
  // error must say how many landed rather than read as a total failure.
  it('stamps the queued cards and reports the partial batch when the queue fills mid-batch', async () => {
    resolveRenderTargetConfig.mockReturnValue({ mode: 'local', cloud: null });
    enqueueJob.mockImplementationOnce(async () => ({ jobId: 'job-1', position: 1, status: 'queued' }))
      .mockImplementationOnce(async () => {
        throw Object.assign(new Error('The media queue is full'), { status: 429, code: 'MEDIA_QUEUE_FULL' });
      });
    await expect(renderDeckCards('d1', {})).rejects.toMatchObject({
      status: 429, code: 'MEDIA_QUEUE_FULL', message: 'Queued 1 of 2 card renders — The media queue is full',
      context: { admitted: 1, total: 2 },
    });
    expect(assertMediaQueueRoom).toHaveBeenCalledWith(2);
    expect(markCardsRenderQueued).toHaveBeenCalledWith('d1', [{ cardId: 'a', render: expect.objectContaining({ jobId: 'job-1' }) }]);
  });

  it('spreads the cloud job params under the card params and threads the resolved model', async () => {
    resolveRenderTargetConfig.mockReturnValue({ mode: 'codex', cloud: { enabled: true, modelId: 'gpt-image-2', jobParams: { mode: 'codex', model: 'gpt-image-2', effort: 'high' } } });
    await renderDeckCards('d1', { cardIds: ['b'] });
    const { params } = enqueueJob.mock.calls[0][0];
    expect(params).toMatchObject({
      mode: 'codex', model: 'gpt-image-2', effort: 'high',
      negativePrompt: expect.stringContaining('text, upright duplicate bottom-right index'),
      deckCard: { cardId: 'b' },
    });
    expect(params.pythonPath).toBeUndefined();
    expect(markCardsRenderQueued.mock.calls[0][1][0].render).toMatchObject({ model: 'gpt-image-2' });
  });

  it('400s when nothing is renderable instead of queueing an empty batch', async () => {
    resolveRenderTargetConfig.mockReturnValue({ mode: 'local', cloud: null });
    await expect(renderDeckCards('d1', { cardIds: ['c'] })).rejects.toMatchObject({ code: 'DECK_NO_RENDERABLE_CARDS' });
  });

  it('does not leak a cloud model pin into the local resolver when provider falls back to local (#7363)', async () => {
    getDeck.mockResolvedValue({
      ...deck,
      imageMode: 'codex',
      imageModelId: 'gemini-3-pro-image',
    });
    // Codex is disabled/benched: resolveRenderTargetConfig falls back to local
    resolveRenderTargetConfig.mockReturnValue({ mode: 'local', cloud: null });

    await renderDeckCards('d1', { cardIds: ['a'] });

    expect(resolveRenderTargetConfig).toHaveBeenCalledWith(
      expect.anything(),
      'deck',
      expect.objectContaining({ recordMode: 'codex', recordModel: 'gemini-3-pro-image' }),
    );
    expect(resolveLocalImageModel).toHaveBeenCalledWith(
      expect.anything(),
      { modelId: undefined },
    );
    const { params } = enqueueJob.mock.calls[0][0];
    expect(params).toMatchObject({
      mode: 'local',
      modelId: 'flux2-klein-4b',
    });
    expect(params.modelId).not.toBe('gemini-3-pro-image');
  });

  it('preserves a local model pin when the deck is pinned to local mode', async () => {
    getDeck.mockResolvedValue({
      ...deck,
      imageMode: 'local',
      imageModelId: 'flux2-schnell',
    });
    resolveRenderTargetConfig.mockReturnValue({ mode: 'local', cloud: null });

    await renderDeckCards('d1', { cardIds: ['a'] });

    expect(resolveLocalImageModel).toHaveBeenCalledWith(
      expect.anything(),
      { modelId: 'flux2-schnell' },
    );
  });
});
