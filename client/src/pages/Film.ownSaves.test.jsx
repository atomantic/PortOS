// The page shows its own saves from their replies and reads only the settings of the version on screen (#28455). These run the
// page against a stand-in for the server that has two versions, refuses a stale revision and announces each save.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, waitFor } from '@testing-library/react';
import { answerSlotsFor, draft, open, settleFilm, slotsSaved, socketListeners, switchVersion } from '../test/filmPageMocks.jsx';
import { getWritersRoomWork, saveWritersRoomDraft, setWritersRoomActiveDraft } from '../services/apiWritersRoom.js';
import { saveWritersRoomFinishing, saveWritersRoomPreviz, saveWritersRoomSoundtrack } from '../services/apiFilm.js';
import socket from '../services/socket';
import toast from '../components/ui/Toast';

// The editor the page renders: what it was given each time, by version.
const editor = vi.hoisted(() => ({ props: null, shown: [] }));
vi.mock('../components/film/FilmWorkspace', () => ({ default: (props) => {
  editor.props = props;
  editor.shown.push({ version: props.activeDraftId, body: props.body, finishing: props.finishing.shots, soundtrack: props.soundtrack.tracks, previz: props.previz.previz });
  return null;
} }));

const SCRIPT = draft.activeDraftBody;
const cue = (gain) => ({ id: 'gull', role: 'effects', filename: 'gull.wav', label: 'Gull', offsetSec: 1, gain, muted: false });
const standing = (x) => [{ instanceId: 'i-ana', keys: [{ at: 0, position: [x, 0, 0], facingDegrees: 0 }] }];
const settings = (id, n) => ({
  finishing: { revision: `f-${id}`, filmLook: null, shots: { pier: { clipStartSec: n } } },
  soundtrack: { revision: `s-${id}`, tracks: [cue(n / 10)] },
  previz: { revision: `p-${id}`, cast: [{ id: 'i-ana', name: 'Ana' }], shots: { pier: { blocking: standing(n) } } },
});

let film;
let revision;
let old; // A server from before this change: it knows no tab name and no `slotsFor`, and sends a second event for each save.
let reads;
let expectedErrors;
const version = (id = film.active) => film.versions.find((item) => item.id === id);
const work = () => structuredClone({ ...draft, activeDraftVersionId: film.active, activeDraftBody: version().body, drafts: film.versions.map(({ body: _body, ...row }) => row) });
const announce = (draftId, part, origin) => {
  const send = (payload) => (socketListeners.get('writers-room:work-changed') ?? []).forEach((handler) => handler({ workId: 'example', ...payload }));
  if (old) send({ draftId: null, part: 'all' });
  send({ draftId, part, ...(origin && !old ? { origin } : {}) });
};
const tabOf = (options) => options.headers?.['X-PortOS-Origin'];
const refuse = () => Object.assign(new Error('Changed elsewhere.'), { status: 409 });
const storeSlot = (slot, draftId, value, origin) => {
  version(draftId)[slot] = { ...structuredClone(value), revision: `r${++revision}` };
  announce(draftId, slot, origin);
  return structuredClone(version(draftId)[slot]);
};
const saveSlot = (slot, read = (sent) => sent) => async (_id, draftId, { baseRevision, ...sent }, options) => {
  if (version(draftId)[slot].revision !== baseRevision) throw refuse();
  return storeSlot(slot, draftId, read(sent), tabOf(options));
};
const storeText = (body, origin) => {
  Object.assign(version(), { body, contentHash: `r${++revision}` });
  announce(film.active, 'body', origin);
};
/** Another tab changes a setting of the version on screen. */
const otherTab = (slot, change) => act(async () => {
  const next = structuredClone(version()[slot]);
  change(next);
  storeSlot(slot, film.active, next, 'tab-b');
});

const SLOTS = {
  finishing: { edit: (props) => props.finishing.patchShot('pier', { speedFps: 12 }), stored: () => version().finishing.shots.pier.speedFps, is: 12 },
  soundtrack: { edit: (props) => props.soundtrack.patch('gull', { muted: true }), stored: () => version().soundtrack.tracks[0].muted, is: true },
  previz: { edit: (props) => props.previz.commit((state) => ({ ...state, shots: { pier: { blocking: standing(9) } } })), stored: () => version().previz.shots.pier.blocking, is: standing(9) },
};
const edit = (run) => act(async () => { run(editor.props); });
const changeText = async (text) => { await edit((props) => props.onChange(text)); await edit((props) => props.onSave()); };
const settled = async () => { await slotsSaved(); await settleFilm(); };
const shown = () => editor.shown.at(-1);
const expectShown = ({ finishing, soundtrack, previz }) => expect(shown()).toMatchObject({
  finishing: finishing.shots, soundtrack: soundtrack.tracks, previz: { cast: previz.cast, shots: previz.shots },
});

const openPage = async () => {
  open('/film/example');
  await waitFor(() => expect(editor.props).not.toBeNull());
  await settleFilm();
  reads = getWritersRoomWork.mock.calls.length;
};
const readsSince = () => getWritersRoomWork.mock.calls.length - reads;

beforeEach(() => {
  revision = 0;
  old = false;
  expectedErrors = [];
  editor.props = null;
  editor.shown = [];
  socket.id = 'tab-a';
  film = { active: 'one', versions: [
    { id: 'one', label: 'First', body: SCRIPT, contentHash: 'h1', ...settings('one', 1) },
    { id: 'two', label: 'Second', body: SCRIPT.replace('A boat drifts.', 'A boat sinks.'), contentHash: 'h2', ...settings('two', 2) },
  ] };
  const answer = ({ slotsFor } = {}) => answerSlotsFor(work(), old ? undefined : slotsFor);
  getWritersRoomWork.mockImplementation(async (_id, options) => answer(options));
  setWritersRoomActiveDraft.mockImplementation(async (_id, draftId, options) => {
    film.active = draftId;
    announce(draftId, 'body');
    return answer(options);
  });
  saveWritersRoomDraft.mockImplementation(async (_id, body, { baseDraft, ...options }) => {
    if (baseDraft.id !== film.active || baseDraft.contentHash !== version().contentHash) throw refuse();
    storeText(body, tabOf(options));
    return work();
  });
  saveWritersRoomFinishing.mockImplementation(saveSlot('finishing'));
  saveWritersRoomSoundtrack.mockImplementation(saveSlot('soundtrack'));
  saveWritersRoomPreviz.mockImplementation(saveSlot('previz', ({ previz }) => previz));
  vi.spyOn(toast, 'error');
});
afterEach(() => {
  const errors = toast.error.mock.calls.map(([message]) => message).filter((message) => typeof message === 'string');
  cleanup();
  delete socket.id;
  vi.restoreAllMocks();
  for (const mock of [getWritersRoomWork, saveWritersRoomDraft, setWritersRoomActiveDraft, saveWritersRoomFinishing, saveWritersRoomSoundtrack, saveWritersRoomPreviz]) mock.mockReset();
  expect(errors).toEqual(expectedErrors);
});

describe.each([['this server', false], ['a server from before the change', true]])('Film on %s', (_name, before) => {
  beforeEach(() => { old = before; });

  it('has the effects, the soundtrack and the blocking of a version when its editor opens, there and back', async () => {
    await openPage();
    await edit(SLOTS.finishing.edit);
    await settled();
    for (const [label, id] of [['Second', 'two'], ['First', 'one']]) {
      editor.shown = [];
      switchVersion(label);
      await waitFor(() => expect(shown()?.version).toBe(id));
      await settled();
      expectShown(version(id));
      const { finishing, soundtrack, previz } = shown();
      // From its first render: an edit made on empty settings would replace the stored ones.
      for (const item of editor.shown.filter((entry) => entry.version === id)) expect(item).toMatchObject({ finishing, soundtrack, previz });
    }
    expect(shown().finishing.pier).toEqual({ clipStartSec: 1, speedFps: 12 });
  });

  it.each(Object.keys(SLOTS))('saves %s again after its own save, and follows another tab', async (slot) => {
    const { edit: change, stored, is } = SLOTS[slot];
    await openPage();
    await edit(change);
    await settled();
    expect(stored()).toEqual(is);
    await otherTab(slot, (next) => {
      if (slot === 'finishing') next.shots.cabin = { mirror: true };
      if (slot === 'soundtrack') next.tracks[0].gain = 0.7;
      if (slot === 'previz') next.shots.cabin = { blocking: standing(4) };
    });
    await settled();
    expectShown(version());
    await edit(slot === 'finishing' ? (props) => props.finishing.patchShot('pier', { mirror: true })
      : slot === 'soundtrack' ? (props) => props.soundtrack.patch('gull', { label: 'Bird' })
        : (props) => props.previz.commit((state) => ({ ...state, cast: [{ id: 'i-ana', name: 'Ann' }] })));
    await settled();
    expectShown(version());
    expect(stored()).toEqual(is);
  });
});

describe('Film after its own saves', () => {
  it('reads the work once to open it, with the settings of the version that opens', async () => {
    await openPage();
    expect(getWritersRoomWork.mock.calls).toEqual([['example', expect.objectContaining({ slotsFor: 'active' })]]);
  });

  it('reads nothing for a save of any part, while another tab gets an event with the name of this one', async () => {
    await openPage();
    const events = [];
    socketListeners.get('writers-room:work-changed').push((payload) => events.push(payload));
    for (const { edit: change } of Object.values(SLOTS)) {
      await edit(change);
      await settled();
    }
    await changeText(`${SCRIPT}\nEnd.`);
    await settled();
    expect(version().body).toBe(`${SCRIPT}\nEnd.`);
    expect(events).toEqual(['finishing', 'soundtrack', 'previz', 'body'].map((part) => ({ workId: 'example', draftId: 'one', part, origin: 'tab-a' })));
    expect(readsSince()).toBe(0);
    expectShown(version());
  });

  it('shows a take that the server files right after the page saved the script', async () => {
    await openPage();
    const answer = saveWritersRoomDraft.getMockImplementation();
    const take = '[[TAKE late.mp4]]';
    saveWritersRoomDraft.mockImplementationOnce(async (...args) => {
      const reply = await answer(...args);
      storeText(version().body.replace('[[TAKE test.mp4 | Motion]]', `[[TAKE test.mp4 | Motion]]\n${take}`));
      return reply;
    });
    await changeText(`${SCRIPT}\nEnd.`);
    await waitFor(() => expect(shown().body).toContain(take));
    expect(shown().body).toContain('End.');
    expect(readsSince()).toBe(1);
  });

  it('keeps a setting that was saved while the script was, when the reply for the script comes last', async () => {
    await openPage();
    const answer = saveWritersRoomDraft.getMockImplementation();
    let arrive;
    saveWritersRoomDraft.mockImplementationOnce(async (...args) => {
      const reply = await answer(...args);
      await new Promise((resolve) => { arrive = resolve; });
      return reply;
    });
    await changeText(`${SCRIPT}\nEnd.`);
    await edit(SLOTS.finishing.edit);
    await waitFor(() => expect(SLOTS.finishing.stored()).toBe(12));
    await act(async () => { arrive(); });
    await settled();
    expectShown(version());
    await edit((props) => props.finishing.patchShot('pier', { mirror: true }));
    await settled();
    expect(version().finishing.shots.pier).toEqual({ clipStartSec: 1, speedFps: 12, mirror: true });
  });

  it('keeps the saved script when a read that began before the save answers after it', async () => {
    await openPage();
    let arrive;
    const before = work();
    getWritersRoomWork.mockImplementationOnce(() => new Promise((resolve) => { arrive = () => resolve(before); }));
    await otherTab('finishing', (next) => { next.shots.cabin = { mirror: true }; });
    await changeText(`${SCRIPT}\nEnd.`);
    await act(async () => { arrive(); });
    await settled();
    expect(shown().body).toBe(`${SCRIPT}\nEnd.`);
    expectShown(version());
  });

  it('reads a save that was stored although its answer was lost, so Retry is not refused', async () => {
    await openPage();
    const answer = saveWritersRoomFinishing.getMockImplementation();
    saveWritersRoomFinishing.mockImplementationOnce(async (...args) => { await answer(...args); throw new Error('Offline'); });
    await edit(SLOTS.finishing.edit);
    await waitFor(() => expect(editor.props.finishing.error).toBe('Offline'));
    await settleFilm();
    await edit((props) => props.finishing.retry());
    await settled();
    expect(editor.props.finishing.error).toBeNull();
    expect(shown().finishing.pier).toEqual({ clipStartSec: 1, speedFps: 12 });
  });

  describe('when the read for another tab failed', () => {
    const REFUSED = ['The latest version is loaded; make your change again.',
      'The latest version could not be loaded. Reload the page, then make your change again.'].map((next) => `Changed elsewhere. ${next}`);
    const openStale = async () => {
      await openPage();
      getWritersRoomWork.mockRejectedValueOnce(new Error('Offline'));
      await otherTab('finishing', (next) => { next.shots.cabin = { mirror: true }; });
      await settled();
      expect(shown().finishing).not.toHaveProperty('cabin');
    };
    // A reply that takes time, or the page never shows that it saves.
    const slowly = (mock) => {
      const answer = mock.getMockImplementation();
      mock.mockImplementationOnce(async (...args) => { await new Promise((resolve) => { setTimeout(resolve, 20); }); return answer(...args); });
    };

    it('reads it after the next save of this page, so a change of the same settings is stored', async () => {
      await openStale();
      slowly(saveWritersRoomSoundtrack);
      await edit(SLOTS.soundtrack.edit);
      await waitFor(() => expect(shown().finishing.cabin).toEqual({ mirror: true }));
      await edit(SLOTS.finishing.edit);
      await settled();
      expect(version().finishing.shots).toEqual({ pier: { clipStartSec: 1, speedFps: 12 }, cabin: { mirror: true } });
      expectShown(version());
    });

    it('corrects the message of a refused save when the latest version could not be read either', async () => {
      await openStale();
      slowly(saveWritersRoomFinishing);
      getWritersRoomWork.mockRejectedValueOnce(new Error('Offline'));
      expectedErrors = REFUSED;
      await edit(SLOTS.finishing.edit);
      await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(2));
      // The second message takes the place of the first.
      expect(toast.error.mock.calls[1][1].id).toBe(toast.error.mock.results[0].value);
      expect(shown().finishing).not.toHaveProperty('cabin');
      slowly(saveWritersRoomSoundtrack);
      await edit(SLOTS.soundtrack.edit);
      await waitFor(() => expect(shown().finishing.cabin).toEqual({ mirror: true }));
      expectShown(version());
    });
  });

  it('retries a change of a version that was left on what another tab saved there since', async () => {
    await openPage();
    saveWritersRoomFinishing.mockRejectedValueOnce(new Error('Offline'));
    await edit(SLOTS.finishing.edit);
    await waitFor(() => expect(editor.props.finishing.error).toBe('Offline'));
    const retry = toast.error.mock.calls.findLast(([message]) => typeof message === 'function')[0]({ id: 'retry' }).props.children[1].props.onClick;
    // A failed setting holds the version list, so the other tab opens the second version, and this page follows it.
    await act(async () => { film.active = 'two'; announce('two', 'body'); });
    await waitFor(() => expect(shown().version).toBe('two'));
    await act(async () => { storeSlot('finishing', 'one', { ...version('one').finishing, shots: { pier: { clipStartSec: 1 }, cabin: { mirror: true } } }, 'tab-b'); });
    await act(async () => { retry(); });
    await waitFor(() => expect(version('one').finishing.shots).toEqual({ pier: { clipStartSec: 1, speedFps: 12 }, cabin: { mirror: true } }));
    expectShown(version('two'));
  });
});
