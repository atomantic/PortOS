import { filmDefaultTake, filmScript } from '../../lib/film/filmScript.js';
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makePathsProxy, mockNoPeerSync, mockNoPeers } from '../../lib/mockPathsDataRoot.js';

// Module imports read PATHS, so a root exists before the first test makes its own.
const importRoot = mkdtempSync(join(tmpdir(), 'film-take-import-'));
let tempRoot = importRoot;

vi.mock('../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../lib/fileUtils.js');
  return makePathsProxy(actual, { dataRoot: () => tempRoot });
});
vi.mock('../instances.js', async (importOriginal) => mockNoPeers(await importOriginal()));
vi.mock('../sharing/index.js', async (importOriginal) => mockNoPeerSync(await importOriginal()));
const getHistoryItem = vi.fn(async () => null);
const mutateVideoHistory = vi.fn(async () => []);
vi.mock('../videoGen/history.js', () => ({ getHistoryItem, mutateVideoHistory, HISTORY_UNCHANGED: Symbol('unchanged') }));
const clipTravelOf = vi.fn(async () => null);
vi.mock('../videoGen/clipTravel.js', () => ({ clipTravelOf }));

const { mediaJobEvents } = await import('../mediaJobQueue/index.js');
const { applyPulledDraftBody, contentHash, createWork, saveDraftBody, snapshotDraft, getWorkWithBody, setActiveDraft } = await import('../writersRoom/local.js');
const { mergeWorksFromSync } = await import('../writersRoom/sync.js');
const { writersRoomEvents } = await import('../writersRoomEvents.js');
const { filmChapterCutPlan } = await import('../writersRoom/filmChapterCut.js');
const hook = await import('./filmTakeHook.js');

const SCRIPT = [
  'EXT. PIER - DAY', '', '[[SHOT pier 4s | Long lens.]]', '[[TAKE pier.png | Frame]]', 'A boat drifts.', '',
  '[[SHOT cabin 2s]]', 'A door opens.',
].join('\n');

async function filmWork(body = SCRIPT) {
  const work = await createWork({ title: 'Example film', kind: 'screenplay' });
  const { manifest } = await saveDraftBody(work.id, body);
  return { workId: work.id, draftId: manifest.activeDraftVersionId };
}

const completed = (kind, filmShot, { id = `job-${kind}`, result, modelId } = {}) => {
  mediaJobEvents.emit('completed', {
    kind, id, params: { prompt: 'a shot', filmShot, ...(modelId ? { modelId } : {}) },
    result: result ?? (kind === 'image' ? { filename: `${id}.png` } : { generationId: id, filename: `${id}.mp4` }),
  });
  return hook.__testing.settled();
};

afterAll(() => rmSync(importRoot, { recursive: true, force: true }));

const savedBody = async (workId) => (await getWorkWithBody(workId)).body;

describe('filmTakeHook', () => {
  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'film-take-'));
    hook.__testing.reset();
    hook.initFilmTakeHook();
    getHistoryItem.mockClear();
    mutateVideoHistory.mockClear();
    clipTravelOf.mockClear();
  });

  afterEach(() => {
    hook.__testing.reset();
    rmSync(tempRoot, { recursive: true, force: true });
    tempRoot = importRoot;
  });

  it('keeps one exact custom clip recipe on its history entry without changing the take title', async () => {
    const { workId, draftId } = await filmWork();
    const row = { id: 'clip-1', filename: 'clip-1.mp4', prompt: 'Move slowly.', sentPrompt: 'Move slowly. Camera locked.' };
    mutateVideoHistory.mockImplementationOnce(async fn => fn([row]));
    const recipe = { lane: 'grok', model: null, startStill: 'pier.png', motion: 'Move slowly.' };
    await completed('video', { workId, draftId, shotId: 'pier', motionOverride: 'Move slowly.', clipRecipe: recipe }, { id: 'clip-1' });
    expect(row.filmClipProvenance).toEqual({ workId, draftId, shotId: 'pier', historyId: 'clip-1', filename: 'clip-1.mp4', recipe, custom: true, prompt: row.prompt, sentPrompt: row.sentPrompt });
    expect(await savedBody(workId)).toContain('[[TAKE clip-1.mp4 | Clip 1]]');
  });

  it('appends one clip take under the shot and keeps its first take', async () => {
    const { workId, draftId } = await filmWork();
    await completed('video', { workId, draftId, shotId: 'pier' }, { id: 'clip-1' });
    expect(await savedBody(workId)).toBe(SCRIPT.replace('[[TAKE pier.png | Frame]]', '[[TAKE pier.png | Frame]]\n[[TAKE clip-1.mp4 | Clip 1]]'));
    // The same completion delivered twice files nothing new.
    await completed('video', { workId, draftId, shotId: 'pier' }, { id: 'clip-1' });
    expect((await savedBody(workId)).match(/clip-1\.mp4/g)).toHaveLength(1);
  });

  it('makes the first end frame of a shot its end frame, and keeps one already chosen', async () => {
    const { workId, draftId } = await filmWork();
    const endFrame = async () => (await getWorkWithBody(workId)).manifest.drafts.find((draft) => draft.id === draftId).finishing?.shots?.pier?.endFrame;
    await completed('image', { workId, draftId, shotId: 'pier' }, { id: 'still-1' });
    expect(await endFrame()).toBeUndefined();
    await completed('image', { workId, draftId, shotId: 'pier', frame: 'end' }, { id: 'end-1' });
    expect(await endFrame()).toBe('end-1.png');
    expect(await savedBody(workId)).toMatch(/\[\[TAKE end-1\.png \| [^\]]*End frame[^\]]*\]\]/);
    await completed('image', { workId, draftId, shotId: 'pier', frame: 'end' }, { id: 'end-2' });
    expect(await endFrame()).toBe('end-1.png');
    expect(await savedBody(workId)).toContain('end-2.png');
    // A refined still is one more take labelled as such; the take in the cut and the end frame stay.
    await completed('image', { workId, draftId, shotId: 'pier', refine: { source: 'still-1.png', instruction: 'Remove the hand.' } }, { id: 'edit-1' });
    expect(await savedBody(workId)).toMatch(/\[\[TAKE edit-1\.png \| [^\]]*Refined[^\]]*\]\]/);
    expect(filmDefaultTake(filmScript(await savedBody(workId)).scenes[0]).filename).toBe('pier.png');
    expect(await endFrame()).toBe('end-1.png');
  });

  it('files an extended clip as another take, labelled as extended, and keeps the take before it', async () => {
    const { workId, draftId } = await filmWork();
    await completed('video', { workId, draftId, shotId: 'cabin' }, { id: 'clip-1' });
    mediaJobEvents.emit('completed', {
      kind: 'video', id: 'clip-2', result: { generationId: 'clip-2', filename: 'clip-2.mp4' },
      params: { prompt: 'on', extendedFrom: 'clip-1', filmShot: { workId, draftId, shotId: 'cabin', expected: { extendedFrom: 'clip-1.mp4' } } },
    });
    await hook.__testing.settled();
    expect(await savedBody(workId)).toContain('[[TAKE clip-1.mp4 | Clip 1]]\n[[TAKE clip-2.mp4 | Clip 2 · Extended]]');
  });

  // #25030: a filed clip is measured off the request path, so its badge is ready when the shot opens.
  it('measures which way a filed clip travels, and not a still', async () => {
    const { workId, draftId } = await filmWork();
    await completed('image', { workId, draftId, shotId: 'pier' }, { id: 'still-1' });
    await completed('video', { workId, draftId, shotId: 'pier' }, { id: 'clip-1' });
    expect(clipTravelOf.mock.calls).toEqual([['clip-1']]);
  });

  it('labels each render with its kind, its number among the shot\'s takes and the model id tail', async () => {
    const { workId, draftId } = await filmWork();
    await completed('image', { workId, draftId, shotId: 'pier' }, { id: 'a', modelId: 'org/flux2-example' });
    await completed('image', { workId, draftId, shotId: 'pier' }, { id: 'b', modelId: 'org/flux2-example' });
    await completed('video', { workId, draftId, shotId: 'pier' }, { id: 'c' });
    const body = await savedBody(workId);
    expect(body).toContain('[[TAKE a.png | Still 2 · flux2-example]]');
    expect(body).toContain('[[TAKE b.png | Still 3 · flux2-example]]');
    expect(body).toContain('[[TAKE c.mp4 | Clip 1]]');
  });

  it('names a clip from its history entry when the result carries no filename', async () => {
    const { workId, draftId } = await filmWork();
    getHistoryItem.mockResolvedValueOnce({ id: 'clip-2', filename: 'clip-2-final.mp4' });
    await completed('video', { workId, draftId, shotId: 'cabin' }, { id: 'clip-2', result: { generationId: 'clip-2' } });
    expect(getHistoryItem).toHaveBeenCalledWith('clip-2');
    expect(await savedBody(workId)).toContain('[[SHOT cabin 2s]]\n[[TAKE clip-2-final.mp4 | Clip 1]]\nA door opens.');
  });

  it('files a still on a shot with no takes so Prepare cut can use it right away', async () => {
    const { workId, draftId } = await filmWork();
    await completed('image', { workId, draftId, shotId: 'cabin' }, { id: 'still-1' });
    const { manifest, body } = await getWorkWithBody(workId);
    expect(body).toContain('[[SHOT cabin 2s]]\n[[TAKE still-1.png | Still 1]]\nA door opens.');
    const active = manifest.drafts.find((draft) => draft.id === draftId);
    const cut = filmChapterCutPlan(manifest, body, { target: 'film', draftId, contentHash: active.contentHash, soundtrackRevision: null }, []);
    expect(cut.segments).toMatchObject([{ type: 'still', assetFile: 'pier.png' }, { type: 'still', assetFile: 'still-1.png' }]);
  });

  const skippedEvents = () => {
    const events = [];
    const listener = (payload) => { if (payload.part === 'take-skipped') events.push(payload); };
    writersRoomEvents.on('work-changed', listener);
    return { events, stop: () => writersRoomEvents.off('work-changed', listener) };
  };

  // #25940: peer sync merges the draft's row before its text is downloaded.
  it('keeps a render out of a script whose latest text has not arrived, says so, and files it when it has', async () => {
    const { workId, draftId } = await filmWork();
    const newer = SCRIPT.replace('A boat drifts.', 'A boat sinks.');
    const { manifest } = await getWorkWithBody(workId);
    const row = { ...manifest.drafts[0], contentHash: contentHash(newer) };
    await mergeWorksFromSync([{ ...manifest, updatedAt: new Date(Date.parse(manifest.updatedAt) + 1).toISOString(), drafts: [row] }]);
    const watch = skippedEvents();
    await completed('image', { workId, draftId, shotId: 'cabin' }, { id: 'early-still' });
    await completed('video', { workId, draftId, shotId: 'pier' }, { id: 'early-clip' });
    watch.stop();
    expect(await savedBody(workId)).toBe(SCRIPT);
    expect((await getWorkWithBody(workId)).manifest.drafts[0].contentHash).toBe(contentHash(newer));
    expect(watch.events.map(({ shotId, reason }) => [shotId, reason])).toEqual([['cabin', 'text-pending'], ['pier', 'text-pending']]);

    await applyPulledDraftBody({ workId, draftId, sha256: contentHash(newer) }, Buffer.from(newer), { via: 'peer-sync', peerId: 'peer-a' });
    await vi.waitFor(async () => expect(await savedBody(workId)).toBe(newer
      .replace('[[TAKE pier.png | Frame]]', '[[TAKE pier.png | Frame]]\n[[TAKE early-clip.mp4 | Clip 1]]')
      .replace('[[SHOT cabin 2s]]', '[[SHOT cabin 2s]]\n[[TAKE early-still.png | Still 1]]')));
  });

  it('files a render requested before New version into the new version under the same shot', async () => {
    const { workId, draftId } = await filmWork();
    const manifest = await snapshotDraft(workId);
    const descendantId = manifest.activeDraftVersionId;
    expect(descendantId).not.toBe(draftId);
    const watch = skippedEvents();
    await completed('image', { workId, draftId, shotId: 'cabin' }, { id: 'late-still' });
    await completed('video', { workId, draftId, shotId: 'pier' }, { id: 'late-clip' });
    watch.stop();
    const after = await getWorkWithBody(workId);
    expect(after.manifest.activeDraftVersionId).toBe(descendantId);
    expect(after.body).toContain('[[SHOT cabin 2s]]\n[[TAKE late-still.png | Still 1]]');
    expect(after.body).toContain('[[TAKE pier.png | Frame]]\n[[TAKE late-clip.mp4 | Clip 1]]');
    expect(watch.events).toEqual([]);
  });

  it('follows a chain of New versions back to the tagged draft', async () => {
    const { workId, draftId } = await filmWork();
    await snapshotDraft(workId);
    await snapshotDraft(workId);
    await completed('image', { workId, draftId, shotId: 'cabin' }, { id: 'chain-still' });
    expect(await savedBody(workId)).toContain('[[TAKE chain-still.png | Still 1]]');
  });

  it('files nothing and announces one skip when the active version is not a descendant', async () => {
    const { workId, draftId } = await filmWork();
    const first = (await snapshotDraft(workId)).activeDraftVersionId;
    // `unrelated` branches from the first version, so the render's draft is not in its lineage once it is active.
    await setActiveDraft(workId, draftId);
    const unrelated = (await snapshotDraft(workId, { label: 'Branch' })).activeDraftVersionId;
    await setActiveDraft(workId, first);
    const before = await getWorkWithBody(workId);
    const watch = skippedEvents();
    await completed('image', { workId, draftId: unrelated, shotId: 'pier' }, { id: 'stray' });
    watch.stop();
    const after = await getWorkWithBody(workId);
    expect(after.body).toBe(before.body);
    expect(after.manifest.drafts).toEqual(before.manifest.drafts);
    expect(watch.events).toEqual([{ workId, draftId: null, part: 'take-skipped', shotId: 'pier', reason: 'inactive' }]);
  });

  it('announces a skip when the shot left the script', async () => {
    const { workId, draftId } = await filmWork();
    const watch = skippedEvents();
    await completed('image', { workId, draftId, shotId: 'gone' });
    watch.stop();
    expect(await savedBody(workId)).toBe(SCRIPT);
    expect(watch.events).toEqual([{ workId, draftId: null, part: 'take-skipped', shotId: 'gone', reason: 'shot-gone' }]);
  });

  it('leaves a batch still in the gallery when its shot gained a take while it rendered', async () => {
    const { workId, draftId } = await filmWork();
    // Both were queued by the stills batch while the shots had no picture; pier has one now.
    await completed('image', { workId, draftId, shotId: 'pier', onlyWithoutTake: true }, { id: 'batch-pier' });
    await completed('image', { workId, draftId, shotId: 'cabin', onlyWithoutTake: true }, { id: 'batch-cabin' });
    const body = await savedBody(workId);
    expect(body).not.toContain('batch-pier');
    expect(body).toBe(SCRIPT.replace('[[SHOT cabin 2s]]', '[[SHOT cabin 2s]]\n[[TAKE batch-cabin.png | Still 1]]'));
  });

  it('files a batch still when the only existing take is rejected', async () => {
    const script = SCRIPT.replace('[[TAKE pier.png | Frame]]', '[[TAKE pier.png | Frame | rejected]]');
    const { workId, draftId } = await filmWork(script);
    await completed('image', { workId, draftId, shotId: 'pier', onlyWithoutTake: true }, { id: 'batch-pier' });
    const body = await savedBody(workId);
    expect(body).toContain('[[TAKE pier.png | Frame | rejected]]');
    expect(body).toContain('[[TAKE batch-pier.png | Still 2]]');
  });

  // #25120: a refinement is an alternate under its shot, wherever the shot moved; the original and default stay put.
  it('files a refined clip after the shot\'s takes, follows a moved shot and files nothing for a failed edit', async () => {
    const { workId, draftId } = await filmWork(SCRIPT.replace('[[TAKE pier.png | Frame]]', '[[TAKE pier.png | Frame]]\n[[TAKE source.mp4 | Clip 1]]'));
    const moved = (await savedBody(workId)).split('\n\n').reverse().join('\n\n');
    await saveDraftBody(workId, moved);
    const refine = (id, intent) => ({
      kind: 'video', id, params: { prompt: 'warm the wall', modelId: 'fal-ai/kling-video/o3/pro/video-to-video/edit',
        refinement: { sourceId: 'source', sourceFilename: 'source.mp4', intent }, filmShot: { workId, draftId, shotId: 'pier' } },
      result: { generationId: id, filename: `${id}.mp4` },
    });
    mediaJobEvents.emit('failed', { ...refine('lost', 'lighting'), result: null, error: 'provider said no' });
    mediaJobEvents.emit('completed', refine('relit', 'lighting'));
    await hook.__testing.settled();
    const body = await savedBody(workId);
    expect(body.indexOf('[[SHOT cabin')).toBeLessThan(body.indexOf('[[SHOT pier'));
    expect(body).toContain('[[TAKE pier.png | Frame]]\n[[TAKE source.mp4 | Clip 1]]\n[[TAKE relit.mp4 | Clip 2 · Lighting edit · edit]]');
    expect(body).not.toContain('lost.mp4');
  });

  it('lands both takes when two renders for one work finish together', async () => {
    const { workId, draftId } = await filmWork();
    mediaJobEvents.emit('completed', { kind: 'image', id: 'a', params: { filmShot: { workId, draftId, shotId: 'pier' } }, result: { filename: 'a.png' } });
    mediaJobEvents.emit('completed', { kind: 'video', id: 'b', params: { filmShot: { workId, draftId, shotId: 'cabin' } }, result: { generationId: 'b', filename: 'b.mp4' } });
    await hook.__testing.settled();
    const body = await savedBody(workId);
    expect(body).toContain('[[TAKE pier.png | Frame]]\n[[TAKE a.png | Still 2]]');
    expect(body).toContain('[[SHOT cabin 2s]]\n[[TAKE b.mp4 | Clip 1]]');
  });
});
