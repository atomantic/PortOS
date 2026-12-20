import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';

const state = vi.hoisted(() => ({ threads: [] }));

vi.mock('../services/brain/brainStorage.js', async (importOriginal) => ({
  // The brain barrel mounts every sub-router; keep their module-level imports resolvable.
  ...(await importOriginal()),
  getById: vi.fn(),
  getThreadListRows: vi.fn(async () => state.threads),
  create: vi.fn(async (_type, data) => {
    const thread = { id: `thread-${state.threads.length + 1}`, ...data };
    state.threads.push(thread);
    return thread;
  }),
  updateWith: vi.fn(async (_type, id, fn) => {
    const fresh = state.threads.find((t) => t.id === id);
    if (!fresh) return null;
    Object.assign(fresh, fn({ ...fresh }));
    return fresh;
  }),
}));
vi.mock('../services/catalogDB/ingredients.js', async (importOriginal) => ({ ...(await importOriginal()), getIngredient: vi.fn() }));
vi.mock('../services/writersRoom/local.js', async (importOriginal) => ({
  ...(await importOriginal()),
  createWork: vi.fn(async ({ title, kind }) => ({ id: 'wr-work-1', title, kind })),
  saveDraftBody: vi.fn(async () => ({})),
}));
vi.mock('../services/musicVideo/projects/projects.js', async (importOriginal) => ({
  ...(await importOriginal()),
  createProject: vi.fn(async (input) => ({ id: 'mv-1', ...input })),
}));

import * as brainStorage from '../services/brain/brainStorage.js';
import { getIngredient } from '../services/catalogDB/ingredients.js';
import { createWork, saveDraftBody } from '../services/writersRoom/local.js';
import { createProject } from '../services/musicVideo/projects/projects.js';
import developRoutes from './brain.js';

const app = express();
app.use(express.json());
app.use('/api/brain', developRoutes);
app.use(errorMiddleware);

const IDEA = { id: 'idea-1', title: 'Lighthouse Keeper', oneLiner: 'A keeper hears the sea talk.', notes: 'Second line: "quoted" & raw.' };
const INGREDIENT = { id: 'idea-abc', type: 'idea', name: 'Glass City', payload: { summary: 'A city made of glass.', notes: 'Light bends.' } };
const EXACT = `${IDEA.oneLiner}\n\n${IDEA.notes}`;

beforeEach(() => {
  state.threads.length = 0;
  vi.clearAllMocks();
  brainStorage.getById.mockImplementation(async (type, id) => (type === 'ideas' && id === IDEA.id ? IDEA : null));
  getIngredient.mockImplementation(async (id) => (id === INGREDIENT.id ? INGREDIENT : null));
});

const develop = (source, target) => request(app).post('/api/brain/develop').send({ source, target });

describe('POST /api/brain/develop', () => {
  it('develops a Brain idea as a screenplay with the text carried over exactly', async () => {
    const res = await develop({ kind: 'brain.idea', id: IDEA.id }, 'screenplay');
    expect(res.status).toBe(201);
    expect(createWork).toHaveBeenCalledWith({ title: IDEA.title, kind: 'screenplay' });
    expect(saveDraftBody).toHaveBeenCalledWith('wr-work-1', EXACT);
    expect(res.body.target.openPath).toBe('/film/wr-work-1');
    expect(res.body.thread.refs).toEqual([
      { kind: 'brain.idea', id: IDEA.id, label: IDEA.title },
      { kind: 'work', id: 'wr-work-1', label: IDEA.title },
    ]);
    expect(res.body.thread.nextAction).toBe('Write the opening scene');
  });

  it('develops a Brain idea as a music video', async () => {
    const res = await develop({ kind: 'brain.idea', id: IDEA.id }, 'music-video');
    expect(createProject).toHaveBeenCalledWith({ name: IDEA.title, concept: { prompt: EXACT } });
    expect(res.body.target.openPath).toBe('/music-video/mv-1/setup');
    expect(res.body.thread.nextAction).toBe('Choose the song');
    expect(res.body.thread.refs.map((r) => r.kind)).toEqual(['brain.idea', 'music-video']);
  });

  it('develops a Catalog idea ingredient as a screenplay and a music video', async () => {
    const source = { kind: 'catalog.ingredient', id: INGREDIENT.id };
    const first = await develop(source, 'screenplay');
    expect(saveDraftBody).toHaveBeenCalledWith('wr-work-1', 'A city made of glass.\n\nLight bends.');
    expect(first.body.thread.refs[0]).toEqual({ kind: 'catalog.ingredient', id: INGREDIENT.id, label: 'Glass City' });
    await develop(source, 'music-video');
    expect(createProject).toHaveBeenCalledWith({ name: 'Glass City', concept: { prompt: 'A city made of glass.\n\nLight bends.' } });
  });

  it('adds both refs to the one open thread when developed twice', async () => {
    const source = { kind: 'brain.idea', id: IDEA.id };
    const first = await develop(source, 'screenplay');
    const second = await develop(source, 'music-video');
    expect(first.body.created).toBe(true);
    expect(second.body.created).toBe(false);
    expect(state.threads).toHaveLength(1);
    expect(state.threads[0].refs.map((r) => r.kind)).toEqual(['brain.idea', 'work', 'music-video']);
  });

  it('starts a fresh thread when the only one referencing the idea is done', async () => {
    state.threads.push({ id: 'old', status: 'done', refs: [{ kind: 'brain.idea', id: IDEA.id }] });
    const res = await develop({ kind: 'brain.idea', id: IDEA.id }, 'screenplay');
    expect(res.body.created).toBe(true);
    expect(state.threads).toHaveLength(2);
  });

  it('returns 404 and creates nothing for a missing source', async () => {
    for (const source of [{ kind: 'brain.idea', id: 'nope' }, { kind: 'catalog.ingredient', id: 'nope' }]) {
      const res = await develop(source, 'screenplay');
      expect(res.status).toBe(404);
    }
    getIngredient.mockResolvedValueOnce({ ...INGREDIENT, type: 'character' });
    expect((await develop({ kind: 'catalog.ingredient', id: INGREDIENT.id }, 'music-video')).status).toBe(404);
    expect(createWork).not.toHaveBeenCalled();
    expect(createProject).not.toHaveBeenCalled();
    expect(brainStorage.create).not.toHaveBeenCalled();
  });

  it('rejects an unknown target', async () => {
    expect((await develop({ kind: 'brain.idea', id: IDEA.id }, 'novel')).status).toBe(400);
  });
});
