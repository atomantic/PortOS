import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware, ServerError } from '../lib/errorHandler.js';

// Stub the service graph — this test verifies routing + the pagination envelope,
// not the DB-backed board logic (covered by moodBoard/db.test.js).
vi.mock('../services/moodBoard/index.js', () => ({
  listBoards: vi.fn(async () => []),
  listBoardSummaries: vi.fn(async () => []),
  listBoardPins: vi.fn(async () => []),
  listBoardNames: vi.fn(async () => []),
  getBoard: vi.fn(),
  createBoard: vi.fn(),
  combineBoards: vi.fn(),
  updateBoard: vi.fn(),
  deleteBoard: vi.fn(),
  addBoardItem: vi.fn(),
  backfillGalleryPrompts: vi.fn(),
  updateBoardItem: vi.fn(),
  removeBoardItem: vi.fn(),
  linkPinterestBoard: vi.fn(),
  unlinkPinterestBoard: vi.fn(),
  syncPinterestBoard: vi.fn(),
  importXPost: vi.fn(),
  composeBoardCollage: vi.fn(),
  extractItemFrames: vi.fn(),
  renderBoardItem: vi.fn(),
}));

// The synthesis service pulls the aiProvider/promptRunner stack — stub it so
// this stays a routing test (service behavior is covered in its own suite).
vi.mock('../services/moodBoardStyleSynthesis.js', () => ({
  synthesizeBoardStyle: vi.fn(),
}));

vi.mock('../services/moodBoardCompositeStyle.js', () => ({
  composeBoardPrompt: vi.fn(),
}));

vi.mock('../services/moodBoard/refineTaste.js', () => ({
  refineBoardTaste: vi.fn(),
  previewBoardTasteRefine: vi.fn(),
}));
import { previewBoardTasteRefine, refineBoardTaste } from '../services/moodBoard/refineTaste.js';

vi.mock('../services/moodBoard/generateMore.js', () => ({ startGenerateJob: vi.fn(), getGenerateJob: vi.fn() }));
import { startGenerateJob, getGenerateJob } from '../services/moodBoard/generateMore.js';

vi.mock('../services/moodBoard/usages.js', () => ({ listMoodBoardUsages: vi.fn() }));
import { listMoodBoardUsages } from '../services/moodBoard/usages.js';

import * as svc from '../services/moodBoard/index.js';
import { synthesizeBoardStyle } from '../services/moodBoardStyleSynthesis.js';
import { composeBoardPrompt } from '../services/moodBoardCompositeStyle.js';
import moodBoardRoutes from './moodBoard.js';
import { summarizeBoard } from '../services/moodBoard/logic.js';

const makeApp = (authContext) => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.portosAuthContext = authContext; next(); });
  app.use('/api/mood-boards', moodBoardRoutes);
  app.use(errorMiddleware);
  return app;
};

describe('mood-board routes', () => {
  beforeEach(() => vi.clearAllMocks());

  it('GET /names serves the picker projection rather than a board lookup', async () => {
    svc.listBoardNames.mockResolvedValueOnce([{ id: 'mb-1', name: 'A' }]);
    const res = await request(makeApp()).get('/api/mood-boards/names');
    expect(res.status).toBe(200);
    expect(res.body).toEqual([{ id: 'mb-1', name: 'A' }]);
    expect(svc.getBoard).not.toHaveBeenCalled();
  });

  it('GET /:id/usages reads the suites for an existing board and 404s a missing one', async () => {
    svc.getBoard.mockResolvedValueOnce({ id: 'mb-1' });
    listMoodBoardUsages.mockResolvedValueOnce({ films: [{ id: 'wr-work-1', name: 'Film' }], musicVideos: [], storyboards: [], codeAnimations: [] });
    const found = await request(makeApp()).get('/api/mood-boards/mb-1/usages');
    expect(found.status).toBe(200);
    expect(found.body.films).toEqual([{ id: 'wr-work-1', name: 'Film' }]);
    expect(listMoodBoardUsages).toHaveBeenCalledWith('mb-1');
    svc.getBoard.mockResolvedValueOnce(null);
    expect((await request(makeApp()).get('/api/mood-boards/gone/usages')).status).toBe(404);
  });

  it('creates a composite from exactly two distinct boards with validated input', async () => {
    svc.combineBoards.mockResolvedValueOnce({ id: 'mb-composite', name: 'New style' });
    const res = await request(makeApp()).post('/api/mood-boards/combine')
      .send({ name: 'New style', providerId: 'writer', boardIds: ['mb-a', 'mb-b'] });
    expect(res.status).toBe(201);
    expect(res.body.id).toBe('mb-composite');
    expect(svc.combineBoards).toHaveBeenCalledWith({ name: 'New style', providerId: 'writer', boardIds: ['mb-a', 'mb-b'] });
    for (const boardIds of [['mb-a', 'mb-a'], ['mb-a'], ['mb-a', 'mb-b', 'mb-c'], [42, 'mb-b']]) {
      const invalid = await request(makeApp()).post('/api/mood-boards/combine').send({ name: 'New style', providerId: 'writer', boardIds });
      expect(invalid.status).toBe(400);
    }
    expect(svc.combineBoards).toHaveBeenCalledTimes(1);
  });

  describe('GET /pins', () => {
    it('looks an asset up by media key, else by image URL, and needs one of them', async () => {
      svc.listBoardPins.mockResolvedValue([{ id: 'mb-1', name: 'A', pinnedItemId: 'mbi-1' }]);
      const byKey = await request(makeApp()).get('/api/mood-boards/pins?mediaKey=image%3Ahero.png');
      expect(byKey.status).toBe(200);
      expect(byKey.body).toEqual([{ id: 'mb-1', name: 'A', pinnedItemId: 'mbi-1' }]);
      expect(svc.listBoardPins).toHaveBeenLastCalledWith({ mediaKey: 'image:hero.png' });
      await request(makeApp()).get('/api/mood-boards/pins?imageUrl=%2Fdata%2Fimage-refs%2Fsheet.png');
      expect(svc.listBoardPins).toHaveBeenLastCalledWith({ imageUrl: '/data/image-refs/sheet.png' });
      for (const query of ['', '?mediaKey=not-a-key', '?imageUrl=']) {
        expect((await request(makeApp()).get(`/api/mood-boards/pins${query}`)).status).toBe(400);
      }
      expect(svc.getBoard).not.toHaveBeenCalled();
    });
  });

  describe('GET /', () => {
    it('returns the full boards array for view=full', async () => {
      svc.listBoards.mockResolvedValueOnce([{ id: 'mb-1', name: 'A' }]);
      const res = await request(makeApp()).get('/api/mood-boards?view=full');
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body).toHaveLength(1);
      expect(svc.listBoards).toHaveBeenCalledWith();
      expect(svc.listBoardSummaries).not.toHaveBeenCalled();
    });

    it('serves board-card rows by default, under 400 KB, without loading full boards', async () => {
      const items = Array.from({ length: 40 }, (_, i) => ({
        id: `item-${i}`, type: 'image', imageUrl: `/data/images/example-${i}.png`, caption: 'c'.repeat(200), analyzed: true,
      }));
      svc.listBoardSummaries.mockResolvedValueOnce(Array.from({ length: 100 }, (_, i) => summarizeBoard({
        id: `mb-${i}`, name: `Example board ${i}`, description: 'd'.repeat(300), items,
      })));
      const res = await request(makeApp()).get('/api/mood-boards');
      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(100);
      expect(Buffer.byteLength(res.text)).toBeLessThan(400_000);
      expect(svc.listBoards).not.toHaveBeenCalled();
    });

    it('returns a bounded envelope when pagination is requested', async () => {
      svc.listBoards.mockResolvedValueOnce(
        Array.from({ length: 5 }, (_, i) => ({ id: `mb-${i}`, name: `B${i}` }))
      );
      const res = await request(makeApp()).get('/api/mood-boards?view=full&limit=2&offset=1');
      expect(res.status).toBe(200);
      expect(res.body.items).toHaveLength(2);
      expect(res.body.items[0].id).toBe('mb-1');
      expect(res.body.total).toBe(5);
      expect(res.body.limit).toBe(2);
      expect(res.body.offset).toBe(1);
    });
  });

  describe('GET /:id', () => {
    it('returns 404 when the board is missing', async () => {
      svc.getBoard.mockResolvedValueOnce(null);
      const res = await request(makeApp()).get('/api/mood-boards/nope');
      expect(res.status).toBe(404);
    });

    it('returns the board when found', async () => {
      svc.getBoard.mockResolvedValueOnce({ id: 'mb-1', name: 'A' });
      const res = await request(makeApp()).get('/api/mood-boards/mb-1');
      expect(res.status).toBe(200);
      expect(res.body.id).toBe('mb-1');
    });
  });

  describe('POST /:id/synthesize-style (#4188 Phase 4)', () => {
    it('404s when the board is missing', async () => {
      svc.getBoard.mockResolvedValueOnce(null);
      const res = await request(makeApp()).post('/api/mood-boards/nope/synthesize-style').send({});
      expect(res.status).toBe(404);
      expect(synthesizeBoardStyle).not.toHaveBeenCalled();
    });

    it('passes the board and the validated style context to the service', async () => {
      const board = { id: 'mb-1', name: 'A', items: [] };
      svc.getBoard.mockResolvedValueOnce(board);
      synthesizeBoardStyle.mockResolvedValueOnce({ proposed: {}, diff: { hasChanges: false } });
      const res = await request(makeApp()).post('/api/mood-boards/mb-1/synthesize-style').send({
        styleNotes: 'current',
        influences: { embrace: ['a'], avoid: [] },
        locked: { influencesAvoid: true },
        providerId: 'ollama',
        model: 'qwen',
      });
      expect(res.status).toBe(200);
      expect(synthesizeBoardStyle).toHaveBeenCalledWith({
        board,
        styleNotes: 'current',
        influences: { embrace: ['a'], avoid: [] },
        locked: { influencesAvoid: true },
        providerId: 'ollama',
        model: 'qwen',
      });
    });

    it('400s on an unknown body key (strict schema)', async () => {
      const res = await request(makeApp()).post('/api/mood-boards/mb-1/synthesize-style').send({
        universeId: 'w-1',
      });
      expect(res.status).toBe(400);
      expect(synthesizeBoardStyle).not.toHaveBeenCalled();
    });
  });

  describe('POST /:id/compose-prompt', () => {
    it('404s when the board is missing', async () => {
      svc.getBoard.mockResolvedValueOnce(null);
      const res = await request(makeApp()).post('/api/mood-boards/nope/compose-prompt').send({});
      expect(res.status).toBe(404);
      expect(composeBoardPrompt).not.toHaveBeenCalled();
    });

    it('persists the composed style on the board', async () => {
      const board = { id: 'mb-1', name: 'A', items: [] };
      const style = { prompt: 'ink wash dusk', negativePrompt: null, rationale: 'tactile', analyzedItemCount: 1, providerId: 'ollama', model: 'qwen', composedAt: '2026-08-14T00:00:00.000Z' };
      svc.getBoard.mockResolvedValueOnce(board);
      composeBoardPrompt.mockResolvedValueOnce(style);
      svc.updateBoard.mockResolvedValueOnce({ ...board, style });
      const res = await request(makeApp()).post('/api/mood-boards/mb-1/compose-prompt').send({ providerId: 'ollama', model: 'qwen', effort: 'high' });
      expect(res.status).toBe(200);
      expect(composeBoardPrompt).toHaveBeenCalledWith({ board, providerId: 'ollama', model: 'qwen', effort: 'high' });
      expect(svc.updateBoard).toHaveBeenCalledWith('mb-1', { style });
      expect(res.body.style.prompt).toBe('ink wash dusk');
    });

    it('returns the composer error without writing a style', async () => {
      svc.getBoard.mockResolvedValueOnce({ id: 'mb-1', name: 'Ink' });
      composeBoardPrompt.mockRejectedValueOnce(new ServerError('Invalid or oversized board style', {
        status: 502, code: 'COMPOSITE_BAD_JSON',
      }));
      const res = await request(makeApp()).post('/api/mood-boards/mb-1/compose-prompt').send({});
      expect(res.status).toBe(502);
      expect(res.body.code).toBe('COMPOSITE_BAD_JSON');
      expect(svc.updateBoard).not.toHaveBeenCalled();
    });

    it('400s on an unknown body key', async () => {
      const res = await request(makeApp()).post('/api/mood-boards/mb-1/compose-prompt').send({ bogus: 'high' });
      expect(res.status).toBe(400);
      expect(composeBoardPrompt).not.toHaveBeenCalled();
    });
  });

  describe('POST /:id/refine-taste', () => {
    const board = { id: 'mb-1', items: [], taste: { extractedAt: '2026-12-01T00:00:00.000Z' } };
    const refined = { extractedAt: '2026-12-02T00:00:00.000Z', demoHtml: '<p>new</p>' };

    it('saves the refined demo with the validated request', async () => {
      svc.getBoard.mockResolvedValueOnce(board).mockResolvedValueOnce(board);
      refineBoardTaste.mockResolvedValueOnce(refined);
      svc.updateBoard.mockResolvedValueOnce({ ...board, taste: refined });
      const body = { providerId: 'claude-tui', itemIds: ['p1', 'p2'], instructions: '  Denser nav  ', referenceImage: 'ref.png' };
      const res = await request(makeApp()).post('/api/mood-boards/mb-1/refine-taste').send(body);
      expect(res.status).toBe(200);
      expect(refineBoardTaste).toHaveBeenCalledWith({ board, ...body, instructions: 'Denser nav' });
      expect(svc.updateBoard).toHaveBeenCalledWith('mb-1', { taste: refined });
    });

    it('does not overwrite a demo replaced while the refinement ran', async () => {
      svc.getBoard.mockResolvedValueOnce(board).mockResolvedValueOnce({ ...board, taste: { extractedAt: '2026-12-03T00:00:00.000Z' } });
      refineBoardTaste.mockResolvedValueOnce(refined);
      const res = await request(makeApp()).post('/api/mood-boards/mb-1/refine-taste').send({ instructions: 'x' });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('DESIGN_DEMO_CHANGED');
      expect(svc.updateBoard).not.toHaveBeenCalled();
    });

    it('400s on missing instructions, too many pins, repeated pins, or a path as the reference', async () => {
      for (const body of [
        {},
        { instructions: '   ' },
        { instructions: 'x', itemIds: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] },
        { instructions: 'x', itemIds: ['a', 'a'] },
        { instructions: 'x', referenceImage: '../secret.png' },
      ]) {
        const res = await request(makeApp()).post('/api/mood-boards/mb-1/refine-taste').send(body);
        expect(res.status).toBe(400);
      }
      expect(refineBoardTaste).not.toHaveBeenCalled();
    });

    it('previews the exact prompt without running a model', async () => {
      svc.getBoard.mockResolvedValueOnce(board);
      previewBoardTasteRefine.mockResolvedValueOnce({ sentPrompt: 'full prompt', promptAdditions: [] });
      const res = await request(makeApp()).post('/api/mood-boards/mb-1/refine-taste/preview').send({ instructions: 'x' });
      expect(res.status).toBe(200);
      expect(res.body.sentPrompt).toBe('full prompt');
      expect(previewBoardTasteRefine).toHaveBeenCalledWith({ board, itemIds: [], instructions: 'x' });
      expect(refineBoardTaste).not.toHaveBeenCalled();
    });
  });

  describe('POST /:id/x-post', () => {
    it('imports into the board named by the path', async () => {
      svc.importXPost.mockResolvedValueOnce({ board: { id: 'mb-1' }, added: 2 });
      const res = await request(makeApp()).post('/api/mood-boards/mb-1/x-post').send({ url: 'https://x.com/user/status/1' });
      expect(res.status).toBe(200);
      expect(svc.importXPost.mock.calls[0][0]).toBe('mb-1');
    });

    it('400s on a non-http(s) url (schema gate)', async () => {
      const res = await request(makeApp()).post('/api/mood-boards/mb-1/x-post').send({ url: 'not a url' });
      expect(res.status).toBe(400);
      expect(svc.importXPost).not.toHaveBeenCalled();
    });
  });
  describe('collage + frame extraction', () => {
    it('applies collage defaults and rejects out-of-range frame counts', async () => {
      svc.composeBoardCollage.mockResolvedValueOnce({ filename: 'c.jpg' });
      const ok = await request(makeApp()).post('/api/mood-boards/mb-1/collage').send({});
      expect(ok.status).toBe(200);
      expect(svc.composeBoardCollage).toHaveBeenCalledWith('mb-1', { framesPerVideo: 3, addFramesToBoard: false, cellSize: 512 });
      const bad = await request(makeApp()).post('/api/mood-boards/mb-1/collage').send({ framesPerVideo: 99 });
      expect(bad.status).toBe(400);
    });

    it('takes a count or picked times for per-item frame extraction', async () => {
      svc.extractItemFrames.mockResolvedValueOnce({ added: 4 });
      const ok = await request(makeApp()).post('/api/mood-boards/mb-1/items/i1/extract-frames').send({ count: 4 });
      expect(ok.status).toBe(200);
      expect(svc.extractItemFrames).toHaveBeenCalledWith('mb-1', 'i1', { count: 4 });
      expect((await request(makeApp()).post('/api/mood-boards/mb-1/items/i1/extract-frames').send({})).status).toBe(400);
      expect((await request(makeApp()).post('/api/mood-boards/mb-1/items/i1/extract-frames').send({ times: [1.25, 3] })).status).toBe(200);
      expect(svc.extractItemFrames).toHaveBeenLastCalledWith('mb-1', 'i1', { times: [1.25, 3] });
      expect((await request(makeApp()).post('/api/mood-boards/mb-1/items/i1/extract-frames').send({ count: 2, times: [1] })).status).toBe(400);
    });

    it('queues a note render (202) on an optional backend pin', async () => {
      svc.renderBoardItem.mockResolvedValueOnce({ jobId: 'job-1', item: { id: 'i1' } });
      const ok = await request(makeApp()).post('/api/mood-boards/mb-1/items/i1/render').send({});
      expect(ok.status).toBe(202);
      expect(svc.renderBoardItem).toHaveBeenCalledWith('mb-1', 'i1', {});
      expect((await request(makeApp()).post('/api/mood-boards/mb-1/items/i1/render').send({ target: 'deck' })).status).toBe(400);
    });
  });
});


describe('mood-board generate routes', () => {
  it('validates bounded batches and forwards independent prompt and image choices', async () => {
    startGenerateJob.mockResolvedValue({ status: 'running' });
    const body = { requestId: '12345678-1234-4123-8123-123456789abc', providerId: 'writer', model: 'writer-model', render: { mode: 'grok', width: 1024, height: 576 } };
    const res = await request(makeApp()).post('/api/mood-boards/example/generate').send(body);
    expect(res.status).toBe(202);
    expect(startGenerateJob).toHaveBeenCalledWith('example', expect.objectContaining({ ...body, count: 1 }), { hasHostControl: false });
    startGenerateJob.mockClear();
    for (const invalid of [{ count: 5 }, { render: { width: 3840, height: 3840 } }, { render: { mode: 'unknown' } }, { requestId: '' }, { hasHostControl: true }]) {
      expect((await request(makeApp()).post('/api/mood-boards/example/generate').send({ ...body, ...invalid })).status).toBe(400);
    }
    expect(startGenerateJob).not.toHaveBeenCalled();
    getGenerateJob.mockReturnValue({ status: 'queued', items: [] });
    expect((await request(makeApp()).get('/api/mood-boards/example/generate')).body.status).toBe('queued');
  });

  it.each([
    ['operator session', { enabled: true, authenticated: true, method: 'session' }, true],
    ['delegated session', { enabled: true, authenticated: true, method: 'session', sessionLabel: 'agent' }, false],
    ['peer', { enabled: true, authenticated: true, method: 'peer' }, false],
  ])('derives prompt-writer authority from a %s', async (_name, context, hasHostControl) => {
    startGenerateJob.mockResolvedValue({ status: 'running' });
    const payload = { requestId: '12345678-1234-4123-8123-123456789abc', providerId: 'example-tui' };
    const res = await request(makeApp(context)).post('/api/mood-boards/example/generate').send(payload);
    expect(res.status).toBe(202);
    expect(startGenerateJob).toHaveBeenLastCalledWith('example', expect.objectContaining(payload), { hasHostControl });
  });
});

describe('mood-board list query validation', () => {
  it('GET / 400s on a repeated pagination key and never lists boards', async () => {
    vi.clearAllMocks();
    const res = await request(makeApp()).get('/api/mood-boards?limit=1&limit=2');
    expect(res.status).toBe(400);
    expect(svc.listBoards).not.toHaveBeenCalled();
  });
});
