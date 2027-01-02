// A split, a merge or a moved cut saves shot settings at once, and the save of its script can fail. When the saved script changes
// elsewhere meanwhile, each version must end with the settings of its own script, whatever the director then chooses, and no
// setting may be lost on the way. These follow each choice against a stand-in for the server's versions, which refuses a stale base.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { allDraftsLink, answerSlotsFor, draft, editFullText, editShot, fullScreenplay, keepEditing, openFilm, pushWorkChanged, saveScript, saveScriptButton, settleFilm, slotsSaved } from '../test/filmPageMocks.jsx';
import { getWritersRoomWork, saveWritersRoomDraft, snapshotWritersRoomDraft } from '../services/apiWritersRoom.js';
import { buildFilmFollowShots, saveWritersRoomFinishing, saveWritersRoomPreviz, saveWritersRoomSoundtrack } from '../services/apiFilm.js';
import { filmScript, splitFilmShot, stableFilmShotIds } from '../lib/filmScript.js';
import { joinFilmPrevizShot, splitFilmPrevizShot } from '../../../server/lib/film/filmPreviz.js';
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
  getWritersRoomWork.mockImplementation(async (_id, { slotsFor } = {}) => answerSlotsFor(work(), slotsFor));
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
    const unchanged = (id) => JSON.stringify(previz.shots[id]) === JSON.stringify(target.previz.shots[id]);
    if (baseContentHash !== target.contentHash || Object.keys(previz.shots).some((id) => !ids.has(id) && !unchanged(id))) throw refuse('Blocking of another script');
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

const NOT_SAVED = 'Save failed: No connection';
/** Makes edits whose script does not reach the server, so that it waits for the next save. */
async function editUnsaved(...edits) {
  const save = saveWritersRoomDraft.getMockImplementation();
  saveWritersRoomDraft.mockImplementation(async () => { throw new Error('No connection'); });
  for (const run of edits) await edit(run);
  await settleFilm();
  saveWritersRoomDraft.mockImplementation(save);
}
/**
 * Opens the film, types, and makes each edit. Returns the shot settings they left; none of it is in the saved script.
 * `before` runs in another tab first, which this page has not heard of.
 */
async function openWaiting(edits, { before, ...options } = {}) {
  serve(options);
  await openFilm(undefined, '/film/example/script/pier');
  before?.();
  type('A boat sails.');
  await editUnsaved(...edits);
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
  const errors = () => toast.error.mock.calls.map(([message]) => message).filter((message) => typeof message === 'string' && message !== NOT_SAVED);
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

  describe('when the save of a split and what was typed before it is refused (#28720)', () => {
    const openRefused = async () => {
      serve();
      await openFilm(undefined, '/film/example/script/pier');
      storeText(ELSEWHERE);
      type('A boat sails.');
      await edit(split);
      await expectError('Save failed: Changed elsewhere');
      await settleFilm();
      expect(version('one').body).toBe(ELSEWHERE);
      expect(saveScriptButton()).toBeEnabled();
      return structuredClone(shotsOf('one'));
    };

    it('Keep both gives the new version the typed text and the split', async () => {
      const mine = await openRefused();
      await keepBoth();
      await expectBothKept(mine);
      expect(version('two').body).toContain('[[SHOT pier-2 2s');
      await undo();
      await undo();
      await waitFor(() => expect(version('two').body).toBe(SCRIPT));
      await expectShots('two', SHOTS);
      await settled();
      expectVersion('one', 'Come in now.', SHOTS);
    });

    it('Discard drops both and the settings of the split', async () => {
      await openRefused();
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

  it('takes back a moved cut of a new shot that the saved script has as well, and keeps the split', async () => {
    const halves = await openWaiting([split]);
    await editUnsaved((props) => props.onMoveCut('pier', 'end', 1));
    expect(shotsOf('one')['pier-2']).not.toEqual(halves['pier-2']);
    await changeElsewhere(() => {}, splitFilmShot(ELSEWHERE, 'pier', 2).body);
    await reload();
    await expectShots('one', halves);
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

  describe('with 3D blocking', () => {
    const blocked = (x) => ({ set: { kind: 'builtin', id: 'floor' }, blocking: [], camera: [
      { at: 0, position: [x, 2, 9], target: [0, 1, 0], focalLengthMm: 50 }, { at: 1, position: [x + 8, 2, 9], target: [0, 1, 0], focalLengthMm: 50 },
    ] });

    it('keeps it whole on the older version and splits it on the new one', async () => {
      const previz = { revision: 'p0', cast: [], shots: { pier: blocked(0) } };
      const mine = await openWaiting([split], { previz });
      await changeElsewhere();
      await keepBoth();
      await expectBothKept(mine);
      await waitFor(() => expect(version('two').previz.shots).toEqual(splitFilmPrevizShot(previz, 'pier', 'pier-2', 0.5).shots));
      await settled();
      expect(version('one').previz.shots).toEqual(previz.shots);
    });

    it('keeps both shots on the older version and joins them on the new one', async () => {
      const previz = { revision: 'p0', cast: [], shots: { pier: blocked(0), cabin: blocked(20) } };
      const mine = await openWaiting([mergeNext], { previz });
      await changeElsewhere();
      await keepBoth();
      await expectBothKept(mine);
      const joined = joinFilmPrevizShot(previz, { keptId: 'pier', removedId: 'cabin', side: 'next', fraction: 0.4 });
      await waitFor(() => expect(version('two').previz.shots).toEqual(joined.shots));
      await settled();
      expect(version('one').previz.shots).toEqual(previz.shots);
    });
  });

  // `cabin` starts at film second 4, and the merge makes it part of `pier`, or `pier` part of it.
  describe('with a cue on a shot of a waiting merge', () => {
    const cue = { id: 'bell', role: 'effects', filename: 'bell.wav', label: 'Bell', offsetSec: 0.5, gain: 1, muted: false, anchorShotId: 'cabin', anchorAtSec: 4 };
    const place = (id) => { const { anchorShotId, offsetSec, anchorAtSec } = version(id).soundtrack.tracks[0]; return [anchorShotId, offsetSec, anchorAtSec]; };
    const openNudged = async () => {
      await openWaiting([mergeNext], { tracks: [cue] });
      expect(place('one')).toEqual(['pier', 4.5, 0]);
      version('one').soundtrack = { revision: nextRevision(), tracks: [{ ...version('one').soundtrack.tracks[0], offsetSec: 5.5 }] };
      await pushWorkChanged({ draftId: 'one', part: 'soundtrack' });
      await settleFilm();
      await changeElsewhere();
    };

    it.each([['Discard', discard], ['Reload', reload]])('%s leaves the cue at the film second it was nudged to', async (_name, choice) => {
      await openNudged();
      await choice();
      await waitFor(() => expect(place('one')).toEqual(['cabin', 1.5, 4]));
    });

    it('Keep both leaves the cue at that film second in both versions', async () => {
      await openNudged();
      await keepBoth();
      await waitFor(() => expect(place('one')).toEqual(['cabin', 1.5, 4]));
      await settled();
      expect(place('two')).toEqual(['pier', 5.5, 0]);
    });

    it('Keep both counts the cue of a version made before the merge from the merged shot, where that version has it', async () => {
      const mergePrevious = (props) => props.shotActions.find((action) => action.id === 'merge-previous').onSelect();
      const openCabin = (props) => props.onNavigateShot(filmScript(SCRIPT).scenes.find((scene) => scene.sceneId === 'cabin'));
      const movedThere = () => { copyVersion(); version('two').soundtrack = { revision: nextRevision(), tracks: [{ ...cue, offsetSec: 2 }] }; };
      await openWaiting([openCabin, mergePrevious], { tracks: [cue], before: movedThere });
      expect(place('one')).toEqual(['cabin', 4.5, 0]);
      await changeElsewhere();
      await keepBoth();
      await waitFor(() => expect(place('one')).toEqual(['cabin', 0.5, 4]));
      await settled();
      expect(place('two')).toEqual(['cabin', 2, 4]);
      expect(place('three')).toEqual(['cabin', 6, 0]);
    });
  });

  it('stores the second that a cue counts from with a moved cut when Retry meets a change of another cue', async () => {
    const cue = (id, anchorShotId, offsetSec, anchorAtSec) => ({ id, role: 'effects', filename: `${id}.wav`, label: id, offsetSec, gain: 1, muted: false, anchorShotId, anchorAtSec });
    serve({ tracks: [cue('bell', 'cabin', 0.5, 4), cue('gull', 'pier', 1, 0)] });
    saveWritersRoomSoundtrack.mockImplementationOnce(offline);
    await openFilm(undefined, '/film/example/script/pier');
    await edit((props) => props.onMoveCut('pier', 'end', 3));
    await settleFilm();
    version('one').soundtrack = { revision: nextRevision(), tracks: [cue('bell', 'cabin', 0.5, 4), cue('gull', 'pier', 2, 0)] };
    await pushWorkChanged({ draftId: 'one', part: 'soundtrack' });
    await settleFilm();
    await retry();
    await settled();
    expect(version('one').soundtrack.tracks).toEqual([cue('bell', 'cabin', 1.5, 3), cue('gull', 'pier', 2, 0)]);
  });

  // `cabin` starts at film second 4, and at 3 once the cut before it moved.
  describe('with a cue on the later shot of a waiting cut move (#28563)', () => {
    const cue = { id: 'bell', role: 'effects', filename: 'bell.wav', label: 'Bell', offsetSec: 0.5, gain: 1, muted: false, anchorShotId: 'cabin', anchorAtSec: 4 };
    const place = (id) => version(id).soundtrack.tracks.map(({ anchorShotId, offsetSec, anchorAtSec }) => [anchorShotId, offsetSec, anchorAtSec]);
    // Film 4.5 s is nudged to 3.25 s, before the start `cabin` has in the saved script, and another cue is placed at 5 s.
    const openNudged = async () => {
      await openWaiting([(props) => props.onMoveCut('pier', 'end', 3)], { tracks: [cue] });
      expect(place('one')).toEqual([['cabin', 1.5, 3]]);
      const [moved] = version('one').soundtrack.tracks;
      version('one').soundtrack = { revision: nextRevision(), tracks: [{ ...moved, offsetSec: 0.25 }, { ...moved, id: 'gull', offsetSec: 2 }] };
      await pushWorkChanged({ draftId: 'one', part: 'soundtrack' });
      await settleFilm();
      await changeElsewhere();
    };
    const back = [['pier', 3.25, 0], ['cabin', 1, 4]];

    it.each([['Discard', discard], ['Reload', reload]])('%s leaves the cues at their film seconds', async (_name, choice) => {
      await openNudged();
      await choice();
      await waitFor(() => expect(place('one')).toEqual(back));
    });

    it('Keep both leaves the cues at their film seconds in both versions', async () => {
      await openNudged();
      await keepBoth();
      await waitFor(() => expect(place('one')).toEqual(back));
      await settled();
      expect(place('two')).toEqual([['cabin', 0.25, 3], ['cabin', 2, 3]]);
    });

    it('Keep both leaves a cue that another tab placed in the version it made', async () => {
      const copiedThere = () => { copyVersion(); version('two').soundtrack.tracks.push({ ...cue, id: 'horn', offsetSec: 2 }); };
      await openWaiting([(props) => props.onMoveCut('pier', 'end', 3)], { tracks: [cue], before: copiedThere });
      await changeElsewhere();
      await keepBoth();
      await waitFor(() => expect(place('one')).toEqual([['cabin', 0.5, 4]]));
      await settled();
      expect(place('two')).toEqual([['cabin', 0.5, 4], ['cabin', 2, 4]]);
    });
  });

  describe('with a caption and a glitch changed after a waiting cut move (#28565)', () => {
    const words = { text: 'Harbour', font: 'serif', position: 'center', entrance: 'fade', entranceSec: 0.8, size: 70 };
    const later = (clipStartSec, textAt, glitchAt, change = {}) => ({
      clipStartSec, textEffect: { ...words, startSec: textAt, ...change.textEffect }, glitches: [{ atSec: glitchAt, style: 'glitch', ...change.glitch }],
    });
    const change = { textEffect: { text: 'Inside' }, glitch: { strength: 2 } };
    const openChanged = async () => {
      await openWaiting([(props) => props.onMoveCut('pier', 'end', 3)], { shots: { cabin: later(2, 1.5, 2) } });
      expect(shotsOf('one')).toEqual({ cabin: later(1, 2.5, 3) });
      storeShots('one', (shots) => { shots.cabin = later(1, 2.5, 3, change); });
      await pushWorkChanged({ draftId: 'one', part: 'finishing' });
      await settleFilm();
      await changeElsewhere();
    };

    it.each([['Discard', discard], ['Reload', reload]])('%s gives back the times and keeps the change', async (_name, choice) => {
      await openChanged();
      await choice();
      await expectShots('one', { cabin: later(2, 1.5, 2, change) });
    });

    // The refused save is dropped, so the shot is where it was before the cut moved, and nothing of it has to go back.
    describe.each([
      ['another page had saved first', later(2, 1.5, 2), later(1, 2.5, 3), async () => {
        await openWaiting([(props) => props.onMoveCut('pier', 'end', 3)], {
          shots: { cabin: later(2, 1.5, 2) }, before: () => storeShots('one', (shots) => { shots.pier = { clipVolume: 0.3 }; }),
        });
      }],
      // The other page's caption is no longer the one that the cut moved, so Redo leaves it too.
      ['it had failed and another page changed the caption', later(2, 1.5, 2, { textEffect: { text: 'Inside' } }), later(1, 1.5, 3, { textEffect: { text: 'Inside' } }), async () => {
        serve({ shots: { cabin: later(2, 1.5, 2) } });
        nextFinishing('one', offline);
        await openFilm(undefined, '/film/example/script/pier');
        type('A boat sails.');
        await editUnsaved((props) => props.onMoveCut('pier', 'end', 3));
        storeShots('one', (shots) => { shots.pier = { clipVolume: 0.3 }; shots.cabin.textEffect.text = 'Inside'; });
        await pushWorkChanged({ draftId: 'one', part: 'finishing' });
        await settleFilm();
        await retry();
      }],
    ])('whose settings save was refused because %s', (_name, cabin, again, open) => {
      const pier = { clipVolume: 0.3 };
      const openRefused = async () => {
        await open();
        await expectError('Stale finishing The latest version is loaded; make your change again.');
        await settleFilm();
        expect(shotsOf('one')).toEqual({ pier, cabin });
      };

      it('leaves the shot on Undo, and moves it on Redo', async () => {
        await openRefused();
        await undo();
        await settleFilm();
        expect(shotsOf('one')).toEqual({ pier, cabin });
        await redo();
        await expectShots('one', { pier, cabin: again });
        await undo();
        await expectShots('one', { pier, cabin });
      });

      it('leaves the shot on Discard', async () => {
        await openRefused();
        await discard();
        await settleFilm();
        expect(shotsOf('one')).toEqual({ pier, cabin });
      });

      it('gives a change after the next cut move its film time back', async () => {
        await openRefused();
        await undo();
        await settleFilm();
        await edit((props) => props.onMoveCut('pier', 'end', 3));
        await settleFilm();
        storeShots('one', (shots) => { shots.cabin.textEffect.text = 'Later'; });
        await pushWorkChanged({ draftId: 'one', part: 'finishing' });
        await settleFilm();
        await undo();
        await expectShots('one', { pier, cabin: { ...cabin, textEffect: { ...cabin.textEffect, text: 'Later' } } });
      });
    });

    it('Keep both gives each version the times of its own script', async () => {
      await openChanged();
      await keepBoth();
      await expectShots('one', { cabin: later(2, 1.5, 2, change) });
      await settled();
      expect(shotsOf('two')).toEqual({ cabin: later(1, 2.5, 3, change) });
    });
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
      await editUnsaved((props) => props.onSplitShot('cabin', 7), (props) => props.onEditShot('cabin-2', { transitionIn: 'fade' }));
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

    // Version two lacks the split, so the new version needs a save of its own, and version one is cleaned after that.
    it('Keep both opens the new version with the settings just saved in it, so a change made at once adds to them', async () => {
      const mine = await openWaiting([split, fadeSecondHalf], { before: copyVersion });
      await changeElsewhere();
      let clean;
      const cleaning = new Promise((resolve) => { clean = resolve; });
      nextFinishing('one', async (save) => { await cleaning; return save(); });
      await keepBoth();
      await waitFor(() => expect(requests).toContain('finishing three'));
      await pushWorkChanged({ draftId: 'three', part: 'finishing' });
      await settleFilm();
      const shown = timeline.props.project.scenes.find((scene) => scene.sceneId === 'pier-2');
      expect(shown).toMatchObject({ transitionIn: 'flash' });
      await edit((props) => props.onEditShot('cabin', { mirror: true }));
      await act(async () => { clean(); });
      const mirrored = { ...mine, cabin: { ...mine.cabin, mirror: true } };
      await expectShots('three', mirrored);
      await expectShots('one', SHOTS);
      await settled();
      expect(shotsOf('three')).toEqual(mirrored);
      expect(shotsOf('two')).toEqual(SHOTS);
    });

    it('Keep both starts from that version, and a setting of a shot in both scripts stays in mine', async () => {
      const mirror = (props) => props.onEditShot('cabin', { mirror: true });
      const mine = await openWaiting([split, mirror], { before: copyVersion });
      await changeElsewhere();
      await keepBoth();
      const mirrored = { ...SHOTS, cabin: { ...SHOTS.cabin, mirror: true } };
      await expectShots('one', mirrored);
      await settled();
      expect(shotsOf('two')).toEqual(SHOTS);
      expect(shotsOf('three')).toEqual({ ...mine, cabin: SHOTS.cabin });
    });

    describe('while a setting of mine waits for Retry', () => {
      const mirrored = { ...SHOTS, cabin: { ...SHOTS.cabin, mirror: true } };
      const openFailed = async (edits) => {
        const mine = await openWaiting(edits);
        nextFinishing('one', offline);
        await edit((props) => props.onEditShot('cabin', { mirror: true }));
        await settleFilm();
        expect(shotsOf('one')).toEqual(mine);
        await changeElsewhere(copyVersion);
        return mine;
      };

      describe.each([['Reload', reload], ['Discard', discard]])('%s', (_name, choice) => {
        it.each([['at once', []], ['on the second try', [offline]]])('saves it with the cleaned settings %s', async (_when, ways) => {
          await openFailed([split]);
          nextFinishing('one', ...ways);
          await choice();
          await expectShots('one', mirrored);
          await expectShots('two', SHOTS);
        });

        it('keeps what another page then saved in mine (#28580)', async () => {
          await openFailed([split]);
          storeShots('one', (shots) => { shots.pier.mirror = true; });
          await choice();
          await expectShots('one', { ...mirrored, pier: { ...SHOTS.pier, mirror: true } });
          await expectShots('two', SHOTS);
        });

        it('keeps its Retry when mine could not be cleaned', async () => {
          const mine = await openFailed([split]);
          nextFinishing('one', offline, offline);
          await choice();
          await expectShots('two', SHOTS);
          await expectError(LEFT);
          expect(shotsOf('one')).toEqual(mine);
          await retry();
          await expectShots('one', { ...mine, cabin: mirrored.cabin });
        });
      });

      it('keeps its Retry after a later change in the version that Reload opened', async () => {
        await openFailed([]);
        await reload();
        await settled();
        await edit((props) => props.onEditShot('pier', { mirror: true }));
        const changed = { ...SHOTS, pier: { ...SHOTS.pier, mirror: true } };
        await expectShots('two', changed);
        await settled();
        expect(shotsOf('one')).toEqual(SHOTS);
        await retry();
        await expectShots('one', mirrored);
        expect(shotsOf('two')).toEqual(changed);
      });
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

      it('leaves mine on the older version when the new one refused them each time', async () => {
        const mine = await openThird();
        nextFinishing('three', changedFirst, changedFirst, changedFirst);
        await keepBoth();
        await expectError('Stale finishing The latest version is loaded; make your change again.',
          'Your shot settings could not be saved in Draft 3. Draft 1 still has them.');
        await settled();
        expect(shotsOf('one')).toEqual(mine);
        expect(shotsOf('three')['pier-2']).not.toHaveProperty('transitionIn');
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
