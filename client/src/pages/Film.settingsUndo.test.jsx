// Undo and Redo of shot settings (#28323): looks, crops, speed, transitions, effects, text and 3D blocking are in the one list
// with the script edits. A stand-in for the server keeps what each save sends.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { activeVersion, closeShotEditor, draft, durationField, editFullText, editShot, errorAlert, fullScreenplay, kodakTile, openFilm, openPanel, openShotEditor, panel, pushWorkChanged, saveScript, settleFilm, shotEditor, shotRow, slotsSaved, stepShot, switchVersion } from '../test/filmPageMocks.jsx';
import { getWritersRoomWork, saveWritersRoomDraft, setWritersRoomActiveDraft } from '../services/apiWritersRoom.js';
import { saveFilmCreditsShot, saveWritersRoomFinishing, saveWritersRoomPreviz } from '../services/apiFilm.js';
import { filmScript, writeFilmCreditsShot } from '../../../server/lib/film/filmScript.js';
import { retimeFilmPreviz } from '../../../server/lib/film/filmPreviz.js';
import { blockingRetimes } from '../../../server/lib/film/retime/rolledCutPatch.js';
import { normalizeCreditsOutro } from '../../../server/lib/musicVideo/musicVideoCreditsOutro.js';
import { filmLookPreset } from '../lib/filmLook.js';
import { applyFilmShotEdits } from '../../../server/lib/film/shotEdits.js';
import toast, { Toaster } from '../components/ui/Toast';

const timeline = vi.hoisted(() => ({ props: null }));
vi.mock('../components/musicVideo/shot/ShotTimeline', () => ({ default: (props) => { timeline.props = props; return null; } }));

const SCRIPT = draft.activeDraftBody.replace('[[TAKE pier.png | Frame]]\n', '');
const WITHOUT_PIER = SCRIPT.slice(0, SCRIPT.indexOf('[[SHOT pier')) + SCRIPT.slice(SCRIPT.indexOf('INT. CABIN'));
const look = (values) => ({ ...filmLookPreset('kodak-vision3-500t'), ...values, preset: 'custom' });
const TEXT = { text: 'THE PIER', startSec: 0.5 };
let stored;
let revision;

const conflict = (slot) => Object.assign(new Error(`${slot} changed elsewhere.`), { status: 409 });
function serve(shots = {}, previz = undefined) {
  revision = 0;
  stored = { body: SCRIPT, hash: 'h0', finishing: { revision: 'f0', filmLook: null, shots }, previz };
  getWritersRoomWork.mockImplementation(async () => structuredClone({ ...draft, activeDraftBody: stored.body, activeDraftVersionId: 'one',
    drafts: [{ id: 'one', label: 'First', contentHash: stored.hash, finishing: stored.finishing, previz: stored.previz }, { id: 'two', label: 'Second', contentHash: 'h-two', finishing: stored.second }] }));
  saveWritersRoomPreviz.mockImplementation(async (_id, _draftId, { baseRevision, baseContentHash, previz: next }) => {
    if (baseRevision !== stored.previz.revision || baseContentHash !== stored.hash) throw conflict('Blocking');
    stored.previz = { ...structuredClone(next), revision: `p${++revision}` };
    return structuredClone(stored.previz);
  });
  saveWritersRoomDraft.mockImplementation(async (id, body) => {
    Object.assign(stored, { body, hash: `h${++revision}` });
    return getWritersRoomWork(id);
  });
  saveWritersRoomFinishing.mockImplementation(async (_id, _draftId, { baseRevision, ...finishing }) => {
    if (baseRevision !== stored.finishing.revision) throw conflict('Finishing');
    stored.finishing = { ...structuredClone(finishing), revision: `f${++revision}` };
    return structuredClone(stored.finishing);
  });
}
/** A change that another page or an agent saved. */
const changeElsewhere = (finishing) => {
  stored.finishing = { ...stored.finishing, ...finishing, revision: `elsewhere-${++revision}` };
};
const settled = async () => { await slotsSaved(); await settleFilm(); };
const openShot = async (shots) => { serve(shots); await openFilm(undefined, '/film/example/shot/pier'); };
// The clock moves between edits, so that only the steps of one gesture join.
let now = 0;
const later = (ms = 5000) => { now += ms; };
const edit = async (patch, id = 'pier') => {
  later();
  await act(async () => { timeline.props.onEditShot(id, patch); });
  await settled();
};
const key = async (init, target = window) => {
  await act(async () => { target.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true, ...init })); });
  await settleFilm();
};
const undo = async () => { await key(); await settled(); };
const redo = async () => { await key({ shiftKey: true }); await settled(); };
const pier = () => stored.finishing.shots.pier;
const undoButton = (scope = shotEditor()) => scope.queryByRole('button', { name: 'Undo' });
const announced = () => screen.getByRole('status', { name: 'Undo status' });

describe('Film undo of shot settings (#28323)', () => {
  beforeEach(() => {
    now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.spyOn(toast, 'error');
  });
  afterEach(() => {
    cleanup();
    toast.dismiss();
    vi.restoreAllMocks();
    for (const mock of [getWritersRoomWork, saveWritersRoomDraft, saveWritersRoomFinishing, saveWritersRoomPreviz]) mock.mockReset();
  });

  it('takes back a look, crop, speed, transition and glitch in reverse order, makes them again, and saves each step', async () => {
    const before = { clipVolume: 0.5, glitches: [{ atSec: 1, style: 'glitch', strength: 0.3 }] };
    await openShot({ pier: before });
    const states = [before];
    for (const patch of [
      { filmLook: look({ grain: 0.4 }) }, { framing: { fit: 'crop', x: 20, y: 50 } }, { speedFps: 12 }, { transitionOut: 'fade' }, { glitches: null },
    ]) {
      await edit(patch);
      states.push(structuredClone(pier()));
    }
    expect(states.at(-1)).toMatchObject({ speedFps: 12, transitionOut: 'fade', framing: { x: 20 }, filmLook: { grain: 0.4 } });
    expect(states.at(-1)).not.toHaveProperty('glitches');
    for (const state of states.slice(0, -1).reverse()) {
      await undo();
      expect(pier()).toEqual(state);
    }
    expect(announced()).toHaveTextContent('Undid Change look of shot pier');
    for (const state of states.slice(1)) {
      await redo();
      expect(pier()).toEqual(state);
    }
    expect(announced()).toHaveTextContent('Redid Change glitches of shot pier');
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('names the newest change on the shot editor’s Undo button, and makes one step of a drag or of quick clicks', async () => {
    await openShot({ pier: { clipVolume: 0.2 } });
    const editor = openShotEditor();
    fireEvent.click(editor.getByRole('button', { name: 'Approve' }));
    await settled();
    const take = undoButton().title;
    later();
    const faster = editor.getByRole('button', { name: 'Play clip faster' });
    for (let click = 0; click < 10; click += 1) {
      fireEvent.click(faster);
      later(200);
    }
    await settled();
    expect(pier().speedFps).toBe(10);
    expect(undoButton().title).toBe('Change speed of shot pier');

    later();
    const sound = editor.getByRole('slider', { name: /Clip sound/ });
    for (const value of ['40', '80', '150']) fireEvent.change(sound, { target: { value } });
    // The drag is not a change yet, so Undo still names the last one.
    expect(undoButton().title).toBe('Change speed of shot pier');
    fireEvent.pointerUp(sound);
    await settled();
    expect(pier().clipVolume).toBe(1.5);
    expect(undoButton().title).toBe('Change clip volume of shot pier');

    fireEvent.click(undoButton());
    await settled();
    expect(pier()).toEqual({ clipVolume: 0.2, speedFps: 10 });
    fireEvent.click(undoButton());
    await settled();
    expect(pier()).toEqual({ clipVolume: 0.2 });
    expect(undoButton().title).toBe(take);
  });

  it('keeps clicks that are more than a second apart, or that follow an Undo, as their own steps', async () => {
    await openShot();
    await edit({ speedFps: 1 });
    await edit({ speedFps: 2 });
    await undo();
    expect(pier()).toEqual({ speedFps: 1 });
    await act(async () => { timeline.props.onEditShot('pier', { speedFps: 3 }); });
    await settled();
    await undo();
    expect(pier()).toEqual({ speedFps: 1 });
  });

  it('keeps changes of different settings or shots within a second as their own steps', async () => {
    await openShot();
    for (const [id, patch] of [['pier', { mirror: true }], ['pier', { speedFps: 6 }], ['cabin', { speedFps: 6 }]]) {
      await act(async () => { timeline.props.onEditShot(id, patch); });
      await settled();
    }
    await undo();
    expect(stored.finishing.shots).toEqual({ pier: { mirror: true, speedFps: 6 } });
    await undo();
    expect(stored.finishing.shots).toEqual({ pier: { mirror: true } });
    await undo();
    expect(stored.finishing.shots).toEqual({});
  });

  it('keeps the order of a setting and a script edit, and the setting’s Undo after Save script', async () => {
    serve();
    await openFilm(undefined, '/film/example/script/pier');
    await edit({ transitionIn: 'fade' });
    later();
    await act(async () => { timeline.props.onSplitShot('pier', 2); });
    await waitFor(() => expect(stored.body).toContain('pier-2'));
    await settled();
    await undo();
    await waitFor(() => expect(stored.body).toBe(SCRIPT));
    expect(pier()).toEqual({ transitionIn: 'fade' });
    await undo();
    expect(pier()).toBeUndefined();
    await redo();
    expect(pier()).toEqual({ transitionIn: 'fade' });

    // Typing blocks the script edits only, and saving it clears them only.
    fireEvent.change(editShot(), { target: { value: 'A boat sails.' } });
    await key();
    await waitFor(() => expect(pier()).toBeUndefined());
    await key({ shiftKey: true });
    await waitFor(() => expect(pier()).toEqual({ transitionIn: 'fade' }));
    saveScript();
    await waitFor(() => expect(stored.body).toContain('A boat sails.'));
    await settled();
    await undo();
    expect(pier()).toBeUndefined();
    expect(stored.body).toContain('A boat sails.');
  });

  it('takes back a change made after a split, then the split, and makes both again', async () => {
    await openShot({ pier: { mirror: true } });
    await act(async () => { timeline.props.onSplitShot('pier', 2); });
    await waitFor(() => expect(stored.body).toContain('pier-2'));
    await settled();
    const split = structuredClone({ body: stored.body, shots: stored.finishing.shots });
    await edit({ transitionOut: 'fade' }, 'pier-2');
    const changed = structuredClone(stored.finishing.shots);
    expect(changed['pier-2']).toMatchObject({ mirror: true, transitionOut: 'fade' });

    await undo();
    expect(stored.body).toBe(split.body);
    expect(stored.finishing.shots).toEqual(split.shots);
    await undo();
    await waitFor(() => expect(stored.body).toBe(SCRIPT));
    expect(stored.finishing.shots).toEqual({ pier: { mirror: true } });
    await redo();
    await waitFor(() => expect(stored.body).toBe(split.body));
    expect(stored.finishing.shots).toEqual(split.shots);
    await redo();
    expect(stored.finishing.shots).toEqual(changed);
  });

  it('takes back a change of the text over a shot, then the text, and makes them again', async () => {
    await openShot({ pier: { mirror: true } });
    await edit({ textEffect: TEXT });
    const added = structuredClone(pier());
    expect(added.textEffect).toMatchObject(TEXT);
    await edit({ textEffect: { ...TEXT, text: 'The end' } });
    const changed = structuredClone(pier());
    expect(changed.textEffect.text).toBe('The end');
    await undo();
    expect(pier()).toEqual(added);
    expect(announced()).toHaveTextContent('Undid Change text of shot pier');
    await undo();
    expect(pier()).toEqual({ mirror: true });
    await redo();
    await redo();
    expect(pier()).toEqual(changed);
  });

  it('leaves Cmd+Z in a text field to the field, and undoes outside it', async () => {
    serve();
    await openFilm(undefined, '/film/example/script/pier');
    await edit({ speedFps: 6 });
    await key({}, editShot());
    await settled();
    expect(pier()).toEqual({ speedFps: 6 });
    await undo();
    expect(pier()).toBeUndefined();
  });

  it('does not overwrite later changes from elsewhere, and steps over an entry they replaced', async () => {
    await openShot();
    await edit({ mirror: true });
    await edit({ speedFps: 12 });
    changeElsewhere({ shots: { pier: { mirror: true, speedFps: 20, transitionOut: 'fade' } } });
    await pushWorkChanged({ draftId: 'one', part: 'finishing' });
    await settled();
    expect(undoButton(openShotEditor()).title).toBe('Change mirroring of shot pier');
    await undo();
    expect(pier()).toEqual({ speedFps: 20, transitionOut: 'fade' });
  });

  it('steps over the change of a shot that has left the script, to the one before it', async () => {
    await openShot({ cabin: { speedFps: 3 } });
    await edit({ speedFps: 5 }, 'cabin');
    await edit({ speedFps: 12 });
    stored.body = WITHOUT_PIER;
    stored.hash = 'elsewhere';
    await pushWorkChanged({ draftId: 'one', part: 'body' });
    await settled();
    await undo();
    expect(stored.finishing.shots).toEqual({ cabin: { speedFps: 3 }, pier: { speedFps: 12 } });
    expect(announced()).toHaveTextContent('Undid Change speed of shot cabin');
    await undo();
    expect(stored.finishing.shots).toEqual({ cabin: { speedFps: 3 }, pier: { speedFps: 12 } });
    expect(stored.body).not.toContain('pier');
  });

  it('does not bring back settings of a removed shot that were dropped for good', async () => {
    await openShot({ pier: { transitionOut: 'fade' } });
    stepShot('next');
    await edit({ speedFps: 5 }, 'cabin');
    await edit({ transitionOut: null });
    await edit({ mirror: true });
    stored.body = WITHOUT_PIER;
    stored.hash = 'elsewhere';
    await pushWorkChanged({ draftId: 'one', part: 'body' });
    await settled();
    openPanel('effects');
    fireEvent.click(panel('effects').getByRole('button', { name: 'Remove them' }));
    await settled();
    await undo();
    expect(stored.finishing.shots).toEqual({});
  });

  it('keeps a change whose save failed on the list, and saves the state from before it on Undo', async () => {
    await openShot({ pier: { mirror: true } });
    saveWritersRoomFinishing.mockRejectedValueOnce(new Error('Disk full'));
    const editor = openShotEditor();
    fireEvent.click(editor.getByRole('button', { name: 'Play clip faster' }));
    await waitFor(() => expect(errorAlert(shotEditor())).toHaveTextContent('Disk full'));
    expect(stored.finishing.shots).toEqual({ pier: { mirror: true } });
    expect(undoButton().title).toBe('Change speed of shot pier');
    fireEvent.click(undoButton());
    await settled();
    expect(shotEditor().getByRole('spinbutton', { name: 'Speed' })).toHaveValue(24);
    expect(pier()).toEqual({ mirror: true });
    expect(undoButton()).toBeNull();

    // A failed save of the Undo itself shows the undone state, and Redo makes the change again.
    await edit({ transitionIn: 'fade' });
    saveWritersRoomFinishing.mockRejectedValueOnce(new Error('Disk full'));
    await key();
    await waitFor(() => expect(errorAlert(shotEditor())).toHaveTextContent('Disk full'));
    expect(shotEditor().getByRole('button', { name: 'Redo' }).title).toBe('Change transition of shot pier');
    fireEvent.click(within(errorAlert(shotEditor())).getByRole('button', { name: /Retry/ }));
    await settled();
    expect(pier()).toEqual({ mirror: true });
    await redo();
    expect(pier()).toEqual({ mirror: true, transitionIn: 'fade' });
  });

  describe('when another page changed a setting after a failed save (#28580)', () => {
    const retry = async () => {
      fireEvent.click(within(errorAlert(shotEditor())).getByRole('button', { name: /Retry/ }));
      await settled();
    };
    const nextChange = () => edit({ transitionOut: 'fade' });
    const messages = () => toast.error.mock.calls.map(([message]) => message).filter((message) => typeof message === 'string');
    const fail = async (patch) => {
      await openShot({ cabin: { clipVolume: 0.5 } });
      openShotEditor();
      saveWritersRoomFinishing.mockRejectedValueOnce(new Error('Disk full'));
      await act(async () => { timeline.props.onEditShot('pier', patch); });
      await waitFor(() => expect(errorAlert(shotEditor())).toHaveTextContent('Disk full'));
    };
    const arrive = async (shots) => {
      changeElsewhere({ shots });
      await pushWorkChanged({ draftId: 'one', part: 'finishing' });
      await settleFilm();
    };

    it.each([
      ['Retry', retry, { speedFps: 12 }],
      ['another change', nextChange, { speedFps: 12, transitionOut: 'fade' }],
      ['Undo', undo, undefined],
    ])('keeps the look of another shot through %s, and shows it before that', async (_name, step, mine) => {
      await fail({ speedFps: 12 });
      const cabin = { clipVolume: 0.5, filmLook: look({ grain: 0.4 }) };
      await arrive({ cabin });
      expect(timeline.props.project.scenes.find(({ sceneId }) => sceneId === 'cabin')).toMatchObject(cabin);
      await step();
      expect(stored.finishing.shots).toEqual({ cabin, ...(mine && { pier: mine }) });
      expect(messages()).toEqual([]);
    });

    it.each([['Retry', retry], ['another change', nextChange]])('says so on %s when the other page changed the same setting, and loads its value', async (_name, step) => {
      await fail({ speedFps: 12 });
      const theirs = { cabin: { clipVolume: 0.5 }, pier: { speedFps: 20 } };
      await arrive(theirs);
      await step();
      expect(stored.finishing.shots).toEqual(theirs);
      expect(messages()).toEqual(['Finishing changed elsewhere. The latest version is loaded; make your change again.']);
      expect(timeline.props.project.scenes.find(({ sceneId }) => sceneId === 'pier')).toMatchObject(theirs.pier);
      expect(shotEditor().queryByRole('alert')).toBeNull();
    });
  });

  it('forgets the settings changes when a save is refused because another page changed them', async () => {
    await openShot();
    await edit({ mirror: true });
    changeElsewhere({ shots: { pier: { mirror: true, speedFps: 20 } } });
    await edit({ speedFps: 12 });
    await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
    await settled();
    expect(undoButton(openShotEditor())).toBeNull();
    await undo();
    expect(pier()).toEqual({ mirror: true, speedFps: 20 });
  });

  it('forgets the settings changes of a version when another one with the same settings is opened', async () => {
    await openShot();
    await edit({ mirror: true });
    expect(undoButton(openShotEditor())).not.toBeNull();
    closeShotEditor();
    stored.second = { revision: 's0', filmLook: null, shots: { pier: { mirror: true } } };
    const saves = saveWritersRoomFinishing.mock.calls.length;
    setWritersRoomActiveDraft.mockImplementationOnce(async (id) => ({ ...await getWritersRoomWork(id), activeDraftVersionId: 'two' }));
    switchVersion('Second');
    await waitFor(() => expect(activeVersion()).toHaveTextContent('Second'));
    await undo();
    expect(saveWritersRoomFinishing).toHaveBeenCalledTimes(saves);
    expect(undoButton(openShotEditor())).toBeNull();
    await settleFilm();
  });

  describe('of 3D blocking (#28671)', () => {
    const mark = (at, x) => ({ at, position: [x, 0, 0], facingDegrees: 0, pose: 'walk' });
    const lens = (at, x) => ({ at, position: [x, 2, 9], target: [0, 1, 0], focalLengthMm: 50 });
    const room = { set: { kind: 'builtin', id: 'room' }, viewShotId: null, holderId: null, visibleIds: null, aimId: null };
    const track = (instanceId, ...keys) => ({ instanceId, keys });
    const CAST = [{ id: 'ana', name: 'Ana' }, { id: 'bo', name: 'Bo' }];
    const SHOTS = {
      pier: { ...room, aimId: 'ana', camera: [lens(0, 0), lens(1, 4)], blocking: [track('ana', mark(0, 0), mark(0.25, 1), mark(0.5, 3), mark(1, 4)), track('bo', mark(0, 7))] },
      cabin: { ...room, blocking: [track('bo', mark(0, 2)), track('ana', mark(0, 5), mark(1, 6))] },
    };
    const openBlocking = async (shots = {}) => {
      serve(shots, { revision: 'p0', cast: CAST, shots: SHOTS });
      await openFilm(undefined, '/film/example/shot/pier');
      render(<Toaster />);
      openPanel('blocking');
      await screen.findByText('2 of 2 shots blocked');
    };
    const click = async (name) => {
      later();
      await act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
      await settled();
    };
    const enter = async (selector, value) => {
      const input = document.querySelector(selector);
      await act(async () => { fireEvent.change(input, { target: { value: String(value) } }); fireEvent.keyDown(input, { key: 'Enter' }); });
      await settled();
    };
    const undoInMessage = async (message) => {
      const text = await screen.findByText(message, { selector: 'span' });
      await act(async () => { fireEvent.click(within(text.parentElement).getByRole('button', { name: 'Undo' })); });
      await settled();
    };
    const before = { cast: CAST, shots: SHOTS };
    const blocking = () => ({ cast: stored.previz.cast, shots: stored.previz.shots });

    it('copies people to the chosen shots, which keep their camera, as one Undo step', async () => {
      await openBlocking();
      await click('Copy to other shots…');
      const dialog = within(screen.getByRole('dialog', { name: 'Copy blocking to other shots' }));
      expect(dialog.getByRole('checkbox', { name: /^People and set/ })).toBeChecked();
      expect(dialog.getByRole('checkbox', { name: /^Camera/ })).not.toBeChecked();
      fireEvent.click(dialog.getByRole('button', { name: 'All' }));
      expect(dialog.getByRole('status')).toHaveTextContent('1 of the chosen shots already has blocking that will be replaced.');
      await click('Copy to 1 shot');
      expect(screen.queryByRole('dialog', { name: 'Copy blocking to other shots' })).not.toBeInTheDocument();
      expect(stored.previz.shots.cabin).toEqual({ ...SHOTS.cabin, blocking: SHOTS.pier.blocking });
      expect(stored.previz.shots.pier).toEqual(SHOTS.pier);
      await undo();
      expect(blocking()).toEqual(before);
      expect(announced()).toHaveTextContent('Undid Copy blocking of shot pier to 1 shot');
    });

    it('continues from the previous shot, each person where they ended up, and takes that back in one step', async () => {
      await openBlocking();
      expect(screen.queryByRole('button', { name: 'Continue from previous shot' })).not.toBeInTheDocument();
      await act(async () => { stepShot('next'); });
      await click('Continue from previous shot');
      expect(stored.previz.shots.cabin.blocking).toEqual([
        track('ana', expect.objectContaining({ at: 0, position: [4, 0, 0] })), track('bo', expect.objectContaining({ at: 0, position: [7, 0, 0] })),
      ]);
      expect(stored.previz.shots.cabin).not.toHaveProperty('camera');
      await undo();
      expect(blocking()).toEqual(before);
    });

    it('brings back the marks and camera keys of a reset shot with Cmd+Z, saves them, and resets it again', async () => {
      await openBlocking();
      await click('Reset shot');
      const reset = structuredClone(blocking());
      expect(reset.shots.pier.camera).toBeUndefined();
      expect(reset.shots.pier.set.id).toBe('floor');
      expect(reset.shots.pier.blocking.flatMap(({ keys }) => keys.map(({ at }) => at))).not.toContain(0.25);
      await undo();
      expect(blocking()).toEqual(before);
      expect(announced()).toHaveTextContent('Undid Reset blocking of shot pier');
      await redo();
      expect(blocking()).toEqual(reset);
      await undo();
      expect(blocking()).toEqual(before);
      expect(toast.error).not.toHaveBeenCalled();
    });

    it('takes back a mark before the look that was changed before it', async () => {
      await openBlocking({ pier: { clipVolume: 0.5 } });
      await edit({ filmLook: look({ grain: 0.4 }) });
      later();
      await enter('#film-person-ana-pos-x', 2.5);
      expect(stored.previz.shots.pier.blocking[0].keys[0].position).toEqual([2.5, 0, 0]);
      await undo();
      expect(blocking()).toEqual(before);
      expect(pier()).toMatchObject({ filmLook: { grain: 0.4 } });
      await undo();
      expect(pier()).toEqual({ clipVolume: 0.5 });
      await redo();
      await redo();
      expect(stored.previz.shots.pier.blocking[0].keys[0].position).toEqual([2.5, 0, 0]);
    });

    it('makes one step of quick steps on one number, and not of another number', async () => {
      await openBlocking();
      later();
      await enter('#film-person-ana-pos-x', 0.1);
      later(200);
      await enter('#film-person-ana-pos-x', 0.2);
      later(200);
      await enter('#film-person-ana-facing', 5);
      expect(stored.previz.shots.pier.blocking[0].keys[0]).toMatchObject({ position: [0.2, 0, 0], facingDegrees: 5 });
      await undo();
      expect(stored.previz.shots.pier.blocking[0].keys[0]).toMatchObject({ position: [0.2, 0, 0], facingDegrees: 0 });
      await undo();
      expect(blocking()).toEqual(before);
    });

    it('brings a removed person back with their marks in every shot', async () => {
      await openBlocking();
      await click('Remove Ana');
      const removed = structuredClone(blocking());
      expect(JSON.stringify(removed)).not.toContain('ana');
      await undo();
      expect(blocking()).toEqual(before);
      await redo();
      expect(blocking()).toEqual(removed);
    });

    it.each([
      ['Reset shot', 'Reset blocking of shot pier'], ['Clear camera keys', 'Clear camera keys'], ['Leave Ana out', 'Leave Ana out'], ['Remove Ana', 'Remove Ana'],
    ])('shows a message with Undo after %s', async (button, message) => {
      await openBlocking();
      await click(button);
      expect(blocking()).not.toEqual(before);
      await undoInMessage(message);
      expect(blocking()).toEqual(before);
    });

    it('takes back a moved cut and the mark before it, also when the second Undo does not wait for the save', async () => {
      await openBlocking();
      later();
      await enter('#film-person-ana-pos-x', 2.5);
      const moved = structuredClone(blocking());
      later();
      await act(async () => { timeline.props.onMoveCut('pier', 'end', 3); });
      await waitFor(() => expect(stored.body).toContain('[[SHOT pier 3s'));
      await settled();
      expect(stored.previz.shots.pier.blocking[0].keys.map(({ at }) => at)).toEqual([0, 0.333, 0.667, 1]);
      const save = saveWritersRoomDraft.getMockImplementation();
      let release;
      const held = new Promise((resolve) => { release = resolve; });
      saveWritersRoomDraft.mockImplementationOnce(async (...args) => { await held; return save(...args); });
      await key();
      await key();
      expect(stored.body).toContain('[[SHOT pier 3s');
      await act(async () => { release(); });
      await waitFor(() => expect(stored.body).toBe(SCRIPT));
      await settled();
      await waitFor(() => expect(blocking()).toEqual(before));
      await redo();
      expect(blocking()).toEqual(moved);
      expect(toast.error).not.toHaveBeenCalled();
    });

    const moveCut = async (t) => {
      later();
      await act(async () => { timeline.props.onMoveCut('pier', 'end', t); });
      await waitFor(() => expect(stored.body).toContain(`[[SHOT pier ${t}s`));
      await settled();
    };
    const splitPier = async () => {
      later();
      await act(async () => { timeline.props.onSplitShot('pier', 2); });
      await waitFor(() => expect(stored.previz.shots).toHaveProperty('pier-2'));
      await settled();
    };
    /** Types in the script and saves, which leaves only the changes of settings on the undo list. */
    const typeAndSave = async () => {
      await act(async () => { fireEvent.click(screen.getByRole('tab', { name: 'Script' })); });
      fireEvent.change(editShot(), { target: { value: 'A boat sails.' } });
      saveScript();
      await waitFor(() => expect(stored.body).toContain('A boat sails.'));
      await settled();
      await act(async () => { screen.getByRole('tab', { name: 'Script' }).focus(); });
    };
    /** What another tab or an agent saved. */
    const saveElsewhere = async (change, part = 'previz') => {
      change(stored);
      stored.previz = { ...stored.previz, revision: `elsewhere-${++revision}` };
      await pushWorkChanged({ draftId: 'one', part });
      await settled();
    };
    const turnBo = (work) => {
      work.previz = structuredClone(work.previz);
      work.previz.shots.pier.blocking.find(({ instanceId }) => instanceId === 'bo').keys[0].facingDegrees = 90;
    };
    const timesOf = (keys) => keys.map(({ at, position }) => [at, position[0]]);
    const ana = (shot) => timesOf(shot.blocking.find(({ instanceId }) => instanceId === 'ana').keys);

    describe('with quick steps while a save of blocking runs', () => {
      // The server takes the requests in order, and each answer waits for its release.
      const during = async (steps) => {
        const [blockingSave, scriptSave] = [saveWritersRoomPreviz, saveWritersRoomDraft].map((mock) => {
          const save = mock.getMockImplementation();
          let release;
          const held = new Promise((resolve) => { release = resolve; });
          mock.mockImplementationOnce(async (...args) => { const answer = await save(...args); await held; return answer; });
          return release;
        });
        for (const init of steps) await key(init);
        await act(async () => { blockingSave(); });
        await act(async () => { scriptSave(); });
        await settled();
      };
      const twoMarks = async () => {
        later();
        await enter('#film-person-ana-pos-x', 1.5);
        later();
        await enter('#film-person-ana-facing', 30);
      };

      it.each([['cut', () => moveCut(3)], ['split', splitPier]])('undoes two marks and the %s before them', async (_name, change) => {
        await openBlocking();
        await change();
        await twoMarks();
        await during([{}, {}, {}]);
        await waitFor(() => expect(stored.body).toBe(SCRIPT));
        await waitFor(() => expect(blocking()).toEqual(before));
        expect(toast.error).not.toHaveBeenCalled();
      });

      it('makes two marks and the cut after them again', async () => {
        await openBlocking();
        await twoMarks();
        await moveCut(3);
        const all = structuredClone(blocking());
        for (let step = 0; step < 3; step += 1) await undo();
        await waitFor(() => expect(blocking()).toEqual(before));
        const again = { shiftKey: true };
        await during([again, again, again]);
        await waitFor(() => expect(stored.body).toContain('[[SHOT pier 3s'));
        await waitFor(() => expect(blocking()).toEqual(all));
        expect(toast.error).not.toHaveBeenCalled();
      });
    });

    describe('after the length of the shot changed', () => {
      // The marks of `pier` at 0, 1 and 2 s and its camera key at 0 s, in a shot of 3 s. At 3 s Ana is at 3.5, and the camera at 3.
      const PIER_IN_3S = { ana: [[0, 0], [0.333, 1], [0.667, 3], [1, expect.closeTo(3.5, 1)]], camera: [[0, 0], [1, 3]] };
      const places = () => ({ ana: ana(stored.previz.shots.pier), camera: timesOf(stored.previz.shots.pier.camera) });

      it.each([['Reset shot'], ['Clear camera keys'], ['Remove Ana']])('takes back %s at the film time of the marks', async (button) => {
        await openBlocking();
        await click(button);
        await moveCut(3);
        const without = structuredClone(blocking());
        await typeAndSave();
        await undo();
        expect(places()).toEqual(PIER_IN_3S);
        // `cabin` starts a second earlier now, so Ana walks from its second 1 to its end.
        expect(ana(stored.previz.shots.cabin)).toEqual([[0.143, 5], [1, 6]]);
        await redo();
        expect(blocking()).toEqual(without);
      });

      it('takes it back at the film time after an agent moved the cut', async () => {
        await openBlocking();
        await click('Reset shot');
        await saveElsewhere((work) => {
          const { version } = applyFilmShotEdits({ body: work.body, shots: {}, tracks: [], previz: blocking() }, [{ op: 'move-cut', shotId: 'pier', edge: 'end', atSec: 3 }]);
          Object.assign(work, { body: version.body, hash: 'agent', previz: version.previz });
        }, 'all');
        await undo();
        expect(places()).toEqual(PIER_IN_3S);
      });

      it('takes back a mark after the cut moved twice', async () => {
        await openBlocking();
        later();
        await enter('#film-person-ana-pos-x', 2.5);
        await moveCut(3.3);
        await moveCut(2.3);
        await typeAndSave();
        await undo();
        // The marks were made for 0, 1 and 2 s.
        expect(ana(stored.previz.shots.pier)).toEqual([[0, 0], [expect.closeTo(1 / 2.3, 2), 1], [expect.closeTo(2 / 2.3, 2), 3], [1, expect.closeTo(3.15, 1)]]);
      });

      it('takes back a mark after its shot moved whole, and after Script stretched it', async () => {
        await openBlocking();
        later();
        await enter('#film-person-ana-pos-x', 2.5);
        await saveElsewhere((work) => Object.assign(work, { body: work.body.replace('[[SHOT pier 4s', '[[SHOT pier 8s'), hash: 'typed' }), 'all');
        await undo();
        expect(blocking()).toEqual(before);
      });
    });

    describe('when a length is typed (#28713)', () => {
      const openPierText = async () => {
        await act(async () => { fireEvent.click(screen.getByRole('tab', { name: 'Script' })); });
        editShot();
      };
      const typeLength = async (...values) => {
        for (const value of values) {
          await act(async () => { fireEvent.change(durationField(), { target: { value } }); });
        }
      };
      const save = async (text) => {
        saveScript();
        await waitFor(() => expect(stored.body).toContain(text));
        await settled();
      };
      const cabinAna = () => ana(stored.previz.shots.cabin);
      const cutMessage = /had 3D marks outside its new length/;

      it('keeps every mark at its film time, whatever was typed before Save', async () => {
        await openBlocking();
        await openPierText();
        await typeLength('8', '1', '8');
        await save('[[SHOT pier 8s');
        expect(ana(stored.previz.shots.pier)).toEqual([[0, 0], [0.125, 1], [0.25, 3], [0.5, 4]]);
        expect(timesOf(stored.previz.shots.pier.camera)).toEqual([[0, 0], [0.5, 4]]);
        expect(stored.previz.shots.cabin).toEqual(SHOTS.cabin);
        expect(screen.queryByText(cutMessage)).toBeNull();
      });

      it('names the shot whose marks a shorter length moved to its edge', async () => {
        await openBlocking();
        await openPierText();
        await typeLength('2');
        await save('[[SHOT pier 2s');
        expect(ana(stored.previz.shots.pier)).toEqual([[0, 0], [0.5, 1], [1, 3]]);
        expect(await screen.findByText('Shot pier had 3D marks outside its new length. They are now at its edge.')).toBeInTheDocument();
      });

      it('applies a length typed in the full text and a moved cut in one save once each, and Undo gives the exact keys', async () => {
        await openBlocking();
        await act(async () => { fireEvent.click(screen.getByRole('tab', { name: 'Script' })); });
        editFullText();
        fireEvent.change(fullScreenplay(), { target: { value: SCRIPT.replace('[[SHOT cabin 6s', '[[SHOT cabin 12s') } });
        await act(async () => { timeline.props.onMoveCut('pier', 'end', 3); });
        await settled();
        await act(async () => { screen.getByRole('tab', { name: 'Script' }).focus(); });
        expect(saveWritersRoomDraft).toHaveBeenCalledOnce();
        expect(stored.body).toContain('[[SHOT pier 3s');
        expect(stored.body).toContain('[[SHOT cabin 13s');
        expect(ana(stored.previz.shots.pier)).toEqual([[0, 0], [0.333, 1], [0.667, 3], [1, expect.closeTo(3.5, 1)]]);
        // The marks of `cabin` were made for film seconds 4 and 10, and it now plays from 3 to 16.
        expect(cabinAna()).toEqual([[0.077, 5], [0.538, 6]]);
        const both = structuredClone(blocking());

        await undo();
        expect(stored.body).toBe(SCRIPT.replace('[[SHOT cabin 6s', '[[SHOT cabin 12s'));
        expect(stored.previz.shots.pier).toEqual(SHOTS.pier);
        expect(cabinAna()).toEqual([[0, 5], [0.5, 6]]);
        await undo();
        expect(stored.body).toBe(SCRIPT);
        expect(blocking()).toEqual(before);
        await redo();
        await redo();
        expect(stored.body).toContain('[[SHOT cabin 13s');
        expect(blocking()).toEqual(both);
      });

      it('gives back the exact keys when the cut whose save failed is taken back', async () => {
        await openBlocking();
        await act(async () => { fireEvent.click(screen.getByRole('tab', { name: 'Script' })); });
        editFullText();
        fireEvent.change(fullScreenplay(), { target: { value: SCRIPT.replace('[[SHOT cabin 6s', '[[SHOT cabin 12s') } });
        saveWritersRoomDraft.mockRejectedValueOnce(new Error('Offline'));
        await act(async () => { timeline.props.onMoveCut('pier', 'end', 3); });
        await settleFilm();
        expect(stored.body).toBe(SCRIPT);
        await act(async () => { screen.getByRole('tab', { name: 'Script' }).focus(); });
        await undo();
        expect(stored.body).toBe(SCRIPT.replace('[[SHOT cabin 6s', '[[SHOT cabin 12s'));
        expect(stored.previz.shots.pier).toEqual(SHOTS.pier);
        expect(cabinAna()).toEqual([[0, 5], [0.5, 6]]);
      });

      it('does not apply a length that an agent already applied', async () => {
        await openBlocking();
        await saveElsewhere((work) => {
          const { version } = applyFilmShotEdits({ body: work.body, shots: {}, tracks: [], previz: blocking() }, [{ op: 'move-cut', shotId: 'pier', edge: 'end', atSec: 3 }]);
          Object.assign(work, { body: version.body, hash: 'agent', previz: version.previz });
        }, 'all');
        const theirs = structuredClone(blocking());
        await typeAndSave();
        expect(blocking()).toEqual(theirs);
      });

      it('takes the blocking that a credits card with another length saved, so the next mark saves', async () => {
        const card = (durationSec) => ({ credits: normalizeCreditsOutro({ title: 'A Journey', enabled: true, durationSec }), artworkImageId: 'card.png', filename: 'card.png' });
        const { body } = writeFilmCreditsShot(SCRIPT, null, card(4));
        serve({}, { revision: 'p0', cast: CAST, shots: { ...SHOTS, credits: { ...room, blocking: [track('ana', mark(0, 0), mark(0.5, 1))] } } });
        stored.body = body;
        // As the server does it (services/writersRoom/filmCredits.js).
        saveFilmCreditsShot.mockImplementation(async (id, { shotId, credits }) => {
          const next = writeFilmCreditsShot(stored.body, shotId, { ...card(4), credits }).body;
          const retimed = retimeFilmPreviz(stored.previz, blockingRetimes(filmScript(stored.body).scenes, filmScript(next).scenes));
          Object.assign(stored, { body: next, hash: 'card', previz: { ...retimed, revision: 'card' } });
          return { work: await getWritersRoomWork(id), shotId };
        });
        await openFilm(undefined, '/film/example/shot/pier');
        render(<Toaster />);
        openPanel('shots');
        await act(async () => { fireEvent.click(within(shotRow('credits')).getByRole('button', { name: /credits ·/ })); });
        fireEvent.click(panel('shots').getByRole('button', { name: 'Edit credits' }));
        fireEvent.change(await screen.findByLabelText('Length'), { target: { value: '8' } });
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save credits' })); });
        await settled();
        openPanel('blocking');
        await screen.findByText('3 of 3 shots blocked');
        later();
        await enter('#film-person-ana-pos-x', 2.5);
        expect(timesOf(stored.previz.shots.credits.blocking[0].keys)).toEqual([[0, 2.5], [0.25, 1]]);
        expect(toast.error).not.toHaveBeenCalled();
      });
    });

    const viewFromCabin = (work) => {
      work.previz = structuredClone(work.previz);
      work.previz.shots.pier.viewShotId = 'cabin';
    };
    it.each([
      ['Reset shot', 'a split', splitPier],
      ['Reset shot', 'an agent that turned someone', () => saveElsewhere(turnBo)],
      ['Clear camera keys', 'an agent that chose the view of another shot', () => saveElsewhere(viewFromCabin)],
    ])('does not bring back a part of what %s took from a shot after %s', async (button, _name, change) => {
      await openBlocking();
      await click(button);
      await change();
      await typeAndSave();
      const left = structuredClone(blocking());
      await undo();
      expect(blocking()).toEqual(left);
    });

    describe('of a cut, when another tab turned someone in the shot since', () => {
      it.each([['cut', () => moveCut(2)], ['split', splitPier]])('puts the marks back where they were before the %s', async (_name, change) => {
        await openBlocking();
        await change();
        const cut = structuredClone(blocking());
        await saveElsewhere(turnBo);
        await undo();
        await waitFor(() => expect(stored.body).toBe(SCRIPT));
        await settled();
        const expected = structuredClone(before);
        turnBo({ previz: expected });
        const [bo, track] = [expected, blocking()].map(({ shots }) => shots.pier.blocking.find(({ instanceId }) => instanceId === 'bo').keys);
        expect(track[0]).toMatchObject({ at: 0, position: bo[0].position, facingDegrees: 90 });
        // Everything that nobody touched is exactly as before, also the marks that the shorter shot had lost.
        expect(ana(stored.previz.shots.pier)).toEqual(ana(SHOTS.pier));
        expect(stored.previz.shots.pier.camera).toEqual(SHOTS.pier.camera);
        expect(stored.previz.shots.cabin).toEqual(SHOTS.cabin);
        await redo();
        await waitFor(() => expect(ana(stored.previz.shots.pier)).toEqual(ana(cut.shots.pier)));
        expect(stored.previz.shots.pier.blocking[1].keys[0].facingDegrees).toBe(90);
      });

      it('leaves marks alone that never moved, because the save of the moved ones was refused', async () => {
        await openBlocking();
        const save = saveWritersRoomPreviz.getMockImplementation();
        // The other tab saves its blocking just before this page sends the marks for the moved cut.
        saveWritersRoomPreviz.mockImplementationOnce(async (...args) => {
          turnBo(stored);
          stored.previz.revision = 'elsewhere';
          return save(...args);
        });
        await moveCut(2);
        await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
        await settled();
        await undo();
        await waitFor(() => expect(stored.body).toBe(SCRIPT));
        await settled();
        expect(ana(stored.previz.shots.pier)).toEqual(ana(SHOTS.pier));
      });
    });

    it('forgets the blocking changes, and only those, when a save is refused because another page changed the blocking', async () => {
      await openBlocking();
      await edit({ mirror: true });
      await click('Clear camera keys');
      stored.previz = { ...stored.previz, shots: { ...stored.previz.shots, pier: { ...SHOTS.pier, set: { kind: 'builtin', id: 'plaza' } } }, revision: 'elsewhere' };
      const other = structuredClone(blocking());
      await click('Reset shot');
      await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
      await settled();
      await undo();
      expect(blocking()).toEqual(other);
      expect(pier()).toBeUndefined();
    });
  });

  it('undoes the film look and the frame with the button in the Film look panel', async () => {
    await openShot();
    openPanel('look');
    fireEvent.click(kodakTile());
    await settled();
    expect(stored.finishing.filmLook.preset).toBe('kodak-vision3-500t');
    later();
    fireEvent.change(panel('look').getByLabelText('Aspect'), { target: { value: '2.39:1' } });
    await settled();
    expect(undoButton(panel('look')).title).toBe('Change project frame');
    fireEvent.click(undoButton(panel('look')));
    await settled();
    expect(stored.finishing.frame).toBeUndefined();
    expect(undoButton(panel('look')).title).toBe('Change film look');
    fireEvent.click(undoButton(panel('look')));
    await settled();
    expect(stored.finishing.filmLook).toBeNull();
    fireEvent.click(panel('look').getByRole('button', { name: 'Redo' }));
    await settled();
    expect(stored.finishing.filmLook.preset).toBe('kodak-vision3-500t');
  });

  it('does not count a saved prompt as a step', async () => {
    await openShot();
    await edit({ prompt: 'Rain on the pier.' });
    expect(undoButton(openShotEditor())).toBeNull();
    await edit({ motionMode: true, motionPrompt: 'The rain eases.' });
    await undo();
    expect(pier()).toEqual({ prompt: 'Rain on the pier.', motionPrompt: 'The rain eases.' });
  });
});
