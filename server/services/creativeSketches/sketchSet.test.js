/** A sketch set from the commission that asks for it to the jobs it leaves behind; models, queue and database are doubles. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ServerError } from '../../lib/errorHandler.js';

const f = vi.hoisted(() => ({
  settings: {}, provider: null, providers: [], combos: {}, active: null, reply: null, earlier: [], sketches: [], candidates: {}, fits: vi.fn(async () => {}),
  run: vi.fn(), enqueue: vi.fn(), video: vi.fn(), createProject: vi.fn(), usage: vi.fn(async () => {}), config: {},
  code: vi.fn(), wav: vi.fn(), stopped: vi.fn(), jobs: [], saveTake: vi.fn(async () => ({})), deleteTrack: vi.fn(async () => {}),
}));
const records = vi.hoisted(() => new Map());
vi.mock('../../lib/collectionStore.js', () => ({ createCollectionStore: ({ type }) => ({
  saveTypeIndex: async () => {}, loadOne: async (id) => records.get(`${type}:${id}`) ?? null,
  loadAll: async () => [...records].filter(([key]) => key.startsWith(`${type}:`)).map(([, record]) => record),
  saveOne: async (id, record) => { records.set(`${type}:${id}`, record); }, saveOneNow: async (id, record) => { records.set(`${type}:${id}`, record); },
}) }));
// The catalog as a host that can run every local model sees it, whatever machine runs the test.
vi.mock('../../lib/mediaModels.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, getImageModels: (options) => actual.getImageModels(options).map((model) => ({ ...model, hardwareCompatibility: { state: 'available' } })) };
});
vi.mock('../sharing/recordEvents.js', () => ({
  emitRecordUpdated: vi.fn(), emitRecordDeleted: vi.fn(), emitRecordInvalidated: vi.fn(), autoSubscribeRecordToAllPeers: vi.fn(async () => {}),
}));
vi.mock('../settings.js', async () => {
  const { EventEmitter } = await import('node:events');
  return { getSettings: async () => f.settings, getSettingsWithStatus: async () => ({ corrupt: false, settings: f.settings }), settingsEvents: new EventEmitter() };
});
vi.mock('../promptRunner.js', () => ({
  assertProvider: () => {},
  resolveProviderAndModel: async ({ model }) => ({ provider: f.provider, selectedModel: model ?? 'model-a' }),
  resolveEffectiveModel: (provider, model) => model || provider.defaultModel || null,
  runPromptThroughProvider: f.run,
}));
// As the toolkit: saved providers and "Custom combination" ids (never in the saved list) both resolve by id.
vi.mock('../provider/providers.js', () => ({
  getActiveProvider: async () => f.active, listProviders: async () => f.providers,
  getProviderById: async (id) => f.combos[id] ?? f.providers.find(provider => provider.id === id) ?? null,
}));
vi.mock('../cos/cosState.js', () => ({ loadState: async () => ({ config: {} }), getConfig: async () => f.config }));
vi.mock('../../lib/domainAutonomy.js', () => ({ getCreativeAutonomyMode: () => 'execute' }));
// `f.budget` is how many actions the day allows.
vi.mock('../domainUsage.js', () => ({ getDomainBudgetStatus: async () => ({ withinBudget: f.usage.mock.calls.length < f.budget }), recordDomainUsage: f.usage }));
vi.mock('../creativeDirector/local.js', () => ({ createProject: f.createProject, listProjectsByCommissionId: async () => [], getProjectsByIds: async () => [] }));
vi.mock('../digitalTwin/digital-twin-context.js', () => ({ getActiveTwinBriefing: async () => '## Digital Twin voice and taste\nLikes plain light.' }));
vi.mock('../creativeStyleSources.js', () => ({
  resolveUniverseStyleSource: vi.fn(),
  resolveMoodBoardStyleSource: async () => ({ board: { name: 'Salt', stylePrompt: 'chalky film, low sun', items: [{ caption: 'a red boat' }] }, images: [] }),
}));
vi.mock('../mediaJobQueue/index.js', () => ({
  enqueueJob: f.enqueue, listJobs: () => f.jobs,
  canCheckAgain: (job) => job.status === 'failed' && Boolean(job.remoteRequest),
  checkRemoteRequestAgain: async (id) => Object.assign(f.jobs.find((job) => job.id === id), { status: 'queued' }),
  // As the queue does: a job that started is not one of its waiting jobs, and the render hook settles a canceled one.
  cancelQueuedJobs: async ({ match }) => {
    const waiting = f.jobs.filter(job => job.status === 'queued' && match(job));
    for (const job of waiting) {
      job.status = 'canceled';
      const sketch = f.sketches.find(({ id }) => id === job.params.creativeSketch.sketchId);
      if (sketch?.status === 'queued') Object.assign(sketch, { status: 'failed', failureReason: 'The render was canceled.' });
    }
    return { canceled: waiting.length };
  },
}));
vi.mock('../videoGen/submitJob.js', () => ({ submitVideoGenJob: f.video }));
vi.mock('../videoGen/modelSelection.js', () => ({ resolveVideoModelSelection: async () => ({ model: { frameOptions: [107, 124], fpsOptions: [24] } }) }));
vi.mock('../musicCode.js', () => ({
  writeMusicCode: f.code, saveCodeTakeToTrack: f.saveTake,
  previewMusicCodePrompt: (brief) => ({ sentPrompt: [brief.description, brief.current, brief.compileError].filter(Boolean).join('\n'), promptAdditions: [] }),
}));
vi.mock('../../lib/songSynth/songSynthLocalRenderer.js', () => ({ renderLocalSongSynth: f.wav }));
vi.mock('../tracks/index.js', () => ({ createTrack: async ({ title }) => ({ id: `track-${title}` }), deleteTrack: f.deleteTrack }));
vi.mock('../creativeCommissions/surface.js', () => ({ surfaceCommissionBlocked: vi.fn(async () => {}), surfaceCommissionHistoryLoss: vi.fn(async () => {}), surfaceCommissionSetFailed: vi.fn(async () => {}) }));
vi.mock('../promptRunner/windowCheck.js', () => ({ assertTextFitsKnownWindow: f.fits }));
vi.mock('./seedSources.js', () => ({ readSeedCandidates: async () => f.candidates }));
vi.mock('./store.js', () => ({
  insertSketches: async (rows) => {
    const saved = rows.map((row, index) => ({ ...row, id: `sketch-${index + 1}` }));
    f.sketches.push(...saved);
    return saved;
  },
  listEarlierSketches: async () => f.earlier,
  listSketches: async ({ sourceId }) => (f.stopped(sourceId), f.sketches).filter(row => row.sourceId === sourceId),
  listSeedHistory: async () => [],
  setSketchJob: async (id, jobId) => { f.sketches.find(row => row.id === id).jobId = jobId; },
  setSketchCodePrompts: async (id, codePrompts) => { f.sketches.find(row => row.id === id).request.codePrompts = [...codePrompts]; },
  settleSketch: async (id, patch) => Object.assign(f.sketches.find(row => row.id === id), patch),
  readSketch: async (id) => { const row = f.sketches.find(sketch => sketch.id === id); return { ...row, source_id: row.sourceId }; },
  requeueSketch: async (id) => {
    const row = f.sketches.find(sketch => sketch.id === id);
    if (row.status !== 'failed') throw new ServerError('This sketch changed', { status: 409, code: 'SKETCH_STATE' });
    return Object.assign(row, { status: row.kind === 'synth' ? 'running' : 'queued', jobId: null });
  },
}));

const { createCommission, deleteCommission, getCommission, listCommissionSummaries, updateCommission } = await import('../creativeCommissions/store.js');
const { runCommissionNow, runScheduledCommission } = await import('../creativeCommissions/scheduler.js');
const { surfaceCommissionBlocked, surfaceCommissionSetFailed } = await import('../creativeCommissions/surface.js');
const { buildSketchSetPrompt } = await import('./sketchPrompt.js');
const { retrySketch } = await import('./sketchSet.js');

const API = { id: 'api', name: 'Example API', type: 'api', endpoint: 'https://api.example.com/v1' };
const input = (counts, patch = {}) => ({
  name: 'Morning sketches', targetAbility: 'image', enabled: false, feedbackWindow: 5,
  brief: { intent: 'Things people leave outside at night.', constraints: { moodBoardId: 'board-1' } },
  schedule: { kind: 'DAILY', atLocalTime: '07:00' }, assignment: { providerId: 'api', model: 'model-a' },
  sketchSet: { counts: { image: 0, clip: 0, synth: 0, text: 0, ...counts }, imageMode: 'codex', clipMode: 'local', ...patch },
});
const items = (...kinds) => JSON.stringify({ items: kinds.map((kind, index) => ({ kind, title: `Idea ${index + 1}`, premise: `Premise ${index + 1}.`, prompt: `Prompt ${index + 1}.` })) });
const runSet = async (counts, patch) => {
  const { id } = await createCommission(input(counts, patch));
  const outcome = await runCommissionNow(id);
  return { outcome, runs: (await getCommission(id)).runs, id };
};

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(f, { settings: { imageGen: { mode: 'grok', codex: { enabled: true } } }, provider: API, providers: [], active: null, earlier: [], sketches: [], candidates: {}, combos: {}, config: {}, jobs: [], budget: Infinity });
  f.run.mockImplementation(async () => ({ text: f.reply }));
  let jobs = 0;
  f.enqueue.mockReset().mockImplementation(async () => ({ jobId: `job-${++jobs}` }));
  f.video.mockReset().mockImplementation(async () => ({ jobId: 'clip-job' }));
  f.code.mockResolvedValue({ code: 'export default song({}, {});' });
  f.wav.mockResolvedValue({ wav: Buffer.from('RIFF'), durationSeconds: 66 });
});

describe('a sketch set', () => {
  it('makes three images and a text from one text call, with no Creative Director project', async () => {
    f.reply = items('image', 'image', 'image', 'text');
    const { outcome, runs } = await runSet({ image: 3, text: 1 });
    expect(f.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      provider: API, model: 'model-a', source: 'creative-sketch-set', toolFree: true, allowFallback: false,
    }));
    expect(f.enqueue).toHaveBeenCalledTimes(3);
    expect(f.enqueue.mock.calls[0][0]).toMatchObject({ kind: 'image', params: { mode: 'codex', prompt: 'Prompt 1.', width: 1344, height: 768, creativeSketch: { sketchId: 'sketch-1' } } });
    expect(f.createProject).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ status: 'completed', sketchIds: ['sketch-1', 'sketch-2', 'sketch-3', 'sketch-4'] });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ id: f.sketches[0].runId, status: 'completed', sketchIds: outcome.sketchIds });
    expect(f.sketches[0]).toMatchObject({ status: 'queued', jobId: 'job-1', source: 'commission', request: { premise: 'Premise 1.', prompt: 'Prompt 1.', providerId: 'api' } });
    expect(f.sketches[3]).toMatchObject({ kind: 'text', status: 'ready', output: 'Prompt 4.' });
    expect(f.usage).toHaveBeenCalledExactlyOnceWith('cos', { actions: 1 });
  });

  it.each([
    ['poetry', 'present', '4 to 12 lines'],
    ['starter', 'past', '1 to 3 sentences'],
    ['varied', 'future', 'unresolved writing starter'],
  ])('sends saved %s form and %s tense through the real commission run', async (textForm, textTense, instruction) => {
    f.reply = items('text', 'text');
    const { outcome, id } = await runSet({ text: 2 }, { textForm, textTense });
    expect(outcome.status).toBe('completed');
    expect((await getCommission(id)).sketchSet).toMatchObject({ textForm, textTense });
    const sent = f.run.mock.calls[0][0].prompt;
    expect(sent).toContain(instruction);
    expect(sent).toContain(`Write every text in ${textTense} tense.`);
    expect(sent).not.toContain('Somebody wants something from somebody else');
    expect(f.sketches).toHaveLength(2);
    expect(f.sketches[0].sentPrompt).toBe(sent);
    expect(f.enqueue).not.toHaveBeenCalled();
  });

  it('sends every added block and records the exact prompt on each sketch', async () => {
    f.reply = items('image');
    f.earlier = [
      { title: 'Night bus', premise: 'A driver reads.', rating: null },
      { title: 'Salt road', premise: 'A van at dusk.', rating: null, note: 'More like this at night.', rated_at: new Date() },
      { title: 'Low tide', premise: 'A piano on the flats.', rating: 'good', note: 'The wet light.', rated_at: new Date() },
    ];
    await runSet({ image: 1 });
    const { prompt } = f.run.mock.calls[0][0];
    const [{ sentPrompt, request }] = f.sketches;
    expect(sentPrompt).toBe(prompt);
    expect(request.promptAdditions.map(({ id }) => id)).toEqual(['creative-latitude', 'sketch-rules', 'look', 'creative-twin', 'reactions', 'already-made']);
    for (const words of ['Things people leave outside at night.', 'chalky film, low sun', 'Likes plain light.', 'Liked "Low tide": A piano on the flats. The owner\'s note: The wet light.', 'Remarked on "Salt road": A van at dusk. The owner\'s note: More like this at night.', '"Night bus", "Salt road", "Low tide"']) expect(prompt).toContain(words);
    expect(prompt).not.toContain('a red boat'); // A composed style replaces the notes on the pinned pictures.
  });

  it('sends each seed as a labeled addition and saves on each sketch what it started from', async () => {
    f.candidates = { boards: ['Kiln', 'Harbour'].map(label => ({ kind: 'mood-board', id: label.toLowerCase(), label, text: `${label} style words` })) };
    f.reply = items('text', 'image'); // The model answers out of order; the image still belongs to the first seed.
    await runSet({ image: 1, text: 1 }, { sources: ['mashup'], explorePercent: 0 });
    expect(f.run).toHaveBeenCalledOnce();
    const { prompt } = f.run.mock.calls[0][0];
    for (const words of ['1. image: starts from two mood boards at once, "Kiln" and "Harbour"', 'Kiln style words', 'Harbour style words', '2. short text: starts from whatever you choose.']) expect(prompt).toContain(words);
    const [image, text] = f.sketches;
    expect(image).toMatchObject({ kind: 'image', seed: { type: 'mashup', refs: [{ kind: 'mood-board', id: 'kiln', label: 'Kiln' }, { kind: 'mood-board', id: 'harbour', label: 'Harbour' }] } });
    expect(image.seed).not.toHaveProperty('texts');
    expect(text).toMatchObject({ kind: 'text', seed: null });
    expect(prompt).toContain(image.request.promptAdditions.find(({ id }) => id === 'seeds').text);
  });

  it('follows the next note instead of a seed and uses it up once something was made', async () => {
    f.candidates = { boards: [{ kind: 'mood-board', id: 'kiln', label: 'Kiln', text: 'Kiln style words' }] };
    f.reply = items('text');
    const { id } = await runSet({ text: 1 }, { notes: ['Everything is overdue.', 'Only red things.'] });
    expect(f.run.mock.calls[0][0].prompt).toContain('Everything is overdue.');
    expect(f.run.mock.calls[0][0].prompt).not.toContain('Kiln style words');
    expect(f.sketches[0].request.promptAdditions.map((addition) => addition.id)).toContain('note');
    expect((await getCommission(id)).sketchSet.notes).toEqual(['Only red things.']);

    f.reply = 'Here are some ideas!';
    expect(await runCommissionNow(id)).toMatchObject({ status: 'failed' });
    expect((await getCommission(id)).sketchSet.notes).toEqual(['Only red things.']);
  });

  it('keeps the note of a set of tunes until one of them plays, and makes no second set meanwhile', async () => {
    f.reply = items('synth');
    let finish;
    // Too short, and too short again after the correction.
    f.wav.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce({ wav: Buffer.from('RIFF'), durationSeconds: 8 });
    const { id } = await runSet({ synth: 1 }, { notes: ['A slow bell.'] });
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    expect(await runCommissionNow(id)).toMatchObject({ status: 'skipped' });
    finish({ wav: Buffer.from('RIFF'), durationSeconds: 8 });
    await vi.waitFor(() => expect(f.sketches[0].status).toBe('failed'));
    expect((await getCommission(id)).sketchSet.notes).toEqual(['A slow bell.']);

    await vi.waitFor(async () => expect(await runCommissionNow(id)).toMatchObject({ status: 'completed' }));
    await vi.waitFor(async () => expect((await getCommission(id)).sketchSet.notes).toEqual([]));
  });

  it('refuses a prompt over the model window before the run is charged', async () => {
    f.fits.mockRejectedValueOnce(new ServerError('The sketch prompt is 40000 characters, over the 20000-character budget', { status: 422 }));
    const { runs } = await runSet({ image: 1 });
    expect(runs).toEqual([expect.objectContaining({ status: 'failed', error: expect.stringContaining('40000 characters') })]);
    expect(f.run).not.toHaveBeenCalled();
    expect(f.usage).not.toHaveBeenCalled();
  });

  it('runs without a brief', async () => {
    f.reply = items('image');
    const { id } = await createCommission({ ...input({ image: 1 }), brief: { intent: '' } });
    expect(await runCommissionNow(id)).toMatchObject({ status: 'completed' });
    expect(f.run.mock.calls[0][0].prompt).not.toContain("## The owner's brief");
  });

  it('spends no text call on clips in a shape their backend does not make', async () => {
    f.settings = { imageGen: { grok: { enabled: true } }, videoGen: { google: { apiKey: 'example-key' } } };
    f.reply = items('clip');
    const make = async (clipMode, aspectRatio) => {
      const { id } = await createCommission({ ...input({ clip: 1 }, { clipMode }), generation: { aspectRatio } });
      return runCommissionNow(id);
    };
    expect(await make('gemini', '1:1')).toMatchObject({ status: 'failed', error: expect.stringContaining('Gemini renders 16:9 or 9:16 video only, not 1:1') });
    expect(await make('google', '1:1')).toMatchObject({ status: 'failed', error: expect.stringContaining('Google renders 16:9 or 9:16 video only, not 1:1') });
    expect(f.run).not.toHaveBeenCalled();
    expect(f.sketches).toEqual([]);

    expect(await make('google', '9:16')).toMatchObject({ status: 'completed' });
    expect(await make('grok', '1:1')).toMatchObject({ status: 'completed' });
    expect(f.video).toHaveBeenLastCalledWith(expect.objectContaining({ backend: 'grok', width: 512, height: 512 }), {});
  });

  it.each(['flux3-klein-q4', 'moss-image-sft-bf16'])('fits the commission frame to the size limit of %s', async (modelId) => {
    f.settings = { imageGen: { mode: 'local', local: { modelId } } };
    f.reply = items('image');
    expect((await runSet({ image: 1 }, { imageMode: 'local' })).outcome).toMatchObject({ status: 'completed' });
    const { params } = f.enqueue.mock.calls[0][0];
    expect(params.modelId).toBe(modelId);
    expect([params.width, params.height]).toEqual([1024, 592]);
  });

  it('spends no text call when a renderer cannot run', async () => {
    f.settings = { imageGen: { mode: 'codex', codex: { enabled: false } } };
    const image = await runSet({ image: 1 }, { imageMode: 'grok' });
    const clip = await runSet({ clip: 1 }, { clipMode: 'runway' });
    for (const { runs } of [image, clip]) expect(runs).toEqual([expect.objectContaining({ status: 'failed', error: expect.stringMatching(/Grok|Runway/) })]);
    expect(f.run).not.toHaveBeenCalled();
    expect(f.sketches).toEqual([]);
  });

  it.each([
    ['prose', 'Here are some ideas!'],
    ['no list', JSON.stringify({ items: 'none' })],
    ['only the wrong kinds', items('text', 'clip')],
    ['only empty prompts', JSON.stringify({ items: [{ kind: 'image', title: 'A', premise: 'B', prompt: ' ' }] })],
  ])('records one failed run and no sketches when the reply is %s', async (_name, reply) => {
    f.reply = reply;
    const { outcome, runs } = await runSet({ image: 2 });
    expect(outcome.status).toBe('failed');
    expect(runs).toEqual([expect.objectContaining({ status: 'failed', error: expect.stringContaining('did not return the sketches') })]);
    expect(f.sketches).toEqual([]);
    expect(f.enqueue).not.toHaveBeenCalled();
  });

  it('makes what can be used of an incomplete reply, each with its own seed, and says how many came', async () => {
    f.candidates = { boards: ['Kiln', 'Harbour', 'Attic'].map(label => ({ kind: 'mood-board', id: label.toLowerCase(), label, text: `${label} style words` })) };
    const idea = (item, prompt) => ({ item, kind: 'image', title: `Idea ${item}`, premise: 'It happens.', prompt });
    f.reply = JSON.stringify({ items: [idea(3, 'Third.'), idea(1, ''), idea(2, 'Second.'), { ...idea(4, 'One too many.'), kind: 'clip' }] });
    const { outcome, runs } = await runSet({ image: 3 }, { sources: ['board'], explorePercent: 0 });
    expect(outcome).toMatchObject({ status: 'completed', sketchIds: ['sketch-1', 'sketch-2'] });
    expect(runs[0]).toMatchObject({ status: 'completed', reason: 'The model wrote 2 of 3 sketches.' });
    const { prompt } = f.run.mock.calls[0][0];
    expect(f.sketches.map(({ request }) => request.prompt)).toEqual(['Second.', 'Third.']);
    f.sketches.forEach(({ seed }, index) => expect(prompt).toContain(`${index + 2}. image: starts from the mood board "${seed.refs[0].label}"`));
    expect(f.enqueue).toHaveBeenCalledTimes(2);
  });

  it('names every item it asks for, and keeps a text whose kind came back in other words and without a premise', async () => {
    const idea = (item, kind) => ({ item, kind, title: `Idea ${item}`, premise: 'It happens.', prompt: `Prompt ${item}.` });
    const { premise: _none, ...text } = idea(3, 'short text');
    f.reply = JSON.stringify({ items: [idea(2, 'image'), idea(1, 'image'), text] });
    const { outcome, runs } = await runSet({ image: 2, text: 1 });
    expect(f.run.mock.calls[0][0].prompt).toContain('{"item":2,"kind":"image","title":"...","premise":"...","prompt":"..."},{"item":3,"kind":"text",');
    expect(f.sketches.map(({ kind, title }) => [kind, title])).toEqual([['image', 'Idea 1'], ['image', 'Idea 2'], ['text', 'Idea 3']]);
    expect(f.sketches[2]).toMatchObject({ status: 'ready', output: 'Prompt 3.' });
    expect(outcome.sketchIds).toHaveLength(3);
    expect(runs[0].reason).toBeFalsy();
  });

  it('tells the user once when the mornings keep failing', async () => {
    f.reply = 'Here are some ideas!';
    const { id } = await createCommission({ ...input({ image: 1 }), enabled: true });
    await runScheduledCommission(id);
    await runScheduledCommission(id);
    expect((await getCommission(id)).runs.map(({ status }) => status)).toEqual(['failed', 'failed']);
    expect(surfaceCommissionBlocked).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id }), expect.objectContaining({ status: 'failed' }));
  });

  it('renders clips on the backend of this commission, whatever the install default is, at a length its model makes', async () => {
    f.settings = { videoGen: { mode: 'grok' }, imageGen: { grok: { enabled: true } } };
    f.reply = items('clip');
    await runSet({ clip: 1 });
    expect(f.video).toHaveBeenLastCalledWith(expect.objectContaining({ backend: 'local', mode: 'text', numFrames: 107, fps: 24, creativeSketch: { sketchId: 'sketch-1' } }), {});
    await runSet({ clip: 1 }, { clipMode: 'grok' });
    expect(f.video).toHaveBeenLastCalledWith(expect.objectContaining({ backend: 'grok' }), {});
    expect(f.video.mock.lastCall[0]).not.toHaveProperty('numFrames');
  });

  it('keeps an idea whose render was refused, with the reason', async () => {
    f.reply = items('image', 'image');
    f.enqueue.mockRejectedValueOnce(new Error('The queue is paused'));
    const { outcome } = await runSet({ image: 2 });
    expect(outcome).toMatchObject({ status: 'completed', rendering: true, reason: '1 of 2 renders could not be queued. Each of those sketches shows its reason.' });
    expect(f.sketches.map(({ status, failureReason }) => [status, failureReason])).toEqual([['failed', 'The queue is paused'], ['queued', undefined]]);
  });

  it('makes a tune after the run is recorded, without tools or a fallback provider', async () => {
    f.reply = items('synth');
    let finish;
    f.wav.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const { outcome } = await runSet({ synth: 1 });
    expect(outcome.status).toBe('completed');
    expect(f.sketches[0].status).toBe('running');
    finish({ wav: Buffer.from('RIFF'), durationSeconds: 66 });
    await vi.waitFor(() => expect(f.sketches[0]).toMatchObject({ status: 'ready', mediaKey: 'track:track-Idea 1' }));
    expect(f.code).toHaveBeenCalledWith(expect.objectContaining({ language: 'synth', providerId: 'api', unattended: true, localOnly: false, description: 'Prompt 1.' }));
  });

  it('refuses a tune that is too short, and a local writer stays local', async () => {
    f.provider = { ...API, endpoint: 'http://127.0.0.1:1234/v1' };
    f.reply = items('synth');
    f.wav.mockResolvedValue({ wav: Buffer.from('RIFF'), durationSeconds: 8 });
    await runSet({ synth: 1 });
    await vi.waitFor(() => expect(f.sketches[0]).toMatchObject({ status: 'failed', failureReason: expect.stringContaining('8 seconds') }));
    expect(f.code).toHaveBeenCalledWith(expect.objectContaining({ localOnly: true }));
    expect(f.saveTake).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(surfaceCommissionSetFailed).toHaveBeenCalledExactlyOnceWith(f.sketches[0]));
  });
});

describe('a tune whose code fails', () => {
  beforeEach(() => { f.reply = items('synth'); });

  it('is corrected once by the writer, which gets its code and the error, as a second action', async () => {
    f.code.mockResolvedValueOnce({ code: 'first' }).mockResolvedValueOnce({ code: 'second' });
    f.wav.mockRejectedValueOnce(new Error('A note has a wrong length.'));
    await runSet({ synth: 1 });
    await vi.waitFor(() => expect(f.sketches[0].status).toBe('ready'));
    expect(f.code).toHaveBeenLastCalledWith(expect.objectContaining({ description: 'Prompt 1.', current: 'first', compileError: 'A note has a wrong length.' }));
    expect(f.saveTake).toHaveBeenCalledWith(expect.objectContaining({ codeSource: 'second' }));
    // One for the ideas, one for each call that wrote code.
    expect(f.usage).toHaveBeenCalledTimes(3);
    expect(f.sketches[0].request.codePrompts.map(({ sentPrompt }) => sentPrompt)).toEqual(['Prompt 1.', 'Prompt 1.\nfirst\nA note has a wrong length.']);
  });

  it('fails with the second reason and asks no third time', async () => {
    f.wav.mockRejectedValueOnce(new Error('First fault.')).mockRejectedValueOnce(new Error('Second fault.'));
    await runSet({ synth: 1 });
    await vi.waitFor(() => expect(f.sketches[0]).toMatchObject({ status: 'failed', failureReason: 'Second fault.' }));
    expect(f.code).toHaveBeenCalledTimes(2);
  });

  it('makes one call when the model call itself fails', async () => {
    f.code.mockRejectedValueOnce(new Error('The model is not loaded.'));
    await runSet({ synth: 1 });
    await vi.waitFor(() => expect(f.sketches[0]).toMatchObject({ status: 'failed', failureReason: 'The model is not loaded.' }));
    expect(f.code).toHaveBeenCalledOnce();
  });

  it('calls no model once the day\'s actions are used up, and says why on each tune left', async () => {
    f.reply = items('synth', 'synth', 'synth');
    f.budget = 2;
    await runSet({ synth: 3 });
    await vi.waitFor(() => expect(f.sketches.map(({ status }) => status)).toEqual(['ready', 'failed', 'failed']));
    expect(f.code).toHaveBeenCalledOnce();
    for (const { failureReason } of f.sketches.slice(1)) expect(failureReason).toBe('The daily AI action budget was used before this tune was written.');
  });

  it('keeps the first reason when no action is left for the correction', async () => {
    f.budget = 2;
    f.wav.mockRejectedValueOnce(new Error('First fault.'));
    await runSet({ synth: 1 });
    await vi.waitFor(() => expect(f.sketches[0]).toMatchObject({ status: 'failed', failureReason: 'First fault.' }));
    expect(f.code).toHaveBeenCalledOnce();
  });

  it('is written again from the saved prompt on request, once for two presses, without waiting for it', async () => {
    f.code.mockRejectedValueOnce(new Error('The model is not loaded.'));
    await runSet({ synth: 1 });
    await vi.waitFor(() => expect(f.sketches[0].status).toBe('failed'));
    vi.clearAllMocks();
    let finish;
    f.wav.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const presses = await Promise.allSettled([retrySketch('sketch-1'), retrySketch('sketch-1')]);
    expect(presses.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(presses.find(({ status }) => status === 'fulfilled').value.status).toBe('running');
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    finish({ wav: Buffer.from('RIFF'), durationSeconds: 66 });
    await vi.waitFor(() => expect(f.sketches[0].status).toBe('ready'));
    expect(f.code).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ description: 'Prompt 1.' }));
    expect(f.usage).toHaveBeenCalledOnce();
    expect(f.run).not.toHaveBeenCalled();
  });

  it('is never refused to the owner\'s own press by a used up budget, and each call is still recorded', async () => {
    f.budget = 1;
    await runSet({ synth: 1 });
    await vi.waitFor(() => expect(f.sketches[0].status).toBe('failed'));
    expect(f.code).not.toHaveBeenCalled();
    vi.clearAllMocks();
    f.budget = 0;
    f.wav.mockRejectedValueOnce(new Error('A note has a wrong length.'));
    await retrySketch('sketch-1');
    await vi.waitFor(() => expect(f.sketches[0].status).toBe('ready'));
    expect(f.code).toHaveBeenCalledTimes(2);
    expect(f.usage.mock.calls).toEqual(Array(2).fill(['cos', { actions: 1 }]));
  });
});

describe('pausing or deleting a commission with a sketch set', () => {
  const canceled = { status: 'failed', failureReason: 'The render was canceled.' };
  beforeEach(() => {
    let jobs = 0;
    const queue = async ({ params }) => {
      f.jobs.push({ id: `job-${++jobs}`, status: 'queued', params });
      return { jobId: `job-${jobs}` };
    };
    f.enqueue.mockImplementation(queue);
    f.video.mockImplementation(params => queue({ params }));
  });

  it.each([
    ['pausing', id => updateCommission(id, { enabled: false })],
    ['deleting', id => deleteCommission(id)],
  ])('%s cancels its waiting renders and no others', async (_what, stop) => {
    f.reply = items('image', 'image', 'image', 'clip');
    const { id } = await createCommission({ ...input({ image: 3, clip: 1 }), enabled: true });
    await runCommissionNow(id);
    const other = { id: 'job-other', status: 'queued', params: { creativeSketch: { sketchId: 'sketch-of-another' } } };
    f.jobs.push(other);
    f.jobs[0].status = 'running';
    Object.assign(f.sketches[1], { status: 'ready', mediaKey: 'image:done.png' });
    f.jobs[1].status = 'completed';
    await stop(id);
    await vi.waitFor(() => expect(f.sketches[3]).toMatchObject(canceled));
    expect(f.sketches[2]).toMatchObject(canceled);
    expect(f.sketches[0].status).toBe('queued'); // Its render already started, so it finishes.
    expect(f.sketches[1]).toMatchObject({ status: 'ready', mediaKey: 'image:done.png' });
    expect(f.jobs.map(({ status }) => status)).toEqual(['running', 'completed', 'canceled', 'canceled', 'queued']);
  });

  it('also cancels the waiting render of a sketch the user parked or tried again in the Render Queue', async () => {
    f.reply = items('image', 'clip');
    const { id } = await createCommission({ ...input({ image: 1, clip: 1 }), enabled: true });
    await runCommissionNow(id);
    f.sketches[0].status = 'parked';
    f.sketches[1].status = 'failed';
    await updateCommission(id, { enabled: false });
    await vi.waitFor(() => expect(f.jobs.map(({ status }) => status)).toEqual(['canceled', 'canceled']));
    expect(f.sketches[0].status).toBe('parked');
  });

  it('ends a set that is still being queued or written, and lets Run now make a new one', async () => {
    f.reply = items('image', 'image', 'synth', 'synth');
    const { id } = await createCommission({ ...input({ image: 2, synth: 2 }), enabled: true });
    let answer;
    f.run.mockImplementationOnce(() => new Promise(resolve => { answer = () => resolve({ text: f.reply }); }));
    const run = runCommissionNow(id);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalled());
    await updateCommission(id, { enabled: false });
    await vi.waitFor(() => expect(f.stopped).toHaveBeenCalledWith(id));
    answer();
    await run;
    await vi.waitFor(() => expect(f.sketches.map(({ status, failureReason }) => ({ status, failureReason }))).toEqual(Array(4).fill(canceled)));
    expect(f.enqueue).not.toHaveBeenCalled();
    expect(f.code).not.toHaveBeenCalled();
    expect(surfaceCommissionSetFailed).not.toHaveBeenCalled();

    f.sketches.length = 0;
    await runCommissionNow(id);
    await vi.waitFor(() => expect(f.sketches.map(({ status }) => status)).toEqual(['queued', 'queued', 'ready', 'ready']));
  });

  it('does not report a failed run when the pause left nothing to render', async () => {
    f.reply = items('image');
    const { id } = await createCommission({ ...input({ image: 1 }), enabled: true });
    let answer;
    f.run.mockImplementationOnce(() => new Promise(resolve => { answer = () => resolve({ text: f.reply }); }));
    const run = runCommissionNow(id);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalled());
    await updateCommission(id, { enabled: false });
    await vi.waitFor(() => expect(f.stopped).toHaveBeenCalledWith(id));
    answer();
    expect(await run).toMatchObject({ status: 'completed', rendering: false, reason: expect.stringMatching(/paused before/), run: { status: 'completed', reason: expect.stringMatching(/paused before/) } });
    expect(f.sketches.map(({ status, failureReason }) => ({ status, failureReason }))).toEqual([canceled]);
  });

  it('says so when the pause came between two renders, beside a text that was written', async () => {
    f.reply = items('image', 'image', 'text');
    const { id } = await createCommission({ ...input({ image: 2, text: 1 }), enabled: true });
    const queue = f.enqueue.getMockImplementation();
    f.enqueue.mockImplementationOnce(async (job) => {
      await updateCommission(id, { enabled: false });
      await vi.waitFor(() => expect(f.stopped).toHaveBeenCalledWith(id));
      return queue(job);
    });
    expect(await runCommissionNow(id)).toMatchObject({ status: 'completed', rendering: false, reason: expect.stringMatching(/paused while/) });
    await vi.waitFor(() => expect(f.sketches.map(({ status }) => status)).toEqual(['failed', 'failed', 'ready']));
  });

  it('finishes the tune it is making and starts no other', async () => {
    f.reply = items('synth', 'synth');
    const { id } = await createCommission({ ...input({ synth: 2 }), enabled: true });
    let finish;
    f.wav.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await runCommissionNow(id);
    await vi.waitFor(() => expect(f.wav).toHaveBeenCalledOnce());
    await deleteCommission(id);
    await vi.waitFor(() => expect(f.stopped).toHaveBeenCalledWith(id));
    finish({ wav: Buffer.from('RIFF'), durationSeconds: 66 });
    await vi.waitFor(() => expect(f.sketches.map(({ status }) => status)).toEqual(['ready', 'failed']));
    expect(f.code).toHaveBeenCalledOnce();
  });
});

describe('trying an unfinished idea again', () => {
  const failed = async (counts, patch) => {
    f.reply = items(...Object.keys(counts));
    f.enqueue.mockRejectedValueOnce(new Error('The image model is not installed.'));
    f.video.mockRejectedValueOnce(new Error('The clip model is not installed.'));
    const { id } = await runSet(counts, patch);
    expect(f.sketches[0].status).toBe('failed');
    vi.clearAllMocks();
    return id;
  };

  it('renders the saved prompt on the renderer and in the shape the commission has now, without a text call', async () => {
    const id = await failed({ image: 1 });
    f.settings = { imageGen: { mode: 'codex', codex: { enabled: true }, grok: { enabled: true } } };
    await updateCommission(id, { sketchSet: { ...input({ image: 1 }).sketchSet, imageMode: 'grok' }, generation: { aspectRatio: '9:16' } });
    expect(await retrySketch('sketch-1')).toMatchObject({ status: 'queued', jobId: 'job-1' });
    expect(f.enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'image', params: expect.objectContaining({ mode: 'grok', prompt: 'Prompt 1.', width: 768, height: 1344, creativeSketch: { sketchId: 'sketch-1' } }) }));
    expect(f.run).not.toHaveBeenCalled();
    expect(f.usage).not.toHaveBeenCalled();
  });

  it.each([
    ['image', { imageMode: 'codex' }, /Codex/i],
    ['clip', { clipMode: 'grok' }, /Grok/],
  ])('says why when the renderer of an %s is still off, and never takes another one', async (kind, patch, reason) => {
    f.settings = { imageGen: { mode: 'local', codex: { enabled: true }, grok: { enabled: true } } };
    await failed({ [kind]: 1 }, patch);
    f.settings = { imageGen: { mode: 'local', codex: { enabled: false }, grok: { enabled: false } } };
    expect(await retrySketch('sketch-1')).toMatchObject({ status: 'failed', failureReason: expect.stringMatching(reason) });
    expect(f.enqueue).not.toHaveBeenCalled();
    expect(f.video).not.toHaveBeenCalled();
  });

  it('starts one render for two presses, and none while the Render Queue still has one of this idea', async () => {
    await failed({ image: 1 });
    const presses = await Promise.allSettled([retrySketch('sketch-1'), retrySketch('sketch-1')]);
    expect(presses.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(f.enqueue).toHaveBeenCalledOnce();

    f.sketches[0].status = 'failed';
    f.jobs = [{ id: 'old', status: 'failed', params: { creativeSketch: { sketchId: 'sketch-1' } } }, { id: 'again', status: 'running', params: { creativeSketch: { sketchId: 'sketch-1' } } }];
    expect(await retrySketch('sketch-1')).toMatchObject({ status: 'queued', jobId: 'again' });
    expect(f.enqueue).toHaveBeenCalledOnce();
  });

  it.each([['grok', 'old'], ['gemini', 'clip-job']])('checks an accepted clip again instead of paying for a second one while the commission still renders on %s', async (clipMode, jobId) => {
    f.settings = { imageGen: { mode: 'local', grok: { enabled: true } } };
    await failed({ clip: 1 }, { clipMode });
    f.jobs = [{ id: 'old', kind: 'video', status: 'failed', remoteRequest: {}, params: { mode: 'grok', creativeSketch: { sketchId: 'sketch-1' } } }];
    expect(await retrySketch('sketch-1')).toMatchObject({ status: 'queued', jobId });
    expect(f.video).toHaveBeenCalledTimes(jobId === 'old' ? 0 : 1);
  });

  it('refuses when the commission is deleted, and leaves the idea and its reason alone', async () => {
    await deleteCommission(await failed({ image: 1 }));
    await expect(retrySketch('sketch-1')).rejects.toMatchObject({ status: 409, code: 'SKETCH_COMMISSION' });
    expect(f.sketches[0]).toMatchObject({ status: 'failed', failureReason: 'The image model is not installed.' });
  });
});

describe('a commission without an AI model of its own', () => {
  const CLOUD = { ...API, id: 'cloud', defaultModel: 'large' };
  const LOCAL = { id: 'local', name: 'Local API', type: 'api', endpoint: 'http://127.0.0.1:11434/v1', defaultModel: 'small' };
  const mindOn = (providerId, model) => ({ persistentMindProfile: { enabled: true, providerId, model } });
  // A Daily Synth Sketch exactly as a release before sketch sets stored it.
  const storeConverted = (patch = {}) => {
    const id = `commission-${records.size + 1}`;
    records.set(`creative-commissions:${id}`, {
      id, name: 'Morning tune', enabled: true, targetAbility: 'music', dailySynthPreset: true, dailySynth: { styleNotes: ['A slow bell.', 'Two organs.'] },
      schedule: { kind: 'DAILY', atLocalTime: '07:00' }, ...patch,
    });
    return id;
  };

  it('sends nothing and says once where to choose a model when only hosted ones exist', async () => {
    Object.assign(f, { config: mindOn('cloud', 'large'), active: CLOUD, provider: CLOUD, providers: [
      CLOUD, { ...LOCAL, enabled: false }, { ...LOCAL, id: 'proxy', apiKey: 'a-real-key' }, { ...LOCAL, id: 'ollama', defaultModel: 'big:cloud' },
    ] });
    const id = storeConverted();
    await runScheduledCommission(id);
    await runScheduledCommission(id);
    expect(f.run).not.toHaveBeenCalled();
    expect(f.usage).not.toHaveBeenCalled();
    const { runs, sketchSet } = await getCommission(id);
    expect(runs).toEqual([expect.objectContaining({ status: 'skipped', skippedCount: 2, reason: expect.stringMatching(/written by a local model, and none is set up\. Choose an AI model on the commission/) })]);
    expect(sketchSet.notes).toEqual(['A slow bell.', 'Two organs.']);
    expect(surfaceCommissionBlocked).toHaveBeenCalledOnce();
    await expect(createCommission({ ...input({ text: 1 }), assignment: undefined })).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: expect.stringContaining('written by a local model') });
  });

  it.each([
    ['the Mind has one', { config: mindOn('local', 'mind-model'), active: CLOUD }, 'mind-model'],
    ['the active provider is one', { config: mindOn('cloud', 'large'), active: LOCAL }, 'small'],
    ['another provider is one', { active: CLOUD }, 'small'],
  ])('keeps every call on the local model when %s', async (_name, state, model) => {
    Object.assign(f, { providers: [CLOUD, LOCAL], reply: items('synth'), ...state });
    await runScheduledCommission(storeConverted());
    expect(f.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      provider: LOCAL, model, prompt: expect.stringContaining('A slow bell.'), toolFree: true, allowFallback: false, timeout: 900_000,
    }));
    await vi.waitFor(() => expect(f.code).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'local', model, localOnly: true })));
  });

  it('uses the Mind\'s local combination, which is not in the saved list', async () => {
    const COMBO = { ...LOCAL, id: 'direct.api@local-box' };
    Object.assign(f, { combos: { [COMBO.id]: COMBO }, providers: [CLOUD], active: CLOUD, config: mindOn(COMBO.id, 'mind-model'), reply: items('synth') });
    await runScheduledCommission(storeConverted());
    expect(f.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ provider: COMBO, model: 'mind-model', toolFree: true, allowFallback: false }));
  });

  it.each([
    ['switched off', { ...LOCAL, id: 'direct.api@local-box', enabled: false }],
    ['hosted', { ...CLOUD, id: 'direct.api@hosted-box' }],
    ['missing', null],
  ])('skips the Mind\'s combination when it is %s and tries the next one', async (_name, combo) => {
    const id = combo?.id ?? 'direct.api@gone';
    Object.assign(f, { combos: combo ? { [id]: combo } : {}, providers: [CLOUD, LOCAL], active: CLOUD, config: mindOn(id, 'mind-model'), reply: items('synth') });
    await runScheduledCommission(storeConverted());
    expect(f.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ provider: LOCAL, model: 'small' }));
  });

  it('uses the hosted model once the user picks it', async () => {
    Object.assign(f, { providers: [CLOUD, LOCAL], provider: CLOUD, reply: items('synth') });
    const id = storeConverted();
    await updateCommission(id, { assignment: { providerId: 'cloud', model: 'large' } });
    await runScheduledCommission(id);
    expect(f.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ provider: CLOUD, model: 'large' }));
  });
});

describe('the provider of a sketch set', () => {
  const TUI = { id: 'tui', name: 'Example TUI', type: 'tui', command: 'claude' };

  it('is refused at the save when it needs tools or an operator', async () => {
    f.provider = TUI;
    await expect(createCommission(input({ image: 1 }))).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: expect.stringContaining('Example TUI cannot write without tools') });
    f.provider = API;
    const { id } = await createCommission(input({ image: 1 }));
    f.provider = TUI;
    await expect(updateCommission(id, { assignment: { providerId: 'tui' } })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(updateCommission(id, { enabled: true })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });
});

describe('the provider of a video commission', () => {
  const TUI = { id: 'tui', name: 'Example TUI', type: 'tui', command: 'claude' };
  const video = (patch) => {
    const { sketchSet: _sketchSet, ...rest } = input({});
    return { ...rest, targetAbility: 'video', ...patch };
  };

  it('is refused at the save and at the switch on, and a typo fix still saves', async () => {
    f.provider = TUI;
    await expect(createCommission(video({ enabled: true }))).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: expect.stringContaining('cannot run this commission') });
    f.provider = API;
    const { id, assignment } = await createCommission(video());
    f.provider = TUI;
    await expect(updateCommission(id, { name: 'Fixed', assignment })).resolves.toMatchObject({ name: 'Fixed' });
    await expect(updateCommission(id, { enabled: true })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('warns in the list with the reason the run gives, only while enabled', async () => {
    const { id } = await createCommission(video({ enabled: true }));
    const row = async () => (await listCommissionSummaries()).find((commission) => commission.id === id);
    expect((await row()).nextRunProblem).toBeNull();
    f.provider = TUI;
    const { nextRunProblem } = await row();
    expect(await runCommissionNow(id)).toMatchObject({ status: 'skipped', reason: nextRunProblem });
    expect(nextRunProblem).toContain('Example TUI');
    await updateCommission(id, { enabled: false });
    expect((await row()).nextRunProblem).toBeNull();
  });
});

it('asks for each kind only when the set has it', () => {
  const commission = { brief: { intent: 'Salt.' }, sketchSet: { counts: { image: 0, clip: 0, synth: 0, text: 2 } } };
  const { prompt } = buildSketchSetPrompt({ commission, frame: { width: 1, height: 1 } });
  expect(prompt).toContain('Write 2 short texts, in that order.');
  expect(prompt).toContain('In every short text');
  expect(prompt).not.toMatch(/In every image and clip|synth:|The look\n/);
});

it('sets the taste notes aside for an explored seed, and turns the look of a board into sound for a tune', () => {
  const commission = { brief: { intent: '' }, sketchSet: { counts: { image: 1, clip: 0, synth: 1, text: 0 } } };
  const refs = [{ kind: 'mood-board', id: 'kiln', label: 'Kiln' }];
  const build = (...types) => buildSketchSetPrompt({ commission, frame: { width: 1, height: 1 }, seeds: types.map(type => ({ type, refs, texts: ['Kiln style words'] })) }).prompt;
  expect(build('explore', 'board')).toMatch(/1\. image: starts from a mood board .* set aside the taste notes/);
  expect(build('explore', 'board')).toContain('A tune turns a look into sound');
  expect(build('board', 'board')).not.toContain('set aside the taste notes');
});
