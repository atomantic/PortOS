// One call makes a list of cut edits in a Film's active version: script, finishing, soundtrack and 3D blocking together, or nothing (#28334).
// client/src/pages/Film.shotEdits.test.jsx checks that the page and this call store the same.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../../lib/mockPathsDataRoot.js';
import { framingAt, splitFraming } from '../../lib/film/filmFrame.js';
import {
  approveFilmTake, filmScript, insertFilmShotAfter, mergeFilmShot, moveFilmShotCut, planFilmShotMove, removeFilmShot, setFilmShotLength, splitFilmShot,
} from '../../lib/film/filmScript.js';
import { filmSubtitles } from '../../lib/film/filmSubtitles.js';
import { filmShotSplit, splitShotFinishing } from '../../lib/film/shotSplitCarry.js';
import { filmShotEditsSchema } from '../../lib/film/shotEditsValidation.js';

const isolated = { dataRoot: () => lazyTempDataRoot('portos-shot-edits-') };
vi.mock('../../lib/fileUtils.js', async (importOriginal) => makePathsProxy(await importOriginal(), isolated));
const catalog = vi.hoisted(() => ({ scan: async () => [] }));
vi.mock('../../services/catalog/catalogExtraction.js', () => ({ scanProseForIngredientRefs: (text) => catalog.scan(text) }));
vi.mock('../../services/videoGen/history.js', async (importOriginal) => ({
  ...await importOriginal(), readHistoryById: async () => new Map([['boat', { id: 'boat', filename: 'boat.mp4', durationSec: 20 }]]),
}));
const jobs = vi.hoisted(() => ({ list: [] }));
vi.mock('../../services/mediaJobQueue/index.js', () => ({ listJobs: () => jobs.list }));
// A track that follows the shots would build its sound file with ffmpeg after each save.
vi.mock('../../services/writersRoom/film/followShotsBuild.js', () => ({ rebuildFollowShots: async () => {}, readFollowPieces: async (_id, _draft, tracks) => tracks }));
vi.mock('../../services/pipeline/musicLibrary.js', async (importOriginal) => ({ ...await importOriginal(), statMusicTrack: async () => ({ size: 1 }) }));
const emitToOperators = vi.hoisted(() => vi.fn());
vi.mock('../../services/socketIo.js', async (importOriginal) => ({ ...(await importOriginal()), emitToOperators }));

const { default: router } = await import('../writersRoom.js');
const { setupDomainBridges } = await import('../../services/socket/domainBridges.js');
const { setupSimpleBridges } = await import('../../services/socket/simpleBridges.js');
const { writersRoomStore } = await import('../../services/writersRoom/store.js');
const { getWork, saveManifest } = await import('../../services/writersRoom/workManifest.js');
const app = express();
app.use(express.json());
app.use('/api/writers-room', router);
app.use(errorMiddleware);
// What open pages receive, which also shows an event that a record save sends by itself.
setupDomainBridges({ broadcast: vi.fn() }, { invalidateMindVisibility: vi.fn() });
setupSimpleBridges();
afterAll(cleanupTempDataRoots);

const SCRIPT = `Title: Example

INT. HARBOR - DAY

[[SHOT pier 4s | Wide]]
[[TAKE boat.mp4 | Motion]]
[[TAKE still.png | Frame]]
A boat drifts.

[[SHOT cabin 6s]]
[[TAKE cabin.png]]
A door opens.

EXT. SEA - NIGHT

[[SHOT sea 3s]]
Waves.
`;
const camera = [0, 1].map((at) => ({ at, position: [at * 4, 2, 9], target: [0, 1, 0], focalLengthMm: 50 }));
const blocked = { set: { kind: 'builtin', id: 'floor' }, blocking: [], camera };
const followed = (pieces) => ({ role: 'effects', filename: 'sea.wav', label: 'Sea', offsetSec: 0, gain: 1, muted: false, followShots: { pieces } });
const piece = { shotId: 'pier', inSec: 0, durationSec: 4, clipStartSec: 0, take: 'boat.mp4' };

/** A film with saved `shots` settings, `tracks` and `previz`, and the calls on it. */
async function film({ body = SCRIPT, shots, tracks, previz } = {}) {
  const base = `/api/writers-room/works/${(await request(app).post('/api/writers-room/works').send({ title: 'Example Film', kind: 'screenplay' })).body.id}`;
  const read = async () => {
    const work = (await request(app).get(base)).body;
    return { body: work.activeDraftBody, ...work.drafts.find((draft) => draft.id === work.activeDraftVersionId) };
  };
  const slot = async (name, input) => {
    const res = await request(app).put(`${base}/versions/${(await read()).id}/${name}`).send({ baseRevision: null, ...input });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  };
  await request(app).put(`${base}/draft`).send({ body });
  if (shots) await slot('finishing', { shots });
  if (tracks) await slot('soundtrack', { tracks });
  if (previz) await slot('previz', { baseContentHash: (await read()).contentHash, previz });
  const edit = async (edits, { contentHash, draftId } = {}) => {
    const draft = await read();
    return request(app).post(`${base}/versions/${draftId ?? draft.id}/shot-edits`).send({ contentHash: contentHash ?? draft.contentHash, edits });
  };
  return { base, read, edit, save: (text) => request(app).put(`${base}/draft`).send({ body: text }) };
}
const shotOf = (body, id) => filmScript(body).scenes.find(({ sceneId }) => sceneId === id);
const named = (id) => `[[SHOT ${id} 2s]]\nText.\n`;

describe('Film shot edits', () => {
  beforeEach(() => { jobs.list = []; catalog.scan = async () => []; });
  afterEach(() => { vi.restoreAllMocks(); });

  it.each([
    [{ op: 'length', shotId: 'cabin', seconds: 2.5 }, () => setFilmShotLength(SCRIPT, 'cabin', 2.5)],
    [{ op: 'move-cut', shotId: 'cabin', edge: 'start', atSec: 3 }, () => moveFilmShotCut(SCRIPT, 'cabin', 'start', 3)],
    [{ op: 'split', shotId: 'cabin', atSec: 2 }, () => splitFilmShot(SCRIPT, 'cabin', 6).body, 'cabin-2'],
    [{ op: 'merge', shotId: 'cabin', side: 'previous' }, () => mergeFilmShot(SCRIPT, 'cabin', 'previous').body],
    [{ op: 'remove', shotId: 'pier' }, () => removeFilmShot(SCRIPT, 'pier')],
    [{ op: 'insert', afterShotId: 'pier', seconds: 2, direction: 'A gull.' }, () => insertFilmShotAfter(SCRIPT, 'pier', { id: 'shot-4', seconds: 2, direction: 'A gull.' }).body, 'shot-4'],
    [{ op: 'move', shotId: 'pier', afterShotId: 'cabin' }, () => planFilmShotMove(SCRIPT, 0, 1).body],
    [{ op: 'move', shotId: 'cabin', afterShotId: null }, () => planFilmShotMove(SCRIPT, 1, 0).body],
    [{ op: 'use-take', shotId: 'pier', filename: 'still.png' }, () => {
      const pier = shotOf(SCRIPT, 'pier');
      return approveFilmTake(SCRIPT, pier, pier.takes[1]);
    }],
  ])('makes the script text of the page\'s own function: %j', async (edit, expected, newShotId) => {
    const { read, edit: send } = await film();
    const res = await send([edit]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const saved = await read();
    expect(saved.body).toBe(expected());
    expect(saved.body).not.toBe(SCRIPT);
    expect(res.body).toEqual({
      contentHash: saved.contentHash, finishingRevision: null, soundtrackRevision: null, runtimeSec: filmScript(saved.body).duration,
      edits: [{ op: edit.op, shotId: edit.shotId ?? edit.afterShotId, ...(newShotId ? { newShotId } : {}) }],
    });
  });

  it.each([
    ['a forward clip', { clipStartSec: 2 }, { clipStartSec: 2 }, { clipStartSec: 3 }],
    ['a reversed clip', { clipStartSec: 2, reverse: true }, { clipStartSec: 5, reverse: true }, { clipStartSec: 2, reverse: true }],
    ['a clip at twice its speed', { speedFps: 24 }, { speedFps: 24 }, { speedFps: 24, clipStartSec: 2 }],
    ['a shot with text', { textEffect: { text: 'Fog', startSec: 1.5, endSec: 3 } }, undefined,
      { clipStartSec: 1, textEffect: expect.objectContaining({ text: 'Fog', startSec: 0.5, endSec: 2 }) }],
  ])('gives the halves of %s what the shared split rule gives the page', async (_name, entry, first, second) => {
    const { read, edit } = await film({ shots: { pier: entry } });
    const before = await read();
    const res = await edit([{ op: 'split', shotId: 'pier', atSec: 1 }]);
    const after = await read();
    const made = splitFilmShot(SCRIPT, 'pier', 1);
    expect(after.finishing.shots).toEqual(splitShotFinishing(before.finishing.shots, filmShotSplit(shotOf(SCRIPT, 'pier'), made)));
    expect(after.finishing.revision).toBe(res.body.finishingRevision);
    expect(after.finishing.revision).not.toBe(before.finishing.revision);
    expect(after.finishing.shots).toEqual({ ...(first && { pier: first }), 'pier-2': second });
  });

  describe('of a shot whose frame moves (#28325)', () => {
    const push = { fit: 'crop', x: 50, y: 50, to: { x: 20, y: 40, zoom: 2 } };
    const pan = { fit: 'crop', x: 0, y: 50, zoom: 1.5, to: { x: 100, y: 50, zoom: 1.5 } };
    // `push` over the 10 seconds of the pier and the cabin, cut where the script cuts.
    const [pier, cabin] = splitFraming(push, 0.4);
    /** Expects the frame of `saved` to stand where `push` over the film's first `totalSec` seconds has it. */
    const expectPush = (saved, totalSec) => {
      const { scenes } = filmScript(saved.body);
      for (let sec = 0.25; sec < totalSec; sec += 0.5) {
        const { sceneId, startSec, endSec } = scenes.find((scene) => sec < scene.endSec);
        const at = framingAt(saved.finishing.shots[sceneId].framing, (sec - startSec) / (endSec - startSec));
        const wanted = framingAt(push, sec / totalSec);
        for (const key of ['x', 'y', 'zoom']) expect(at[key], `${key} at ${sec} s`).toBeCloseTo(wanted[key], 3);
      }
    };

    it('gives each half of a split its part of the move', async () => {
      const { read, edit } = await film({ shots: { pier: { framing: push } } });
      expect((await edit([{ op: 'split', shotId: 'pier', atSec: 1 }])).status).toBe(200);
      const saved = await read();
      expect([saved.finishing.shots.pier.framing.part, saved.finishing.shots['pier-2'].framing.part]).toEqual([{ from: 0, to: 0.25 }, { from: 0.25, to: 1 }]);
      expectPush(saved, 4);
    });

    it('makes one move of two that go on across the cut, and else keeps the one of the shot whose take plays', async () => {
      const merged = async (shots, edit, body) => {
        const made = await film({ shots, body });
        expect((await made.edit([{ op: 'merge', ...edit }])).status).toBe(200);
        return (await made.read()).finishing.shots[edit.shotId].framing;
      };
      const halves = { pier: { framing: pier }, cabin: { framing: cabin } };
      expect(await merged(halves, { shotId: 'pier', side: 'next' })).toEqual(push);
      expect(await merged(halves, { shotId: 'cabin', side: 'previous' })).toEqual(push);
      const other = { pier: { framing: push }, cabin: { framing: pan } };
      expect(await merged(other, { shotId: 'pier', side: 'next' })).toEqual(push);
      expect(await merged(other, { shotId: 'cabin', side: 'previous' })).toEqual(pan);
      expect(await merged(other, { shotId: 'pier', side: 'next' }, SCRIPT.replace(/\[\[TAKE (boat|still).*\n/g, ''))).toEqual(pan);
    });

    it('keeps the halves of one move together when the cut between them moves, and runs any other move over the new length', async () => {
      const edit = { op: 'move-cut', shotId: 'cabin', edge: 'start', atSec: 2 };
      const halves = await film({ shots: { pier: { framing: pier }, cabin: { framing: cabin } } });
      expect((await halves.edit([edit])).status).toBe(200);
      const saved = await halves.read();
      expect(filmScript(saved.body).scenes[1].startSec).toBe(2);
      expectPush(saved, 10);

      const own = await film({ shots: { pier: { framing: push }, cabin: { framing: pan } } });
      expect((await own.edit([edit])).status).toBe(200);
      const { pier: first, cabin: second } = (await own.read()).finishing.shots;
      expect([first.framing, second.framing]).toEqual([push, pan]);
    });
  });

  it('carries the sound that follows the shots, the cues and the 3D blocking with the cut, in one save and one event', async () => {
    const cue = { id: 'gull', role: 'effects', filename: 'gull.wav', label: 'Gull', offsetSec: 1, gain: 1, muted: false, anchorShotId: 'cabin', anchorAtSec: 4 };
    const { read, edit } = await film({ shots: { pier: { glitches: [{ atSec: 3, style: 'film-burn' }] } }, tracks: [followed([piece]), cue], previz: { cast: [], shots: { pier: blocked } } });
    const write = vi.spyOn(writersRoomStore(), 'writeWork');
    emitToOperators.mockClear();
    const res = await edit([
      { op: 'split', shotId: 'pier', atSec: 1 },
      { op: 'move-cut', shotId: 'cabin', edge: 'start', atSec: 3 },
    ]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const saved = await read();
    expect(filmScript(saved.body).scenes.map(({ sceneId, startSec }) => [sceneId, startSec])).toEqual([['pier', 0], ['pier-2', 1], ['cabin', 3], ['sea', 10]]);
    expect(saved.soundtrack.tracks[0].followShots.pieces).toEqual([
      piece, { ...piece, shotId: 'pier-2', inSec: 1, durationSec: 3, clipStartSec: 1 },
    ]);
    // The cabin starts a second earlier, so its cue waits a second longer.
    expect(saved.soundtrack.tracks[1]).toEqual({ ...cue, offsetSec: 2, anchorAtSec: 3 });
    expect(saved.soundtrack.revision).toBe(res.body.soundtrackRevision);
    expect(saved.finishing.shots['pier-2'].glitches).toEqual([{ atSec: 2, style: 'film-burn' }]);
    expect(saved.previz.shots.pier.camera.at(-1).position).toEqual([1, 2, 9]);
    expect(saved.previz.shots['pier-2'].camera.at(0).position).toEqual([1, 2, 9]);
    // The camera reaches x = 4 at 4 s, and the cut is now at 3 s.
    expect(saved.previz.shots['pier-2'].camera.at(-1)).toMatchObject({ at: 1, position: [3, 2, 9] });
    expect(write).toHaveBeenCalledTimes(1);
    const events = emitToOperators.mock.calls.filter(([channel]) => channel === 'writers-room:work-changed').map(([, event]) => event);
    expect(events).toEqual([{ workId: expect.any(String), draftId: saved.id, part: 'all' }]);
  });

  it('changes nothing when the third edit is refused, and names it', async () => {
    const { read, edit } = await film({ shots: { pier: { clipStartSec: 2 } }, tracks: [followed([piece])] });
    const before = await read();
    const res = await edit([{ op: 'split', shotId: 'pier', atSec: 1 }, { op: 'length', shotId: 'pier-2', seconds: 2 }, { op: 'split', shotId: 'pier-2', atSec: 1.95 }]);
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({
      code: 'SHOT_EDIT_REFUSED',
      error: 'Edit 3 (split, shot pier-2): Could not split shot pier-2. Each half must be at least 0.1 seconds. Nothing was changed.',
      context: { edit: 3, op: 'split', shotId: 'pier-2', rule: 'Could not split shot pier-2. Each half must be at least 0.1 seconds.' },
    });
    expect(await read()).toEqual(before);
  });

  it.each([
    [{ op: 'length', shotId: '2', seconds: 2 }, 'There is no shot `2`. Shot number 2 is `cabin`.'],
    [{ op: 'insert', afterShotId: 'gone', seconds: 2 }, 'There is no shot `gone`.'],
    [{ op: 'merge', shotId: 'sea', side: 'previous' }, 'Shot cabin is in another scene. Move it in Script first.'],
    [{ op: 'merge', shotId: 'sea', side: 'next' }, 'This is the last shot: there is no next shot.'],
    [{ op: 'move-cut', shotId: 'cabin', edge: 'start', atSec: 9.95 }, 'That cut could not be moved. Both shots must stay between 0.1 and 3600 seconds.'],
    [{ op: 'move-cut', shotId: 'pier', edge: 'start', atSec: 1 }, 'Shot pier is the first shot, so there is no cut at its start.'],
    [{ op: 'move', shotId: 'pier', afterShotId: 'pier' }, 'Shot pier cannot follow itself.'],
    [{ op: 'use-take', shotId: 'pier', filename: 'cabin.png' }, 'Shot pier has no take cabin.png.'],
  ])('says why it refuses %j', async (edit, rule) => {
    const { edit: send } = await film();
    const res = await send([edit]);
    expect(res.status).toBe(422);
    expect(res.body.context.rule).toBe(rule);
  });

  it('says that a shot cannot be split when its id leaves no room for the new one', async () => {
    const shotId = 'a'.repeat(127);
    const { edit } = await film({ body: `INT. ROOM\n\n${named(shotId)}` });
    const res = await edit([{ op: 'split', shotId, atSec: 1 }]);
    // The answer hides an id this long, as it could be a key.
    expect(res.body.context.rule).toMatch(/^The id of shot \S+ is too long to split it\. Give it a shorter one in Script\.$/);
  });

  it('refuses to edit a shot that has no note of its own', async () => {
    const { edit } = await film({ body: 'INT. ROOM\n\nOne.\n\nINT. HALL\n\nTwo.\n' });
    const rule = async (input) => (await edit([{ shotId: 'auto-1', ...input }])).body.context.rule;
    expect(await rule({ op: 'length', seconds: 2 })).toBe('Name shot auto-1 before changing its length.');
    expect(await rule({ op: 'split', atSec: 1 })).toBe('Name shot auto-1 before splitting it.');
    expect(await rule({ op: 'move-cut', edge: 'end', atSec: 2 })).toBe('Name both shots on this cut before moving it.');
    expect(await rule({ op: 'merge', side: 'next' })).toBe('Both shots need names before you can merge them.');
    expect(await rule({ op: 'move', afterShotId: 'auto-2' })).toBe('Name shots before reordering them on the timeline.');
  });

  it('never gives a new shot the id of one that left settings, blocking, a sound, a render or another version behind', async () => {
    const body = `INT. ROOM\n\n${['shot-1', 'shot-2', 'shot-3', 'shot-3-2', 'shot-3-3', 'shot-3-4', 'shot-3-5'].map(named).join('\n')}`;
    const { base, read, edit, save } = await film({
      body, shots: { 'shot-3': { mirror: true } }, previz: { cast: [], shots: { 'shot-3-2': blocked } },
      tracks: [{ id: 'gull', role: 'effects', filename: 'gull.wav', label: 'Gull', offsetSec: 0, gain: 1, muted: false, anchorShotId: 'shot-3-3', anchorAtSec: 6 }],
    });
    // The first version keeps all shots; the new one has two.
    await request(app).post(`${base}/versions`).send({});
    await save(`INT. ROOM\n\n${named('shot-1')}\n${named('shot-2')}`);
    const workId = base.split('/').pop();
    // A render that just finished can still be on its way into the script.
    jobs.list = [{ status: 'failed', params: { filmShot: { workId, shotId: 'shot-3-6' } } }, { status: 'completed', params: { filmShot: { workId, shotId: 'shot-3-7' } } }];
    const res = await edit([{ op: 'insert', afterShotId: 'shot-2', seconds: 2 }, { op: 'split', shotId: 'shot-2', atSec: 1 }]);
    expect(res.body.edits.map(({ newShotId }) => newShotId)).toEqual(['shot-3-8', 'shot-2-2']);
    const { finishing, previz } = await read();
    expect([finishing.shots, previz.shots].map((map) => Object.hasOwn(map, 'shot-3-8'))).toEqual([false, false]);
  });

  it('never gives a new shot the id of one that this list removed, or that a suggestion or an audio candidate still names', async () => {
    const cut = { op: 'remove', shotId: 'shot-3' };
    const add = { op: 'insert', afterShotId: 'shot-2', seconds: 2 };
    // What an add gets for an id, after `keep` stored something that names the third shot.
    const added = async (lists, keep = () => {}) => {
      const { base, edit } = await film({ body: `INT. ROOM\n\n${['shot-1', 'shot-2', 'shot-3'].map(named).join('\n')}` });
      const manifest = await getWork(base.split('/').pop());
      keep(manifest);
      await saveManifest(manifest.id, manifest);
      let made;
      for (const list of lists) made = (await edit(list)).body.edits;
      return made.at(-1).newShotId;
    };
    expect(await added([[cut, add]])).toBe('shot-3-2');
    // A later list has nothing to go by but what is stored.
    expect(await added([[cut], [add]])).toBe('shot-3');
    const suggestion = { id: 'f1', status: 'open', edit: { type: 'shot-settings', shotId: 'shot-3', set: { mirror: true } } };
    expect(await added([[cut], [add]], (work) => { work.directorReviews = [{ id: 'queued' }, { id: 'one', findings: [{ id: 'f0' }, suggestion] }]; })).toBe('shot-3-2');
    expect(await added([[cut], [add]], (work) => {
      work.drafts[0].audioCue = { revision: 'cue', candidate: { id: 'candidate', picture: [{ shotId: 'shot-2' }, { shotId: 'shot-3' }] } };
    })).toBe('shot-3-2');
  });

  it('keeps the list of linked ingredients that the script names, and leaves it when the Catalog cannot be read', async () => {
    const linked = { 'ing-boat': 'boat', 'ing-door': 'door' };
    catalog.scan = async (text) => Object.keys(linked).filter((id) => text.includes(`A ${linked[id]}`));
    const { read, edit } = await film();
    const ids = async () => (await read()).referencedIngredientIds;
    expect(await ids()).toEqual(['ing-boat', 'ing-door']);
    await edit([{ op: 'remove', shotId: 'pier' }]);
    expect(await ids()).toEqual(['ing-door']);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    catalog.scan = async () => { throw new Error('no database'); };
    expect((await edit([{ op: 'remove', shotId: 'cabin' }])).status).toBe(200);
    expect(await ids()).toEqual(['ing-door']);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('no database'));
  });

  it.each([
    ['settings', { shots: { cabin: { mirror: true } } }],
    ['blocking', { previz: { cast: [], shots: { cabin: blocked } } }],
  ])('does not give a shot the id of one removed in the same list or before that left %s', async (_what, saved) => {
    const { read, edit } = await film(saved);
    const split = { op: 'split', shotId: 'cabin', atSec: 1 };
    const cut = [split, { op: 'remove', shotId: 'cabin-2' }, { op: 'length', shotId: 'cabin', seconds: 6 }];
    const ids = async (edits) => (await edit(edits)).body.edits.flatMap(({ newShotId }) => newShotId ?? []);
    expect(await ids([...cut, split])).toEqual(['cabin-2', 'cabin-3']);
    expect(await ids([{ op: 'remove', shotId: 'cabin-3' }, { op: 'length', shotId: 'cabin', seconds: 6 }])).toEqual([]);
    expect(await ids([split])).toEqual(['cabin-4']);
    const { finishing, previz } = await read();
    expect(Object.keys(finishing?.shots ?? previz.shots)).toEqual(['cabin', 'cabin-2', 'cabin-3', 'cabin-4']);
  });

  it('lists a recording under the shot that plays at its time when a cut moves past it and back (#28737)', async () => {
    const body = '[[SHOT a 5s]]\nADA\nHello there.\n\n[[SHOT b 9s]]\nBEN\nGood night.\n';
    const cue = (id, anchorShotId, anchorAtSec, offsetSec) => ({
      id, role: 'voiceover', filename: `${id}.wav`, label: id, offsetSec, gain: 1, muted: false, durationSec: 1.5, anchorShotId, anchorAtSec,
    });
    // The bell was placed after the end of its shot, so it stays with that shot.
    const tracks = [cue('ada', 'a', 0, 1), cue('ben', 'b', 5, 0.4), { ...cue('bell', 'a', 0, 8), role: 'effects' }];
    const { read, edit } = await film({ body, tracks });
    const subtitles = ({ body: text, soundtrack }) => filmSubtitles(filmScript(text).scenes, { tracks: soundtrack.tracks, voices: {} }).text;
    const before = await read();
    expect(subtitles(before)).toMatch(/00:00:01,000 --> 00:00:02,500\nHello there\.\n\n2\n00:00:05,400 --> 00:00:06,900\nGood night\./);

    const cut = (atSec) => ({ op: 'move-cut', shotId: 'b', edge: 'start', atSec });
    expect((await edit([cut(7)])).status).toBe(200);
    expect((await read()).soundtrack.tracks).toEqual([tracks[0], { ...tracks[1], anchorShotId: 'a', anchorAtSec: 0, offsetSec: 5.4 }, tracks[2]]);
    expect((await edit([cut(5)])).status).toBe(200);
    const after = await read();
    expect([after.body, after.soundtrack.tracks, subtitles(after)]).toEqual([body, tracks, subtitles(before)]);
  });

  it('says what an edit could not keep', async () => {
    const { edit } = await film({ shots: { pier: { clipStartSec: 1 }, cabin: {} } });
    const body = (await edit([{ op: 'merge', shotId: 'pier', side: 'next' }])).body;
    expect(body.edits).toEqual([{ op: 'merge', shotId: 'pier' }]);
    const late = await film({ body: SCRIPT.replace('[[TAKE cabin.png]]', '[[TAKE boat.mp4]]'), shots: { cabin: { clipStartSec: 1 } } });
    expect((await late.edit([{ op: 'merge', shotId: 'cabin', side: 'previous' }])).body.edits)
      .toEqual([{ op: 'merge', shotId: 'cabin', notes: ['Its clip has no more footage, so it now plays 3 s earlier.'] }]);
  });

  it('refuses a stale script and a version that is not the active one, and applies to settings saved since', async () => {
    const { base, read, edit, save } = await film({ shots: { pier: { clipStartSec: 2 } } });
    const old = await read();
    const length = [{ op: 'length', shotId: 'pier', seconds: 2 }];
    await request(app).patch(`${base}/versions/${old.id}/finishing`).send({ shots: { pier: { mirror: true } } });
    expect((await edit([{ op: 'split', shotId: 'pier', atSec: 1 }])).status).toBe(200);
    expect((await read()).finishing.shots['pier-2']).toEqual({ clipStartSec: 3, mirror: true });
    expect(await edit(length, { contentHash: old.contentHash })).toMatchObject({ status: 409, body: { code: 'DRAFT_CONFLICT' } });
    await request(app).post(`${base}/versions`).send({});
    await save(SCRIPT);
    expect(await edit(length, { draftId: old.id })).toMatchObject({ status: 409, body: { code: 'DRAFT_CONFLICT' } });
  });

  it('saves nothing when no edit changes anything, and undoes the text when the record cannot be written', async () => {
    const { read, edit } = await film({ shots: { pier: { clipStartSec: 2 } } });
    const before = await read();
    const same = await edit([{ op: 'length', shotId: 'pier', seconds: 4 }]);
    expect(same.body).toMatchObject({ contentHash: before.contentHash, finishingRevision: before.finishing.revision, edits: [{ op: 'length', shotId: 'pier' }] });
    expect(await read()).toEqual(before);
    vi.spyOn(writersRoomStore(), 'writeWork').mockRejectedValue(new Error('disk full'));
    expect((await edit([{ op: 'length', shotId: 'pier', seconds: 2 }])).status).toBe(500);
    expect((await edit([{ op: 'split', shotId: 'pier', atSec: 2 }])).status).toBe(500);
    vi.restoreAllMocks();
    expect(await read()).toEqual(before);
  });

  it('refuses an edit after which the page could not save the settings again', async () => {
    const shots = Object.fromEntries(Array.from({ length: 499 }, (_, index) => [`old-${index}`, { mirror: true }]));
    const { edit } = await film({ shots: { ...shots, pier: { clipStartSec: 2 } } });
    const res = await edit([{ op: 'split', shotId: 'pier', atSec: 2 }]);
    expect(res.status).toBe(422);
    expect(res.body.context).toMatchObject({ edit: 1, shotId: 'pier', rule: 'The shot settings cannot be saved after this edit: At most 500 shots.' });
  });

  it('takes 1 to 50 known edits', () => {
    const contentHash = 'a'.repeat(64);
    const edits = (count) => Array.from({ length: count }, () => ({ op: 'remove', shotId: 'pier' }));
    const valid = (value) => filmShotEditsSchema.safeParse({ contentHash, edits: value }).success;
    expect([edits(0), edits(1), edits(50), edits(51)].map(valid)).toEqual([false, true, true, false]);
    expect(valid([{ op: 'remove', shotId: 'pier', seconds: 2 }])).toBe(false);
  });
});
