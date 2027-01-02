// The save of a Film slot fails, and another page saves that slot before Retry, a new edit or Undo (#28580). Each slot runs
// through its own hook, against a stand-in for the server that refuses a stale revision as the real one does.
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import useFilmFinishing from './useFilmFinishing.js';
import useFilmPreviz from './useFilmPreviz.js';
import useFilmSoundtrack from './useFilmSoundtrack.js';
import { restoreChanges } from './undo/settingChanges.js';
import { saveWritersRoomFinishing, saveWritersRoomPreviz, saveWritersRoomSoundtrack } from '../../services/apiFilm';
import toast from '../ui/Toast';

vi.mock('../../services/apiFilm', () => ({ saveWritersRoomFinishing: vi.fn(), saveWritersRoomPreviz: vi.fn(), saveWritersRoomSoundtrack: vi.fn(), renderFilmVoiceLines: vi.fn() }));
vi.mock('../../services/apiTracks', () => ({ uploadMusicLibraryFile: vi.fn() }));
vi.mock('../../hooks/useVideoAudioTrackLimit.js', () => ({ default: () => null }));
vi.mock('../ui/Toast', () => ({ default: Object.assign(vi.fn(), { error: vi.fn(() => 'toast-id'), dismiss: vi.fn() }) }));

const cue = (id, offsetSec) => ({ id, role: 'effects', filename: `${id}.wav`, label: id, offsetSec, gain: 1, muted: false, anchorShotId: 'pier', anchorAtSec: 0 });
const standing = (x) => [{ instanceId: 'i-ana', keys: [{ at: 0, position: [x, 0, 0], facingDegrees: 0 }] }];
const camera = (x) => [{ at: 0, position: [x, 2, 9], target: [0, 1, 0], focalLengthMm: 50 }];

// Each change is `[shot or cue, fields]`. `mine` is the edit whose save fails, and `next` the one after it.
const SLOTS = {
  finishing: {
    useSlot: useFilmFinishing,
    save: saveWritersRoomFinishing,
    stored: { filmLook: null, shots: { pier: { speedFps: 6 }, cabin: { clipVolume: 0.5 } } },
    entry: (slot, id) => slot.shots[id],
    change: (hook, id, fields) => hook.patchShot(id, fields),
    undo: (hook, changes) => hook.restoreFields(changes, 'undo'),
    mine: ['pier', { speedFps: 12 }],
    next: ['pier', { mirror: true }],
    elsewhere: { other: ['cabin', { clipVolume: 1 }], sameShot: ['pier', { transitionOut: 'fade' }], sameField: ['pier', { speedFps: 20 }] },
  },
  soundtrack: {
    useSlot: useFilmSoundtrack,
    save: saveWritersRoomSoundtrack,
    stored: { tracks: [cue('gull', 1), cue('bell', 2)] },
    entry: (slot, id) => slot.tracks.find((track) => track.id === id),
    change: (hook, id, fields) => hook.patch(id, fields),
    undo: (hook, changes) => hook.restoreFields(changes, 'undo'),
    mine: ['gull', { offsetSec: 3 }],
    next: ['gull', { muted: true }],
    elsewhere: { other: ['bell', { offsetSec: 4 }], sameShot: ['gull', { gain: 0.5 }], sameField: ['gull', { offsetSec: 5 }] },
  },
  previz: {
    useSlot: useFilmPreviz,
    save: saveWritersRoomPreviz,
    stored: { cast: [{ id: 'i-ana', name: 'Ana' }], shots: { pier: { camera: camera(0), blocking: standing(0) }, cabin: { blocking: standing(5) } } },
    entry: (slot, id) => slot.shots[id],
    change: (hook, id, fields) => hook.commit((previz) => ({ ...previz, shots: { ...previz.shots, [id]: { ...previz.shots[id], ...fields } } })),
    undo: (hook, changes) => hook.commit((previz) => ({ ...previz, shots: restoreChanges(previz.shots, changes, 'undo') })),
    mine: ['pier', { camera: camera(3) }],
    next: ['pier', { aimId: 'i-ana' }],
    elsewhere: { other: ['cabin', { blocking: standing(8) }], sameShot: ['pier', { blocking: standing(2) }], sameField: ['pier', { camera: camera(7) }] },
  },
};

/** The hook of one slot as the page runs it, and the slot on the server. */
function mount(name) {
  const { useSlot, save, stored, entry, change } = SLOTS[name];
  let revision = 0;
  const server = { ...structuredClone(stored), revision: 'r0' };
  const store = (slot) => {
    for (const key of Object.keys(server)) delete server[key];
    Object.assign(server, JSON.parse(JSON.stringify(slot)), { revision: `r${++revision}` });
  };
  save.mockReset().mockImplementation(async (_work, _draft, { baseRevision, baseContentHash: _hash, previz, ...slot }) => {
    if (baseRevision !== server.revision) throw Object.assign(new Error('Changed elsewhere.'), { status: 409 });
    store(previz ?? { ...(server.voices && { voices: server.voices }), ...slot });
    return structuredClone(server);
  });
  const work = () => ({ id: 'example', activeDraftVersionId: 'one', drafts: [{ id: 'one', contentHash: 'h0', [name]: structuredClone(server) }] });
  let setWork;
  const hook = renderHook(() => {
    const [current, set] = useState(work);
    setWork = set;
    return useSlot({ work: current, onChange: set, onConflict: () => set(work()) });
  });
  return {
    server,
    save,
    version: () => work().drafts[0],
    page: () => hook.result.current,
    /** What the page shows of the slot. */
    shown: () => (name === 'previz' ? hook.result.current.previz : hook.result.current),
    run: (step) => act(async () => { step(hook.result.current); }),
    edit: ([id, fields]) => act(async () => { change(hook.result.current, id, fields); }),
    failNext: () => save.mockRejectedValueOnce(Object.assign(new Error('Disk full'), { status: 500 })),
    /** Another page saves the slot. This one hears of it only with `arrive`. */
    changeElsewhere: (edit) => {
      const next = structuredClone(server);
      if (typeof edit === 'function') edit(next);
      else Object.assign(entry(next, edit[0]), edit[1]);
      store(next);
    },
    arrive: () => act(async () => { setWork(work()); }),
  };
}

const messages = () => toast.error.mock.calls.map(([message]) => message).filter((message) => typeof message === 'string');
const REFUSED = ['Changed elsewhere. The latest version is loaded; make your change again.'];

beforeEach(() => { toast.error.mockClear(); });

describe.each(Object.keys(SLOTS))('a failed save of %s when another page changed that slot', (name) => {
  const { stored, entry, undo, mine, next, elsewhere } = SLOTS[name];
  const [id, fields] = mine;
  const before = Object.fromEntries(Object.keys(fields).map((field) => [field, entry(stored, id)[field]]));
  const STEPS = {
    Retry: { step: (film) => film.run((page) => page.retry()), kept: [mine] },
    'a new edit': { step: (film) => film.edit(next), kept: [mine, next] },
    Undo: { step: (film) => film.run((page) => undo(page, { [id]: { before, after: fields } })), kept: [] },
  };
  const withChanges = (...changes) => {
    const slot = structuredClone(stored);
    for (const [target, values] of changes) Object.assign(entry(slot, target), values);
    return slot;
  };
  const fail = async (change) => {
    const film = mount(name);
    film.failNext();
    await film.edit(mine);
    expect(film.page().error).toBe('Disk full');
    film.changeElsewhere(change);
    return film;
  };
  const expectStored = (film, slot) => {
    expect(film.server).toEqual({ ...slot, revision: film.server.revision });
    expect(film.shown()).toMatchObject(slot);
    expect(film.page()).toMatchObject({ error: null, busy: false });
  };

  describe.each(Object.entries(STEPS))('%s', (_step, { step, kept }) => {
    it.each([['another shot or cue', elsewhere.other], ['another field of the same one', elsewhere.sameShot]])('keeps both changes when that was %s', async (_where, theirs) => {
      const film = await fail(theirs);
      await film.arrive();
      expect(film.shown()).toMatchObject(withChanges(theirs, mine));
      expect(film.page().error).toBe('Disk full');
      await step(film);
      expectStored(film, withChanges(theirs, ...kept));
      expect(messages()).toEqual([]);
    });
  });

  it.each(['Retry', 'a new edit'])('keeps the other change of the same field on %s, and says so', async (step) => {
    const film = await fail(elsewhere.sameField);
    await film.arrive();
    expect(film.shown()).toMatchObject(withChanges(mine));
    await STEPS[step].step(film);
    expectStored(film, withChanges(elsewhere.sameField));
    expect(messages()).toEqual(REFUSED);
  });

  it('keeps the other change of the same field on Undo, which leaves nothing to refuse', async () => {
    const film = await fail(elsewhere.sameField);
    await film.arrive();
    await STEPS.Undo.step(film);
    expectStored(film, withChanges(elsewhere.sameField));
    expect(messages()).toEqual([]);
  });

  it.each(Object.keys(STEPS))('sends %s with the revision it was made on when the other change has not arrived, and says why it was refused', async (step) => {
    const film = await fail(elsewhere.other);
    await STEPS[step].step(film);
    expect(film.save).toHaveBeenLastCalledWith('example', 'one', expect.objectContaining({ baseRevision: 'r0' }), expect.anything());
    expectStored(film, withChanges(elsewhere.other));
    expect(messages()).toEqual(REFUSED);
  });

  it('counts an edit that was saved before the failed one as stored, not as part of it', async () => {
    const film = mount(name);
    await film.run((page) => {
      SLOTS[name].change(page, ...mine);
      SLOTS[name].change(page, ...next);
      film.save.mockRejectedValueOnce(new Error('Disk full'));
    });
    // The first save was on its way already, so the second one failed.
    expect(film.server).toEqual({ ...withChanges(mine), revision: 'r1' });
    film.changeElsewhere(elsewhere.sameField);
    await film.arrive();
    await film.run((page) => page.retry());
    expectStored(film, withChanges(elsewhere.sameField, next));
    expect(messages()).toEqual([]);
  });

  it('retries on what another page saved after an earlier Retry failed too', async () => {
    const film = await fail(elsewhere.other);
    await film.arrive();
    film.failNext();
    await film.run((page) => page.retry());
    expect(film.page().error).toBe('Disk full');
    film.changeElsewhere(elsewhere.sameShot);
    await film.arrive();
    await film.run((page) => page.retry());
    expectStored(film, withChanges(elsewhere.other, elsewhere.sameShot, mine));
  });
});

describe('a version that is saved while it is not on screen', () => {
  const clean = (film, edit) => film.run((page) => { film.cleaned = page.versions.editStored(film.version(), edit); });
  const mirror = (shots) => ({ ...shots, cabin: { ...shots.cabin, mirror: true } });

  it('takes the waiting edit along on what another page saved', async () => {
    const film = mount('finishing');
    film.failNext();
    await film.edit(['pier', { speedFps: 12 }]);
    film.changeElsewhere(['cabin', { clipVolume: 1 }]);
    await clean(film, mirror);
    expect(film.server.shots).toEqual({ pier: { speedFps: 12 }, cabin: { clipVolume: 1, mirror: true } });
    expect(film.page()).toMatchObject({ error: null, busy: false });
  });

  it('is not saved over a change of the same setting, and the waiting edit keeps its Retry', async () => {
    const film = mount('finishing');
    film.failNext();
    await film.edit(['pier', { speedFps: 12 }]);
    film.changeElsewhere(['pier', { speedFps: 20 }]);
    await clean(film, mirror);
    expect(await film.cleaned).toBeNull();
    expect(film.server.shots.pier).toEqual({ speedFps: 20 });
    expect(film.page().error).toBe('Disk full');
  });

  it('keeps what it saved when the version is opened and edited meanwhile', async () => {
    const film = mount('finishing');
    let finish;
    const answer = film.save.getMockImplementation();
    film.save.mockImplementationOnce(async (...args) => { await new Promise((resolve) => { finish = resolve; }); return answer(...args); });
    await clean(film, mirror);
    await film.edit(['pier', { speedFps: 12 }]);
    await act(async () => { finish(); });
    expect(film.server.shots).toEqual({ pier: { speedFps: 12 }, cabin: { clipVolume: 0.5, mirror: true } });
    expect(film.shown().shots).toEqual(film.server.shots);
    expect(messages()).toEqual([]);
  });
});
