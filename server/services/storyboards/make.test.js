import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { defaultStoryboardSystemPrompt, effectiveRecipe } from '../../lib/storyboard/storyboardRecipe.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

// Every reference resolves as a gallery file, for the maker and the real prompt builders alike.
const resolveInput = vi.hoisted(() => (image) => (image.startsWith('/') || /^[A-Za-z]:[\\/]/.test(image) ? image : `/gallery/${image}`));
vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-storyboard-make-'), overrides: { resolveImageInputPath: resolveInput } }));
// The shipped local models, each runnable whatever machine runs the tests.
vi.mock('../../lib/mediaModels.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, getImageModels: (options) => actual.getImageModels(options).map((model) => ({ ...model, hardwareCompatibility: { state: 'available' } })) };
});
afterAll(cleanupTempDataRoots);

const { default: routes } = await import('../../routes/storyboards.js');
const { __setDepsForTests, attachPanelFrame, failPanelFrame, recoverInterruptedStoryboardNodes, STORYBOARD_RESTART_ERROR, STORYBOARD_MISSING_JOB_ERROR } = await import('./make.js');

const app = express();
app.use(express.json());
app.use('/api/storyboards', routes);
app.use(errorMiddleware);
const api = (method, path, body) => request(app)[method](`/api/storyboards${path}`).send(body);

const provider = { id: 'example-api', name: 'Example', type: 'api', enabled: true };
let runPrompt;
let enqueue;
let emitted;
let batchEvents;
let onBatchEvent;
let resolveProvider;

beforeEach(() => {
  runPrompt = vi.fn(async () => ({ text: '  A wide pencil frame of gym doors  ' }));
  let n = 0;
  enqueue = vi.fn(async () => ({ jobId: `job-${(n += 1)}` }));
  emitted = [];
  batchEvents = [];
  onBatchEvent = null;
  resolveProvider = vi.fn(async () => ({ provider, selectedModel: 'example-model' }));
  __setDepsForTests({
    resolveProvider,
    runPrompt,
    getSettings: async () => ({ imageGen: { mode: 'codex', codex: { enabled: true }, agy: { enabled: true }, google: { enabled: true } } }),
    enqueue,
    jobStatus: async () => null,
    linkedMedia: async (ids) => new Map(ids.map((id) => [id, [{ kind: 'portrait', mediaKey: `${id}.png` }]])),
    ingredient: async (id) => ({ id, name: `Name of ${id}` }),
    resolveImage: resolveInput,
    emit: (payload) => { emitted.push(payload); },
    emitBatch: (payload) => { batchEvents.push(payload); onBatchEvent?.(payload); },
  });
});

// The optional prompt enhancer wired between the shot and the image, as a
// board that adds one has it (the default recipe sends the shot as written).
const writerRecipe = (board) => {
  const recipe = effectiveRecipe(board);
  return {
    nodes: [
      ...recipe.nodes.map((node) => (node.id === 'node-system' ? { ...node, text: defaultStoryboardSystemPrompt(board.artStyle) } : node)),
      { id: 'node-writer', type: 'llm', title: 'Prompt writer', x: 360, y: 120, text: '', settings: { providerId: '', model: '', effort: '' } },
    ],
    edges: [
      { from: 'node-text', to: 'node-writer', toPort: 'prompt' },
      { from: 'node-system', to: 'node-writer', toPort: 'system' },
      { from: 'node-writer', to: 'node-image', toPort: 'prompt' },
      ...recipe.edges.filter((edge) => edge.from !== 'node-text' && edge.from !== 'node-system'),
    ],
  };
};

async function boardWithPanel(panel = { action: 'She pushes open the gym doors', framing: 'wide' }, { writer = true } = {}) {
  const { body: board } = await api('post', '/', { name: 'Example Story', aspectRatio: '9:16' });
  const beatId = (await api('post', `/${board.id}/beats`, { title: 'Arrival', what: 'She arrives' })).body.beatId;
  const { panelId } = (await api('post', `/${board.id}/beats/${beatId}/panels`, panel)).body;
  if (writer) await api('put', `/${board.id}/recipe`, { recipe: writerRecipe(board) });
  return { id: board.id, panelId };
}

const nodeState = (board, nodeId) => board.beats[0].panels[0].make?.nodes?.[nodeId];

describe('storyboard panel maker', () => {
  // Uniquely catches the default recipe calling an LLM, the style reaching the model unlisted or out of order,
  // or a stored camera move fighting the picked framing and angle.
  it('draws from the shot as written with the style after it, listed, and no LLM call', async () => {
    const { id, panelId } = await boardWithPanel({ action: 'She pushes open the gym doors', framing: 'over-the-shoulder', angle: 'low', facing: 'back', composition: 'cut-left', lens: 'telephoto', focus: 'shallow-focus', eyeline: 'into-lens', move: 'push-in', camera: 'slow push in', dialogue: 'Example lyric' }, { writer: false });
    const drawn = await api('post', `/${id}/panels/${panelId}/draw`);
    expect(drawn.status).toBe(200);
    expect(runPrompt).not.toHaveBeenCalled();
    const { prompt } = enqueue.mock.calls[0][0].params;
    const state = nodeState(drawn.body, 'node-image');
    const [style] = state.promptAdditions;
    expect(style).toMatchObject({ id: 'style', label: 'Style (Storyboard style)' });
    expect(prompt).toBe(`She pushes open the gym doors\nFraming: over-the-shoulder shot.\nAngle: low angle looking up.\nSubject: rear view from directly behind, the subject faces away from the camera, only their back and the back of the head visible, no face.\nComposition: the subject at the left edge of the frame, partly cut off by the edge, the rest of the frame open.\nLens: telephoto lens, compressed background, shallow depth of field, the background blurred.\nEyes: looking straight into the lens, eye contact with the viewer.\n\n${style.text}`);
    expect(prompt).not.toContain('Example lyric');
    expect(prompt).not.toContain('slow push in');
    expect(prompt).not.toMatch(/pushes in/);
    // The run keeps the backend's own text around the prompt too, and lists it.
    expect(state.sentPrompt).toContain(`$imagegen ${prompt}`);
    expect(state.promptAdditions.map((a) => a.id)).toEqual(['style', 'agent-instructions']);

    // A correction goes to the image model as written too, beside the frame it starts from.
    await attachPanelFrame({ ...enqueue.mock.calls[0][0].params.storyboardPanelRender, jobId: 'job-1', filename: 'drawn.png' });
    const take = (await api('get', `/${id}`)).body.beats[0].panels[0].takes[0];
    const corrected = await api('post', `/${id}/panels/${panelId}/correct`, { takeId: take.id, note: 'Lower angle' });
    expect(corrected.status).toBe(200);
    expect(runPrompt).not.toHaveBeenCalled();
    const sent = enqueue.mock.calls[1][0].params;
    expect(sent.prompt).toContain('Redraw the first reference frame with this change: Lower angle');
    // The job lists both blocks, so Media History keeps them apart from the director's words.
    expect(sent.promptAdditions.map((a) => a.id)).toEqual(['correction', 'style']);
    expect(nodeState(corrected.body, 'node-image').promptAdditions.map((a) => a.id)).toEqual(['correction', 'style', 'agent-instructions']);
  });

  const pinImageModel = async (id, imageMode, imageModelId = null) => {
    const recipe = effectiveRecipe((await api('get', `/${id}`)).body);
    Object.assign(recipe.nodes.find((node) => node.id === 'node-image').settings, { imageMode, imageModelId });
    expect((await api('put', `/${id}/recipe`, { recipe })).status).toBe(200);
  };

  // Uniquely catches a correction spending a render (or a writer call) on a model that never sees the frame.
  it('refuses to redraw a frame on an image model that takes no picture, before the prompt writer runs', async () => {
    const { id, panelId } = await boardWithPanel({ action: 'Doors' });
    const { takeId } = (await api('post', `/${id}/panels/${panelId}/takes`, { source: 'upload', image: 'frame-a.png' })).body;
    await pinImageModel(id, 'google', 'imagen-4.0-generate-001');

    const res = await api('post', `/${id}/panels/${panelId}/correct`, { takeId, note: 'Move her left' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('This image model takes no input picture, so it cannot redraw a frame. Choose another model on the Prompts tab.');
    expect(runPrompt).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(nodeState((await api('get', `/${id}`)).body, 'node-image')).toBeUndefined();
  });

  it('refuses to redraw a frame whose picture is gone', async () => {
    const { id, panelId } = await boardWithPanel({ action: 'Doors' });
    const { takeId } = (await api('post', `/${id}/panels/${panelId}/takes`, { source: 'upload', image: 'frame-a.png' })).body;
    __setDepsForTests({ resolveImage: () => null });
    const res = await api('post', `/${id}/panels/${panelId}/correct`, { takeId, note: 'Move her left' });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('no longer in the gallery');
    expect(runPrompt).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  // Uniquely catches the director's own picture being the first one a limited model loses, or a loss nobody is told of.
  it('sends the pictures added for the panel first, then the board\'s, and saves the ones the model\'s limit leaves out', async () => {
    const { id, panelId } = await boardWithPanel({ action: 'Doors', environmentIds: ['set-example-1'], castIds: ['cat-example-1', 'cat-example-2'] }, { writer: false });
    await pinImageModel(id, 'agy');
    const { recipe } = (await api('get', `/${id}`)).body;
    recipe.nodes.find((node) => node.id === 'node-refs').images = [{ image: 'board.png', label: 'Palette' }];
    await api('put', `/${id}/recipe`, { recipe });
    await api('patch', `/${id}/panels/${panelId}/make/node-refs`, { extraRefs: [{ image: 'added.png', label: 'Her coat' }] });

    const skipped = [
      { image: 'cat-example-1.png', label: 'Name of cat-example-1', reason: 'limit' },
      { image: 'cat-example-2.png', label: 'Name of cat-example-2', reason: 'limit' },
    ];
    const preview = await api('get', `/${id}/panels/${panelId}/make/node-image/preview`);
    expect(preview.status).toBe(200);
    expect(preview.body.sentRefs.map((ref) => ref.image)).toEqual(['added.png', 'board.png', 'set-example-1.png']);
    expect(preview.body.skippedRefs).toEqual(skipped);

    expect((await api('post', `/${id}/panels/${panelId}/draw`)).status).toBe(200);
    expect(enqueue.mock.calls[0][0].params.referenceImagePaths).toEqual(['/gallery/added.png', '/gallery/board.png', '/gallery/set-example-1.png']);
    const state = nodeState((await api('get', `/${id}`)).body, 'node-image');
    expect(state.sentRefs).toEqual(preview.body.sentRefs);
    expect(state.skippedRefs).toEqual(skipped);
  });

  // Uniquely catches every draw being refused on a local model that renders at most 1024 px a side.
  it('fits the board\'s frame to the size limit of a local model that has one', async () => {
    __setDepsForTests({ getSettings: async () => ({ imageGen: { mode: 'local', local: { pythonPath: '/usr/bin/python3' } } }) });
    const { id, panelId } = await boardWithPanel({ action: 'Doors' }, { writer: false });
    await pinImageModel(id, 'local', 'flux3-klein-q4');
    const res = await api('post', `/${id}/panels/${panelId}/draw`);
    expect(res.status).toBe(200);
    const { modelId, width, height } = enqueue.mock.calls[0][0].params;
    expect({ modelId, width, height }).toEqual({ modelId: 'flux3-klein-q4', width: 592, height: 1024 });
  });

  // Uniquely catches the Prompts tab showing a second copy of the prompt rules instead of the renderer's own text.
  it.each([
    ['codex', null, async (job) => (await import('../imageGen/codex.js')).codexSentPrompt(job)],
    ['google', 'gemini-3-pro-image', async (job) => {
      const { googleImageSentPrompt } = await import('../imageGen/google.js');
      const { googleImageFamily } = await import('../../lib/googleImageModels.js');
      return googleImageSentPrompt({ ...job, family: googleImageFamily(job.model) });
    }],
  ])('previews the exact text the %s backend builds for the next draw, without queuing it', async (mode, model, build) => {
    const { id, panelId } = await boardWithPanel({ action: 'Doors', castIds: ['cat-example-1'] }, { writer: false });
    await pinImageModel(id, mode, model);
    const before = (await api('get', `/${id}`)).body;
    const preview = await api('get', `/${id}/panels/${panelId}/make/node-image/preview`);
    expect(preview.status).toBe(200);
    expect(enqueue).not.toHaveBeenCalled();
    expect((await api('get', `/${id}`)).body).toEqual(before);

    const drawn = await api('post', `/${id}/panels/${panelId}/draw`);
    const { params } = enqueue.mock.calls[0][0];
    const { resolveInputImages } = await import('../imageGen/inputImages.js');
    const { record } = await build({ ...params, inputImages: resolveInputImages({ ...params, modelId: params.model }) });
    expect(preview.body.sentPrompt).toBe(record.sentPrompt);
    expect(preview.body.sentPrompt).not.toBe(params.prompt);
    expect(preview.body.promptAdditions).toEqual(record.promptAdditions);
    expect(nodeState(drawn.body, 'node-image')).toMatchObject({ sentPrompt: record.sentPrompt, promptAdditions: record.promptAdditions });
  });

  // Uniquely catches the set camera menu changing nothing the panel's drawing sends, and a
  // camera with no picture stopping the draw or passing unannounced.
  it('sends the picture of the panel\'s set camera over the chosen place image, and the general one once the camera is gone', async () => {
    const camera = { id: 'shot-window', label: 'Toward the window' };
    let shots = [camera];
    __setDepsForTests({
      linkedMedia: async (ids) => new Map(ids.map((id) => [id, [
        { kind: 'portrait', mediaKey: `${id}.png` },
        { kind: 'reference', mediaKey: 'chosen.png' },
        { kind: 'reference', mediaKey: 'window.png', role: 'greybox-shot:shot-window' },
      ]])),
      ingredient: async (id) => ({ id, name: 'Kitchen', type: 'place', payload: { greybox: { shots } } }),
    });
    const { id, panelId } = await boardWithPanel({
      action: 'Doors', environmentIds: ['set-example-1'], linkMedia: { 'set-example-1': 'chosen.png' },
      setShot: { environmentId: 'set-example-1', shotId: camera.id },
    }, { writer: false });
    const make = () => api('get', `/${id}/panels/${panelId}/make`);

    expect((await make()).body).toEqual({ linkedRefs: [{ refId: 'set-example-1', image: 'window.png', label: 'Kitchen · Toward the window' }], setCameraFallback: null });
    expect((await api('post', `/${id}/panels/${panelId}/draw`)).status).toBe(200);
    expect(enqueue.mock.calls[0][0].params.referenceImagePaths).toEqual(['/gallery/window.png']);

    shots = [];
    expect((await make()).body).toEqual({ linkedRefs: [{ refId: 'set-example-1', image: 'chosen.png', label: 'Kitchen' }], setCameraFallback: 'general' });
    await attachPanelFrame({ ...enqueue.mock.calls[0][0].params.storyboardPanelRender, jobId: 'job-1', filename: 'drawn.png' });
    expect((await api('post', `/${id}/panels/${panelId}/draw`)).status).toBe(200);
    expect(enqueue.mock.calls[1][0].params.referenceImagePaths).toEqual(['/gallery/chosen.png']);
  });

  it('writes a prompt from the panel words and the visible system prompt, recording exactly what was sent', async () => {
    const { id, panelId } = await boardWithPanel();
    const res = await api('post', `/${id}/panels/${panelId}/make/node-writer/run`);
    expect(res.status).toBe(200);

    const sent = runPrompt.mock.calls[0][0].prompt;
    expect(sent).toContain('You write one prompt for an image model.');
    expect(sent).toContain('She pushes open the gym doors\nFraming: wide establishing shot.');
    const state = nodeState(res.body, 'node-writer');
    expect(state).toMatchObject({ status: 'done', text: 'A wide pencil frame of gym doors', providerId: 'example-api', model: 'example-model', sentPrompt: sent });
    expect(state.promptAdditions.map((a) => a.id)).toEqual(['creative-latitude', 'system-prompt']);
    expect(emitted.map((e) => e.status)).toEqual(['running', 'done']);

    // The written prompt stays editable before the image runs.
    const edited = await api('patch', `/${id}/panels/${panelId}/make/node-writer`, { text: 'My own prompt' });
    expect(nodeState(edited.body, 'node-writer').text).toBe('My own prompt');
  });

  it('refuses a prompt writer with no words instead of calling the model', async () => {
    const { id, panelId } = await boardWithPanel({ action: '' });
    const res = await api('post', `/${id}/panels/${panelId}/make/node-writer/run`);
    expect(res.status).toBe(400);
    expect(runPrompt).not.toHaveBeenCalled();
  });

  it('queues one frame per count with the linked cast as references; frames become takes without changing the selection', async () => {
    const { id, panelId } = await boardWithPanel({ action: 'Doors', castIds: ['cat-example-1'] });
    await api('post', `/${id}/panels/${panelId}/takes`, { source: 'upload', image: 'chosen.png' });
    await api('patch', `/${id}/panels/${panelId}/make/node-writer`, { text: 'A wide frame' });
    // The recipe draws one frame by default; this board asks for four.
    const { recipe } = (await api('get', `/${id}`)).body;
    recipe.nodes.find((node) => node.id === 'node-image').settings.count = 4;
    await api('put', `/${id}/recipe`, { recipe });

    const run = await api('post', `/${id}/panels/${panelId}/make/node-image/run`);
    expect(run.status).toBe(200);
    expect(enqueue).toHaveBeenCalledTimes(4);
    const { params } = enqueue.mock.calls[0][0];
    expect(params).toMatchObject({ prompt: 'A wide frame', width: 768, height: 1344, storyboardPanelRender: { storyboardId: id, panelId, nodeId: 'node-image' } });
    const queued = nodeState(run.body, 'node-image');
    expect(queued).toMatchObject({ status: 'queued', jobIds: ['job-1', 'job-2', 'job-3', 'job-4'], sentPrompt: expect.stringContaining('A wide frame') });
    expect(queued.sentRefs).toEqual([{ image: 'cat-example-1.png', label: 'Name of cat-example-1' }]);

    const tag = params.storyboardPanelRender;
    for (const jobId of ['job-1', 'job-2', 'job-3']) await attachPanelFrame({ ...tag, jobId, filename: `${jobId}.png` });
    await failPanelFrame({ ...tag, jobId: 'job-4' }, 'failed', 'Out of quota');

    const { body: board } = await api('get', `/${id}`);
    const panel = board.beats[0].panels[0];
    expect(panel.takes.map((t) => t.image)).toEqual(['chosen.png', 'job-1.png', 'job-2.png', 'job-3.png']);
    expect(panel.selectedTakeId).toBe(panel.takes[0].id);
    expect(nodeState(board, 'node-image')).toMatchObject({ status: 'done', takeIds: panel.takes.slice(1).map((t) => t.id), failedJobIds: ['job-4'] });
  });

  it.each([
    ['completes', 'done'],
    ['fails', 'failed'],
  ])('unlocks redraw after an earlier take is deleted and the last frame %s', async (outcome, status) => {
    const { id, panelId } = await boardWithPanel({ action: 'Doors' }, { writer: false });
    const panelPath = `/${id}/panels/${panelId}`;
    const recipe = effectiveRecipe((await api('get', `/${id}`)).body);
    recipe.nodes.find((node) => node.id === 'node-image').settings.count = 2;
    expect((await api('put', `/${id}/recipe`, { recipe })).status).toBe(200);
    expect((await api('post', `${panelPath}/make/node-image/run`)).status).toBe(200);

    const tag = enqueue.mock.calls[0][0].params.storyboardPanelRender;
    const first = { ...tag, jobId: 'job-1', filename: 'first.png' };
    const { takeId } = await attachPanelFrame(first);
    const deleted = await api('delete', `${panelPath}/takes/${takeId}`);
    expect(deleted.status).toBe(200);
    expect(nodeState(deleted.body, 'node-image')).toMatchObject({ status: 'queued', takeIds: [] });
    expect((await api('post', `${panelPath}/draw`)).status).toBe(409);

    const last = { ...tag, jobId: 'job-2', filename: 'last.png' };
    if (outcome === 'completes') await attachPanelFrame(last);
    else await failPanelFrame(last, 'failed', 'Out of quota');

    const { body: board } = await api('get', `/${id}`);
    expect(nodeState(board, 'node-image').status).toBe(status);
    const redraw = await api('post', `${panelPath}/draw`);
    expect(redraw.status).toBe(200);
    expect(nodeState(redraw.body, 'node-image').completedJobIds).toEqual([]);
  });

  it('counts a re-delivered frame only once, even when its take was deleted', async () => {
    const { id, panelId } = await boardWithPanel({ action: 'Doors' }, { writer: false });
    const panelPath = `/${id}/panels/${panelId}`;
    const recipe = effectiveRecipe((await api('get', `/${id}`)).body);
    recipe.nodes.find((node) => node.id === 'node-image').settings.count = 2;
    expect((await api('put', `/${id}/recipe`, { recipe })).status).toBe(200);
    expect((await api('post', `${panelPath}/make/node-image/run`)).status).toBe(200);

    const tag = enqueue.mock.calls[0][0].params.storyboardPanelRender;
    const first = { ...tag, jobId: 'job-1', filename: 'first.png' };
    const { takeId } = await attachPanelFrame(first);
    await attachPanelFrame(first);
    const { body: beforeDelete } = await api('get', `/${id}`);
    expect(nodeState(beforeDelete, 'node-image')).toMatchObject({
      status: 'queued', takeIds: [takeId], completedJobIds: ['job-1'],
    });

    expect((await api('delete', `${panelPath}/takes/${takeId}`)).status).toBe(200);
    await attachPanelFrame(first);
    await failPanelFrame(first, 'failed', 'Duplicate terminal notification');
    const { body: afterDelete } = await api('get', `/${id}`);
    expect(afterDelete.beats[0].panels[0].takes).toEqual([]);
    expect(nodeState(afterDelete, 'node-image')).toMatchObject({
      status: 'queued', takeIds: [], completedJobIds: ['job-1'], failedJobIds: [],
    });
  });

  it('gives the panel the take of a retried frame and clears the failure it replaces', async () => {
    const { id, panelId } = await boardWithPanel({ action: 'Doors' }, { writer: false });
    expect((await api('post', `/${id}/panels/${panelId}/make/node-image/run`)).status).toBe(200);
    const tag = enqueue.mock.calls[0][0].params.storyboardPanelRender;
    await failPanelFrame({ ...tag, jobId: 'job-1' }, 'failed', 'Out of quota');
    // The retry fails too, then its own retry lands.
    await failPanelFrame({ ...tag, jobId: 'job-2', job: { params: { retryOf: ['job-1'] } } }, 'failed', 'Still out');
    expect(nodeState((await api('get', `/${id}`)).body, 'node-image')).toMatchObject({ status: 'failed', failedJobIds: ['job-2'] });

    await attachPanelFrame({ ...tag, jobId: 'job-3', filename: 'retried.png', job: { params: { retryOf: ['job-1', 'job-2'] } } });

    const { body: board } = await api('get', `/${id}`);
    expect(board.beats[0].panels[0].takes.map((t) => t.image)).toEqual(['retried.png']);
    expect(nodeState(board, 'node-image')).toMatchObject({ status: 'done', error: '', failedJobIds: [], completedJobIds: ['job-3'] });
  });

  // Uniquely catches a Codex draw sending more refs than its tool accepts, or the cap dropping the set first (#14381).
  it('caps a Codex draw at five references, keeping the place ahead of the cast', async () => {
    const castIds = Array.from({ length: 6 }, (_, i) => `cat-example-${i + 1}`);
    const { id, panelId } = await boardWithPanel({ action: 'Doors', castIds, environmentIds: ['set-example-1'] });
    const { recipe } = (await api('get', `/${id}`)).body;
    recipe.nodes.find((node) => node.id === 'node-image').settings.imageMode = 'codex';
    await api('put', `/${id}/recipe`, { recipe });
    await api('patch', `/${id}/panels/${panelId}/make/node-writer`, { text: 'A wide frame' });

    const run = await api('post', `/${id}/panels/${panelId}/make/node-image/run`);
    expect(run.status).toBe(200);
    expect(nodeState(run.body, 'node-image').sentRefs.map((ref) => ref.image))
      .toEqual(['set-example-1.png', 'cat-example-1.png', 'cat-example-2.png', 'cat-example-3.png', 'cat-example-4.png']);
  });

  // Uniquely catches a reference whose file is gone holding a capped slot, or being recorded as sent.
  it('caps only the references that resolve, and records exactly the ones sent', async () => {
    __setDepsForTests({ resolveImage: (image) => (image === 'set-example-1.png' ? null : `/gallery/${image}`) });
    const castIds = Array.from({ length: 6 }, (_, i) => `cat-example-${i + 1}`);
    const { id, panelId } = await boardWithPanel({ action: 'Doors', castIds, environmentIds: ['set-example-1'] });
    const { recipe } = (await api('get', `/${id}`)).body;
    recipe.nodes.find((node) => node.id === 'node-image').settings.imageMode = 'codex';
    await api('put', `/${id}/recipe`, { recipe });
    await api('patch', `/${id}/panels/${panelId}/make/node-writer`, { text: 'A wide frame' });

    const run = await api('post', `/${id}/panels/${panelId}/make/node-image/run`);
    expect(run.status).toBe(200);
    const sent = castIds.slice(0, 5).map((castId) => `${castId}.png`);
    expect(nodeState(run.body, 'node-image').sentRefs.map((ref) => ref.image)).toEqual(sent);
    expect(nodeState(run.body, 'node-image').skippedRefs.map((ref) => [ref.image, ref.reason]))
      .toEqual([['set-example-1.png', 'missing'], ['cat-example-6.png', 'limit']]);
    expect(enqueue.mock.calls[0][0].params.referenceImagePaths).toEqual(sent.map((image) => `/gallery/${image}`));
  });

  // Uniquely catches a panel always sending the newest portrait after it named another image of that cast member or place.
  it('sends a linked record\'s chosen image, and the newest portrait when nothing is chosen', async () => {
    __setDepsForTests({
      linkedMedia: async (ids) => new Map(ids.map((id) => [id, [
        { kind: 'portrait', mediaKey: `${id}-newest.png` },
        { kind: 'portrait', mediaKey: `${id}-older.png` },
        { kind: 'reference', mediaKey: `${id}-look.png` },
        { kind: 'audio', mediaKey: `${id}-voice.wav` },
      ]])),
    });
    const { id, panelId } = await boardWithPanel({ action: 'Doors', castIds: ['cat-example-1'], environmentIds: ['set-example-1'] });
    await api('patch', `/${id}/panels/${panelId}/make/node-writer`, { text: 'A wide frame' });

    const fallback = await api('post', `/${id}/panels/${panelId}/make/node-image/run`);
    expect(fallback.status).toBe(200);
    expect(nodeState(fallback.body, 'node-image').sentRefs.map((ref) => ref.image))
      .toEqual(['set-example-1-newest.png', 'cat-example-1-newest.png']);

    const picked = await api('patch', `/${id}/panels/${panelId}`, {
      linkMedia: {
        'set-example-1': 'set-example-1-older.png',
        'cat-example-1': '/data/images/cat-example-1-look.png',
        'cat-other': 'other.png',
      },
    });
    expect(picked.status).toBe(200);
    expect(picked.body.beats[0].panels[0].linkMedia).toEqual({
      'set-example-1': 'set-example-1-older.png',
      'cat-example-1': 'cat-example-1-look.png',
    });
    const chosen = await api('post', `/${id}/panels/${panelId}/make/node-image/run`);
    expect(nodeState(chosen.body, 'node-image').sentRefs.map((ref) => ref.image))
      .toEqual(['set-example-1-older.png', 'cat-example-1-look.png']);

    const missing = await api('patch', `/${id}/panels/${panelId}`, { linkMedia: { 'cat-example-1': 'missing.png' } });
    expect(missing.body.beats[0].panels[0].linkMedia).toEqual({ 'cat-example-1': 'missing.png' });
    const fellBack = await api('post', `/${id}/panels/${panelId}/make/node-image/run`);
    expect(nodeState(fellBack.body, 'node-image').sentRefs.map((ref) => ref.image))
      .toEqual(['set-example-1-newest.png', 'cat-example-1-newest.png']);

    expect((await api('patch', `/${id}/panels/${panelId}`, { linkMedia: { 'cat-example-1': 'https://example.com/a.png' } })).status).toBe(400);
    expect((await api('get', `/${id}`)).body.beats[0].panels[0].linkMedia).toEqual({ 'cat-example-1': 'missing.png' });

    const cleared = await api('patch', `/${id}/panels/${panelId}`, { linkMedia: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.beats[0].panels[0].linkMedia).toBeUndefined();
    const again = await api('post', `/${id}/panels/${panelId}/make/node-image/run`);
    expect(nodeState(again.body, 'node-image').sentRefs.map((ref) => ref.image))
      .toEqual(['set-example-1-newest.png', 'cat-example-1-newest.png']);
  });

  it('corrects a frame: the writer redoes its prompt with the note, then new frames start from the marked-up frame', async () => {
    const { mkdir, writeFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { PATHS } = await import('../../lib/fileUtils.js');
    await mkdir(join(PATHS.data, 'media-sketches'), { recursive: true });
    const markup = join(PATHS.data, 'media-sketches', 'composite.png');
    await writeFile(markup, Buffer.from('89504e470d0a1a0a', 'hex'));
    __setDepsForTests({ markupPath: async (key) => (key === 'image:frame-a.png' ? markup : null) });

    const { id, panelId } = await boardWithPanel({ action: 'Doors' });
    const marked = (await api('post', `/${id}/panels/${panelId}/takes`, { source: 'upload', image: 'frame-a.png' })).body.takeId;
    const plain = (await api('post', `/${id}/panels/${panelId}/takes`, { source: 'upload', image: 'frame-b.png' })).body.takeId;
    await api('patch', `/${id}/panels/${panelId}/make/node-writer`, { text: 'A wide frame of the doors' });

    const res = await api('post', `/${id}/panels/${panelId}/correct`, { takeId: marked, note: 'Move her to the left third' });
    expect(res.status).toBe(200);
    const sent = runPrompt.mock.calls[0][0].prompt;
    expect(sent).toContain('A wide frame of the doors');
    expect(sent).toContain('asks for this change: "Move her to the left third"');
    const writer = nodeState(res.body, 'node-writer');
    expect(writer.promptAdditions.map((a) => a.id)).toEqual(['creative-latitude', 'system-prompt', 'correction']);
    expect(writer.text).toBe('A wide pencil frame of gym doors');

    const image = nodeState(res.body, 'node-image');
    expect(image.sentPrompt).toContain('A wide pencil frame of gym doors');
    expect(image.sentPrompt).not.toContain('Redraw the first reference frame');
    expect(image.sentRefs[0]).toEqual({ image: expect.stringMatching(/^ref-[0-9a-f-]+\.png$/), label: 'Marked-up frame' });
    expect(enqueue.mock.calls[0][0].params.referenceImagePaths[0]).toMatch(/[\\/]image-refs[\\/]ref-[0-9a-f-]+\.png$/);
    // The selection is not moved by a correction.
    expect(res.body.beats[0].panels[0].selectedTakeId).toBe(plain);

    // A writer that fails stops the correction before any frame is queued.
    runPrompt.mockRejectedValueOnce(new Error('Provider offline'));
    const calls = enqueue.mock.calls.length;
    const failed = await api('post', `/${id}/panels/${panelId}/correct`, { takeId: plain, note: 'Darker' });
    expect(failed.status).toBe(502);
    expect(failed.body.error).toContain('Provider offline');
    expect(enqueue.mock.calls.length).toBe(calls);

    // A frame with no markup starts from the frame itself.
    const again = await api('post', `/${id}/panels/${panelId}/correct`, { takeId: plain, note: 'Darker' });
    expect(nodeState(again.body, 'node-image').sentRefs[0]).toEqual({ image: 'frame-b.png', label: 'Current frame' });
  });

  it('refuses to correct a sketch take', async () => {
    const { id, panelId } = await boardWithPanel({ action: 'Doors' });
    const sketch = (await api('post', `/${id}/panels/${panelId}/takes`, { source: 'sketch', sketchKey: 'sketch:abc-123' })).body.takeId;
    expect((await api('post', `/${id}/panels/${panelId}/correct`, { takeId: sketch, note: 'Wider' })).status).toBe(400);
    expect(runPrompt).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('refuses an over-limit image prompt with its count rather than cutting it', async () => {
    const { id, panelId } = await boardWithPanel();
    await api('patch', `/${id}/panels/${panelId}/make/node-writer`, { text: 'x'.repeat(4001) });
    const res = await api('post', `/${id}/panels/${panelId}/make/node-image/run`);
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('4,001 characters');
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('saves a rewired recipe, dropping edges between mismatched ports or closing a cycle', async () => {
    const { id } = await boardWithPanel();
    const nodes = [
      { id: 'node-a', type: 'text', settings: { source: 'custom' }, text: 'Rain on glass' },
      { id: 'node-b', type: 'llm', title: 'Prompt enhancer' },
      { id: 'node-c', type: 'llm' },
      { id: 'node-d', type: 'image', settings: { count: 2 } },
    ];
    const edges = [
      { from: 'node-a', to: 'node-b', toPort: 'prompt' },
      { from: 'node-b', to: 'node-c', toPort: 'prompt' },
      { from: 'node-c', to: 'node-b', toPort: 'system' },
      { from: 'node-a', to: 'node-d', toPort: 'images' },
      { from: 'node-c', to: 'node-d', toPort: 'prompt' },
    ];
    const res = await api('put', `/${id}/recipe`, { recipe: { nodes, edges } });
    expect(res.status).toBe(200);
    expect(res.body.recipe.edges).toEqual([
      { from: 'node-a', to: 'node-b', toPort: 'prompt' },
      { from: 'node-b', to: 'node-c', toPort: 'prompt' },
      { from: 'node-c', to: 'node-d', toPort: 'prompt' },
    ]);
    const reset = await api('put', `/${id}/recipe`, { recipe: null });
    expect(reset.body.recipe).toBeNull();
  });

  it('counts a frame that finishes before its run is recorded, and settles when a full panel drops a frame', async () => {
    const { id, panelId } = await boardWithPanel({ action: 'Doors' });
    await api('patch', `/${id}/panels/${panelId}/make/node-writer`, { text: 'A wide frame' });
    await api('put', `/${id}/recipe`, { recipe: { nodes: [
      { id: 'node-writer', type: 'llm' }, { id: 'node-image', type: 'image', settings: { count: 2 } },
    ], edges: [{ from: 'node-writer', to: 'node-image', toPort: 'prompt' }] } });
    // The first frame lands while the second is still being queued.
    enqueue.mockImplementationOnce(async ({ params }) => {
      await attachPanelFrame({ ...params.storyboardPanelRender, jobId: 'job-fast', filename: 'fast.png' });
      return { jobId: 'job-fast' };
    });
    const run = await api('post', `/${id}/panels/${panelId}/make/node-image/run`);
    const tag = enqueue.mock.calls[0][0].params.storyboardPanelRender;
    expect(nodeState(run.body, 'node-image')).toMatchObject({ status: 'queued', frameCount: 2, takeIds: [expect.any(String)] });

    // Fill the panel before the last frame lands.
    for (let i = 0; i < 29; i += 1) await api('post', `/${id}/panels/${panelId}/takes`, { source: 'upload', image: `manual-${i}.png` });
    await attachPanelFrame({ ...tag, jobId: 'job-1', filename: 'late.png' });
    const { body: board } = await api('get', `/${id}`);
    expect(board.beats[0].panels[0].takes).toHaveLength(30);
    expect(nodeState(board, 'node-image')).toMatchObject({ status: 'done', failedJobIds: ['job-1'] });
    expect(nodeState(board, 'node-image').error).toContain('panel is full');
  });

  it('makes only the empty panels, keeping a prompt already written, and runs one batch per board at a time', async () => {
    const { id, panelId: withArt } = await boardWithPanel({ action: 'Doors' });
    const beatId = (await api('get', `/${id}`)).body.beats[0].id;
    await api('post', `/${id}/panels/${withArt}/takes`, { source: 'upload', image: 'mine.png' });
    const written = (await api('post', `/${id}/beats/${beatId}/panels`, { action: 'Hallway' })).body.panelId;
    await api('patch', `/${id}/panels/${written}/make/node-writer`, { text: 'My hallway prompt' });
    const blank = (await api('post', `/${id}/beats/${beatId}/panels`, { action: 'Gym floor' })).body.panelId;

    const plan = await api('get', `/${id}/make-empty`);
    expect(plan.body).toMatchObject({ batch: null, panelCount: 2 });
    expect(plan.body.steps.map((step) => [step.nodeId, step.model, step.frames])).toEqual([
      ['node-writer', 'Example · example-model', 0], ['node-image', 'Default image model', 1],
    ]);

    // Signals from the mocks themselves, so the test never polls against a wall-clock budget on a slow runner.
    let answer;
    let promptReached;
    const reached = new Promise((resolve) => { promptReached = resolve; });
    runPrompt.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; promptReached(); }));
    const finished = new Promise((resolve) => { onBatchEvent = (event) => { if (event.status === 'done') resolve(event); }; });
    // Two taps at once: only one batch starts.
    const both = await Promise.all([api('post', `/${id}/make-empty`), api('post', `/${id}/make-empty`)]);
    expect(both.map((res) => res.status).sort()).toEqual([202, 409]);
    const start = both.find((res) => res.status === 202);
    expect(start.body.batch).toMatchObject({ status: 'running', total: 2, done: 0 });
    await reached;
    expect((await api('post', `/${id}/make-empty`)).status).toBe(409);

    answer({ text: 'A gym floor frame' });
    expect(await finished).toMatchObject({ status: 'done', done: 2, failed: 0 });
    // The kept prompt was not rewritten; the blank panel got one; the panel with art was left alone.
    expect(runPrompt).toHaveBeenCalledTimes(1);
    expect(runPrompt.mock.calls[0][0].prompt).toContain('Gym floor');
    expect(enqueue.mock.calls.map((call) => [call[0].params.prompt, call[0].params.storyboardPanelRender.panelId])).toEqual([
      ['My hallway prompt', written], ['A gym floor frame', blank],
    ]);
    expect((await api('get', `/${id}/make-empty`)).body.batch).toBeNull();
  });

  it.each([false, true])('cancels a batch during a prompt rewrite (redraw: %s)', async (redraw) => {
    const { id, panelId: first } = await boardWithPanel({ action: 'Doors' });
    const beatId = (await api('get', `/${id}`)).body.beats[0].id;
    await api('post', `/${id}/beats/${beatId}/panels`, { action: 'Hallway' });
    await api('post', `/${id}/beats/${beatId}/panels`, { action: 'Gym floor' });

    const reached = Promise.withResolvers();
    const answer = Promise.withResolvers();
    runPrompt.mockImplementationOnce(async () => ({ text: 'Doors frame' })).mockImplementationOnce(() => {
      reached.resolve();
      return answer.promise;
    });
    const finished = Promise.withResolvers();
    onBatchEvent = (event) => { if (event.status === 'done' || event.status === 'canceled') finished.resolve(event); };
    const start = await api('post', `/${id}/make-empty`, { redraw });
    const { runId } = start.body.batch;
    await reached.promise;

    const cancelPath = `/${id}/make-empty/cancel`;
    try {
      expect((await api('post', cancelPath, { runId: '00000000-0000-4000-8000-000000000000' })).status).toBe(404);
      const canceled = await api('post', cancelPath, { runId });
      expect(canceled.status).toBe(202);
      expect(canceled.body).toMatchObject({ ok: true, batch: { runId, status: 'canceling', total: 3, done: 1, failed: 0 } });
      expect((await api('post', cancelPath, { runId })).status).toBe(202);
      expect((await api('get', `/${id}/make-empty`)).body.batch.status).toBe('canceling');
      expect((await api('post', `/${id}/make-empty`, { redraw })).status).toBe(409);
    } finally {
      answer.resolve({ text: 'Hallway frame' });
      await finished.promise;
    }

    expect(batchEvents.map((event) => event.status)).toEqual(['running', 'running', 'canceling', 'canceled']);
    expect(await finished.promise).toMatchObject({ runId, status: 'canceled', done: 1, failed: 0 });
    expect(runPrompt).toHaveBeenCalledTimes(2);
    expect(enqueue).toHaveBeenCalledTimes(1);
    const tag = enqueue.mock.calls[0][0].params.storyboardPanelRender;
    expect(tag.panelId).toBe(first);
    await attachPanelFrame({ ...tag, jobId: 'job-1', filename: 'drawn.png' });
    const [doors, hallway, gym] = (await api('get', `/${id}`)).body.beats[0].panels;
    expect(doors.takes.map((take) => take.image)).toEqual(['drawn.png']);
    expect(hallway.make.nodes['node-writer']).toMatchObject({ status: 'done', text: 'Hallway frame' });
    expect(gym.make?.nodes?.['node-writer']).toBeUndefined();
    expect((await api('get', `/${id}/make-empty`)).body.batch).toBeNull();
    expect((await api('post', cancelPath, { runId })).status).toBe(404);
  });

  it('cancels quietly when the provider resolver refuses while the batch is canceling', async () => {
    const { id } = await boardWithPanel({ action: 'Doors' });
    const beatId = (await api('get', `/${id}`)).body.beats[0].id;
    await api('post', `/${id}/beats/${beatId}/panels`, { action: 'Hallway' });

    const reached = Promise.withResolvers();
    const answer = Promise.withResolvers();
    let hold = false;
    runPrompt.mockImplementationOnce(async () => { hold = true; return { text: 'Doors frame' }; });
    resolveProvider.mockImplementation(async () => {
      if (!hold) return { provider, selectedModel: 'example-model' };
      reached.resolve();
      return answer.promise;
    });
    const log = vi.spyOn(console, 'log');
    const finished = Promise.withResolvers();
    onBatchEvent = (event) => { if (event.status === 'done' || event.status === 'canceled') finished.resolve(event); };
    const { runId } = (await api('post', `/${id}/make-empty`, {})).body.batch;
    await reached.promise;
    expect((await api('post', `/${id}/make-empty/cancel`, { runId })).status).toBe(202);
    answer.reject(Object.assign(new Error('AI provider "Example" is disabled'), { code: 'PROVIDER_DISABLED' }));

    expect(await finished.promise).toMatchObject({ runId, status: 'canceled', done: 1, failed: 0 });
    expect(runPrompt).toHaveBeenCalledTimes(1);
    // Before the canceling check ran first, the refusal surfaced as a skipped-panel failure.
    const logged = log.mock.calls.flat().join('\n');
    log.mockRestore();
    expect(logged).not.toContain('skipped');
  });

  it('stops between frame enqueues and settles the node using only submitted frames', async () => {
    const { id } = await boardWithPanel({ action: 'Doors' }, { writer: false });
    const board = (await api('get', `/${id}`)).body;
    const recipe = effectiveRecipe(board);
    recipe.nodes.find((node) => node.id === 'node-image').settings.count = 3;
    await api('put', `/${id}/recipe`, { recipe });

    const reached = Promise.withResolvers();
    const answer = Promise.withResolvers();
    enqueue.mockImplementationOnce(() => {
      reached.resolve();
      return answer.promise;
    });
    const finished = Promise.withResolvers();
    onBatchEvent = (event) => { if (event.status === 'done' || event.status === 'canceled') finished.resolve(event); };
    await api('post', `/${id}/make-empty`);
    await reached.promise;
    try {
      expect((await api('post', `/${id}/make-empty/cancel`)).status).toBe(202);
    } finally {
      answer.resolve({ jobId: 'job-first' });
      await finished.promise;
    }

    expect(enqueue).toHaveBeenCalledTimes(1);
    const tag = enqueue.mock.calls[0][0].params.storyboardPanelRender;
    await attachPanelFrame({ ...tag, jobId: 'job-first', filename: 'drawn.png' });
    expect(nodeState((await api('get', `/${id}`)).body, 'node-image')).toMatchObject({
      status: 'done', frameCount: 1, jobIds: ['job-first'],
    });
  });

  it('redraws every panel: rewrites each prompt, draws one frame, and selects it when asked', async () => {
    const { id, panelId: framed } = await boardWithPanel({ action: 'Doors' });
    const beatId = (await api('get', `/${id}`)).body.beats[0].id;
    await api('post', `/${id}/panels/${framed}/takes`, { source: 'upload', image: 'still.png' });
    await api('patch', `/${id}/panels/${framed}/make/node-writer`, { text: 'An old photographic prompt' });
    const blank = (await api('post', `/${id}/beats/${beatId}/panels`, { action: 'Gym floor' })).body.panelId;
    expect((await api('get', `/${id}/make-empty`)).body).toMatchObject({ panelCount: 1, allCount: 2 });

    const finished = new Promise((resolve) => { onBatchEvent = (event) => { if (event.status === 'done') resolve(event); }; });
    const start = await api('post', `/${id}/make-empty`, { redraw: true, selectNew: true });
    expect(start.status).toBe(202);
    expect(start.body.batch).toMatchObject({ redraw: true, total: 2 });
    expect(await finished).toMatchObject({ done: 2, failed: 0 });
    // Both prompts were rewritten, and each panel got one frame.
    expect(runPrompt).toHaveBeenCalledTimes(2);
    expect(enqueue.mock.calls.map((call) => call[0].params.storyboardPanelRender.panelId)).toEqual([framed, blank]);

    const tag = (n) => enqueue.mock.calls[n][0].params.storyboardPanelRender;
    await attachPanelFrame({ ...tag(0), jobId: 'job-1', filename: 'drawn-a.png' });
    await attachPanelFrame({ ...tag(1), jobId: 'job-2', filename: 'drawn-b.png' });
    const { body: board } = await api('get', `/${id}`);
    const [a, b] = board.beats[0].panels;
    // The new drawing is the art; the old still stays as a take.
    expect(a.takes.map((t) => t.image)).toEqual(['still.png', 'drawn-a.png']);
    expect(a.selectedTakeId).toBe(a.takes[1].id);
    expect(b.takes.find((t) => t.id === b.selectedTakeId).image).toBe('drawn-b.png');
  });

  // Uniquely catches Draw panel skipping the prompt rewrite, drawing more than one frame, not selecting it, or stacking runs.
  it('draws one panel: rewrites its prompt, queues one frame that becomes its art, and refuses while it is drawing', async () => {
    const { id, panelId } = await boardWithPanel({ action: 'Doors' });
    await api('post', `/${id}/panels/${panelId}/takes`, { source: 'upload', image: 'still.png' });
    await api('patch', `/${id}/panels/${panelId}/make/node-writer`, { text: 'An old photographic prompt' });

    const drawn = await api('post', `/${id}/panels/${panelId}/draw`);
    expect(drawn.status).toBe(200);
    expect(runPrompt).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect((await api('post', `/${id}/panels/${panelId}/draw`)).status).toBe(409);

    await attachPanelFrame({ ...enqueue.mock.calls[0][0].params.storyboardPanelRender, jobId: 'job-1', filename: 'drawn.png' });
    const [panel] = (await api('get', `/${id}`)).body.beats[0].panels;
    expect(panel.takes.find((t) => t.id === panel.selectedTakeId).image).toBe('drawn.png');
  });

  // Uniquely catches a restart leaving LLM/queued image nodes stuck in flight (locking Make empty/Redraw all),
  // recovery killing a run whose frame job is still live, or recovery calling a provider or the queue.
  it('marks orphaned running and queued nodes failed on boot, keeping image runs whose jobs the queue still holds and making no calls', async () => {
    const { id, panelId: llmPanel } = await boardWithPanel();
    const beatId = (await api('get', `/${id}`)).body.beats[0].id;
    const imagePanel = (await api('post', `/${id}/beats/${beatId}/panels`, { action: 'Gym floor' })).body.panelId;
    const livePanel = (await api('post', `/${id}/beats/${beatId}/panels`, { action: 'Track' })).body.panelId;
    const { mutateStoryboard } = await import('./index.js');
    await mutateStoryboard(id, (draft) => {
      const panels = draft.beats[0].panels;
      const put = (panelId, nodeId, state) => { panels.find((p) => p.id === panelId).make = { nodes: { [nodeId]: state } }; };
      put(llmPanel, 'node-writer', { status: 'running', runId: 'run-a' });
      put(imagePanel, 'node-image', { status: 'queued', runId: 'run-b', frameCount: 1, jobIds: ['gone-job'] });
      put(livePanel, 'node-image', { status: 'queued', runId: 'run-c', frameCount: 1, jobIds: ['live-job'] });
    });
    __setDepsForTests({ jobStatus: async (jobId) => (jobId === 'live-job' ? 'running' : null) });

    // The shared temp root holds earlier tests' boards, which recover too.
    expect((await recoverInterruptedStoryboardNodes()).recovered).toBeGreaterThanOrEqual(2);
    const panels = (await api('get', `/${id}`)).body.beats[0].panels;
    const state = (panelId, nodeId) => panels.find((p) => p.id === panelId).make.nodes[nodeId];
    expect(state(llmPanel, 'node-writer')).toMatchObject({ status: 'failed', error: STORYBOARD_RESTART_ERROR });
    expect(state(imagePanel, 'node-image')).toMatchObject({ status: 'failed', error: STORYBOARD_MISSING_JOB_ERROR });
    expect(state(livePanel, 'node-image').status).toBe('queued');
    expect(runPrompt).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();

    // The interrupted panels are drawable again; only the live one still counts as drawing.
    expect((await api('get', `/${id}/make-empty`)).body).toMatchObject({ panelCount: 2, allCount: 2 });
    expect(await recoverInterruptedStoryboardNodes()).toEqual({ recovered: 0 });
  });

  it('keeps a library of named recipes any board can load as a copy', async () => {
    const recipe = { nodes: [{ id: 'node-a', type: 'text', settings: { source: 'panel' } }, { id: 'node-b', type: 'image', settings: { count: 2 } }],
      edges: [{ from: 'node-a', to: 'node-b', toPort: 'prompt' }] };
    const saved = await api('post', '/recipes', { name: 'Straight to image', recipe });
    expect(saved.status).toBe(201);
    expect(saved.body).toMatchObject({ name: 'Straight to image', recipe: { edges: recipe.edges } });
    expect((await api('post', '/recipes', { name: 'Empty', recipe: { nodes: [], edges: [] } })).status).toBe(400);

    expect((await api('get', '/recipes')).body.map((r) => r.id)).toEqual([saved.body.id]);
    expect((await api('delete', `/recipes/${saved.body.id}`)).status).toBe(200);
    expect((await api('get', '/recipes')).body).toEqual([]);
    expect((await api('delete', `/recipes/${saved.body.id}`)).status).toBe(404);
  });
});
