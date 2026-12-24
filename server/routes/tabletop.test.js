import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { request } from '../lib/testHelper.js';
import { mockPathsDataRoot } from '../lib/mockPathsDataRoot.js';

const { tempRoot, makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'portos-tabletop-' });

vi.mock('../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../lib/fileUtils.js');
  return makeProxy(actual);
});

const enqueueJob = vi.fn();
vi.mock('../services/mediaJobQueue/index.js', () => ({
  enqueueJob: (...args) => enqueueJob(...args),
  assertMediaQueueRoom: () => {},
}));
vi.mock('../services/settings.js', () => ({ getSettings: async () => ({}) }));
const resolveRenderTargetConfig = vi.fn();
vi.mock('../services/imageGen/cloudProviderConfig.js', () => ({
  resolveRenderTargetConfig: (...args) => resolveRenderTargetConfig(...args),
}));
vi.mock('../services/imageGen/prepareParams.js', () => ({
  resolveLocalImageModel: () => ({ pythonPath: '/usr/bin/python3', selectedModel: { id: 'local-model' } }),
}));

vi.mock('../services/imageGen/external.js', () => ({
  externalImageJobParams: () => ({ mode: 'external', sdapiUrl: 'http://192.0.2.10:7860' }),
}));

const runPromptThroughProvider = vi.fn();
vi.mock('../services/promptRunner.js', () => ({
  // "tiny-window" declares a small context window so the refusal path can be exercised.
  resolveProviderAndModel: async ({ providerId }) => ({
    provider: providerId === 'tiny-window'
      ? { id: providerId, contextWindow: 2000 }
      : { id: providerId || 'active-provider' },
    selectedModel: 'model-a',
  }),
  assertProvider: () => {},
  runPromptThroughProvider: (...args) => runPromptThroughProvider(...args),
}));

const getDeck = vi.fn();
vi.mock('../services/decks.js', () => ({ getDeck: (...args) => getDeck(...args) }));

const emitToOperators = vi.fn();
vi.mock('../services/socketIo.js', () => ({ emitToOperators: (...args) => emitToOperators(...args) }));

const { default: routes } = await import('./tabletop.js');
const { tabletopPrintDescription } = await import('../lib/tabletop/tabletopPrint.js');
const { attachComponentRender, markComponentRenderTerminal } = await import('../services/tabletop/records.js');
const { starterTabletopRules } = await import('../lib/tabletop/tabletopRules.js');

const app = () => {
  const a = express();
  a.use(express.json());
  a.use('/api/tabletop', routes);
  a.use(errorMiddleware);
  return a;
};

const createGame = async (body = { name: 'Harbor Lights' }) => {
  const res = await request(app()).post('/api/tabletop').send(body);
  expect(res.status).toBe(201);
  return res.body;
};

beforeEach(async () => {
  vi.clearAllMocks();
  await rm(join(tempRoot, 'tabletop'), { recursive: true, force: true });
});
afterAll(cleanup);

describe('tabletop game records', () => {
  it('creates, lists, patches and deletes a game', async () => {
    const game = await createGame({ name: 'Harbor Lights', pitch: 'Guide ships home' });
    expect(game.id).toMatch(/^tabletop-/);
    expect(game).toMatchObject({ name: 'Harbor Lights', pitch: 'Guide ships home', components: [], rulebook: [] });

    const list = await request(app()).get('/api/tabletop');
    expect(list.body.map((g) => g.id)).toEqual([game.id]);

    const patched = await request(app()).patch(`/api/tabletop/${game.id}`)
      .send({ players: { min: 2, max: 4 }, playTimeMinutes: 45, artStyle: 'gouache', writerLlm: { providerId: 'p1', model: 'm1', effort: null } });
    expect(patched.status).toBe(200);
    expect(patched.body).toMatchObject({ players: { min: 2, max: 4 }, playTimeMinutes: 45, artStyle: 'gouache', writerLlm: { providerId: 'p1', model: 'm1', effort: null } });

    // null clears a nullable field; absent fields are kept.
    const cleared = await request(app()).patch(`/api/tabletop/${game.id}`).send({ playTimeMinutes: null });
    expect(cleared.body.playTimeMinutes).toBeNull();
    expect(cleared.body.artStyle).toBe('gouache');

    expect((await request(app()).delete(`/api/tabletop/${game.id}`)).body).toEqual({ id: game.id });
    expect((await request(app()).get(`/api/tabletop/${game.id}`)).status).toBe(404);
  });

  it('returns projected summary cards without full detail arrays on GET /api/tabletop while keeping GET /:id full', async () => {
    const game = await createGame({ name: 'Harbor Lights', pitch: 'Guide ships home', format: 'board' });
    const addedComponents = await request(app()).post(`/api/tabletop/${game.id}/components`).send({
      components: [
        { kind: 'card', name: 'Storm Surge', quantity: 3, text: 'Move back 2.' },
        { kind: 'board', name: 'Harbor Map', quantity: 1 },
      ],
    });
    const [card] = addedComponents.body.components;
    await request(app()).patch(`/api/tabletop/${game.id}/components/${card.id}`).send({ status: 'approved' });
    await attachComponentRender({ gameId: game.id, componentId: card.id, filename: 'job-1.png', jobId: 'job-1' });
    await request(app()).patch(`/api/tabletop/${game.id}/components/${card.id}`).send({ status: 'approved' });

    const addedSections = await request(app()).post(`/api/tabletop/${game.id}/rulebook`).send({
      sections: [
        { title: 'Setup', body: 'Long setup markdown.' },
        { title: 'Scoring', body: 'Long scoring markdown.' },
      ],
    });
    await request(app()).patch(`/api/tabletop/${game.id}/rulebook/${addedSections.body.rulebook[0].id}`).send({ status: 'approved' });

    const fullBefore = (await request(app()).get(`/api/tabletop/${game.id}`)).body;
    const rules = starterTabletopRules(fullBefore);
    await request(app()).put(`/api/tabletop/${game.id}/rules`).send({ rules });

    runPromptThroughProvider.mockResolvedValueOnce({
      text: JSON.stringify({ sections: [{ title: 'Variant', body: 'Optional.' }] }),
      provider: { id: 'p' },
      model: 'm',
    });
    await request(app()).post(`/api/tabletop/${game.id}/write`).send({ target: 'rulebook', request: 'Add a variant' });

    const listRes = await request(app()).get('/api/tabletop');
    expect(listRes.status).toBe(200);
    expect(listRes.body).toHaveLength(1);
    const [summary] = listRes.body;
    expect(summary).toEqual({
      id: game.id,
      name: 'Harbor Lights',
      format: 'board',
      pitch: 'Guide ships home',
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
      completion: {
        components: 2,
        approved: 1,
        withArt: 1,
        pieces: 4,
        byKind: { board: 1, card: 1, piece: 0, token: 0, die: 0, box: 0, other: 0 },
        sections: 2,
        sectionsApproved: 1,
      },
    });
    expect(summary).not.toHaveProperty('components');
    expect(summary).not.toHaveProperty('rulebook');
    expect(summary).not.toHaveProperty('rules');
    expect(summary).not.toHaveProperty('writerHistory');

    // Pagination returns the same projected summary shape and respects limit/offset.
    const second = await createGame({ name: 'Anchor Bay', format: 'card' });
    const paged = await request(app()).get('/api/tabletop?limit=1&offset=0');
    expect(paged.status).toBe(200);
    expect(paged.body).toMatchObject({ total: 2, limit: 1, offset: 0 });
    expect(paged.body.items).toHaveLength(1);
    expect(paged.body.items[0]).toHaveProperty('completion');
    expect(paged.body.items[0]).not.toHaveProperty('components');
    expect(paged.body.items[0]).not.toHaveProperty('rulebook');
    expect(paged.body.items[0]).not.toHaveProperty('rules');
    expect(paged.body.items[0]).not.toHaveProperty('writerHistory');
    expect([game.id, second.id]).toContain(paged.body.items[0].id);

    // Single-game endpoint still returns the complete sanitized record.
    const detailRes = await request(app()).get(`/api/tabletop/${game.id}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.components).toHaveLength(2);
    expect(detailRes.body.rulebook).toHaveLength(2);
    expect(detailRes.body.rules).toEqual(rules);
    expect(detailRes.body.writerHistory).toHaveLength(1);
  });

  it('announces every save, including a render filed by the server, so an open editor can refetch', async () => {
    const game = await createGame();
    expect(emitToOperators).toHaveBeenLastCalledWith('tabletop:changed', { id: game.id });
    const added = await request(app()).post(`/api/tabletop/${game.id}/components`).send({ components: [{ kind: 'card', name: 'Beacon', prompt: 'a beacon' }] });
    const [component] = added.body.components;

    emitToOperators.mockClear();
    await attachComponentRender({ gameId: game.id, componentId: component.id, filename: 'job-9.png', jobId: 'job-9' });
    expect(emitToOperators).toHaveBeenCalledExactlyOnceWith('tabletop:changed', { id: game.id });

    emitToOperators.mockClear();
    await request(app()).patch(`/api/tabletop/${game.id}`).send({ theme: 'fog' });
    await request(app()).delete(`/api/tabletop/${game.id}`);
    expect(emitToOperators.mock.calls).toEqual([['tabletop:changed', { id: game.id }], ['tabletop:changed', { id: game.id }]]);
  });

  it('refuses an inverted player range and unknown fields', async () => {
    const game = await createGame();
    expect((await request(app()).patch(`/api/tabletop/${game.id}`).send({ players: { min: 5, max: 2 } })).status).toBe(400);
    expect((await request(app()).patch(`/api/tabletop/${game.id}`).send({ components: [] })).status).toBe(400);
    expect((await request(app()).get(`/api/tabletop/${game.id}?x=1`)).status).toBe(400);
  });

  it('adds, edits, curates and deletes components with kind defaults', async () => {
    const game = await createGame();
    const added = await request(app()).post(`/api/tabletop/${game.id}/components`).send({
      components: [
        { kind: 'card', name: 'Storm Surge', group: 'Event deck', quantity: 3, text: 'All ships move back 2.' },
        { kind: 'board', name: 'Harbor', size: { widthMm: 600, heightMm: 400 } },
      ],
    });
    expect(added.status).toBe(201);
    const [card, board] = added.body.components;
    expect(card).toMatchObject({ kind: 'card', quantity: 3, status: 'draft', size: null, imageRefs: [], render: null });
    expect(board.size).toEqual({ widthMm: 600, heightMm: 400 });

    const approved = await request(app()).patch(`/api/tabletop/${game.id}/components/${card.id}`).send({ status: 'approved', prompt: 'a towering wave' });
    expect(approved.body.components[0]).toMatchObject({ status: 'approved', prompt: 'a towering wave', text: 'All ships move back 2.' });

    expect((await request(app()).post(`/api/tabletop/${game.id}/components`).send({ components: [{ kind: 'spaceship', name: 'X' }] })).status).toBe(400);
    expect((await request(app()).patch(`/api/tabletop/${game.id}/components/cmp-missing`).send({ name: 'Y' })).status).toBe(404);

    const removed = await request(app()).delete(`/api/tabletop/${game.id}/components/${board.id}`);
    expect(removed.body.components.map((c) => c.id)).toEqual([card.id]);
  });

  it('adds, reorders and deletes rulebook sections', async () => {
    const game = await createGame();
    const added = await request(app()).post(`/api/tabletop/${game.id}/rulebook`).send({
      sections: [{ title: 'Setup' }, { title: 'Turn order', body: 'Clockwise.' }, { title: 'Scoring' }],
    });
    const [setup, turn, scoring] = added.body.rulebook;
    const moved = await request(app()).patch(`/api/tabletop/${game.id}/rulebook/${scoring.id}`).send({ position: 0, status: 'approved' });
    expect(moved.body.rulebook.map((s) => s.title)).toEqual(['Scoring', 'Setup', 'Turn order']);
    expect(moved.body.rulebook[0].status).toBe('approved');
    const removed = await request(app()).delete(`/api/tabletop/${game.id}/rulebook/${setup.id}`);
    expect(removed.body.rulebook.map((s) => s.id)).toEqual([scoring.id, turn.id]);
  });
});

describe('tabletop component renders', () => {
  it('queues one tagged job per component with an art prompt at the trim aspect ratio and stamps it', async () => {
    resolveRenderTargetConfig.mockReturnValue({ mode: 'local', cloud: null });
    enqueueJob.mockResolvedValueOnce({ jobId: 'job-1' });
    const game = await createGame();
    await request(app()).patch(`/api/tabletop/${game.id}`).send({ artStyle: 'gouache' });
    const { body } = await request(app()).post(`/api/tabletop/${game.id}/components`).send({
      components: [{ kind: 'card', name: 'Storm Surge', prompt: 'a towering wave' }, { kind: 'token', name: 'Coin' }],
    });
    const [card] = body.components;

    const res = await request(app()).post(`/api/tabletop/${game.id}/render`).send({ onlyMissing: true });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ mode: 'local', jobs: [{ componentId: card.id, jobId: 'job-1' }], skipped: 1 });
    expect(resolveRenderTargetConfig.mock.calls[0][1]).toBe('tabletop');
    const { params, owner } = enqueueJob.mock.calls[0][0];
    expect(owner).toBe('tabletop');
    expect(params.tabletopComponent).toEqual({ gameId: game.id, componentId: card.id });
    // Poker trim 63×88 at a 1536 long edge, rounded to 16.
    expect([params.width, params.height]).toEqual([1104, 1536]);
    expect(params.prompt).toBe('gouache. Single board game card face filling the whole frame, illustration area with a clean border, no hands or table visible. Storm Surge: a towering wave');
    expect(params.promptAdditions.map((a) => a.id)).toEqual(['tabletop-style', 'tabletop-layout', 'tabletop-negatives']);

    const stored = (await request(app()).get(`/api/tabletop/${game.id}`)).body.components[0];
    expect(stored.render).toMatchObject({ jobId: 'job-1', status: 'queued', mode: 'local' });
  });

  it('refuses when nothing has an art prompt, and queues on the External backend with its params', async () => {
    resolveRenderTargetConfig.mockReturnValue({ mode: 'external', cloud: null });
    enqueueJob.mockResolvedValueOnce({ jobId: 'job-ext' });
    const game = await createGame();
    const none = await request(app()).post(`/api/tabletop/${game.id}/render`).send({});
    expect(none.body.code).toBe('TABLETOP_NO_RENDERABLE_COMPONENTS');
    await request(app()).post(`/api/tabletop/${game.id}/components`).send({ components: [{ kind: 'card', name: 'A', prompt: 'p' }] });
    const external = await request(app()).post(`/api/tabletop/${game.id}/render`).send({});
    expect(external.status).toBe(200);
    expect(external.body.mode).toBe('external');
    expect(enqueueJob.mock.calls[0][0].params).toMatchObject({ mode: 'external', sdapiUrl: 'http://192.0.2.10:7860', tabletopComponent: { gameId: game.id } });
  });

  it('stamps the components that queued when the queue fills part-way, and says how many landed', async () => {
    resolveRenderTargetConfig.mockReturnValue({ mode: 'local', cloud: null });
    enqueueJob.mockResolvedValueOnce({ jobId: 'job-1' })
      .mockRejectedValueOnce(Object.assign(new Error('The media queue is full'), { status: 429, code: 'MEDIA_QUEUE_FULL' }));
    const game = await createGame();
    await request(app()).post(`/api/tabletop/${game.id}/components`)
      .send({ components: [{ kind: 'card', name: 'A', prompt: 'a' }, { kind: 'card', name: 'B', prompt: 'b' }] });
    const res = await request(app()).post(`/api/tabletop/${game.id}/render`).send({});
    expect([res.status, res.body.code, res.body.error]).toEqual([429, 'MEDIA_QUEUE_FULL', 'Queued 1 of 2 component renders — The media queue is full']);
    const [a, b] = (await request(app()).get(`/api/tabletop/${game.id}`)).body.components;
    expect(a.render).toMatchObject({ jobId: 'job-1', status: 'queued' });
    expect(b.render).toBeNull();
  });

  it('refuses a backend that cannot queue with its own message', async () => {
    resolveRenderTargetConfig.mockReturnValue({ mode: 'bogus', cloud: null });
    const game = await createGame();
    await request(app()).post(`/api/tabletop/${game.id}/components`).send({ components: [{ kind: 'card', name: 'A', prompt: 'a' }] });
    const res = await request(app()).post(`/api/tabletop/${game.id}/render`).send({});
    expect([res.status, res.body.code]).toEqual([400, 'TABLETOP_BACKEND_UNSUPPORTED']);
    expect(res.body.error).toMatch(/^Board game renders need a queueable image backend/);
    expect(enqueueJob).not.toHaveBeenCalled();
  });

  it('files a finished render onto its component and records a failed one', async () => {
    const game = await createGame();
    const { body } = await request(app()).post(`/api/tabletop/${game.id}/components`).send({
      components: [{ kind: 'card', name: 'A', prompt: 'p' }, { kind: 'card', name: 'B', prompt: 'q' }],
    });
    const [a, b] = body.components;
    const attached = await attachComponentRender({ gameId: game.id, componentId: a.id, filename: 'job-1.png', jobId: 'job-1' });
    expect(attached).toMatchObject({ imageRefs: ['job-1.png'], primaryImageRef: 'job-1.png' });
    // A path is not a gallery file, so it is not filed onto the component.
    expect(await attachComponentRender({ gameId: game.id, componentId: a.id, filename: '../job-1.png', jobId: 'job-x' })).toBeNull();
    expect(await attachComponentRender({ gameId: game.id, componentId: a.id, filename: 'job-1.png/../../etc', jobId: 'job-y' })).toBeNull();

    resolveRenderTargetConfig.mockReturnValue({ mode: 'local', cloud: null });
    enqueueJob.mockResolvedValueOnce({ jobId: 'job-2' });
    await request(app()).post(`/api/tabletop/${game.id}/render`).send({ componentIds: [b.id] });
    await markComponentRenderTerminal({ gameId: game.id, componentId: b.id, jobId: 'job-2' }, 'failed', 'out of memory');
    // A stale job id does not overwrite the current render record.
    await markComponentRenderTerminal({ gameId: game.id, componentId: b.id, jobId: 'job-old' }, 'canceled');

    const stored = (await request(app()).get(`/api/tabletop/${game.id}`)).body.components;
    expect(stored[0].render.status).toBe('completed');
    expect(stored[1].render).toMatchObject({ jobId: 'job-2', status: 'failed', error: 'out of memory' });
    // A render landing after the game was deleted is dropped quietly.
    await request(app()).delete(`/api/tabletop/${game.id}`);
    expect(await attachComponentRender({ gameId: game.id, componentId: a.id, filename: 'job-3.png', jobId: 'job-3' })).toBeNull();
  });
});

describe('tabletop rules spec', () => {
  it('saves a well-formed spec, refuses a mis-shaped one, and clears with null', async () => {
    const game = await createGame();
    const added = await request(app()).post(`/api/tabletop/${game.id}/components`)
      .send({ components: [{ kind: 'card', name: 'Gold', quantity: 3 }] });
    const rules = starterTabletopRules(added.body);

    const saved = await request(app()).put(`/api/tabletop/${game.id}/rules`).send({ rules });
    expect(saved.status).toBe(200);
    expect(saved.body.rules).toEqual(rules);
    expect((await request(app()).get(`/api/tabletop/${game.id}`)).body.rules).toEqual(rules);

    const bad = await request(app()).put(`/api/tabletop/${game.id}/rules`)
      .send({ rules: { ...rules, setup: [{ op: 'teleport' }] } });
    expect(bad.status).toBe(400);
    // The refused write left the stored spec alone.
    expect((await request(app()).get(`/api/tabletop/${game.id}`)).body.rules).toEqual(rules);

    const cleared = await request(app()).put(`/api/tabletop/${game.id}/rules`).send({ rules: null });
    expect(cleared.body.rules).toBeNull();
  });
});

describe('tabletop AI writer', () => {
  it('previews the exact prompt without running a model', async () => {
    const game = await createGame({ name: 'Harbor Lights', pitch: 'Guide ships home' });
    const res = await request(app()).post(`/api/tabletop/${game.id}/write/preview`).send({ target: 'components', kind: 'card', request: 'Draft 3 event cards' });
    expect(res.status).toBe(200);
    expect(res.body.sentPrompt).toContain('DESIGNER REQUEST:\nDraft 3 event cards');
    expect(res.body.sentPrompt).toContain('PITCH:\nGuide ships home');
    expect(res.body.promptAdditions.map((a) => a.id)).toEqual([
      'creative-latitude', 'tabletop-writer-instructions', 'tabletop-game-context', 'tabletop-output-contract',
    ]);
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
  });

  it('returns normalized component proposals without saving them, and records the run', async () => {
    const game = await createGame();
    await request(app()).patch(`/api/tabletop/${game.id}`).send({ writerLlm: { providerId: 'pinned', model: 'm-pin', effort: null } });
    runPromptThroughProvider.mockResolvedValueOnce({
      text: JSON.stringify({ components: [
        { kind: 'token', name: 'Storm Surge', quantity: 2, text: 'Move back 2.', prompt: 'a wave', widthMm: 63, heightMm: 88 },
        { kind: 'card', name: '' },
        { kind: 'card', name: 'Calm Seas', quantity: 'many', widthMm: 9999 },
      ] }),
      provider: { id: 'pinned' },
      model: 'm-pin',
    });
    const res = await request(app()).post(`/api/tabletop/${game.id}/write`).send({ target: 'components', kind: 'card', request: 'Draft event cards' });
    expect(res.status).toBe(200);
    // The requested kind wins over the model's, nameless entries drop, bad numbers fall back.
    expect(res.body.components).toEqual([
      { kind: 'card', name: 'Storm Surge', group: '', quantity: 2, text: 'Move back 2.', prompt: 'a wave', size: { widthMm: 63, heightMm: 88 }, status: 'draft' },
      { kind: 'card', name: 'Calm Seas', group: '', quantity: 1, text: '', prompt: '', size: null, status: 'draft' },
    ]);
    expect(res.body.llm).toEqual({ providerId: 'pinned', model: 'm-pin' });
    const call = runPromptThroughProvider.mock.calls[0][0];
    expect(call.source).toBe('tabletop-component-writer');
    expect(call.prompt).toBe(res.body.sentPrompt);

    const stored = (await request(app()).get(`/api/tabletop/${game.id}`)).body;
    expect(stored.components).toEqual([]);
    expect(stored.writerHistory).toHaveLength(1);
    expect(stored.writerHistory[0]).toMatchObject({ target: 'components', kind: 'card', request: 'Draft event cards', proposed: 2, providerId: 'pinned' });
  });

  it('translates the rulebook into a proposed rules spec with its issues, without saving it', async () => {
    const game = await createGame();
    await request(app()).post(`/api/tabletop/${game.id}/rulebook`).send({ sections: [{ title: 'Turn', body: 'Draw a card, then play one.' }] });
    const preview = await request(app()).post(`/api/tabletop/${game.id}/write/preview`).send({ target: 'rules', request: 'Make it playable' });
    expect(preview.body.sentPrompt).toContain('## Turn\nDraw a card, then play one.');
    expect(preview.body.sentPrompt).toContain('RULES SPEC GRAMMAR');
    // The writer is told the schema's size caps, so it doesn't propose a spec the route will refuse.
    expect(preview.body.sentPrompt).toContain('at most 20 resources');

    const proposed = starterTabletopRules({ components: [] });
    proposed.turn.phases[1].actions.push('steal');
    runPromptThroughProvider.mockResolvedValueOnce({ text: JSON.stringify({ rules: proposed }), provider: { id: 'p' }, model: 'm' });
    const res = await request(app()).post(`/api/tabletop/${game.id}/write`).send({ target: 'rules', request: 'Make it playable' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ rules: proposed, valid: true });
    expect(res.body.issues).toEqual(expect.arrayContaining([expect.objectContaining({ message: 'Unknown action "steal"', severity: 'error' })]));
    expect(runPromptThroughProvider.mock.calls[0][0].source).toBe('tabletop-rules-writer');

    // A mis-shaped spec comes back as written, flagged, so the draft isn't lost.
    runPromptThroughProvider.mockResolvedValueOnce({ text: JSON.stringify({ rules: { version: 1, zones: 'lots' } }), provider: { id: 'p' } });
    const loose = await request(app()).post(`/api/tabletop/${game.id}/write`).send({ target: 'rules', request: 'Again' });
    expect(loose.body).toMatchObject({ rules: { version: 1, zones: 'lots' }, valid: false });
    expect(loose.body.issues.length).toBeGreaterThan(0);

    const stored = (await request(app()).get(`/api/tabletop/${game.id}`)).body;
    expect(stored.rules).toBeNull();
    expect(stored.writerHistory.map((h) => h.target)).toEqual(['rules', 'rules']);
  });

  it('sends a rulebook section whole, and states the component text shortening in the heading', async () => {
    const game = await createGame();
    const body = `Turn order matters. ${'x'.repeat(10000)} END-OF-SECTION`;
    await request(app()).post(`/api/tabletop/${game.id}/rulebook`).send({ sections: [{ title: 'Long', body }] });
    await request(app()).post(`/api/tabletop/${game.id}/components`)
      .send({ components: [{ kind: 'card', name: 'Gold', quantity: 1, text: 'g'.repeat(400) }] });
    const preview = await request(app()).post(`/api/tabletop/${game.id}/write/preview`).send({ target: 'rules', request: 'Make it playable' });
    expect(preview.body.sentPrompt).toContain(`## Long\n${body}`);
    expect(preview.body.sentPrompt).toContain('COMPONENTS (1; printed text shortened to 300 characters):');
    expect(preview.body.sentPrompt).not.toContain('g'.repeat(301));

    const chat = await request(app()).post(`/api/tabletop/${game.id}/write/preview`).send({ target: 'components', kind: 'card', request: 'More' });
    expect(chat.body.sentPrompt).toContain('EXISTING COMPONENTS (1; printed text shortened to 160 characters):');
  });

  it('refuses an over-window writer prompt before any provider call, naming its size', async () => {
    const game = await createGame();
    await request(app()).patch(`/api/tabletop/${game.id}`).send({ writerLlm: { providerId: 'tiny-window', model: 'm-tiny', effort: null } });
    await request(app()).post(`/api/tabletop/${game.id}/rulebook`).send({ sections: [{ title: 'Huge', body: 'r'.repeat(20000) }] });
    const res = await request(app()).post(`/api/tabletop/${game.id}/write`).send({ target: 'rules', request: 'Make it playable' });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('PIPELINE_CONTENT_OVER_WINDOW');
    expect(res.body.error ?? res.body.message).toMatch(/characters/);
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
  });

  it('reports a response with no usable JSON', async () => {
    const game = await createGame();
    runPromptThroughProvider.mockResolvedValueOnce({ text: 'Sorry, here are some ideas…', provider: { id: 'p' } });
    const res = await request(app()).post(`/api/tabletop/${game.id}/write`).send({ target: 'rulebook', request: 'Write setup' });
    expect(res.status).toBe(502);
    expect(res.body.code).toBe('TABLETOP_WRITER_BAD_JSON');
  });
});

describe('card games', () => {
  const deckCard = (key, name, extra = {}) => ({ key, name, group: 'hearts', groupLabel: 'Hearts', prompt: `art for ${name}`, imageRefs: [], primaryImageRef: null, ...extra });

  it('creates a card game, and the writer is told there is no board', async () => {
    const game = await createGame({ name: 'Moonlit Court', format: 'card' });
    expect(game.format).toBe('card');
    const preview = await request(app()).post(`/api/tabletop/${game.id}/write/preview`).send({ target: 'components', request: 'Draft cards' });
    expect(preview.body.sentPrompt).toContain('FORMAT: Card game. There is no game board');
    expect(preview.body.sentPrompt).toContain('co-designing a tabletop card game');
    expect((await createGame()).format).toBe('board');
  });

  it('seeds the standard 52 + 2 jokers roster with a back that is never dealt, and re-importing refreshes it', async () => {
    const game = await createGame({ name: 'Moonlit Court', format: 'card' });
    const res = await request(app()).post(`/api/tabletop/${game.id}/import-deck`).send({ roster: 'playing' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ added: 55, updated: 0 });
    const cards = res.body.game.components;
    expect(cards.filter((c) => c.cardBack)).toHaveLength(1);
    expect(cards.filter((c) => /Joker/.test(c.name))).toHaveLength(2);

    const again = await request(app()).post(`/api/tabletop/${game.id}/import-deck`).send({ roster: 'playing' });
    expect(again.body).toMatchObject({ added: 0, updated: 55 });
    expect(again.body.game.components).toHaveLength(55);

    // The starter rules deal the 54 faces, not the back.
    const rules = starterTabletopRules(again.body.game);
    expect(rules.setup[0].componentIds).toHaveLength(54);
  });

  it('imports a designed deck with its art, approvals and back, and can keep only approved faces', async () => {
    const game = await createGame({ name: 'Moonlit Court', format: 'card' });
    getDeck.mockResolvedValue({
      id: 'deck-1', name: 'Night Deck', kind: 'playing',
      cards: [
        deckCard('hearts-A', 'Ace of Hearts', { imageRefs: ['ace-v1.png', 'ace-v2.png'], primaryImageRef: 'ace-v1.png', approvedImageRef: 'ace-v1.png' }),
        deckCard('hearts-2', 'Two of Hearts', { imageRefs: ['two.png'] }),
        deckCard('back', 'Card back', { group: 'back', imageRefs: ['back.png'] }),
      ],
    });
    const res = await request(app()).post(`/api/tabletop/${game.id}/import-deck`).send({ deckId: 'deck-1', approvedOnly: true });
    expect(res.status).toBe(200);
    const [ace, back] = res.body.game.components;
    expect(res.body.game.components).toHaveLength(2);
    expect(ace).toMatchObject({ name: 'Ace of Hearts', group: 'Night Deck', status: 'approved', primaryImageRef: 'ace-v1.png', cardBack: false, source: { deckId: 'deck-1', cardKey: 'hearts-A' } });
    expect(back).toMatchObject({ cardBack: true, primaryImageRef: 'back.png' });

    getDeck.mockResolvedValueOnce(null);
    const missing = await request(app()).post(`/api/tabletop/${game.id}/import-deck`).send({ deckId: 'gone' });
    expect(missing.status).toBe(404);
    const both = await request(app()).post(`/api/tabletop/${game.id}/import-deck`).send({ deckId: 'deck-1', roster: 'playing' });
    expect(both.status).toBe(400);
  });

  it('prints cards with their group back, boards on their own, and serves a PDF download', async () => {
    const game = await createGame({ name: 'Moonlit Court', format: 'card' });
    const added = await request(app()).post(`/api/tabletop/${game.id}/components`).send({
      components: [
        { kind: 'card', name: 'Gold', group: 'Deck', quantity: 3, text: 'Gain 1.' },
        { kind: 'card', name: 'Deck back', group: 'Deck', cardBack: true },
        { kind: 'board', name: 'Table layout' },
      ],
    });
    const description = tabletopPrintDescription(added.body);
    expect(description.sections.map((s) => s.label)).toEqual(['Play mats (500 × 500 mm)', 'Cards (63 × 88 mm)']);
    expect(description.sections[1].items).toEqual([expect.objectContaining({ name: 'Gold', copies: 3, text: 'Gain 1.', pixelWidth: 1104, pixelHeight: 1536 })]);

    const res = await request(app()).get(`/api/tabletop/${game.id}/print.pdf?paper=a4&bleed=3&cropMarks=1&large=single`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toContain('moonlit-court-print.pdf');
    expect(res.text.startsWith('%PDF-1.7')).toBe(true);

    const bad = await request(app()).get(`/api/tabletop/${game.id}/print.pdf?paper=postcard`);
    expect(bad.status).toBe(400);
  });
});
