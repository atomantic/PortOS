// A split, a merge or a moved cut saves shot settings at once while its script can wait. When the saved script changes elsewhere
// meanwhile, each version must end with the settings of its own script, whatever the director then chooses, and no setting may
// be lost on the way. These follow each choice against a stand-in for the server's versions, which refuses a stale base.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { allDraftsLink, draft, editFullText, editShot, fullScreenplay, keepEditing, openFilm, pushWorkChanged, saveScript, saveScriptButton, settleFilm, slotsSaved } from '../test/filmPageMocks.jsx';
import { getWritersRoomWork, saveWritersRoomDraft, snapshotWritersRoomDraft } from '../services/apiWritersRoom.js';
import { buildFilmFollowShots, saveWritersRoomFinishing, saveWritersRoomPreviz, saveWritersRoomSoundtrack } from '../services/apiFilm.js';
import { filmScript, stableFilmShotIds } from '../lib/filmScript.js';
import { splitFilmPrevizShot } from '../../../server/lib/film/filmPreviz.js';
import toast from '../components/ui/Toast';

const timeline = vi.hoisted(() => ({ props: null }));
vi.mock('../components/musicVideo/shot/ShotTimeline', () => ({ default: (props) => { timeline.props = props; return null; } }));

// Both shots are video shots of one scene, so each edit below applies to them.
const SCRIPT = draft.activeDraftBody.replace('[[TAKE pier.png | Frame]]\n', '').replace('INT. CABIN - DAY\n\n', '')
  .replace('A door opens.', '[[TAKE cabin.mp4]]\nA door opens.');
const ELSEWHERE = SCRIPT.replace('Come in.', 'Come in now.');
const SHOTS = {
  pier: { transitionIn: 'glitch', transitionOut: 'fade', endFrame: 'end.png', clipStartSec: 1, glitches: [{ atSec: 1, style: 'glitch' }, { atSec: 3, style: 'glitch' }] },
  cabin: { clipStartSec: 2, transitionOut: 'flash' },
};

const LEFT = 'Draft 1 could not be saved. It may still have the shot settings that go with your own text.';

let film;
let revision;
const requests = [];
const nextRevision = () => `r${++revision}`;
const version = (id = film.active) => film.versions.find((item) => item.id === id);
const shotsOf = (id) => version(id).finishing.shots;
const work = () => structuredClone({
  ...draft, activeDraftVersionId: film.active, activeDraftBody: version().body, ...(film.textPending ? { activeDraftTextPending: true } : {}),
  drafts: film.versions.map(({ body: _body, ...row }) => row),
});
const refuse = (message, code) => Object.assign(new Error(message), { status: 409, code });
const checkBase = ({ baseDraft }) => {
  if (baseDraft.id !== film.active || baseDraft.contentHash !== version().contentHash) throw refuse('Changed elsewhere', 'DRAFT_CONFLICT');
};
const storeText = (body) => Object.assign(version(), { body, contentHash: nextRevision() });
/** Another page changes the saved shot settings of version `id`. */
const storeShots = (id, change) => { change(shotsOf(id)); version(id).finishing.revision = nextRevision(); };
/** A new active version with the text and settings of the active one, as the server makes it. */
const copyVersion = () => {
  const id = ['one', 'two', 'three', 'four'][film.versions.length];
  film.versions.push({ ...structuredClone(version()), id, label: `Draft ${film.versions.length + 1}` });
  film.active = id;
};
const saveSlot = (slot, read = (sent) => sent) => async (_id, draftId, { baseRevision, ...sent }) => {
  requests.push(`${slot} ${draftId}`);
  const target = version(draftId);
  if ((target[slot]?.revision ?? null) !== baseRevision) throw refuse(`Stale ${slot}`);
  target[slot] = { ...structuredClone(read(sent, target)), revision: nextRevision() };
  return structuredClone(target[slot]);
};

function serve({ shots = SHOTS, previz, tracks } = {}) {
  revision = 0;
  film = { active: 'one', versions: [{
    id: 'one', label: 'Draft 1', body: SCRIPT, contentHash: 'h0', finishing: { revision: 'f0', filmLook: null, shots: structuredClone(shots) },
    ...(previz ? { previz } : {}), ...(tracks ? { soundtrack: { revision: 's0', tracks } } : {}),
  }] };
  getWritersRoomWork.mockImplementation(async () => work());
  saveWritersRoomDraft.mockImplementation(async (_id, body, options) => {
    requests.push('script');
    checkBase(options);
    film.textPending = false;
    storeText(body);
    return work();
  });
  snapshotWritersRoomDraft.mockImplementation(async (_id, _label, options) => {
    requests.push('copy');
    checkBase(options);
    copyVersion();
    return work();
  });
  saveWritersRoomFinishing.mockImplementation(saveSlot('finishing'));
  saveWritersRoomSoundtrack.mockImplementation(saveSlot('soundtrack'));
  saveWritersRoomPreviz.mockImplementation(saveSlot('previz', ({ previz, baseContentHash }, target) => {
    const ids = stableFilmShotIds(filmScript(target.body).scenes);
    if (baseContentHash !== target.contentHash || Object.keys(previz.shots).some((id) => !ids.has(id))) throw refuse('Blocking of another script');
    return previz;
  }));
  buildFilmFollowShots.mockResolvedValue({ tracks: [] });
}
const offline = async () => { throw new Error('Offline'); };
/** Stored, but the answer does not arrive. */
const lost = async (save) => { await save(); return offline(); };
/** The next finishing saves of version `id` go as `ways` say, in turn. */
const nextFinishing = (id, ...ways) => {
  const answer = saveWritersRoomFinishing.getMockImplementation();
  saveWritersRoomFinishing.mockImplementation(async (...args) => {
    const way = args[1] === id ? ways.shift() : undefined;
    return way ? way(() => answer(...args)) : answer(...args);
  });
};

const edit = (run) => act(async () => { run(timeline.props); });
const split = (props) => props.onSplitShot('pier', 2);
const mergeNext = (props) => props.shotActions.find((action) => action.id === 'merge-next').onSelect();
const fadeSecondHalf = (props) => props.onEditShot('pier-2', { transitionIn: 'flash' });
const key = (init) => act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true, ...init })); });
const undo = () => key();
const redo = () => key({ shiftKey: true });
const settled = async () => { await slotsSaved(); await settleFilm(); };
const press = async (name) => {
  const button = await screen.findByRole('button', { name });
  await waitFor(() => expect(button).toBeEnabled());
  await act(async () => { fireEvent.click(button); });
};
/** Retry in the message of the last failed settings save. */
const retry = () => act(async () => {
  const [content] = toast.error.mock.calls.findLast(([message]) => typeof message === 'function');
  content({ id: 'example' }).props.children[1].props.onClick();
});
const type = (text) => fireEvent.change(editShot(), { target: { value: text } });

/**
 * Opens the film, types, and makes each edit. Returns the shot settings they left; none of it is in the saved script.
 * `before` runs in another tab first, which this page has not heard of.
 */
async function openWaiting(edits, { before, ...options } = {}) {
  serve(options);
  await openFilm(undefined, '/film/example/script/pier');
  before?.();
  type('A boat sails.');
  for (const run of edits) await edit(run);
  await settleFilm();
  expect(version('one').body).toBe(SCRIPT);
  return structuredClone(shotsOf('one'));
}
/** The saved script changes in another tab, of this version or of the one that `before` made active there. */
const changeElsewhere = async (before = () => {}, text = ELSEWHERE) => {
  before();
  storeText(text);
  await pushWorkChanged({ draftId: film.active, part: 'body' });
  await screen.findByRole('button', { name: 'Compare' });
};
const choose = async (name) => {
  await press('Compare');
  requests.length = 0;
  await press(name);
};
const keepBoth = () => choose('Keep both: save mine as a new version');
const reload = () => press('Reload (discard mine)');
const askToLeave = () => act(async () => { fireEvent.click(allDraftsLink()); });
const discard = async () => { await askToLeave(); await press('Discard'); };

describe('Film shot settings after the script changed elsewhere (#28448)', () => {
  let expectedErrors;
  const errors = () => toast.error.mock.calls.map(([message]) => message).filter((message) => typeof message === 'string');
  beforeEach(() => { expectedErrors = []; vi.spyOn(toast, 'error'); });
  afterEach(() => {
    const raised = errors();
    cleanup();
    vi.restoreAllMocks();
    for (const mock of [getWritersRoomWork, saveWritersRoomDraft, snapshotWritersRoomDraft, saveWritersRoomFinishing, saveWritersRoomPreviz, saveWritersRoomSoundtrack]) mock.mockReset();
    // Last, so that a failure here leaves nothing behind for the next test.
    expect(raised).toEqual(expectedErrors);
  });
  const expectVersion = (id, text, shots) => {
    expect(version(id).body).toContain(text);
    expect(shotsOf(id)).toEqual(shots);
  };
  const expectShots = (id, shots) => waitFor(() => expect(shotsOf(id)).toEqual(shots));
  const expectError = async (...messages) => {
    expectedErrors = messages;
    await waitFor(() => expect(errors()).toEqual(messages));
  };
  const expectBothKept = async (mine) => {
    await waitFor(() => expect(version('two')?.body).toContain('A boat sails.'));
    await expectShots('one', SHOTS);
    await settled();
    expectVersion('one', 'Come in now.', SHOTS);
    expectVersion('two', 'A boat sails.', mine);
  };

  describe.each([
    ['a split', [split]],
    ['a split and a setting of its second half', [split, fadeSecondHalf]],
    ['a fade put back by hand on the first half of a split', [split, (props) => props.onEditShot('pier', { transitionOut: 'fade' })]],
    ['a split merged back after a setting of its second half', [split, fadeSecondHalf, mergeNext]],
    ['a merge', [mergeNext]],
    ['a moved cut', [(props) => props.onMoveCut('pier', 'end', 3)]],
  ])('with %s waiting', (_name, edits) => {
    it('Keep both leaves the older version its settings and gives the new one mine', async () => {
      const mine = await openWaiting(edits);
      await changeElsewhere();
      await keepBoth();
      await expectBothKept(mine);
      expect(saveScriptButton()).not.toBeInTheDocument();
      // The older version is touched only once the new one has everything.
      expect(requests).toEqual(['copy', 'script', 'finishing one']);
    });

    it('Reload leaves the version the settings of its script', async () => {
      await openWaiting(edits);
      await changeElsewhere();
      await reload();
      await settled();
      expectVersion('one', 'Come in now.', SHOTS);
    });

    it('Discard leaves the version the settings of its script', async () => {
      await openWaiting(edits);
      await changeElsewhere();
      await discard();
      await expectShots('one', SHOTS);
      expect(version('one').body).toBe(ELSEWHERE);
    });
  });

  it('makes no settings request when only the text was changed', async () => {
    await openWaiting([]);
    await changeElsewhere();
    await keepBoth();
    await settled();
    expect(requests).toEqual(['copy', 'script']);
  });

  it('keeps my settings with my text when it replaces a text that has not arrived', async () => {
    const mine = await openWaiting([split]);
    film.textPending = true;
    await pushWorkChanged({ draftId: 'one', part: 'body' });
    requests.length = 0;
    await press('Save my text anyway');
    await settled();
    expectVersion('one', 'A boat sails.', mine);
    expect(requests).toEqual(['script']);
  });

  it('drops the settings of a typed shot with its text, and keeps those a removed shot left', async () => {
    const gone = { mirror: true };
    serve({ shots: { ...SHOTS, gone } });
    await openFilm(undefined, '/film/example/script');
    editFullText();
    fireEvent.change(fullScreenplay(), { target: { value: `${SCRIPT}\n\n[[SHOT gone 3s]]\nA gull.\n\n[[SHOT quay 3s]]\nA rope.` } });
    await edit((props) => props.onEditShot('quay', { transitionOut: 'fade' }));
    await waitFor(() => expect(shotsOf('one')).toHaveProperty('quay'));
    await discard();
    await expectShots('one', { ...SHOTS, gone });
  });

  it('keeps the whole 3D blocking on the older version and splits it on the new one', async () => {
    const shot = { set: { kind: 'builtin', id: 'floor' }, blocking: [], camera: [
      { at: 0, position: [0, 2, 9], target: [0, 1, 0], focalLengthMm: 50 }, { at: 1, position: [8, 2, 9], target: [0, 1, 0], focalLengthMm: 50 },
    ] };
    const previz = { revision: 'p0', cast: [], shots: { pier: shot } };
    const mine = await openWaiting([split], { previz });
    await changeElsewhere();
    await keepBoth();
    await expectBothKept(mine);
    await waitFor(() => expect(version('two').previz.shots).toEqual(splitFilmPrevizShot(previz, 'pier', 'pier-2', 0.5).shots));
    await settled();
    expect(version('one').previz.shots).toEqual({ pier: shot });
  });

  describe('with a track that follows shots', () => {
    const followShots = { pieces: [{ shotId: 'pier', inSec: 0, durationSec: 4, clipStartSec: 0 }] };
    const tracks = [{ role: 'effects', filename: 'sea.wav', label: 'Sea', offsetSec: 0, gain: 1, muted: false, followShots }];
    const shotsHeard = (id) => version(id).soundtrack.tracks[0].followShots.pieces.map((piece) => piece.shotId);

    it('separates its sound', async () => {
      const mine = await openWaiting([split], { tracks });
      await changeElsewhere();
      await keepBoth();
      await expectBothKept(mine);
      await waitFor(() => expect(shotsHeard('one')).toEqual(['pier']));
      expect(shotsHeard('two')).toEqual(['pier', 'pier-2']);
    });

    it('saves the sound of the new version once although its shot settings need more tries', async () => {
      const mine = await openWaiting([split], { tracks, before: copyVersion });
      await changeElsewhere();
      nextFinishing('three', offline, offline);
      await keepBoth();
      await expectShots('three', mine);
      await expectShots('one', SHOTS);
      await settled();
      expect(shotsHeard('three')).toEqual(['pier', 'pier-2']);
      expect(requests.filter((request) => request === 'soundtrack three')).toHaveLength(1);
      expect(shotsHeard('one')).toEqual(['pier']);
      expect(shotsHeard('two')).toEqual(['pier']);
    });
  });

  describe('Undo after Keep both', () => {
    it('undoes and redoes the split on the new version only', async () => {
      serve();
      await openFilm(undefined, '/film/example/shot/pier');
      storeText(ELSEWHERE);
      await edit(split);
      await settleFilm();
      await keepBoth();
      await waitFor(() => expect(version('two')?.body).toContain('pier-2'));
      await expectShots('one', SHOTS);
      await settled();
      const halves = structuredClone(shotsOf('two'));
      expect(halves).toHaveProperty('pier-2');
      await undo();
      await waitFor(() => expect(version('two').body).toBe(SCRIPT));
      await settled();
      expect(shotsOf('two')).toEqual(SHOTS);
      await redo();
      await waitFor(() => expect(version('two').body).toContain('pier-2'));
      await settled();
      expect(shotsOf('two')).toEqual(halves);
      expectVersion('one', 'Come in now.', SHOTS);
      expectedErrors = ['Save failed: Changed elsewhere'];
    });

    it('undoes a setting changed before it, also after the next Save', async () => {
      const mine = await openWaiting([(props) => props.onEditShot('pier', { transitionOut: 'flash' })]);
      expect(mine.pier.transitionOut).toBe('flash');
      await changeElsewhere();
      await keepBoth();
      await waitFor(() => expect(version('two')?.body).toContain('A boat sails.'));
      await settled();
      type('A boat sails on.');
      saveScript();
      await waitFor(() => expect(version('two').body).toContain('A boat sails on.'));
      await settled();
      await undo();
      await expectShots('two', SHOTS);
      expectVersion('one', 'Come in now.', mine);
    });
  });

  describe('Discard after the script changed elsewhere', () => {
    it('cleans a version the other tab made after the split, and mine', async () => {
      await openWaiting([split, fadeSecondHalf]);
      await changeElsewhere(copyVersion);
      await discard();
      await expectShots('two', SHOTS);
      await expectShots('one', SHOTS);
    });

    it('takes back a setting made by hand on the second half, also after "Keep editing"', async () => {
      await openWaiting([split, fadeSecondHalf]);
      await changeElsewhere();
      await act(async () => { keepEditing(); });
      await discard();
      await expectShots('one', SHOTS);
    });

    it('takes back only the recorded edits when the saved script cannot be read', async () => {
      await openWaiting([split, fadeSecondHalf]);
      await changeElsewhere();
      getWritersRoomWork.mockImplementation(offline);
      await discard();
      await expectShots('one', { ...SHOTS, 'pier-2': { transitionIn: 'flash' } });
    });

    it('drops nothing when the director stays while the script is read', async () => {
      const mine = await openWaiting([split]);
      await changeElsewhere();
      await act(async () => { keepEditing(); });
      let answer;
      getWritersRoomWork.mockImplementationOnce(() => new Promise((resolve) => { answer = () => resolve(work()); }));
      await discard();
      await press('Keep editing');
      await act(async () => { answer(); });
      await settleFilm();
      expect(editShot()).toHaveValue('A boat sails.');
      expect(shotsOf('one')).toEqual(mine);
    });

    it('knows after Keep both that the new version is the saved one', async () => {
      await openWaiting([split]);
      await changeElsewhere();
      await keepBoth();
      await waitFor(() => expect(version('two')?.body).toContain('A boat sails.'));
      await expectShots('one', SHOTS);
      await settled();
      const kept = structuredClone(shotsOf('two'));
      type('A boat waits.');
      await edit((props) => props.onSplitShot('cabin', 7));
      await edit((props) => props.onEditShot('cabin-2', { transitionIn: 'fade' }));
      await waitFor(() => expect(shotsOf('two')['cabin-2']).toMatchObject({ transitionIn: 'fade' }));
      // So it needs no read to know which settings go with the unsaved text.
      getWritersRoomWork.mockImplementation(offline);
      await discard();
      await expectShots('two', kept);
    });
  });

  describe('when the other tab made a version', () => {
    it('Keep both cleans that version and mine, and makes a third one', async () => {
      const mine = await openWaiting([split, fadeSecondHalf]);
      await changeElsewhere(copyVersion);
      expect(shotsOf('two')).toEqual(mine);
      await keepBoth();
      await waitFor(() => expect(version('three')?.body).toContain('A boat sails.'));
      await expectShots('two', SHOTS);
      await settled();
      expectVersion('one', 'A boat drifts.', SHOTS);
      expectVersion('two', 'Come in now.', SHOTS);
      expectVersion('three', 'A boat sails.', mine);
      expect(requests).toEqual(['copy', 'script', 'finishing one', 'finishing two']);
    });

    it('Reload opens that version with the settings of its script', async () => {
      await openWaiting([split, fadeSecondHalf]);
      await changeElsewhere(copyVersion);
      await reload();
      await expectShots('two', SHOTS);
      await settled();
      expect(shotsOf('one')).toEqual(SHOTS);
    });

    it('Save my text anyway moves my settings to the version whose text has not arrived', async () => {
      const mine = await openWaiting([split]);
      await changeElsewhere(() => { copyVersion(); film.textPending = true; });
      await choose('Save my text anyway');
      await waitFor(() => expect(version('two').body).toContain('A boat sails.'));
      await expectShots('one', SHOTS);
      await settled();
      expectVersion('one', 'A boat drifts.', SHOTS);
      expectVersion('two', 'A boat sails.', mine);
      expect(film.versions).toHaveLength(2);
    });

    describe('before the split, and removed the fade there', () => {
      const withoutFade = () => { copyVersion(); storeShots('two', (shots) => { delete shots.pier.transitionOut; }); };
      const { transitionOut: _fade, ...pier } = SHOTS.pier;

      it('Keep both leaves the fade out and gives the new version my split', async () => {
        const mine = await openWaiting([split, fadeSecondHalf], { before: withoutFade });
        await changeElsewhere();
        await keepBoth();
        await waitFor(() => expect(version('three')?.body).toContain('A boat sails.'));
        await expectShots('one', SHOTS);
        await settled();
        expectVersion('two', 'Come in now.', { ...SHOTS, pier });
        expectVersion('three', 'A boat sails.', mine);
      });

      it('Reload leaves the fade out', async () => {
        await openWaiting([split], { before: withoutFade });
        await changeElsewhere();
        await reload();
        await expectShots('one', SHOTS);
        await settled();
        expect(shotsOf('two')).toEqual({ ...SHOTS, pier });
      });
    });

    it('leaves that version alone when its own script has a shot of the same name, and still cleans mine', async () => {
      const mine = await openWaiting([split, fadeSecondHalf]);
      await changeElsewhere(copyVersion, `${ELSEWHERE}\n\n[[SHOT pier-2 2s]]\nA gull.`);
      await keepBoth();
      await waitFor(() => expect(version('three')?.body).toContain('A boat sails.'));
      await expectShots('one', SHOTS);
      await settled();
      expect(shotsOf('two')).toEqual(mine);
      expectVersion('three', 'A boat sails.', mine);
    });

    it('Reload cleans it although mine could not be saved, and names mine', async () => {
      const mine = await openWaiting([split, fadeSecondHalf]);
      await changeElsewhere(copyVersion);
      nextFinishing('one', offline, offline);
      await reload();
      await expectShots('two', SHOTS);
      await expectError(LEFT);
      await settled();
      expect(shotsOf('one')).toEqual(mine);
    });

    it('Reload takes along a setting of mine whose save had failed', async () => {
      await openWaiting([split]);
      nextFinishing('one', offline);
      await edit((props) => props.onEditShot('cabin', { mirror: true }));
      await settleFilm();
      expect(shotsOf('one').cabin).not.toHaveProperty('mirror');
      await changeElsewhere(copyVersion);
      await reload();
      await expectShots('one', { ...SHOTS, cabin: { ...SHOTS.cabin, mirror: true } });
      await settled();
      expect(shotsOf('two')).toEqual(SHOTS);
    });
  });

  describe('when a request of Keep both fails', () => {
    const secondConflict = async () => {
      type('A boat turns.');
      await changeElsewhere();
      await keepBoth();
    };

    it('makes no version while a setting waits for Retry', async () => {
      await openWaiting([]);
      nextFinishing('one', offline);
      await edit((props) => props.onEditShot('cabin', { mirror: true }));
      await settleFilm();
      const mine = { ...SHOTS, cabin: { ...SHOTS.cabin, mirror: true } };
      await changeElsewhere();
      await keepBoth();
      await expectError('Save failed: a setting of this film is not saved yet. Choose Retry on it, then keep both again.');
      await settleFilm();
      expect(requests).toEqual([]);
      await retry();
      await expectShots('one', mine);
      await settleFilm();
      await keepBoth();
      await waitFor(() => expect(version('two')?.body).toContain('A boat sails.'));
      await settled();
      expect(shotsOf('one')).toEqual(mine);
      expect(shotsOf('two')).toEqual(mine);
    });

    it('changes no settings when the copy could not be made', async () => {
      const mine = await openWaiting([split, fadeSecondHalf]);
      await changeElsewhere();
      snapshotWritersRoomDraft.mockImplementationOnce(offline);
      await keepBoth();
      await expectError('Save failed: Offline');
      await settleFilm();
      expect(requests).toEqual([]);
      expect(shotsOf('one')).toEqual(mine);
      await keepBoth();
      await expectBothKept(mine);
    });

    it('keeps my settings with my unsaved text on the new version when its text could not be saved', async () => {
      const mine = await openWaiting([split, fadeSecondHalf]);
      await changeElsewhere();
      saveWritersRoomDraft.mockImplementationOnce(offline);
      await keepBoth();
      await expectError('Save failed: Offline');
      await expectShots('one', SHOTS);
      await settleFilm();
      expectVersion('two', 'Come in now.', mine);
      saveScript();
      await settled();
      expectVersion('two', 'A boat sails.', mine);
    });

    it('takes them off the new version when that text is then discarded', async () => {
      await openWaiting([split, fadeSecondHalf]);
      await changeElsewhere();
      saveWritersRoomDraft.mockImplementationOnce(offline);
      await keepBoth();
      await expectError('Save failed: Offline');
      await expectShots('one', SHOTS);
      await settleFilm();
      expect(shotsOf('two')).toHaveProperty('pier-2');
      await discard();
      await expectShots('two', SHOTS);
      expect(shotsOf('one')).toEqual(SHOTS);
    });

    it('leaves mine as it is, and names it, when it could not be cleaned', async () => {
      const mine = await openWaiting([split, fadeSecondHalf]);
      await changeElsewhere();
      nextFinishing('one', offline, offline);
      await keepBoth();
      await expectError(LEFT);
      await settled();
      expectVersion('one', 'Come in now.', mine);
      expectVersion('two', 'A boat sails.', mine);
    });

    // The fade was removed in the version the other tab made, so each of the three versions needs a save of its own.
    describe.each(['one', 'two', 'three'])('with an answer lost for version %s', (id) => {
      it('leaves every version right, and a second Keep both too', async () => {
        const mine = await openWaiting([split, fadeSecondHalf]);
        await changeElsewhere(() => { copyVersion(); storeShots('two', (shots) => { shots.cabin.mirror = true; delete shots['pier-2'].transitionIn; }); });
        nextFinishing(id, lost);
        await keepBoth();
        await waitFor(() => expect(version('three')?.body).toContain('A boat sails.'));
        const mirrored = { ...SHOTS, cabin: { ...SHOTS.cabin, mirror: true } };
        await expectShots('two', mirrored);
        await settled();
        expect(shotsOf('one')).toEqual(SHOTS);
        const together = { ...mine, cabin: { ...mine.cabin, mirror: true } };
        expect(shotsOf('three')).toEqual(together);
        await secondConflict();
        await waitFor(() => expect(version('four')?.body).toContain('A boat turns.'));
        await settled();
        expect(shotsOf('three')).toEqual(together);
        expect(shotsOf('four')).toEqual(together);
      });
    });

    describe('on the settings of the new version', () => {
      const removedThere = () => { copyVersion(); storeShots('two', (shots) => { delete shots['pier-2'].transitionIn; }); };
      const openThird = async () => {
        const mine = await openWaiting([split, fadeSecondHalf]);
        await changeElsewhere(removedThere);
        return mine;
      };
      const changedFirst = (save) => { storeShots('three', (shots) => { shots.cabin.mirror = true; }); return save(); };

      it('adds mine to what another page changed there first', async () => {
        const mine = await openThird();
        nextFinishing('three', changedFirst);
        await keepBoth();
        await expectShots('three', { ...mine, cabin: { ...mine.cabin, mirror: true } });
        await expectShots('two', SHOTS);
        await settled();
        expect(shotsOf('one')).toEqual(SHOTS);
      });

      it('leaves mine on the older version while they wait for Retry on the new one', async () => {
        const mine = await openThird();
        nextFinishing('three', offline, offline, offline);
        await keepBoth();
        await expectError('Your shot settings could not be saved in Draft 3. Draft 1 still has them.');
        await settleFilm();
        expect(shotsOf('one')).toEqual(mine);
        expect(shotsOf('three')['pier-2']).not.toHaveProperty('transitionIn');
        await retry();
        await expectShots('three', mine);
      });

      it('gives them to the next version when the new one refused them each time', async () => {
        const mine = await openThird();
        nextFinishing('three', changedFirst, changedFirst, changedFirst);
        await keepBoth();
        await expectError('Stale finishing The latest version is loaded; make your change again.',
          'Your shot settings could not be saved in Draft 3. Draft 1 still has them.');
        await settled();
        expect(shotsOf('one')).toEqual(mine);
        expect(shotsOf('three')['pier-2']).not.toHaveProperty('transitionIn');
        await secondConflict();
        await expectShots('four', { ...mine, cabin: { ...mine.cabin, mirror: true } });
        await settled();
      });
    });

    it('keeps the settings of a stored text whose answer was lost, when the saved text is then loaded', async () => {
      const mine = await openWaiting([split]);
      type('A boat sails on.');
      await changeElsewhere();
      saveWritersRoomDraft.mockImplementationOnce(async (_id, body) => lost(() => storeText(body)));
      await press('Compare');
      getWritersRoomWork.mockImplementationOnce(offline); // The page cannot check what was stored.
      await press('Keep both: save mine as a new version');
      await expectError('Save failed: Offline');
      await expectShots('one', SHOTS);
      await settleFilm();
      type('A boat turns.');
      await pushWorkChanged({ draftId: 'two', part: 'body' });
      await reload();
      await settled();
      expectVersion('two', 'A boat sails on.', mine);
      expectVersion('one', 'Come in now.', SHOTS);
    });
  });
});
