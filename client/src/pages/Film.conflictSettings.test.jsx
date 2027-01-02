// A split, a merge or a moved cut saves shot settings at once while its script can wait. When the saved script changes elsewhere
// meanwhile, each version must end with the settings of its own script, whatever the director then chooses. These follow each
// choice against a stand-in for the server's versions, which refuses a stale base as the server does.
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
/** A new active version with the text and settings of the active one, as the server makes it. */
const copyVersion = () => {
  const id = ['one', 'two', 'three'][film.versions.length];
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

const edit = (run) => act(async () => { run(timeline.props); });
const split = (props) => props.onSplitShot('pier', 2);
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

/** Opens the film, types, and makes each edit. Returns the shot settings they left; none of it is in the saved script. */
async function openWaiting(edits, options) {
  serve(options);
  await openFilm(undefined, '/film/example/script/pier');
  fireEvent.change(editShot(), { target: { value: 'A boat sails.' } });
  for (const run of edits) await edit(run);
  await settleFilm();
  expect(version().body).toBe(SCRIPT);
  return structuredClone(shotsOf('one'));
}
/** The saved script changes in another tab, of this version or of the one that `before` made active there. */
const changeElsewhere = async (before = () => {}) => {
  before();
  storeText(ELSEWHERE);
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
const discard = async () => {
  await act(async () => { fireEvent.click(allDraftsLink()); });
  await press('Discard');
};
const offline = () => { throw new Error('Offline'); };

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
  const expectBothKept = async (mine) => {
    await waitFor(() => expect(version('two')?.body).toContain('A boat sails.'));
    await settled();
    expectVersion('one', 'Come in now.', SHOTS);
    expectVersion('two', 'A boat sails.', mine);
  };

  describe.each([
    ['only typed text', []],
    ['a split', [split]],
    ['a split and a setting of its second half', [split, fadeSecondHalf]],
    ['a fade put back by hand on the first half of a split', [split, (props) => props.onEditShot('pier', { transitionOut: 'fade' })]],
    ['a merge', [(props) => props.shotActions.find((action) => action.id === 'merge-next').onSelect()]],
    ['a moved cut', [(props) => props.onMoveCut('pier', 'end', 3)]],
  ])('with %s waiting', (_name, edits) => {
    it('Keep both leaves the older version its settings and gives the new one mine', async () => {
      const mine = await openWaiting(edits);
      await changeElsewhere();
      await keepBoth();
      await expectBothKept(mine);
      expect(saveScriptButton()).not.toBeInTheDocument();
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
      await discard();
      await waitFor(() => expectVersion('one', 'A boat drifts.', SHOTS));
    });

    it('Save my text anyway keeps my settings with my text', async () => {
      const mine = await openWaiting(edits);
      film.textPending = true;
      await pushWorkChanged({ draftId: 'one', part: 'body' });
      requests.length = 0;
      await press('Save my text anyway');
      await settled();
      expectVersion('one', 'A boat sails.', mine);
      expect(requests).toEqual(['script']);
    });
  });

  it('makes no settings request when only the text was changed', async () => {
    await openWaiting([]);
    await changeElsewhere();
    await keepBoth();
    await settled();
    expect(requests).toEqual(['copy', 'script']);
  });

  it('takes the recorded changes back on Discard while another script is saved, and leaves a shot that script may have', async () => {
    await openWaiting([split, fadeSecondHalf]);
    await changeElsewhere();
    await act(async () => { keepEditing(); });
    await discard();
    await waitFor(() => expect(shotsOf('one')).toEqual({ ...SHOTS, 'pier-2': { transitionIn: 'flash' } }));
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
    await waitFor(() => expect(shotsOf('one')).toEqual({ ...SHOTS, gone }));
  });

  it('follows a split that the server refused to save, without typed changes', async () => {
    serve();
    await openFilm(undefined, '/film/example/shot/pier');
    storeText(ELSEWHERE);
    await edit(split);
    await settleFilm();
    const mine = structuredClone(shotsOf('one'));
    expect(mine).toHaveProperty('pier-2');
    await keepBoth();
    await waitFor(() => expect(version('two')?.body).toContain('[[SHOT pier-2 2s]]'));
    await settled();
    expectVersion('one', 'Come in now.', SHOTS);
    expect(shotsOf('two')).toEqual(mine);
    expectedErrors = ['Save failed: Changed elsewhere'];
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

  it('separates the sound of a track that follows shots', async () => {
    const followShots = { pieces: [{ shotId: 'pier', inSec: 0, durationSec: 4, clipStartSec: 0 }] };
    const mine = await openWaiting([split], { tracks: [{ role: 'effects', filename: 'sea.wav', label: 'Sea', offsetSec: 0, gain: 1, muted: false, followShots }] });
    await changeElsewhere();
    await keepBoth();
    await expectBothKept(mine);
    const shotsHeard = (id) => version(id).soundtrack.tracks[0].followShots.pieces.map((piece) => piece.shotId);
    expect(shotsHeard('one')).toEqual(['pier']);
    expect(shotsHeard('two')).toEqual(['pier', 'pier-2']);
  });

  it('undoes and redoes the split on the new version only', async () => {
    serve();
    await openFilm(undefined, '/film/example/shot/pier');
    storeText(ELSEWHERE);
    await edit(split);
    await settleFilm();
    await keepBoth();
    await waitFor(() => expect(shotsOf('two')).toHaveProperty('pier-2'));
    await settled();
    const halves = structuredClone(shotsOf('two'));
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

  it('undoes a setting changed before Keep both on the new version only', async () => {
    const mine = await openWaiting([(props) => props.onEditShot('pier', { transitionOut: 'flash' })]);
    expect(mine.pier.transitionOut).toBe('flash');
    await changeElsewhere();
    await keepBoth();
    await waitFor(() => expect(version('two')?.body).toContain('A boat sails.'));
    await settled();
    await undo();
    await waitFor(() => expect(shotsOf('two')).toEqual(SHOTS));
    expectVersion('one', 'Come in now.', mine);
  });

  describe('when the other tab made a version after the split', () => {
    it('Keep both cleans that version and mine, and makes a third one', async () => {
      const mine = await openWaiting([split, fadeSecondHalf]);
      await changeElsewhere(copyVersion);
      expect(shotsOf('two')).toEqual(mine);
      await keepBoth();
      await waitFor(() => expect(version('three')?.body).toContain('A boat sails.'));
      await settled();
      expectVersion('one', 'A boat drifts.', SHOTS);
      expectVersion('two', 'Come in now.', SHOTS);
      expectVersion('three', 'A boat sails.', mine);
    });

    it('Keep both cleans that version on a second try when the first could not save it', async () => {
      const mine = await openWaiting([split]);
      await changeElsewhere(copyVersion);
      saveWritersRoomFinishing.mockImplementationOnce(offline);
      await keepBoth();
      expectedErrors = ['Save failed: The shot settings of Draft 2 could not be saved, so no version was made.'];
      await waitFor(() => expect(errors()).toEqual(expectedErrors));
      await settleFilm();
      expect(film.versions).toHaveLength(2);
      expect(shotsOf('one')).toEqual(mine);
      await keepBoth();
      await waitFor(() => expect(version('three')?.body).toContain('A boat sails.'));
      await settled();
      expectVersion('one', 'A boat drifts.', SHOTS);
      expectVersion('two', 'Come in now.', SHOTS);
      expectVersion('three', 'A boat sails.', mine);
    });

    it('Reload opens that version with the settings of its script', async () => {
      await openWaiting([split, fadeSecondHalf]);
      await changeElsewhere(copyVersion);
      await reload();
      await waitFor(() => expect(shotsOf('two')).toEqual(SHOTS));
      await settled();
      expect(shotsOf('one')).toEqual(SHOTS);
    });

    it('Save my text anyway moves my settings to the version whose text has not arrived', async () => {
      const mine = await openWaiting([split]);
      await changeElsewhere(() => { copyVersion(); film.textPending = true; });
      await choose('Save my text anyway');
      await waitFor(() => expect(version('two').body).toContain('A boat sails.'));
      await settled();
      expectVersion('one', 'A boat drifts.', SHOTS);
      expectVersion('two', 'A boat sails.', mine);
      expect(film.versions).toHaveLength(2);
    });
  });

  describe('when a request of Keep both fails', () => {
    // Only the split waits, so that Undo applies to it.
    const openSplit = async () => {
      serve();
      await openFilm(undefined, '/film/example/shot/pier');
      storeText(ELSEWHERE);
      await edit(split);
      await settleFilm();
      toast.error.mockClear();
      return structuredClone(shotsOf('one'));
    };
    const expectUndoAndRedo = async (id, mine) => {
      await undo();
      await waitFor(() => expect(shotsOf(id)).toEqual(SHOTS));
      await settleFilm();
      await redo();
      await waitFor(() => expect(shotsOf(id)).toEqual(mine));
      await settleFilm();
    };

    it('makes no version when the older one could not get its settings back, and names it', async () => {
      const mine = await openSplit();
      saveWritersRoomFinishing.mockImplementationOnce(offline);
      await keepBoth();
      expectedErrors = ['Save failed: The shot settings of Draft 1 could not be saved, so no version was made.'];
      await waitFor(() => expect(errors()).toEqual(expectedErrors));
      await settleFilm();
      expect(requests).not.toContain('copy');
      expect(shotsOf('one')).toEqual(mine);
      expect(saveScriptButton()).toBeEnabled();
      await expectUndoAndRedo('one', mine);
      // The redone split saves itself, and the script saved elsewhere still stands.
      expectedErrors = [...expectedErrors, 'Save failed: Changed elsewhere'];
    });

    it('puts my settings back when the copy could not be made', async () => {
      const mine = await openSplit();
      snapshotWritersRoomDraft.mockImplementationOnce(offline);
      await keepBoth();
      await waitFor(() => expect(errors()).toEqual(['Save failed: Offline']));
      await waitFor(() => expect(shotsOf('one')).toEqual(mine));
      await settleFilm();
      await keepBoth();
      await waitFor(() => expect(version('two')?.body).toContain('pier-2'));
      await settled();
      expectVersion('one', 'Come in now.', SHOTS);
      expect(shotsOf('two')).toEqual(mine);
      expectedErrors = ['Save failed: Offline'];
    });

    it('keeps my settings with my unsaved text on the new version when its text could not be saved', async () => {
      const mine = await openWaiting([split]);
      await changeElsewhere();
      saveWritersRoomDraft.mockImplementationOnce(offline);
      await keepBoth();
      await waitFor(() => expect(errors()).toEqual(['Save failed: Offline']));
      await settleFilm();
      expectVersion('one', 'Come in now.', SHOTS);
      expectVersion('two', 'Come in now.', mine);
      saveScript();
      await settled();
      expectVersion('two', 'A boat sails.', mine);
      expectedErrors = ['Save failed: Offline'];
    });

    it('takes them off the new version when that text is then discarded', async () => {
      await openWaiting([split]);
      await changeElsewhere();
      saveWritersRoomDraft.mockImplementationOnce(offline);
      await keepBoth();
      await waitFor(() => expect(shotsOf('two')).toHaveProperty('pier-2'));
      await settleFilm();
      await discard();
      await waitFor(() => expect(shotsOf('two')).toEqual(SHOTS));
      expect(shotsOf('one')).toEqual(SHOTS);
      expectedErrors = ['Save failed: Offline'];
    });

    it('names the new version when its settings could not be saved, and Undo and Redo still work', async () => {
      const mine = await openSplit();
      saveWritersRoomFinishing.mockImplementationOnce(saveSlot('finishing')).mockImplementationOnce(offline);
      await keepBoth();
      expectedErrors = ['The shot settings that go with your text could not be saved in Draft 2.'];
      await waitFor(() => expect(errors()).toEqual(expectedErrors));
      await settleFilm();
      expectVersion('one', 'Come in now.', SHOTS);
      expectVersion('two', 'pier-2', SHOTS);
      await expectUndoAndRedo('two', mine);
      await settled();
      expect(version('two').body).toContain('pier-2');
    });

    it('keeps the settings of a stored text whose answer was lost, when the saved text is then loaded', async () => {
      const mine = await openWaiting([split]);
      fireEvent.change(editShot(), { target: { value: 'A boat sails on.' } });
      await changeElsewhere();
      saveWritersRoomDraft.mockImplementationOnce(async (_id, body) => { storeText(body); offline(); });
      await press('Compare');
      getWritersRoomWork.mockImplementationOnce(offline); // The page cannot check what was stored.
      await press('Keep both: save mine as a new version');
      await waitFor(() => expect(shotsOf('two')).toEqual(mine));
      await settleFilm();
      fireEvent.change(editShot(), { target: { value: 'A boat turns.' } });
      await pushWorkChanged({ draftId: 'two', part: 'body' });
      await reload();
      await settled();
      expectVersion('two', 'A boat sails on.', mine);
      expectVersion('one', 'Come in now.', SHOTS);
      expectedErrors = ['Save failed: Offline'];
    });
  });
});
