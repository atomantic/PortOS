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
  remove: vi.fn(async (_type, id) => { state.threads = state.threads.filter((t) => t.id !== id); }),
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
  getWork: vi.fn(async () => ({ status: 'drafting' })),
}));
vi.mock('../services/musicVideo/projects/projects.js', async (importOriginal) => ({
  ...(await importOriginal()),
  createProject: vi.fn(async (input) => ({ id: 'mv-1', ...input })),
  getProjectSummariesByIds: vi.fn(),
}));

vi.mock('../services/catalogDB/refs.js', async (importOriginal) => ({ ...(await importOriginal()), linkIngredientToRef: vi.fn(async () => {}), unlinkIngredientFromRef: vi.fn(async () => {}) }));
vi.mock('../services/storyboards/index.js', async (importOriginal) => ({
  ...(await importOriginal()),
  createStoryboard: vi.fn(async (input) => ({ id: 'sb-1', ...input })),
}));
vi.mock('../services/storyBuilder/crud.js', async (importOriginal) => ({
  ...(await importOriginal()),
  createStorySession: vi.fn(async (input) => ({ id: 'story-1', ...input })),
}));
const EXISTING_FILMS = vi.hoisted(() => ({ 'film-1': 'In Progress Film', 'mv-made': 'Made Video' }));
vi.mock('../services/threadRefs.js', async (importOriginal) => ({
  ...(await importOriginal()),
  resolveThreadRefs: vi.fn(async ([ref]) => [EXISTING_FILMS[ref.id]
    ? { kind: ref.kind, id: ref.id, label: EXISTING_FILMS[ref.id], url: `/film/${ref.id}`, resolved: true, state: 'live' }
    : { kind: ref.kind, id: ref.id, label: ref.kind, url: null, resolved: false, reason: 'missing-target' }]),
}));
vi.mock('../services/creativeSketches/store.js', async (importOriginal) => ({ ...(await importOriginal()), readSketch: vi.fn(), decideSketch: vi.fn(async () => {}) }));
vi.mock('../services/auth.js', async (importOriginal) => ({ ...(await importOriginal()), verifyRequestSessionIdentity: vi.fn() }));

import * as brainStorage from '../services/brain/brainStorage.js';
import { decideSketch, readSketch } from '../services/creativeSketches/store.js';
import { verifyRequestSessionIdentity } from '../services/auth.js';
import { getIngredient } from '../services/catalogDB/ingredients.js';
import { createWork, saveDraftBody } from '../services/writersRoom/local.js';
import { linkIngredientToRef, unlinkIngredientFromRef } from '../services/catalogDB/refs.js';
import { dropLinksTo } from '../services/brain/threadLinks.js';
import { createStoryboard } from '../services/storyboards/index.js';
import { createProject, getProjectSummariesByIds } from '../services/musicVideo/projects/projects.js';
import { createStorySession } from '../services/storyBuilder/crud.js';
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
  brainStorage.getById.mockImplementation(async (type, id) => (type === 'threads' ? state.threads.find((t) => t.id === id) : type === 'ideas' && id === IDEA.id ? IDEA : null));
  getIngredient.mockImplementation(async (id) => (id === INGREDIENT.id ? INGREDIENT : null));
});

const DRAFT_ID = '00000000-0000-4000-8000-000000000001';
const DRAFT = { id: DRAFT_ID, idea_id: IDEA.id, version: 2, status: 'kept', title: IDEA.title, output: 'The keeper answers the sea.\n\nSecond beat.' };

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

  it('carries a Catalog idea\'s owning universe, tags and usage link to every target', async () => {
    const owned = { ...INGREDIENT, tags: ['noir', ' noir ', ''], owningUniverse: { id: 'uni-1', name: 'U' } };
    getIngredient.mockImplementation(async (id) => (id === owned.id ? owned : null));
    const source = { kind: 'catalog.ingredient', id: owned.id };
    const mv = await develop(source, 'music-video');
    expect(createProject).toHaveBeenCalledWith({ name: 'Glass City', concept: { prompt: 'A city made of glass.\n\nLight bends.', universeId: 'uni-1' } });
    expect(linkIngredientToRef).toHaveBeenCalledWith(owned.id, 'music-video', 'mv-1', expect.any(String));
    expect(mv.body.thread.tags).toEqual(['noir']);
    const film = await develop(source, 'screenplay');
    expect(film.status).toBe(201);
    expect(createWork).toHaveBeenCalledWith({ title: 'Glass City', kind: 'screenplay', universeId: 'uni-1' });
    const sb = await develop(source, 'storyboard');
    expect(sb.status).toBe(201);
    expect(createStoryboard).toHaveBeenCalledWith({ name: 'Glass City', plot: 'A city made of glass.\n\nLight bends.', universeId: 'uni-1' });
    expect(linkIngredientToRef).toHaveBeenCalledWith(owned.id, 'storyboard', 'sb-1', expect.any(String));
    expect(sb.body.target.openPath).toBe('/storyboards/sb-1');
  });

  it('develops a Brain idea as a storyboard, keeping its tags and linking no Catalog ingredient', async () => {
    brainStorage.getById.mockImplementation(async (type, id) => (type === 'ideas' && id === IDEA.id ? { ...IDEA, tags: ['sea'] } : null));
    const res = await develop({ kind: 'brain.idea', id: IDEA.id }, 'storyboard');
    expect(createStoryboard).toHaveBeenCalledWith({ name: IDEA.title, plot: EXACT });
    expect(res.body.thread.tags).toEqual(['sea']);
    expect(res.body.thread.refs.map((r) => r.kind)).toEqual(['brain.idea', 'storyboard']);
    expect(linkIngredientToRef).not.toHaveBeenCalled();
  });

  it('develops a Catalog idea as a Story Builder story seeded with its text, universe and ingredient', async () => {
    getIngredient.mockResolvedValue({ ...INGREDIENT, owningUniverse: { id: 'uni-1' } });
    const res = await develop({ kind: 'catalog.ingredient', id: INGREDIENT.id }, 'story-builder');
    expect(res.status).toBe(201);
    expect(createStorySession).toHaveBeenCalledWith({
      title: INGREDIENT.name, seedIdea: 'A city made of glass.\n\nLight bends.', universeId: 'uni-1', catalogIngredientIds: [INGREDIENT.id],
    });
    expect(res.body.target).toMatchObject({ kind: 'story-builder', id: 'story-1', openPath: '/story-builder/story-1/idea' });
    expect(res.body.thread.nextAction).toBe('Lock the idea');
    expect(linkIngredientToRef).toHaveBeenCalledWith(INGREDIENT.id, 'story-builder', 'story-1', expect.anything());
  });

  describe('linking an existing project (targetId)', () => {
    it('attaches the idea to the chosen film without creating a project', async () => {
      const res = await request(app).post('/api/brain/develop').send({ source: { kind: 'brain.idea', id: IDEA.id }, target: 'screenplay', targetId: 'film-1' });
      expect(res.status).toBe(201);
      expect(createWork).not.toHaveBeenCalled();
      expect(res.body.target).toEqual({ kind: 'work', id: 'film-1', label: 'In Progress Film', openPath: '/film/film-1' });
      expect(res.body.thread.refs.map((r) => [r.kind, r.id])).toEqual([['brain.idea', IDEA.id], ['work', 'film-1']]);
    });

    it('merges into the idea\'s open thread and links the Catalog ingredient', async () => {
      const source = { kind: 'catalog.ingredient', id: INGREDIENT.id };
      await develop(source, 'music-video');
      const res = await request(app).post('/api/brain/develop').send({ source, target: 'screenplay', targetId: 'film-1' });
      expect(res.body.created).toBe(false);
      expect(state.threads).toHaveLength(1);
      expect(linkIngredientToRef).toHaveBeenLastCalledWith(INGREDIENT.id, 'work', 'film-1', expect.anything());
    });

    it.each([
      ['a finished video', { status: 'complete', renderHistoryId: 'r1' }, ''],
      ['a video its autonomous run is making', { status: 'draft', autonomousRun: { status: 'running' } }, ''],
      ['a video without a song', { status: 'draft' }, 'Choose the song'],
      ['a video with a song', { status: 'draft', trackId: 't1' }, 'Plan the scenes'],
    ])('links %s with a thread that asks only for work still to do', async (_label, project, nextAction) => {
      getProjectSummariesByIds.mockResolvedValue([{ id: 'mv-made', ...project }]);
      const res = await request(app).post('/api/brain/develop').send({ source: { kind: 'brain.idea', id: IDEA.id }, target: 'music-video', targetId: 'mv-made' });
      expect(res.body.thread).toMatchObject({ nextAction, status: nextAction ? 'open' : 'done', closedAt: nextAction ? null : expect.any(String) });
    });

    it('returns 404 and changes nothing when the project does not exist', async () => {
      const res = await request(app).post('/api/brain/develop').send({ source: { kind: 'brain.idea', id: IDEA.id }, target: 'screenplay', targetId: 'gone' });
      expect(res.status).toBe(404);
      expect(brainStorage.create).not.toHaveBeenCalled();
      expect(createWork).not.toHaveBeenCalled();
    });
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

  it('makes only a sketch into a mood board, a track or a Catalog idea', async () => {
    for (const target of ['mood-board', 'track', 'catalog-idea']) {
      expect((await develop({ kind: 'brain.idea', id: IDEA.id }, target)).status, target).toBe(400);
    }
    expect(brainStorage.create).not.toHaveBeenCalled();
  });

  it('rejects an unknown target', async () => {
    expect((await develop({ kind: 'brain.idea', id: IDEA.id }, 'novel')).status).toBe(400);
  });

  describe('a Workbench draft source', () => {
    const source = { kind: 'creative.sketch', id: DRAFT_ID };
    beforeEach(() => {
      readSketch.mockImplementation(async (id) => {
        if (id !== DRAFT_ID) throw Object.assign(new Error('Idea draft not found.'), { status: 404, code: 'NOT_FOUND' });
        return { ...DRAFT };
      });
      verifyRequestSessionIdentity.mockResolvedValue({ kind: 'session', label: null });
    });

    it('seeds a Music Video from the draft output and threads against the parent idea', async () => {
      const res = await develop(source, 'music-video');
      expect(res.status).toBe(201);
      expect(createProject).toHaveBeenCalledWith({ name: IDEA.title, concept: { prompt: DRAFT.output } });
      expect(res.body.truncated).toBeNull();
      expect(res.body.thread.refs).toEqual([
        { kind: 'brain.idea', id: IDEA.id, label: IDEA.title },
        { kind: 'music-video', id: 'mv-1', label: IDEA.title },
      ]);
    });

    it('takes the source name of the release before', async () => {
      const res = await develop({ ...source, kind: 'brain.workbench-draft' }, 'music-video');
      expect(res.body.thread.refs[0]).toEqual({ kind: 'brain.idea', id: IDEA.id, label: IDEA.title });
    });

    it('carries the parent idea\'s tags onto the new thread', async () => {
      brainStorage.getById.mockImplementation(async (type, id) => (type === 'ideas' && id === IDEA.id ? { ...IDEA, tags: ['sea', ' sea ', 'light'] } : null));
      const res = await develop(source, 'music-video');
      expect(res.body.thread.tags).toEqual(['sea', 'light']);
    });

    it('returns 404 and creates nothing when the parent idea is gone', async () => {
      brainStorage.getById.mockResolvedValue(null);
      expect((await develop(source, 'music-video')).status).toBe(404);
      expect(createProject).not.toHaveBeenCalled();
      expect(brainStorage.create).not.toHaveBeenCalled();
    });

    it('seeds a screenplay from a ready draft and shares the idea thread with the idea-level action', async () => {
      readSketch.mockResolvedValueOnce({ ...DRAFT, status: 'ready' });
      await develop(source, 'screenplay');
      expect(saveDraftBody).toHaveBeenCalledWith('wr-work-1', DRAFT.output);
      expect(decideSketch).toHaveBeenCalledExactlyOnceWith(DRAFT_ID, { action: 'keep' });
      const second = await develop({ kind: 'brain.idea', id: IDEA.id }, 'music-video');
      expect(second.body.created).toBe(false);
      expect(state.threads).toHaveLength(1);
      expect(state.threads[0].refs.map((r) => r.kind)).toEqual(['brain.idea', 'work', 'music-video']);
    });

    it('cuts a draft longer than the Music Video concept limit and reports the count', async () => {
      readSketch.mockResolvedValueOnce({ ...DRAFT, output: 'x'.repeat(8500) });
      const res = await develop(source, 'music-video');
      expect(createProject.mock.calls[0][0].concept.prompt).toHaveLength(8000);
      expect(res.body.truncated).toEqual({ field: 'concept.prompt', limit: 8000, length: 8500 });
    });

    it('keeps the whole draft for a screenplay, which has no length limit', async () => {
      const output = 'y'.repeat(8500);
      readSketch.mockResolvedValueOnce({ ...DRAFT, output });
      const res = await develop(source, 'screenplay');
      expect(saveDraftBody).toHaveBeenCalledWith('wr-work-1', output);
      expect(res.body.truncated).toBeNull();
    });

    it('refuses a draft that is not ready or kept, or has no text, and creates nothing', async () => {
      for (const patch of [{ status: 'queued' }, { status: 'running' }, { status: 'failed' }, { status: 'parked' }, { output: '  ' }]) {
        readSketch.mockResolvedValueOnce({ ...DRAFT, ...patch });
        const res = await develop(source, 'music-video');
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('IDEA_DRAFT_NOT_READY');
      }
      expect(createProject).not.toHaveBeenCalled();
      expect(brainStorage.create).not.toHaveBeenCalled();
    });

    it('returns 404 for an unknown draft and 400 for a malformed draft id', async () => {
      expect((await develop({ ...source, id: '00000000-0000-4000-8000-0000000000ff' }, 'screenplay')).status).toBe(404);
      expect((await develop({ ...source, id: 'not-a-uuid' }, 'screenplay')).status).toBe(400);
      expect(createWork).not.toHaveBeenCalled();
    });

    it('requires a signed-in operator session, as the Workbench routes do', async () => {
      const gated = express();
      gated.use(express.json());
      gated.use((req, _res, next) => { req.portosAuthContext = { enabled: true }; next(); });
      gated.use('/api/brain', developRoutes);
      gated.use(errorMiddleware);
      verifyRequestSessionIdentity.mockResolvedValue({ kind: 'token', label: 'agent' });
      const refused = await request(gated).post('/api/brain/develop').send({ source, target: 'screenplay' });
      expect(refused.status).toBe(403);
      expect(createWork).not.toHaveBeenCalled();
      verifyRequestSessionIdentity.mockResolvedValue({ kind: 'session', label: null });
      const allowed = await request(gated).post('/api/brain/develop').send({ source, target: 'screenplay' });
      expect(allowed.status).toBe(201);
    });
  });
});

describe('taking a link back', () => {
  const source = { kind: 'brain.idea', id: IDEA.id };
  const undo = (ref, from = source) => request(app).post('/api/brain/develop/undo').send({ source: from, ref });

  it('removes a thread that only recorded the link, and the Catalog usage link with it', async () => {
    await develop(source, 'screenplay');
    expect((await undo({ kind: 'work', id: 'wr-work-1' })).body).toEqual({ unlinked: true });
    expect(state.threads).toEqual([]);
    const note = { kind: 'catalog.ingredient', id: INGREDIENT.id };
    await develop(note, 'music-video');
    await undo({ kind: 'music-video', id: 'mv-1' }, note);
    expect(state.threads).toEqual([]);
    const linked = linkIngredientToRef.mock.lastCall;
    expect(unlinkIngredientFromRef).toHaveBeenCalledExactlyOnceWith(...linked);
    expect((await undo({ kind: 'work', id: 'wr-work-1' })).body).toEqual({ unlinked: false });
  });

  it.each([
    ['a note', { notes: 'Ask Sam' }],
    ['a next step', { nextAction: 'Call the harbor' }],
    ['a title', { title: 'Autumn project' }],
  ])('keeps a thread the user gave %s, without the project', async (_label, edit) => {
    await develop(source, 'screenplay');
    Object.assign(state.threads[0], edit);
    await undo({ kind: 'work', id: 'wr-work-1' });
    expect(state.threads[0]).toMatchObject({ ...edit, refs: [{ kind: 'brain.idea', id: IDEA.id }] });
  });

  it('leaves no to-do behind for a deleted project, and nothing else changed', async () => {
    await develop(source, 'screenplay');
    await dropLinksTo({ kind: 'work', id: 'another' });
    expect(state.threads).toHaveLength(1);
    await dropLinksTo({ kind: 'work', id: 'wr-work-1' });
    expect(state.threads).toEqual([]);
  });

  it('unlinks a sketch from what it became, and links it again for Undo', async () => {
    const sketch = { kind: 'creative.sketch', id: DRAFT_ID };
    readSketch.mockResolvedValue({ ...DRAFT, idea_id: null });
    const link = () => request(app).post('/api/brain/develop').send({ source: sketch, target: 'mood-board', targetId: 'mv-made' });
    expect((await link()).body.thread).toMatchObject({ status: 'done', nextAction: '', refs: [{ kind: 'creative.sketch', id: DRAFT_ID }, { kind: 'mood-board', id: 'mv-made' }] });
    expect((await undo({ kind: 'mood-board', id: 'mv-made' }, sketch)).body).toEqual({ unlinked: true });
    expect(state.threads).toEqual([]);
    expect((await link()).status).toBe(201);
  });

  it('rejects a ref that no idea can be developed as', async () => {
    expect((await undo({ kind: 'goal', id: 'g1' })).status).toBe(400);
  });
});
