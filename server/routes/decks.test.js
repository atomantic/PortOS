import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { randomUUID } from 'node:crypto';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';

// Routing + orchestration test: the DB-backed CRUD is covered by
// decks.db.test.js; here the services are stubbed so the casting gate, the
// stored-pin fallback and the single-card render shape are pinned.
vi.mock('../services/decks.js', () => ({
  listDecks: vi.fn(async () => []),
  listDeckNames: vi.fn(async () => []),
  listDeckPage: vi.fn(async () => ({ items: [], total: 0, limit: 50, offset: 0 })),
  listDeckSummaries: vi.fn(async () => []),
  listDeckSummaryPage: vi.fn(async () => ({ items: [], total: 0, limit: 50, offset: 0 })),
  getDeck: vi.fn(),
  createDeck: vi.fn(),
  updateDeck: vi.fn(),
  deleteDeck: vi.fn(),
  updateCard: vi.fn(),
  applyCardGenerations: vi.fn(async (_id, entries) => entries.length),
  addSample: vi.fn(),
  removeSample: vi.fn(),
}));
vi.mock('../services/deckStyleAnalysis.js', () => ({ analyzeDeckSample: vi.fn() }));
vi.mock('../services/deckPrompts.js', () => ({
  PROMPTS_PER_CALL: 16,
  castDeckFromUniverse: vi.fn(),
  generateDeckCardPrompts: vi.fn(),
}));
vi.mock('../services/deckRender.js', () => ({ renderDeckCards: vi.fn() }));
vi.mock('../services/deckPromptProgress.js', () => ({
  attachClient: vi.fn(() => true),
  beginPromptProgress: vi.fn(() => true),
  emitPromptProgress: vi.fn(),
  finishPromptProgress: vi.fn(),
}));
vi.mock('../services/universeBuilder.js', () => ({ getUniverse: vi.fn() }));
vi.mock('./universeBuilder/shared.js', () => ({
  resolveGalleryImageOrThrow: vi.fn((f) => ({ imageFilename: f, imagePath: `/abs/${f}` })),
}));

import * as svc from '../services/decks.js';
import { analyzeDeckSample } from '../services/deckStyleAnalysis.js';
import { castDeckFromUniverse, generateDeckCardPrompts } from '../services/deckPrompts.js';
import { attachClient, beginPromptProgress, emitPromptProgress, finishPromptProgress } from '../services/deckPromptProgress.js';
import { renderDeckCards } from '../services/deckRender.js';
import { getUniverse } from '../services/universeBuilder.js';
import deckRoutes from './decks.js';

const makeApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/decks', deckRoutes);
  app.use(errorMiddleware);
  return app;
};

const D1 = randomUUID();
const C0 = randomUUID();
const C1 = randomUUID();
const CB = randomUUID();
const card = (id, extra = {}) => ({ id, key: id, name: id, prompt: '', canonRef: null, imageRefs: [], ...extra });
const deck = (extra = {}) => ({
  id: D1, name: 'Deck', kind: 'tarot', universeId: null, styleNotes: '', influences: { embrace: [], avoid: [] },
  promptLlm: { providerId: 'pinned', model: 'pinned-model', effort: 'high' },
  cards: [card(C0, { key: C0 }), card(C1, { key: C1, prompt: 'kept' }), card(CB, { key: 'back' })],
  ...extra,
});

describe('deck routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    svc.getDeck.mockResolvedValue(deck());
    generateDeckCardPrompts.mockImplementation(async ({ onBatchStart, onActivity, onChunk }) => {
      const prompts = [{ cardId: C0, prompt: 'a fool' }];
      await onBatchStart?.({ chunk: 1, chunks: 1, requested: 2 });
      onActivity?.({ chunk: 1, chunks: 1, requested: 2 });
      await onChunk?.(prompts, { chunk: 1, chunks: 1, requested: 2 });
      return { prompts, llm: { provider: 'p', model: 'm' } };
    });
  });

  it('returns the legacy list or a page when requested', async () => {
    const records = [{ id: 'first' }, { id: 'second' }, { id: 'third' }];
    svc.listDecks.mockResolvedValueOnce(records);
    svc.listDeckPage.mockResolvedValueOnce({ items: [records[1]], total: 3, limit: 1, offset: 1 });
    const list = await request(makeApp()).get('/api/decks');
    expect(list.status).toBe(200);
    expect(list.body).toEqual(records);
    const page = await request(makeApp()).get('/api/decks?limit=1&offset=1');
    expect(page.status).toBe(200);
    expect(page.body).toEqual({ items: [records[1]], total: 3, limit: 1, offset: 1 });
    expect(svc.listDeckPage).toHaveBeenCalledWith({ limit: 1, offset: 1 });
    expect(svc.listDecks).toHaveBeenCalledTimes(1);
    expect((await request(makeApp()).get('/api/decks?limit=1&limit=2')).status).toBe(400);
  });

  it('serves lightweight names from GET /api/decks/names without matching /:id and rejects query params', async () => {
    const names = [{ id: D1, name: 'Night Deck', description: 'Moody tarot' }];
    svc.listDeckNames.mockResolvedValueOnce(names);
    const res = await request(makeApp()).get('/api/decks/names');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(names);
    expect(svc.listDeckNames).toHaveBeenCalledTimes(1);
    expect(svc.getDeck).not.toHaveBeenCalled();

    const badQuery = await request(makeApp()).get('/api/decks/names?limit=5');
    expect(badQuery.status).toBe(400);
    expect(svc.listDeckNames).toHaveBeenCalledTimes(1);
  });

  it('dispatches ?view=summary (unpaginated and paginated) and rejects unknown view values', async () => {
    const summaries = [{
      id: D1,
      name: 'Tarot Deck',
      kind: 'tarot',
      universeId: null,
      updatedAt: '2026-12-01T00:00:00.000Z',
      completion: { total: 78, prompted: 10, rendered: 5, inFlight: 1, failed: 0, approved: 2, percent: 6 },
    }];
    svc.listDeckSummaries.mockResolvedValueOnce(summaries);
    svc.listDeckSummaryPage.mockResolvedValueOnce({ items: summaries, total: 1, limit: 10, offset: 0 });
    svc.listDecks.mockResolvedValueOnce([{ id: D1 }]);

    const summaryList = await request(makeApp()).get('/api/decks?view=summary');
    expect(summaryList.status).toBe(200);
    expect(summaryList.body).toEqual(summaries);
    expect(svc.listDeckSummaries).toHaveBeenCalledTimes(1);
    expect(svc.listDecks).not.toHaveBeenCalled();

    const summaryPage = await request(makeApp()).get('/api/decks?view=summary&limit=10&offset=0');
    expect(summaryPage.status).toBe(200);
    expect(summaryPage.body).toEqual({ items: summaries, total: 1, limit: 10, offset: 0 });
    expect(svc.listDeckSummaryPage).toHaveBeenCalledWith({ limit: 10, offset: 0 });

    const fullList = await request(makeApp()).get('/api/decks?view=full');
    expect(fullList.status).toBe(200);
    expect(svc.listDecks).toHaveBeenCalledTimes(1);

    const invalidView = await request(makeApp()).get('/api/decks?view=compact');
    expect(invalidView.status).toBe(400);
  });

  it('validates the create body and returns 201', async () => {
    svc.createDeck.mockResolvedValueOnce({ id: 'd1' });
    const res = await request(makeApp()).post('/api/decks').send({ name: 'X', kind: 'playing', universeId: 'u1' });
    expect(res.status).toBe(201);
    expect(svc.createDeck).toHaveBeenCalledWith({ name: 'X', kind: 'playing', universeId: 'u1', description: '', seedStyleFromUniverse: true });
    expect((await request(makeApp()).post('/api/decks').send({ name: '', kind: 'playing' })).status).toBe(400);
  });

  it('analyze-sample resolves the gallery image and passes the request vision choice through', async () => {
    analyzeDeckSample.mockResolvedValueOnce({ sample: {} });
    const res = await request(makeApp()).post(`/api/decks/${D1}/analyze-sample`).send({ image: 'upload-1.png', providerId: 'vp', model: 'vm' });
    expect(res.status).toBe(200);
    expect(analyzeDeckSample).toHaveBeenCalledWith(expect.objectContaining({
      imageFilename: 'upload-1.png', imagePath: '/abs/upload-1.png', providerId: 'vp', model: 'vm', effort: undefined,
    }));
  });

  it('validates and forwards the deck-wide face orientation settings', async () => {
    svc.updateDeck.mockResolvedValueOnce(deck({ cardOrientation: 'one-way', cardOrientationPrompt: 'Keep both indices upright' }));
    const res = await request(makeApp()).patch(`/api/decks/${D1}`).send({
      cardOrientation: 'one-way', cardOrientationPrompt: 'Keep both indices upright',
    });
    expect(res.status).toBe(200);
    expect(svc.updateDeck).toHaveBeenCalledWith(D1, {
      cardOrientation: 'one-way', cardOrientationPrompt: 'Keep both indices upright',
    });
    expect((await request(makeApp()).patch(`/api/decks/${D1}`).send({ cardOrientation: 'diagonal' })).status).toBe(400);
  });

  it('generate-prompts targets only empty cards by default and skips casting without a universe', async () => {
    const res = await request(makeApp()).post(`/api/decks/${D1}/generate-prompts`).send({});
    expect(res.status).toBe(200);
    expect(castDeckFromUniverse).not.toHaveBeenCalled();
    const call = generateDeckCardPrompts.mock.calls[0][0];
    expect(call.targets.map((c) => c.id)).toEqual([C0, CB]);
    expect(call.universe).toBeNull();
    // The deck's stored pin drives the run when the request names nothing.
    expect(call).toMatchObject({ providerId: 'pinned', model: 'pinned-model', effort: 'high' });
    expect(svc.applyCardGenerations).toHaveBeenCalledWith(D1, [{ cardId: C0, prompt: 'a fool' }], { overwrite: false });
    expect(res.body).toMatchObject({ written: 1, requested: 2, cast: 0 });
  });

  it('generate-prompts casts a universe-linked deck first and applies only new assignments', async () => {
    const linked = deck({ universeId: 'u1', cards: [card(C0, { key: C0 }), card(C1, { key: C1, canonRef: { kind: 'character', id: 'c9', name: 'Kept' } }), card(CB, { key: 'back' })] });
    svc.getDeck.mockResolvedValue(linked);
    getUniverse.mockResolvedValue({ id: 'u1', characters: [] });
    castDeckFromUniverse.mockResolvedValueOnce({
      assignments: [
        { cardId: C0, canonRef: { kind: 'character', id: 'c1', name: 'Hero' } },
        { cardId: C1, canonRef: { kind: 'character', id: 'c2', name: 'Other' } },
      ],
      llm: {},
    });
    const res = await request(makeApp()).post(`/api/decks/${D1}/generate-prompts`).send({ overwrite: true, providerId: 'p9' });
    expect(res.status).toBe(200);
    // A per-call provider switch drops the pinned model/effort (they belong to the other provider).
    expect(castDeckFromUniverse).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'p9', model: undefined, effort: undefined, universe: { id: 'u1', characters: [] } }));
    // The prompt pass sees the freshly cast card without a second deck read.
    expect(generateDeckCardPrompts.mock.calls[0][0].roster.find((c) => c.id === C0).canonRef).toEqual({ kind: 'character', id: 'c1', name: 'Hero' });
    expect(svc.getDeck).toHaveBeenCalledTimes(2);
    // The already-cast card keeps its assignment; only the uncast one is written.
    expect(svc.applyCardGenerations.mock.calls[0][1]).toEqual([{ cardId: C0, canonRef: { kind: 'character', id: 'c1', name: 'Hero' } }]);
    expect(res.body.cast).toBe(2);
  });

  it('generate-prompts 400s when nothing is left to write', async () => {
    svc.getDeck.mockResolvedValue(deck({ cards: [card(C1, { key: C1, prompt: 'kept' })] }));
    const res = await request(makeApp()).post(`/api/decks/${D1}/generate-prompts`).send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('DECK_NO_PROMPT_TARGETS');
    expect(generateDeckCardPrompts).not.toHaveBeenCalled();
  });

  it('identifies and cancels the active run without writing a late result', async () => {
    const path = `/api/decks/${D1}/generate-prompts`;
    const app = makeApp();
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    generateDeckCardPrompts.mockImplementationOnce(async ({ signal, onChunk }) => {
      await onChunk([{ cardId: C0, prompt: 'finished prompt' }]);
      started.resolve(signal);
      await release.promise;
      await onChunk([{ cardId: CB, prompt: 'late prompt' }]);
    });

    const pending = request(app).post(path).send({}).then(response => response);
    try {
      const signal = await started.promise;
      const status = await request(app).get(`${path}/status`);
      const { runId } = status.body.run;
      expect(status.body).toEqual({ run: { runId: expect.any(String), status: 'running' } });
      const duplicate = await request(app).post(path).send({ overwrite: true });
      expect(duplicate.status).toBe(409);
      expect(duplicate.body).toMatchObject({ code: 'DECK_PROMPT_GENERATION_IN_PROGRESS', context: { runId } });
      expect(finishPromptProgress).not.toHaveBeenCalled();

      expect((await request(app).post(`${path}/cancel`).send({ runId: randomUUID() })).status).toBe(404);
      expect(signal.aborted).toBe(false);
      const cancel = await request(app).post(`${path}/cancel`).send({ runId });
      expect(cancel.status).toBe(202);
      expect(cancel.body).toEqual({ ok: true, runId, status: 'cancelling' });
      expect(signal.aborted).toBe(true);
      expect((await request(app).get(`${path}/status`)).body.run.status).toBe('cancelling');
    } finally {
      release.resolve();
    }

    const response = await pending;
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ code: 'DECK_PROMPT_GENERATION_CANCELED', context: { written: 1 } });
    expect(svc.applyCardGenerations.mock.calls).toEqual([[D1, [{ cardId: C0, prompt: 'finished prompt' }], { overwrite: false }]]);
    expect((await request(app).get(`${path}/status`)).body).toEqual({ run: null });
    expect((await request(app).post(path).send({})).status).toBe(200);
  });

  it('generate-prompts streams start/chunk/complete progress frames', async () => {
    const res = await request(makeApp()).post(`/api/decks/${D1}/generate-prompts`).send({});
    expect(res.status).toBe(200);
    expect(beginPromptProgress).toHaveBeenCalledWith(D1);
    expect(beginPromptProgress.mock.invocationCallOrder[0]).toBeLessThan(emitPromptProgress.mock.invocationCallOrder[0]);
    expect(emitPromptProgress).toHaveBeenCalledWith(D1, expect.objectContaining({ type: 'start', requested: 2 }));
    expect(emitPromptProgress).toHaveBeenCalledWith(D1, expect.objectContaining({
      type: 'batch-start', chunk: 1, chunks: 1, written: 0, requested: 2,
    }));
    expect(emitPromptProgress).toHaveBeenCalledWith(D1, expect.objectContaining({
      type: 'activity', chunk: 1, chunks: 1, written: 0, requested: 2,
    }));
    expect(emitPromptProgress).toHaveBeenCalledWith(D1, expect.objectContaining({
      type: 'chunk', chunk: 1, written: 1, requested: 2, cardsWritten: 1, keys: [C0],
    }));
    expect(finishPromptProgress).toHaveBeenCalledWith(D1, expect.objectContaining({
      type: 'complete', written: 1, requested: 2,
    }));
  });

  it('generate-prompts finishes with an error frame when the run throws', async () => {
    generateDeckCardPrompts.mockRejectedValueOnce(new Error('model blew up'));
    const res = await request(makeApp()).post(`/api/decks/${D1}/generate-prompts`).send({});
    expect(res.status).toBe(500);
    expect(finishPromptProgress).toHaveBeenCalledWith(D1, expect.objectContaining({ type: 'error' }));
  });

  it('generate-prompts/progress attaches the deck channel', async () => {
    // The real handler holds the SSE stream open; end it from the mock so
    // the request settles.
    attachClient.mockImplementationOnce((_id, res) => { res.status(200).end(); return true; });
    const res = await request(makeApp()).get(`/api/decks/${D1}/generate-prompts/progress`);
    expect(attachClient).toHaveBeenCalledWith(D1, expect.anything());
    expect(res.status).toBe(200);
  });

  it('single-card render narrows the batch to that card', async () => {
    renderDeckCards.mockResolvedValueOnce({ mode: 'local', jobs: [], skipped: 0 });
    const res = await request(makeApp()).post(`/api/decks/${D1}/cards/${C0}/render`).send({ mode: 'local' });
    expect(res.status).toBe(200);
    expect(renderDeckCards).toHaveBeenCalledWith(D1, { mode: 'local', cardIds: [C0] });
    expect((await request(makeApp()).post(`/api/decks/${D1}/render`).send({ onlyMissing: 'yes' })).status).toBe(400);
  });
});

describe('deck review and print', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    svc.getDeck.mockResolvedValue(deck({ name: 'Night Deck' }));
  });

  it('passes an approval through to the card', async () => {
    svc.updateCard.mockResolvedValue(card(C0, { approvedImageRef: 'a.png' }));
    const res = await request(makeApp()).patch(`/api/decks/${D1}/cards/${C0}`).send({ approved: true, approvalImageRef: 'queen.png' });
    expect(res.status).toBe(200);
    expect(svc.updateCard).toHaveBeenCalledWith(D1, C0, { approved: true, approvalImageRef: 'queen.png' });
  });

  it('downloads a print-ready PDF and refuses an unknown trim', async () => {
    const res = await request(makeApp()).get(`/api/decks/${D1}/print.pdf?paper=a4&trim=tarot&approvedOnly=1&backs=1`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toContain('night-deck-print.pdf');
    expect(res.text.startsWith('%PDF-1.7')).toBe(true);
    const bad = await request(makeApp()).get(`/api/decks/${D1}/print.pdf?trim=huge`);
    expect(bad.status).toBe(400);
  });

  it('prints playing decks at poker size and tarot decks at tarot size unless told otherwise', async () => {
    const { deckPrintTrim } = await import('../lib/deckTemplates.js');
    expect(deckPrintTrim({ kind: 'playing' })).toMatchObject({ widthMm: 63, heightMm: 88 });
    expect(deckPrintTrim({ kind: 'tarot' })).toMatchObject({ widthMm: 70, heightMm: 120 });
    expect(deckPrintTrim({ kind: 'playing' }, 'bridge')).toMatchObject({ widthMm: 57, heightMm: 89 });
  });
});
