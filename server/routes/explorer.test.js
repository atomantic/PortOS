import { beforeEach, describe, expect, it, vi } from 'vitest';
import { basename } from 'node:path';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { CAST_FEATURES } from '../lib/conceptExplorer/castFeatures.js';

const state = vi.hoisted(() => ({ enqueue: vi.fn(), room: vi.fn(), run: vi.fn(), resolve: vi.fn(), query: vi.fn(), sidecars: new Map(), mode: 'codex' }));
vi.mock('../services/settings.js', () => ({ getSettings: async () => ({ imageGen: {
  mode: state.mode, codex: { enabled: true }, grok: { enabled: false }, local: { modelId: 'dev', pythonPath: '/example/python' },
} }) }));
vi.mock('../lib/mediaModels.js', async original => ({ ...await original(), getImageModels: () => [
  { id: 'guide', runner: 'mflux', maxReferenceImages: 2, hardwareCompatibility: { state: 'available' } },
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
const { peerSyncBus } = await import('../services/peer/peerSyncEventBus.js');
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
  it.each([1, 4, 5])('varies all three options at level %i without a prompt writer', async (variationLevel) => {
    const subject = { parent: 'picked.png', kind: 'place', variationLevel };
    const preview = await post('rounds/compose', subject);
    expect(preview.status).toBe(200);
    const result = await post('rounds', subject);
    expect(result.status).toBe(202);
    expect(params()).toHaveLength(3);
    expect(new Set(params().map(p => p.prompt)).size).toBe(3);
    expect(preview.body.sentPrompt).toContain(params()[0].prompt);
    const strength = { 1: 0.18, 4: 0.6, 5: 0.85 }[variationLevel];
    for (const job of params()) {
      expect(job.initImageStrength).toBe(strength);
      expect(job.conceptExplore.variationLevel).toBe(variationLevel);
      expect(job.promptAdditions.some(a => a.id === 'explore-strength')).toBe(true);
    }
    expect(state.run).not.toHaveBeenCalled();
  });

  it('keeps standard framing and feature constraints while asking for stronger cast variations', async () => {
    const subject = { kind: 'character', parent: 'picked.png', castSheet: {}, variationLevel: 5,
      castFeatures: { face: { mode: 'lock' }, clothing: { mode: 'explore' } } };
    const lines = ['High collar.', 'Fringed shawl.', 'Velvet suit.'];
    state.run.mockResolvedValue({ text: JSON.stringify({ lines }) });
    const writer = await post('variations', subject);
    expect(writer.body.sentPrompt).toContain('Radical.');
    expect(writer.body.sentPrompt).toContain('different design direction');
    expect((await post('rounds', { ...subject, lines })).status).toBe(202);
    for (const [i, job] of params().entries()) {
      expect(job.initImageStrength).toBe(0.6);
      expect(job.prompt).toContain('Radical.');
      expect(job.prompt).toContain(lines[i]);
      expect(job.prompt).toContain('Preserve facial identity');
      expect(job.prompt).not.toContain('Go spare');
    }
  });

  it('refuses invalid variation levels before writing, previewing or queueing', async () => {
    for (const variationLevel of [0, 6, 2.5, '5']) {
      for (const path of ['rounds', 'variations', 'rounds/compose']) {
        expect((await post(path, { kind: 'object', prompt: 'A lamp.', variationLevel })).status).toBe(400);
      }
    }
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(state.run).not.toHaveBeenCalled();
  });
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

  it.each([false, true])('renders every cast option with the catalog standard layout (branch %s)', async (branch) => {
    const body = { kind: 'character', castSheet: { name: 'Robin' }, lines: ['Short hair.', 'Long hair.'],
      ...(branch ? { parent: 'portrait.png', note: 'A red coat.' } : { prompt: 'A red coat.', referenceImageFiles: ['guide.png'] }) };
    const preview = await post('rounds/compose', body);
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(state.enqueue).not.toHaveBeenCalled();
    const { getSheetVariantBuilder, STANDARD_SHEET_VARIANT_ID } = await import('../services/universeCharacterSheet.js');
    const sheet = getSheetVariantBuilder(STANDARD_SHEET_VARIANT_ID)({}, { name: 'Robin' });
    expect(preview.body.promptAdditions).toContainEqual({ id: 'explore-sheet', label: 'Standard cast reference sheet', text: sheet.prompt });
    const result = await post('rounds', body);
    expect(result.status, JSON.stringify(result.body)).toBe(202);
    expect(params()).toHaveLength(2);
    expect(preview.body.sentPrompt).toContain(params()[0].prompt);
    for (const [index, job] of params().entries()) {
      expect(job.prompt).toContain(sheet.prompt);
      expect(job.prompt).toContain(body.lines[index]);
      expect(job.prompt).toContain('A red coat.');
      expect(job.prompt).not.toContain('No text or watermark');
      expect(job).toMatchObject({ width: 3072, height: 2048, denoise: false, conceptExplore: { castSheet: body.castSheet } });
      if (branch) expect(job).toMatchObject({ initImagePath: '/tmp/example-media/portrait.png', initImageStrength: 0.6 });
      else expect(job.referenceImagePaths).toEqual(['/tmp/example-media/guide.png']);
    }
  });

  it('uses the picked image as the first local sheet guide and refuses a model without a guide slot', async () => {
    const body = { kind: 'character', castSheet: {}, parent: 'portrait.png', imageMode: 'local', lines: [''] };
    const result = await post('rounds', { ...body, imageModelId: 'guide', referenceImageFiles: ['fabric.png'] });
    expect(result.status, JSON.stringify(result.body)).toBe(202);
    expect(params()[0]).toMatchObject({ width: 1536, height: 1024, referenceImagePaths: ['/tmp/example-media/portrait.png', '/tmp/example-media/fabric.png'] });
    expect(params()[0].initImagePath).toBeUndefined();
    expect((await post('rounds', { ...body, imageModelId: 'dev' })).status).toBe(400);
    expect(params()).toHaveLength(1);
  });

  it('keeps sheet requests out of object and environment rounds and their prompt writer', async () => {
    for (const path of ['rounds/compose', 'variations', 'rounds']) {
      for (const kind of ['place', 'object']) expect((await post(path, { kind, prompt: 'Example', castSheet: {} })).status).toBe(400);
    }
    expect(state.run).not.toHaveBeenCalled();
    expect(state.enqueue).not.toHaveBeenCalled();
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

describe('Cast feature controls', () => {
  it('keeps a fully locked design fixed even without a variation line', async () => {
    const castFeatures = Object.fromEntries(Object.keys(CAST_FEATURES).map(key => [key, { mode: 'lock' }]));
    const result = await post('rounds', { kind: 'character', parent: 'picked.png', castFeatures, variationLevel: 5 });
    expect(result.status).toBe(202);
    expect(params()[0].prompt).toContain('Keep the full design fixed');
    expect(params()[0].prompt).not.toMatch(/vary the design noticeably|vary the remaining features/i);
    expect(params()[0].prompt).not.toContain('Reimagine');
    expect(new Set(params().map(p => p.conceptExplore.variation)).size).toBe(3);
  });

  it.each([false, true])('sends the same feature choices to the writer, preview and every image (sheet %s)', async (sheet) => {
    const castFeatures = { face: { mode: 'lock' }, age: { mode: 'explore', hint: '35 to 50' },
      clothing: { mode: 'lock', hint: 'Indigo denim' }, hair: { mode: 'explore' } };
    const subject = { kind: 'character', parent: 'picked.png', castFeatures, ...(sheet && { castSheet: { name: 'Robin' } }) };
    const lines = ['Short curls at 35.', 'Long braids at 42.', 'A crop at 50.'];
    state.run.mockResolvedValue({ text: JSON.stringify({ lines }) });
    const written = await post('variations', subject);
    expect(written.status, JSON.stringify(written.body)).toBe(200);
    const feature = written.body.promptAdditions.find(a => a.id === 'explore-cast-features');
    expect(feature.text).toContain('Face; Clothing style (Indigo denim)');
    expect(feature.text).toContain('Age (35 to 50); Hair');
    expect(feature.text).toContain('same person at visibly different ages');
    expect(state.run.mock.calls[0][0].prompt).toContain(feature.text);
    const preview = await post('rounds/compose', { ...subject, lines });
    expect(preview.body.promptAdditions).toContainEqual(feature);
    expect(state.enqueue).not.toHaveBeenCalled();
    const result = await post('rounds', { ...subject, lines });
    expect(result.status).toBe(202);
    expect(params()).toHaveLength(3);
    expect(preview.body.sentPrompt).toContain(params()[0].prompt);
    for (const [index, job] of params().entries()) {
      expect(job.prompt).toContain(feature.text);
      expect(job.prompt).toContain(lines[index]);
      expect(job.conceptExplore.castFeatures).toEqual(castFeatures);
    }
  });

  it.each([false, true])('allows a different face without conflicting identity instructions (sheet %s)', async (sheet) => {
    const subject = { kind: 'character', parent: 'picked.png', castFeatures: { face: { mode: 'explore' } }, ...(sheet && { castSheet: {} }) };
    state.run.mockResolvedValue({ text: '{"lines":["A.","B.","C."]}' });
    const result = await post('variations', subject);
    expect(result.body.sentPrompt).not.toContain('recognizably the same');
    expect(result.body.sentPrompt).toContain('distinct facial identities');
    expect((await post('rounds', subject)).status).toBe(202);
    const job = params()[0];
    expect(job.prompt).toContain('distinct facial identities');
    expect(job.prompt).not.toMatch(/Keep the same person|recognizably the same/);
    expect(job.initImageStrength).toBe(0.6);
  });

  it('rejects unknown controls, malformed hints and features on non-cast requests before any model runs', async () => {
    const invalid = [
      { kind: 'place', castFeatures: { age: { mode: 'lock' } } },
      { castFeatures: { invented: { mode: 'lock' } } },
      { castFeatures: { hair: { mode: 'ignore' } } },
      { castFeatures: { clothing: { mode: 'explore', hint: 'a'.repeat(161) } } },
    ];
    for (const body of invalid) {
      for (const path of ['rounds', 'variations', 'rounds/compose']) {
        expect((await post(path, { kind: 'character', prompt: 'Example', ...body })).status).toBe(400);
      }
    }
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(state.run).not.toHaveBeenCalled();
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

  it('keeps the layout fixed when the writer varies a cast sheet', async () => {
    state.run.mockResolvedValue({ text: '{"lines":["Braids.","Bun.","Curls."]}' });
    const result = await post('variations', { kind: 'character', parent: 'portrait.png', castSheet: {} });
    expect(result.status).toBe(200);
    const instruction = result.body.promptAdditions.find(a => a.id === 'explore-sheet-variations');
    expect(instruction.text).toContain('fixed studio reference sheet');
    expect(result.body.sentPrompt).toContain(instruction.text);
  });

  it('answers 502 when the provider returns the wrong number of directions', async () => {
    state.run.mockResolvedValue({ text: '{"lines":["Only one."]}' });
    expect((await post('variations', { kind: 'object', prompt: 'A brass key.' })).status).toBe(502);
  });
});

describe('Concept Explorer lineage', () => {
  it('records a finished option on its sidecar once, and ignores a tag that names no kind', async ({ onTestFinished }) => {
    state.sidecars.set('option.png', { prompt: 'sent prompt' });
    const tag = { kind: 'object', parent: 'picked.png', round: 'abcd1234', index: 2, idea: 'A brass key.', note: null, variation: 'Worn smooth.' };
    const changed = vi.fn();
    peerSyncBus.on('media-history-changed', changed);
    onTestFinished(() => peerSyncBus.off('media-history-changed', changed));
    expect(await recordExploreLineage('option.png', tag)).toMatchObject({ parent: 'picked.png' });
    expect(state.sidecars.get('option.png')).toEqual({ prompt: 'sent prompt',
      explore: { kind: 'object', parent: 'picked.png', round: 'abcd1234', index: 2, idea: 'A brass key.', variation: 'Worn smooth.' } });
    expect(await recordExploreLineage('option.png', { ...tag, parent: 'other.png' })).toBeNull();
    expect(await recordExploreLineage('option.png', { parent: 'picked.png' })).toBeNull();
    expect(changed).toHaveBeenCalledExactlyOnceWith({ kind: 'image', op: 'upsert', ids: ['option.png'] });
  });

  it('carries the optional sheet caption through completion and opening the branch again', async () => {
    const castSheet = { name: 'Robin' };
    const castFeatures = { hair: { mode: 'lock', hint: 'Long curls' } };
    await post('rounds', { kind: 'character', castSheet, castFeatures, variationLevel: 3, parent: 'picked.png', lines: [''] });
    await recordExploreLineage('sheet.png', params()[0].conceptExplore);
    state.query.mockResolvedValueOnce({ rows: [{ ref: 'picked.png' }] }).mockResolvedValueOnce({ rows: [
      { filename: 'picked.png', explore: state.sidecars.get('picked.png').explore },
      { filename: 'sheet.png', explore: state.sidecars.get('sheet.png').explore },
    ] });
    const tree = await request(app).get('/explorer/tree/sheet.png');
    expect(tree.body.nodes[0]).not.toHaveProperty('castSheet');
    expect(tree.body.nodes[1]).toMatchObject({ parent: 'picked.png', castSheet, castFeatures, variationLevel: 3 });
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
