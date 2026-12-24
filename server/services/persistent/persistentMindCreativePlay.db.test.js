/** Exercise the limits of creative play and the sketches it saves in disposable PostgreSQL. */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkHealth, close, ensureSchema, query } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { insertFinishedSketches, listSeedHistory, listSketches, rateSketch, settleSketch } from '../creativeSketches/store.js';
import { askAboutTaste, buildCreativePlayPrompt, makeCreativeSketch, readCreativePlay } from './persistentMindCreativePlay.js';

const fake = vi.hoisted(() => ({ settings: null, gpu: null, memory: null, image: vi.fn(), video: vi.fn(), ask: vi.fn() }));
vi.mock('../instanceIdentity.js', () => ({ getInstanceId: async () => 'fixture-instance', UNKNOWN_INSTANCE_ID: 'unknown' }));
vi.mock('../userTimezone.js', () => ({ getUserTimezone: async () => 'America/Los_Angeles' }));
vi.mock('../cos/cosState.js', () => ({ getConfig: async () => ({ persistentMindWakeSignals: fake.settings }) }));
vi.mock('../mediaJobQueue/index.js', () => ({ getQueueCapacity: () => ({ lanes: { gpu: fake.gpu } }) }));
vi.mock('../imageGen/submitJob.js', () => ({ executeImageGenerate: fake.image }));
vi.mock('../videoGen/submitJob.js', () => ({ submitVideoGenJob: fake.video }));
vi.mock('../taste-questionnaire.js', () => ({ readTasteMemory: async () => fake.memory }));
vi.mock('../digitalTwin/tasteMemory.js', () => ({ askTasteQuestion: fake.ask }));
vi.mock('../creativeSketches/seedSources.js', () => ({ readSeedCandidates: async () => ({
  boards: [{ kind: 'mood-board', id: 'mb-1', label: 'Kiln', text: '' }], ideas: [{ kind: 'brain.idea', id: 'idea-1', label: 'The late ferry', text: '' }], unfinished: [], memory: [],
}) }));
vi.mock('../persistent/persistentMindContext.js', () => ({ appendPersistentMindAnnotation: async () => ({}) }));
vi.mock('../mediaAnnotations.js', () => ({ setAnnotation: async () => ({}) }));
vi.mock('../socketIo.js', () => ({ emitToOperators: () => {} }));

const health = await checkHealth().catch(() => ({ connected: false }));
const runDb = requireDbOrSkip('persistentMindCreativePlay', health.connected, 'disposable PostgreSQL unavailable');

/** A quiet wake that carries the offer. */
const quiet = async () => {
  const wake = { kind: 'self' };
  await buildCreativePlayPrompt({}, wake);
  return wake;
};
const idea = (over) => ({ kind: 'image', title: 'The late ferry', premise: 'A ferry waits for one passenger.', prompt: 'A ferry at a wet pier at dawn.', ...over });
const poem = (over) => idea({ kind: 'text', prompt: 'The gangway is still down.', ...over });
const configure = ({ enabled = true, timesPerDay = 6, mediaPolicy } = {}) => { fake.settings = { mediaPolicy, signals: { 'creative-play': { enabled, timesPerDay } } }; };
const mine = () => listSketches({ source: 'mind' });

describe.runIf(runDb)('creative play', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    configure();
    Object.assign(fake, { gpu: { running: 0, queued: 0 }, memory: { entries: [] } });
    fake.image.mockResolvedValue({ body: { jobId: 'image-job' } });
    fake.video.mockResolvedValue({ jobId: 'clip-job' });
    await ensureSchema();
    await query('DELETE FROM creative_sketches');
  });
  afterAll(() => close());

  it('saves a picture as one waiting idea with its seed, and hands its id to the local render', async () => {
    const receipt = await makeCreativeSketch(idea({ seed: ['mood-board:mb-1', 'brain.idea:idea-1'] }), await quiet());
    expect(receipt).toMatchObject({ status: 'queued', mediaJobId: 'image-job', link: `/creative-commission?sketch=${receipt.sketchId}` });
    expect(await mine()).toEqual([expect.objectContaining({
      id: receipt.sketchId, kind: 'image', status: 'queued', source_id: 'creative-play', job_id: 'image-job', title: 'The late ferry', premise: 'A ferry waits for one passenger.',
      seed: { type: 'idea', refs: [{ kind: 'brain.idea', id: 'idea-1', label: 'The late ferry' }, { kind: 'mood-board', id: 'mb-1', label: 'Kiln' }] },
    })]);
    expect(fake.image).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mode: 'local', prompt: 'A ferry at a wet pier at dawn.' }), {}, expect.objectContaining({ creativeSketch: { sketchId: receipt.sketchId } }));
    expect(await listSeedHistory()).toHaveLength(1);
  });

  it('finishes a text without a render, also while the GPU is busy', async () => {
    fake.gpu = { running: 1, queued: 0 };
    expect(await makeCreativeSketch(idea(), await quiet())).toEqual({ status: 'skipped', reason: 'gpu-busy' });
    expect(await makeCreativeSketch(poem(), await quiet())).toMatchObject({ status: 'saved' });
    expect(await mine()).toEqual([expect.objectContaining({ kind: 'text', status: 'ready', excerpt: 'The gangway is still down.' })]);
    expect(fake.image).not.toHaveBeenCalled();
  });

  it('counts the sketches and questions of the day from what is saved, a failed one included', async () => {
    configure({ timesPerDay: 2 });
    fake.image.mockRejectedValueOnce(new Error('No renderer'));
    await expect(makeCreativeSketch(idea(), await quiet())).rejects.toThrow('No renderer');
    expect(await mine()).toEqual([expect.objectContaining({ status: 'failed', failure_reason: 'No renderer' })]);
    expect(await readCreativePlay({ timesPerDay: 2 })).toEqual({ usedToday: 1, hold: null });

    fake.memory = { entries: [{ kind: 'like', askedAt: new Date().toISOString() }, { kind: 'question', askedAt: '2020-01-01T00:00:00.000Z' }, { kind: 'like' }] };
    expect(await readCreativePlay({ timesPerDay: 2 })).toEqual({ usedToday: 2, hold: 'day-used' });
    expect(await makeCreativeSketch(poem(), await quiet())).toEqual({ status: 'skipped', reason: 'day-used' });
    expect(await askAboutTaste({ domain: 'image', question: 'People in frame?', why: 'It decides the next picture.' }, await quiet())).toEqual({ status: 'skipped', reason: 'day-used' });
    expect(fake.ask).not.toHaveBeenCalled();

    await query("UPDATE creative_sketches SET created_at = NOW() - INTERVAL '2 days'");
    expect(await readCreativePlay({ timesPerDay: 2 })).toEqual({ usedToday: 1, hold: null });

    // A clock that was ahead for a while, here or on another machine, holds no other day.
    await query("UPDATE creative_sketches SET created_at = NOW() + INTERVAL '40 days'");
    fake.memory = { entries: [{ kind: 'question', askedAt: '2099-01-01T00:00:00.000Z' }] };
    expect(await readCreativePlay({ timesPerDay: 1 })).toEqual({ usedToday: 0, hold: null });
  });

  it('allows one move in a wake that carries the offer, and none in another wake', async () => {
    const question = { domain: 'image', question: 'People in frame?', why: 'It decides the next picture.' };
    const notOffered = { status: 'skipped', reason: 'not-offered-in-this-wake' };
    for (const wake of [undefined, { kind: 'message' }, { kind: 'self' }]) {
      expect(await makeCreativeSketch(poem(), wake)).toEqual(notOffered);
      expect(await askAboutTaste(question, wake)).toEqual(notOffered);
    }

    const sketched = await quiet();
    const receipts = await Promise.all([makeCreativeSketch(poem(), sketched), makeCreativeSketch(poem({ title: 'Another' }), sketched), askAboutTaste(question, sketched)]);
    expect(receipts).toEqual([expect.objectContaining({ status: 'saved' }), notOffered, notOffered]);

    const askedOnce = await quiet();
    await askAboutTaste(question, askedOnce);
    expect(await makeCreativeSketch(poem(), askedOnce)).toEqual(notOffered);
    expect(await mine()).toHaveLength(1);
    expect(fake.ask).toHaveBeenCalledOnce();

    const failed = await quiet();
    fake.image.mockRejectedValueOnce(new Error('No renderer'));
    await expect(makeCreativeSketch(idea(), failed)).rejects.toThrow('No renderer');
    expect(await makeCreativeSketch(poem(), failed)).toEqual(notOffered);
  });

  it('takes the last place of the day once when two calls arrive together', async () => {
    configure({ timesPerDay: 1 });
    const wakes = [await quiet(), await quiet()];
    const receipts = await Promise.all(wakes.map((wake) => makeCreativeSketch(poem(), wake)));
    expect(receipts.map(({ status }) => status).sort()).toEqual(['saved', 'skipped']);
    expect(await mine()).toHaveLength(1);
  });

  it('stops while three ideas from the Mind have no reaction, and goes on after one gets it', async () => {
    // A render the Mind made for a saved post waits in the same feed.
    await insertFinishedSketches([{ kind: 'image', source: 'mind', mediaKey: 'image:post.png', title: 'From a post' }]);
    await makeCreativeSketch(poem(), await quiet());
    const { sketchId } = await makeCreativeSketch(idea({ kind: 'clip' }), await quiet());
    expect((await readCreativePlay({ timesPerDay: 6 })).hold).toBeNull();
    await settleSketch(sketchId, { status: 'ready', mediaKey: 'video:clip' });

    expect((await readCreativePlay({ timesPerDay: 6 })).hold).toBe('awaiting-reaction');
    expect(await makeCreativeSketch(poem(), await quiet())).toEqual({ status: 'skipped', reason: 'awaiting-reaction' });
    await rateSketch(sketchId, { rating: 'bad' });
    expect((await readCreativePlay({ timesPerDay: 6 })).hold).toBeNull();
  });

  it('leaves no idea behind when it is off, or refused by a rule or a seed', async () => {
    configure({ enabled: false });
    expect(await makeCreativeSketch(poem(), await quiet())).toEqual({ status: 'skipped', reason: 'creative-play-off' });
    expect(await askAboutTaste({ domain: 'any', question: 'Why?', why: 'To know.' }, await quiet())).toEqual({ status: 'skipped', reason: 'creative-play-off' });
    configure({ mediaPolicy: { standalone: true, image: { local: 'off', fal: 'allow' } } });
    await expect(makeCreativeSketch(idea(), await quiet())).rejects.toMatchObject({ code: 'MIND_MEDIA_HELD' });
    await expect(makeCreativeSketch(poem({ seed: ['mood-board:gone'] }), await quiet())).rejects.toMatchObject({ code: 'SKETCH_SEED' });
    expect(await mine()).toEqual([]);
    expect(fake.image).not.toHaveBeenCalled();
  });
});
