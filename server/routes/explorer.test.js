import { beforeEach, describe, expect, it, vi } from 'vitest';
import { basename } from 'node:path';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';

const state = vi.hoisted(() => ({ enqueue: vi.fn(), room: vi.fn(), run: vi.fn(), resolve: vi.fn(), query: vi.fn(), sidecars: new Map(), mode: 'codex' }));
vi.mock('../services/settings.js', () => ({ getSettings: async () => ({ imageGen: {
  mode: state.mode, codex: { enabled: true }, grok: { enabled: false }, local: { modelId: 'dev', pythonPath: '/example/python' },
} }) }));
vi.mock('../lib/mediaModels.js', async original => ({ ...await original(), getImageModels: () => [
  { id: 'dev', runner: 'mflux', hardwareCompatibility: { state: 'available' } },
] }));
vi.mock('../services/imageGen/regen.js', () => ({ readImageDimensions: async () => ({ width: 832, height: 1216 }) }));
vi.mock('../services/mediaJobQueue/index.js', () => ({ enqueueJob: state.enqueue, assertMediaQueueRoom: state.room }));
vi.mock('../services/promptRunner.js', () => ({
  resolveProviderAndModel: state.resolve, assertProvider: () => {}, runPromptThroughProvider: state.run,
}));
vi.mock('../lib/pathSafety.js', async original => ({
  ...await original(), resolveImageInputPath: path => `/tmp/example-media/${basename(path)}`,
}));
vi.mock('../lib/fileUtils.js', async original => ({
  ...await original(), resolveGalleryImage: filename => `/tmp/example-media/${filename}`,
}));
vi.mock('../services/imageGen/sidecarStore.js', () => ({
  readImageSidecar: async filename => ({ path: `/tmp/example-media/${filename}.json`, metadata: structuredClone(state.sidecars.get(filename) || {}) }),
  editImageSidecar: async (filename, mutate) => {
    const metadata = structuredClone(state.sidecars.get(filename) || {});
    const result = mutate(metadata);
    if (result !== null) state.sidecars.set(filename, metadata);
    return result;
  },
}));
vi.mock('../lib/db.js', () => ({ query: state.query }));

const { default: router } = await import('./explorer.js');
const { recordExploreLineage } = await import('../services/conceptExplorer/conceptExplorer.js');
const app = express(); app.use(express.json()); app.use('/explorer', router); app.use(errorMiddleware);
const post = (path, body) => request(app).post(`/explorer/${path}`).send(body);
const params = () => state.enqueue.mock.calls.map(([job]) => job.params);

beforeEach(() => {
  vi.clearAllMocks(); state.mode = 'codex'; state.sidecars.clear();
  state.resolve.mockResolvedValue({ provider: { id: 'example-api', enabled: true }, selectedModel: 'example-model' });
  let n = 0;
  state.enqueue.mockImplementation(async () => ({ jobId: `job-${++n}` }));
});

describe('Concept Explorer rounds', () => {
  it('starts a tree from an idea: one render per line, the idea sent as written, each tagged as a starting point', async () => {
    const body = { kind: 'place', prompt: 'A flooded arcade at dawn.', lines: ['Neon still lit.', '', 'Overgrown with ivy.'], referenceImageFiles: ['mood.png'] };
    const preview = await post('rounds/compose', body);
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(preview.body.sentPrompt).toContain('A flooded arcade at dawn.');
    expect(preview.body.promptAdditions.map(a => a.id)).toEqual(expect.arrayContaining(['explore-instructions', 'explore-variation', 'explore-references']));

    const result = await post('rounds', body);
    expect(result.status, JSON.stringify(result.body)).toBe(202);
    expect(result.body.jobs.map(j => j.variation)).toEqual(body.lines);
    expect(params()).toHaveLength(3);
    for (const [index, p] of params().entries()) {
      expect(p.initImagePath).toBeUndefined();
      expect(p.referenceImagePaths).toEqual(['/tmp/example-media/mood.png']);
      expect(p).toMatchObject({ width: 1024, height: 576 });
      expect(p.conceptExplore).toMatchObject({ kind: 'place', parent: null, round: result.body.round, index, idea: body.prompt });
    }
    expect(params()[1].prompt).not.toContain('Neon still lit.');
    expect(params()[2].prompt).toContain('Overgrown with ivy.');
    expect(state.sidecars.size).toBe(0);
  });

  it('branches from a picked image: edits it, carries the original idea, and pins an untagged image as a starting point', async () => {
    state.sidecars.set('picked.png', { prompt: 'unrelated render' });
    const result = await post('rounds', { kind: 'character', parent: 'picked.png', note: 'Older, tired eyes.' });
    expect(result.status, JSON.stringify(result.body)).toBe(202);
    expect(params()).toHaveLength(3);
    for (const p of params()) {
      expect(p.initImagePath).toBe('/tmp/example-media/picked.png');
      expect(p).toMatchObject({ width: 832, height: 1216 });
      expect(p.prompt).toContain('Older, tired eyes.');
      expect(p.conceptExplore).toMatchObject({ kind: 'character', parent: 'picked.png', note: 'Older, tired eyes.', idea: null });
    }
    expect(state.sidecars.get('picked.png').explore).toEqual({ kind: 'character', parent: null });

    state.sidecars.set('picked.png', { explore: { kind: 'character', parent: 'root.png', idea: 'A night-shift nurse.' } });
    state.enqueue.mockClear();
    await post('rounds', { kind: 'character', parent: 'picked.png', lines: [''] });
    expect(params()[0].prompt).toContain('Original idea: A night-shift nurse.');
    expect(params()[0].conceptExplore.idea).toBe('A night-shift nurse.');
    expect(state.sidecars.get('picked.png').explore.parent).toBe('root.png');
  });

  it('refuses a round with both or neither of an idea and a parent, and a backend that is not available', async () => {
    expect((await post('rounds', { kind: 'object' })).status).toBe(400);
    expect((await post('rounds', { kind: 'object', prompt: 'A brass key.', parent: 'picked.png' })).status).toBe(400);
    expect((await post('rounds', { kind: 'object', prompt: 'A brass key.', parent: '../picked.png' })).status).toBe(400);
    const refused = await post('rounds', { kind: 'object', prompt: 'A brass key.', imageMode: 'grok' });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(state.enqueue).not.toHaveBeenCalled();
  });

  it('keeps options already queued when a later one is refused, reporting them on the error', async () => {
    state.enqueue.mockImplementationOnce(async () => ({ jobId: 'job-1' })).mockImplementationOnce(async () => {
      throw Object.assign(new Error('Queue is full'), { status: 503, code: 'MEDIA_QUEUE_FULL' });
    });
    const result = await post('rounds', { kind: 'object', prompt: 'A brass key.' });
    expect(result.status).toBe(503);
    expect(result.body.context?.jobs ?? result.body.error?.context?.jobs).toEqual([{ jobId: 'job-1', variation: '' }]);
  });
});

describe('Concept Explorer variations', () => {
  it('asks the chosen provider for one direction per option and returns the exact prompt sent', async () => {
    state.run.mockResolvedValue({ text: '{"lines":["Tall and gaunt.","Short and broad.","Wiry, sunburnt."]}', runId: 'run-1' });
    const result = await post('variations', { kind: 'character', prompt: 'A lighthouse keeper.', providerId: 'example-api' });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body.lines).toHaveLength(3);
    expect(state.run).toHaveBeenCalledWith(expect.objectContaining({ prompt: result.body.sentPrompt, source: 'media-prompt-explore', allowFallback: false }));
    expect(result.body.sentPrompt).toContain('A lighthouse keeper.');
    expect(result.body.promptAdditions.map(a => a.id)).toContain('creative-latitude');
  });

  it('answers 502 when the provider returns the wrong number of directions', async () => {
    state.run.mockResolvedValue({ text: '{"lines":["Only one."]}' });
    expect((await post('variations', { kind: 'object', prompt: 'A brass key.' })).status).toBe(502);
  });
});

describe('Concept Explorer lineage', () => {
  it('records a finished option on its sidecar once, and ignores a tag that names no kind', async () => {
    state.sidecars.set('option.png', { prompt: 'sent prompt' });
    const tag = { kind: 'object', parent: 'picked.png', round: 'abcd1234', index: 2, idea: 'A brass key.', note: null, variation: 'Worn smooth.' };
    expect(await recordExploreLineage('option.png', tag)).toMatchObject({ parent: 'picked.png' });
    expect(state.sidecars.get('option.png')).toEqual({ prompt: 'sent prompt',
      explore: { kind: 'object', parent: 'picked.png', round: 'abcd1234', index: 2, idea: 'A brass key.', variation: 'Worn smooth.' } });
    expect(await recordExploreLineage('option.png', { ...tag, parent: 'other.png' })).toBeNull();
    expect(await recordExploreLineage('option.png', { parent: 'picked.png' })).toBeNull();
  });

  it('reads the tree from its furthest ancestor and the board with branch counts', async () => {
    state.query.mockResolvedValueOnce({ rows: [{ ref: 'root.png' }] }).mockResolvedValueOnce({ rows: [
      { filename: 'root.png', explore: { kind: 'place', parent: null, idea: 'A flooded arcade.' }, width: 1024, height: 576, created_at: new Date('2026-01-01T00:00:00Z') },
      { filename: 'child.png', explore: { kind: 'place', parent: 'root.png', variation: 'Overgrown.' }, width: 1024, height: 576, created_at: null },
    ] });
    const tree = await request(app).get('/explorer/tree/child.png');
    expect(tree.status, JSON.stringify(tree.body)).toBe(200);
    expect(state.query.mock.calls[0][1][0]).toBe('child.png');
    expect(state.query.mock.calls[1][1][0]).toBe('root.png');
    expect(tree.body).toMatchObject({ root: 'root.png', focus: 'child.png', truncated: false });
    expect(tree.body.nodes[1]).toMatchObject({ filename: 'child.png', parent: 'root.png', kind: 'place', variation: 'Overgrown.' });

    state.query.mockResolvedValueOnce({ rows: [] });
    expect((await request(app).get('/explorer/tree/missing.png')).status).toBe(404);
    expect((await request(app).get('/explorer/tree/not-an-image')).status).toBe(400);

    state.query.mockResolvedValueOnce({ rows: [{ filename: 'root.png', explore: { kind: 'place', parent: null }, width: 1024, height: 576, created_at: null, total: 1, children: 2 }] });
    const board = await request(app).get('/explorer/board?limit=10');
    expect(board.body).toMatchObject({ total: 1, limit: 10, offset: 0, items: [{ filename: 'root.png', children: 2 }] });
  });
});
