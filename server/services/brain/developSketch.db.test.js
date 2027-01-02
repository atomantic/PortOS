/** Develop every kind of sketch as everything the menu offers, against real stores: mood boards, Catalog and sketches in disposable PostgreSQL, the rest in files. */
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
// Before db.js: the paths mock below needs it.
import { createTempDataRoot, makePathsProxy, mockNoPeers, mockNoPeerSync } from '../../lib/mockPathsDataRoot.js';
import { checkHealth, close, ensureSchema, query } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';

const fixture = vi.hoisted(() => ({ root: '' }));
vi.mock('../../lib/paths.js', async (original) => {
  const actual = await original();
  const wrapped = makePathsProxy(actual, { dataRoot: () => fixture.root });
  return { ...actual, PATHS: new Proxy({}, { get: (_target, key) => wrapped.PATHS[key] }) };
});
vi.mock('../instances.js', async (original) => mockNoPeers(await original()));
vi.mock('../sharing/peerSync.js', () => mockNoPeerSync());
vi.mock('../instanceIdentity.js', async (original) => ({ ...(await original()), getInstanceId: async () => 'fixture-instance' }));
vi.mock('../promptRunner.js', async (original) => ({ ...(await original()), runPromptThroughProvider: vi.fn() }));
vi.mock('../../lib/video/handoffFrame.js', async (original) => ({ ...(await original()), extractHandoffFrame: vi.fn() }));
const threads = vi.hoisted(() => []);
const onThreadCreate = vi.hoisted(() => ({ run: null }));
vi.mock('./brainStorage.js', async (original) => ({
  ...(await original()),
  getThreadListRows: async () => threads,
  getById: async (type, id) => type === 'threads' ? threads.find(row => row.id === id) : null,
  create: async (_type, data) => { const thread = { id: `thread-${threads.length + 1}`, ...data }; threads.push(thread); await onThreadCreate.run?.(); return thread; },
  updateWith: async (_type, id, change) => { const thread = threads.find((row) => row.id === id); return Object.assign(thread, change(thread)); },
}));

fixture.root = createTempDataRoot('develop-sketch-');
const { developIdea } = await import('./developIdea.js');
const { DEVELOP_TARGETS } = await import('../../lib/brain/developTargets.js');
const { decideSketch, deleteCommissionSketch, insertSketches, readSketch } = await import('../creativeSketches/store.js');
const { createBoard, addBoardItem, getBoard } = await import('../moodBoard/index.js');
const { createTrack, deleteTrack, getTrack } = await import('../tracks/index.js');
const { getProject } = await import('../musicVideo/projects/projects.js');
const { getMusicVideoMediaPool } = await import('../musicVideo/mediaPool.js');
const { getWork } = await import('../writersRoom/local.js');
const { getStorySession } = await import('../storyBuilder/crud.js');
const { getStoryboard } = await import('../storyboards/index.js');
const { createIngredient, deleteIngredient, getIngredient, updateIngredient } = await import('../catalogDB/ingredients.js');
const { listMediaForIngredient } = await import('../catalogDB/media.js');
const { resolveThreadRefs } = await import('../threadRefs.js');
const { runPromptThroughProvider } = await import('../promptRunner.js');
const { extractHandoffFrame, handoffFrameName } = await import('../../lib/video/handoffFrame.js');

const health = await checkHealth().catch(() => ({ connected: false }));
const runDb = requireDbOrSkip('brain/developSketch', health.connected, 'disposable PostgreSQL unavailable');

// Reads each kind of record back from the store that made it.
const READ = {
  'music-video': getProject, work: getWork, storyboard: getStoryboard, 'story-builder': getStorySession,
  'mood-board': getBoard, track: getTrack, 'catalog.ingredient': getIngredient,
};

describe.runIf(runDb)('develop a sketch', () => {
  let kiln, harbor, sketches;
  const clean = async () => { for (const table of ['creative_sketches', 'mood_boards', 'catalog_ingredients']) await query(`DELETE FROM ${table}`); await query("DELETE FROM creative_commissions WHERE id = 'c-1'"); };
  beforeEach(async () => {
    await ensureSchema();
    await clean();
    threads.length = 0;
    onThreadCreate.run = null;
    rmSync(join(fixture.root, 'images'), { recursive: true, force: true });
    for (const folder of ['images', 'videos']) mkdirSync(join(fixture.root, folder), { recursive: true });
    writeFileSync(join(fixture.root, 'videos', 'timeline-a-1.mp4'), 'x');
    extractHandoffFrame.mockReset().mockImplementation(async ({ clipId, atSec }) => {
      const name = handoffFrameName(clipId, atSec);
      writeFileSync(join(fixture.root, 'images', name), 'x');
      return name;
    });
    for (const file of ['boat.png', 'kiln.png']) writeFileSync(join(fixture.root, 'images', file), 'x');
    writeFileSync(join(fixture.root, 'video-history.json'), JSON.stringify([{ id: 'clip-1', filename: 'timeline-a-1.mp4', thumbnail: 'clip-1.jpg', prompt: 'x', createdAt: '2026-01-01T00:00:00.000Z' }]));
    kiln = await createBoard({ name: 'Kiln' });
    await addBoardItem(kiln.id, { type: 'image', mediaKey: 'image:kiln.png', caption: 'Glaze' });
    harbor = await createBoard({ name: 'Harbor' });
    const track = await createTrack({ title: 'Ramp tune' });
    await query("INSERT INTO creative_commissions (id, name, data) VALUES ('c-1', 'Morning set', '{}'::jsonb)");
    const base = { source: 'commission', sourceId: 'c-1', runId: 'run-1', status: 'ready' };
    const [image, clip, synth, text] = await insertSketches([
      { ...base, kind: 'image', title: 'Paper boat', mediaKey: 'image:boat.png', request: { premise: 'A boat made of maps.', prompt: 'Wide shot, a paper boat.' },
        seed: { type: 'mashup', refs: [{ kind: 'mood-board', id: kiln.id, label: 'Kiln' }, { kind: 'mood-board', id: harbor.id, label: 'Harbor' }] } },
      { ...base, kind: 'clip', source: 'mind', sourceId: null, runId: null, title: 'Slow ferry', mediaKey: 'video:clip-1', request: { premise: 'A ferry turns.' } },
      { ...base, kind: 'synth', title: 'Ramp tune', mediaKey: `track:${track.id}`, request: { premise: 'A bell waits.', prompt: 'Bells at 100 BPM' } },
      { ...base, kind: 'text', title: 'Small weather', sentPrompt: 'Private briefing must stay here.', request: { premise: 'A forecast for one kitchen.' }, output: 'Steam, clearing by eight.' },
    ]);
    sketches = { image, clip, synth, text, trackId: track.id };
  });
  afterAll(async () => { await clean(); await close(); rmSync(fixture.root, { recursive: true, force: true }); });

  const develop = (kind, target) => developIdea({ source: { kind: 'creative.sketch', id: sketches[kind].id }, target });

  it('makes each target from each kind, keeps the sketch, links both, and asks no model', async () => {
    for (const kind of ['image', 'clip', 'synth', 'text']) {
      for (const target of Object.keys(DEVELOP_TARGETS)) {
        const made = await develop(kind, target);
        expect((await READ[made.target.kind](made.target.id))?.id, `${kind} as ${target}`).toBe(made.target.id);
        expect(made.thread.refs).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'creative.sketch', id: sketches[kind].id }), expect.objectContaining({ kind: made.target.kind, id: made.target.id })]));
      }
      expect((await readSketch(sketches[kind].id)).status).toBe(sketches[kind].source === 'commission' ? 'ready' : 'kept');
      expect(await resolveThreadRefs([{ kind: 'creative.sketch', id: sketches[kind].id }])).toEqual([expect.objectContaining({ resolved: true, url: `/creative-commission?sketch=${sketches[kind].id}` })]);
    }
    expect(await resolveThreadRefs([{ kind: 'creative.sketch', id: 'not-a-sketch' }])).toEqual([expect.objectContaining({ resolved: false, reason: 'missing-target' })]);
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
  });

  it('gives each project the picture and the board it started from', async () => {
    const id = async (target) => (await develop('image', target)).target.id;
    const video = await getProject(await id('music-video'));
    expect(video.visualSpec).toMatchObject({ references: [expect.objectContaining({ imageId: 'boat.png', role: 'mood' })], moodBoardId: kiln.id });
    expect(video.concept.prompt).toBe('A boat made of maps.');
    expect(await getWork(await id('screenplay'))).toMatchObject({ posterFile: 'boat.png', moodBoardId: kiln.id });
    const storyboard = await getStoryboard(await id('storyboard'));
    expect(storyboard).toMatchObject({ moodBoardId: kiln.id, plot: 'A boat made of maps.' });
    expect(storyboard.recipe.nodes.find((node) => node.type === 'references').images).toEqual([{ image: 'boat.png', label: 'Paper boat' }]);
    const idea = await getIngredient(await id('catalog-idea'));
    expect(idea).toMatchObject({ type: 'idea', name: 'Paper boat', payload: { summary: 'A boat made of maps.' } });
    expect(await listMediaForIngredient(idea.id)).toEqual([expect.objectContaining({ mediaKey: 'boat.png', kind: 'portrait' })]);
  });

  it('saves each commission sketch once, with its source, output and available media', async () => {
    const [first, repeated] = await Promise.all([develop('text', 'catalog-idea'), develop('text', 'catalog-idea')]);
    expect(repeated.target.id).toBe(first.target.id);
    expect(repeated.thread.id).toBe(first.thread.id);
    expect(threads).toHaveLength(1);
    const idea = await getIngredient(first.target.id);
    expect(idea).toMatchObject({
      tags: expect.arrayContaining(['ai-generated', 'creative-commission', 'commission: Morning set']),
      payload: { summary: 'Steam, clearing by eight.', notes: expect.stringContaining('AI-generated sketch from creative commission: Morning set.'),
        commissionSketch: { sketchId: sketches.text.id, commissionId: 'c-1', commissionName: 'Morning set', runId: 'run-1', kind: 'text' } },
    });
    expect(JSON.stringify(idea)).not.toContain('Private briefing must stay here.');
    await updateIngredient(idea.id, { name: 'My revised title' });
    const again = await develop('text', 'catalog-idea');
    expect(again.target.label).toBe('My revised title');
    expect((await getIngredient(idea.id)).name).toBe('My revised title');
    const image = await getIngredient((await develop('image', 'catalog-idea')).target.id);
    expect(image.payload.notes).toContain('Wide shot, a paper boat.');
    expect(await listMediaForIngredient(image.id)).toEqual([expect.objectContaining({ mediaKey: 'boat.png', kind: 'portrait' })]);
    const tune = await getIngredient((await develop('synth', 'catalog-idea')).target.id);
    expect(tune.payload.commissionSketch.mediaKey).toBe(`track:${sketches.trackId}`);
    expect(tune.payload.notes).toContain('Bells at 100 BPM');
    expect(tune.payload.notes).toContain(sketches.trackId);
    const [movie] = await insertSketches([{ source: 'commission', sourceId: 'c-1', runId: 'run-1', status: 'ready',
      kind: 'clip', title: 'Slow ferry copy', mediaKey: 'video:clip-1', request: { premise: 'A ferry turns.', prompt: 'Wide shot of a ferry.' } }]);
    const movieIdea = await developIdea({ source: { kind: 'creative.sketch', id: movie.id }, target: 'catalog-idea' });
    expect(await listMediaForIngredient(movieIdea.target.id)).toEqual([expect.objectContaining({ mediaKey: 'timeline-a-1.mp4', kind: 'video' })]);
    expect((await getIngredient(movieIdea.target.id)).payload.notes).toContain('Wide shot of a ferry.');
    // Mind sketches keep the preexisting Catalog behavior, including ordinary tags.
    const clip = await getIngredient((await develop('clip', 'catalog-idea')).target.id);
    expect(clip.tags).not.toContain('creative-commission');
    expect(clip.payload).not.toHaveProperty('commissionSketch');
  });

  it('reuses a provable historical Catalog link without retagging or changing it', async () => {
    const previous = await createIngredient({ type: 'idea', name: 'Previously edited', payload: { summary: 'My edits.' }, tags: ['personal'] });
    threads.push({ id: 'older-thread', status: 'done', refs: [
      { kind: 'creative.sketch', id: sketches.text.id }, { kind: 'catalog.ingredient', id: previous.id },
    ] });
    const result = await develop('text', 'catalog-idea');
    expect(result).toMatchObject({ target: { id: previous.id }, thread: { id: 'older-thread' }, legacyCatalogLink: true });
    expect((await getIngredient(previous.id)).tags).toEqual(['personal']);
    expect((await getIngredient(previous.id)).payload.summary).toBe('My edits.');
    expect(await getIngredient(`cat-idea-${sketches.text.id}`)).toBeNull();
  });

  it('does not mistake an unrelated Catalog ref on a shared thread for the sketch’s saved idea', async () => {
    const unrelated = await createIngredient({ type: 'idea', name: 'A separate idea', payload: { summary: 'My own writing.' }, tags: ['personal'] });
    threads.push({ id: 'shared-thread', status: 'open', refs: [
      { kind: 'creative.sketch', id: sketches.text.id }, { kind: 'catalog.ingredient', id: unrelated.id },
      { kind: 'brain.idea', id: 'another-idea' },
    ] });
    const result = await develop('text', 'catalog-idea');
    expect(result.target.id).toBe(`cat-idea-${sketches.text.id}`);
    expect((await getIngredient(unrelated.id)).tags).toEqual(['personal']);
  });

  it('keeps a successful Catalog save when a simultaneous explicit Park wins', async () => {
    onThreadCreate.run = () => decideSketch(sketches.text.id, { action: 'park' });
    const { target } = await develop('text', 'catalog-idea');
    expect(await getIngredient(target.id)).toMatchObject({ payload: { summary: 'Steam, clearing by eight.' } });
    expect((await readSketch(sketches.text.id)).status).toBe('parked');
  });

  it('refuses to publish a stale sketch snapshot to the catalog after deletion wins', async () => {
    const { createDevelopTarget } = await import('./developTarget.js');
    const stale = await readSketch(sketches.text.id);
    await deleteCommissionSketch(stale.id);
    await expect(createDevelopTarget('catalog-idea', { title: stale.title, text: stale.output, sketch: stale })).rejects.toMatchObject({ code: 'SKETCH_STATE' });
    expect(await getIngredient(`cat-idea-${stale.id}`)).toBeNull();
  });

  it('preserves an already saved catalog item when the sketch is deleted concurrently', async () => {
    onThreadCreate.run = () => deleteCommissionSketch(sketches.text.id);
    const { target } = await develop('text', 'catalog-idea');
    expect(await getIngredient(target.id)).toMatchObject({ payload: { summary: 'Steam, clearing by eight.' } });
    await expect(readSketch(sketches.text.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('does not recreate a deleted Catalog entry or alter a parked sketch', async () => {
    const { target } = await develop('text', 'catalog-idea');
    await deleteIngredient(target.id);
    await expect(develop('text', 'catalog-idea')).rejects.toMatchObject({ code: 'SKETCH_CATALOG_DELETED' });
    const [parked] = await insertSketches([{ source: 'commission', sourceId: 'c-1', status: 'parked', kind: 'text', title: 'Parked text', output: 'Some words.' }]);
    await expect(developIdea({ source: { kind: 'creative.sketch', id: parked.id }, target: 'catalog-idea' })).rejects.toMatchObject({ code: 'IDEA_DRAFT_NOT_READY' });
    expect((await readSketch(parked.id)).status).toBe('parked');
    expect(await getIngredient(`cat-idea-${parked.id}`)).toBeNull();
  });

  it('starts a mood board with the picture, its prompt and the covers of the boards it mixed', async () => {
    const board = await getBoard((await develop('image', 'mood-board')).target.id);
    expect(board.description).toBe('A boat made of maps.\n\nStarted from Kiln and Harbor.');
    expect(board.items).toEqual([
      expect.objectContaining({ mediaKey: 'image:boat.png', prompt: 'Wide shot, a paper boat.' }),
      expect.objectContaining({ mediaKey: 'image:kiln.png' }),
    ]);
    const clip = await getBoard((await develop('clip', 'mood-board')).target.id);
    expect(clip.items).toEqual([expect.objectContaining({ type: 'video', mediaKey: 'video:timeline-a-1.mp4', imageUrl: '/data/video-thumbnails/clip-1.jpg' })]);
  });

  it('puts a clip with the unused footage of its music video, where a shot can take it', async () => {
    const { target } = await develop('clip', 'music-video');
    const pool = await getMusicVideoMediaPool(await getProject(target.id));
    expect(pool.items).toEqual([expect.objectContaining({ kind: 'video', assetId: 'clip-1', inUseBy: [] })]);
  });

  describe('from a clip', () => {
    // What each project that starts from a picture shows, by the kind of project.
    const pictures = async () => {
      const id = async (target) => (await develop('clip', target)).target.id;
      const storyboard = await getStoryboard(await id('storyboard'));
      return {
        storyboard: (storyboard.recipe?.nodes.find((node) => node.type === 'references').images ?? []).map(({ image }) => image),
        film: (await getWork(await id('screenplay'))).posterFile ?? null,
        musicVideo: (await getProject(await id('music-video'))).visualSpec?.references.map(({ imageId }) => imageId) ?? [],
      };
    };

    it('gives a Storyboard, a Film and a Music Video one still of it, also the second time', async () => {
      const still = 'handoff-timeline-a-1-0.png';
      const all = { storyboard: [still], film: still, musicVideo: [still] };
      expect(await pictures()).toEqual(all);
      expect(extractHandoffFrame).toHaveBeenCalledWith(expect.objectContaining({ videoPath: join(fixture.root, 'videos', 'timeline-a-1.mp4'), atSec: 0,
        source: { handoffFrom: { clip: 'timeline-a-1.mp4', atSec: 0 } } }));
      expect(await pictures()).toEqual(all);
      expect(readdirSync(join(fixture.root, 'images')).filter((file) => file.startsWith('handoff-'))).toEqual([still]);
      expect(runPromptThroughProvider).not.toHaveBeenCalled();
    });

    it('makes them without a still when there is no ffmpeg or no file', async () => {
      extractHandoffFrame.mockRejectedValue(new Error('ffmpeg not found on PATH'));
      const none = { storyboard: [], film: null, musicVideo: [] };
      expect(await pictures()).toEqual(none);
      rmSync(join(fixture.root, 'videos', 'timeline-a-1.mp4'));
      extractHandoffFrame.mockClear();
      expect(await pictures()).toEqual(none);
      expect(extractHandoffFrame).not.toHaveBeenCalled();
    });

    it('takes no still for a target that holds the clip itself, or for a picture', async () => {
      for (const target of ['mood-board', 'catalog-idea', 'track', 'story-builder']) await develop('clip', target);
      await develop('image', 'storyboard');
      expect(extractHandoffFrame).not.toHaveBeenCalled();
    });
  });

  it('makes every target without the picture, clip or tune the user deleted', async () => {
    rmSync(join(fixture.root, 'images', 'boat.png'));
    writeFileSync(join(fixture.root, 'video-history.json'), '[]');
    await deleteTrack(sketches.trackId);
    const made = {};
    for (const kind of ['image', 'clip', 'synth']) {
      for (const target of Object.keys(DEVELOP_TARGETS)) made[`${kind} ${target}`] = (await develop(kind, target)).target.id;
    }
    expect((await getProject(made['image music-video'])).visualSpec.references).toEqual([]);
    expect((await getWork(made['image screenplay'])).posterFile ?? null).toBeNull();
    expect((await getStoryboard(made['image storyboard'])).recipe?.nodes.find((node) => node.type === 'references').images ?? []).toEqual([]);
    expect((await getBoard(made['image mood-board'])).items.map((item) => item.mediaKey)).toEqual(['image:kiln.png']);
    expect(await listMediaForIngredient(made['image catalog-idea'])).toEqual([]);
    expect((await getBoard(made['clip mood-board'])).items).toEqual([]);
    expect(await getTrack(made['synth track'])).toMatchObject({ title: 'Ramp tune', concept: 'A bell waits.' });
    expect((await getProject(made['synth music-video'])).trackId ?? null).toBeNull();
  });

  it('says which targets leave the clip or tune out', async () => {
    const targets = ['screenplay', 'storyboard', 'story-builder', 'mood-board', 'track', 'music-video', 'catalog-idea'];
    // One at a time: developing a sketch also keeps it.
    const leftOut = async (kind) => {
      const said = {};
      for (const target of targets) said[target] = (await develop(kind, target)).leftOut;
      return said;
    };
    expect(await leftOut('clip')).toEqual({ screenplay: 'clip', storyboard: 'clip', 'story-builder': 'clip', track: 'clip' });
    expect(await leftOut('synth')).toEqual({ screenplay: 'tune', storyboard: 'tune', 'story-builder': 'tune', 'mood-board': 'tune' });
  });

  it('opens the track a tune already is, gives a music video that song, and writes a track for a text', async () => {
    expect((await develop('synth', 'track')).target).toMatchObject({ id: sketches.trackId, openPath: `/music/tracks/${sketches.trackId}` });
    const { target, thread } = await develop('synth', 'music-video');
    expect((await getProject(target.id)).trackId).toBe(sketches.trackId);
    expect(thread.nextAction).toBe('Plan the scenes');
    expect(await getTrack((await develop('text', 'track')).target.id)).toMatchObject({ title: 'Small weather', concept: 'Steam, clearing by eight.' });
  });
});
