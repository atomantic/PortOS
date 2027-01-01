/** POST /ingredients/:id/media/from-mood-board: batched metadata reads and single-transaction attachMediaBatch upserts. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';

const getIngredient = vi.hoisted(() => vi.fn());
const attachMediaBatch = vi.hoisted(() => vi.fn());
const attachMedia = vi.hoisted(() => vi.fn());
const updateMediaLibrary = vi.hoisted(() => vi.fn());
const getMoodBoard = vi.hoisted(() => vi.fn());
const readImageGenerationMetadata = vi.hoisted(() => vi.fn());
const resolveImageInputPath = vi.hoisted(() => vi.fn());

vi.mock('../services/catalog/catalogDB.js', () => ({
  getIngredient,
  attachMediaBatch,
  attachMedia,
  updateMediaLibrary,
}));
vi.mock('../services/moodBoard/index.js', () => ({
  getBoard: getMoodBoard,
}));
vi.mock('../services/catalog/catalogMedia.js', () => ({
  readImageGenerationMetadata,
  uploadIngredientMediaFile: vi.fn(),
  recordIngredientVoiceMemo: vi.fn(),
}));
vi.mock('../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, resolveImageInputPath };
});

const { default: router } = await import('./catalogMedia.js');
const app = express();
app.use(express.json());
app.use(router);
app.use(errorMiddleware);

beforeEach(() => {
  vi.clearAllMocks();
  getIngredient.mockResolvedValue({ id: 'cat-chr-1', type: 'character', name: 'Nora' });
  resolveImageInputPath.mockImplementation((key) => (key.startsWith('missing') ? null : `/data/images/${key}`));
  readImageGenerationMetadata.mockImplementation(async (key) => ({ prompt: `Prompt for ${key}` }));
  attachMediaBatch.mockImplementation(async (items) => items.map((item) => ({
    ingredientId: item.ingredientId,
    mediaKey: item.mediaKey,
    kind: item.kind,
    caption: item.caption,
    metadata: item.metadata || {},
    library: item.library || {},
  })));
});

describe('POST /ingredients/:id/media/from-mood-board', () => {
  it('batches metadata reads and persists valid items in one attachMediaBatch call while preserving skipped items', async () => {
    getMoodBoard.mockResolvedValue({
      id: 'board-1',
      items: [
        { id: 'item-1', mediaKey: 'image:nora-17.png', caption: 'Nora at 17 in the rain' },
        { id: 'item-2', mediaKey: 'image:missing-file.png', caption: 'Missing image' },
        { id: 'item-3', mediaKey: 'video:clip-1.mp4', caption: 'Reference clip' },
        { id: 'item-4', mediaKey: 'bad-prefix:foo.png', caption: 'Invalid key' },
      ],
    });

    const res = await request(app)
      .post('/ingredients/cat-chr-1/media/from-mood-board')
      .send({
        boardId: 'board-1',
        itemIds: ['item-1', 'item-2', 'item-3', 'item-4', 'item-missing'],
        variant: { era: 'teen' },
        tags: ['Rain', 'Coat'],
        inferAge: true,
      });

    expect(res.status).toBe(201);
    expect(res.body.skipped).toEqual(['item-2', 'item-4', 'item-missing']);
    expect(res.body.attached).toHaveLength(2);
    expect(attachMedia).not.toHaveBeenCalled();
    expect(updateMediaLibrary).not.toHaveBeenCalled();
    expect(readImageGenerationMetadata).toHaveBeenCalledTimes(1);
    expect(readImageGenerationMetadata).toHaveBeenCalledWith('nora-17.png');
    expect(attachMediaBatch).toHaveBeenCalledTimes(1);
    expect(attachMediaBatch).toHaveBeenCalledWith([
      {
        ingredientId: 'cat-chr-1',
        mediaKey: 'nora-17.png',
        kind: 'reference',
        role: null,
        caption: 'Nora at 17 in the rain',
        metadata: { prompt: 'Prompt for nora-17.png' },
        library: { variant: { era: 'teen', age: 17 }, tags: ['Rain', 'Coat'] },
        mergeLibrary: true,
      },
      {
        ingredientId: 'cat-chr-1',
        mediaKey: 'clip-1.mp4',
        kind: 'video',
        role: null,
        caption: 'Reference clip',
        library: { variant: { era: 'teen' }, tags: ['Rain', 'Coat'] },
        mergeLibrary: true,
      },
    ]);
  });

  it('skips attachMediaBatch and returns empty attached when every itemId is invalid or missing', async () => {
    getMoodBoard.mockResolvedValue({
      id: 'board-1',
      items: [{ id: 'item-1', mediaKey: 'image:missing-1.png' }],
    });

    const res = await request(app)
      .post('/ingredients/cat-chr-1/media/from-mood-board')
      .send({ boardId: 'board-1', itemIds: ['item-1', 'unknown'] });

    expect(res.status).toBe(201);
    expect(res.body).toEqual({ attached: [], skipped: ['item-1', 'unknown'] });
    expect(readImageGenerationMetadata).not.toHaveBeenCalled();
    expect(attachMediaBatch).not.toHaveBeenCalled();
  });

  it('caps concurrent image metadata reads at 8 and preserves input order', async () => {
    const count = 12;
    const boardItems = Array.from({ length: count }, (_, i) => ({
      id: `item-${i}`,
      mediaKey: `image:img-${i}.png`,
      caption: `Pose ${i}`,
    }));
    getMoodBoard.mockResolvedValue({ id: 'board-1', items: boardItems });

    let inFlight = 0;
    let maxInFlight = 0;
    const resolvers = [];
    readImageGenerationMetadata.mockImplementation((key) => new Promise((resolve) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      resolvers.push(() => {
        inFlight -= 1;
        resolve({ prompt: `Meta ${key}` });
      });
    }));

    const pending = Promise.resolve(
      request(app)
        .post('/ingredients/cat-chr-1/media/from-mood-board')
        .send({ boardId: 'board-1', itemIds: boardItems.map((item) => item.id) }),
    );

    await vi.waitFor(() => expect(resolvers).toHaveLength(8));
    expect(maxInFlight).toBe(8);
    // Drain in reverse order to prove input order is preserved.
    while (resolvers.length > 0) {
      resolvers.pop()();
      await new Promise((r) => setTimeout(r, 0));
    }

    const res = await pending;
    expect(res.status).toBe(201);
    expect(maxInFlight).toBeLessThanOrEqual(8);
    expect(attachMediaBatch).toHaveBeenCalledTimes(1);
    expect(attachMediaBatch.mock.calls[0][0].map((item) => item.mediaKey))
      .toEqual(boardItems.map((_, i) => `img-${i}.png`));
  });

  it('returns 404 when the ingredient or mood board does not exist', async () => {
    getIngredient.mockResolvedValueOnce(null);
    const missingIng = await request(app)
      .post('/ingredients/cat-chr-missing/media/from-mood-board')
      .send({ boardId: 'board-1', itemIds: ['item-1'] });
    expect(missingIng.status).toBe(404);
    expect(attachMediaBatch).not.toHaveBeenCalled();

    getMoodBoard.mockResolvedValueOnce(null);
    const missingBoard = await request(app)
      .post('/ingredients/cat-chr-1/media/from-mood-board')
      .send({ boardId: 'board-missing', itemIds: ['item-1'] });
    expect(missingBoard.status).toBe(404);
    expect(attachMediaBatch).not.toHaveBeenCalled();
  });

  it('preserves explicit tags: [] and empty-normalizing variant in the library patch', async () => {
    getMoodBoard.mockResolvedValue({
      id: 'board-1',
      items: [{ id: 'item-1', mediaKey: 'image:existing.png', caption: 'Existing image' }],
    });

    const res = await request(app)
      .post('/ingredients/cat-chr-1/media/from-mood-board')
      .send({
        boardId: 'board-1',
        itemIds: ['item-1'],
        tags: [],
        variant: { label: '   ' },
      });

    expect(res.status).toBe(201);
    expect(attachMediaBatch).toHaveBeenCalledTimes(1);
    expect(attachMediaBatch).toHaveBeenCalledWith([
      {
        ingredientId: 'cat-chr-1',
        mediaKey: 'existing.png',
        kind: 'reference',
        role: null,
        caption: 'Existing image',
        metadata: { prompt: 'Prompt for existing.png' },
        library: { variant: { label: '' }, tags: [] },
        mergeLibrary: true,
      },
    ]);
  });
});

describe('accept contextual view edit', () => {
  const body = { slot: 'front', mediaKey: 'edited.png', sourceMediaKey: 'source.png', sourceKind: 'reference' };
  const post = value => request(app).post('/ingredients/cat-chr-1/media/views/accept-edit').send(value);
  it('delegates an explicit replacement to the locked update with exact source key and kind', async () => {
    updateMediaLibrary.mockResolvedValueOnce({ mediaKey: 'edited.png', library: { view: { slot: 'front' } } });
    expect((await post(body)).status).toBe(200);
    expect(updateMediaLibrary).toHaveBeenCalledWith('cat-chr-1', 'edited.png', 'reference', { view: { slot: 'front' } },
      { onlyIfViewEditOf: { mediaKey: 'source.png', kind: 'reference' } });
  });
  it('returns conflict if the slot or candidate lineage has changed', async () => {
    updateMediaLibrary.mockResolvedValueOnce(null);
    const response = await post(body);
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('CATALOG_VIEW_CHANGED');
  });
  it('rejects missing candidate bytes and invalid slot or source kind before mutating', async () => {
    expect((await post({ ...body, mediaKey: 'missing.png' })).status).toBe(422);
    expect((await post({ ...body, slot: 'other' })).status).toBe(400);
    expect((await post({ ...body, sourceKind: 'video' })).status).toBe(400);
    expect(updateMediaLibrary).not.toHaveBeenCalled();
  });
});
