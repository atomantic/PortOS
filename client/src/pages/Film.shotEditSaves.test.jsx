// An edit of shots always saves the script, with what was typed before it, and typing alone waits for Save script (#28720). These
// follow both through Undo, Redo, slow, failed and refused saves and a reload, against a stand-in for the server's stored draft.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { addChapter, allDraftsLink, draft, editShot, open, openChapters, openPanel, panel, pushWorkChanged, saveScript, saveScriptButton, settleFilm, shotText } from '../test/filmPageMocks.jsx';
import { getWritersRoomWork, saveWritersRoomDraft } from '../services/apiWritersRoom.js';
import { saveWritersRoomFinishing } from '../services/apiFilm.js';
import { filmScript, insertFilmTake } from '../lib/filmScript.js';
import toast from '../components/ui/Toast';

const timeline = vi.hoisted(() => ({ props: null }));
vi.mock('../components/musicVideo/shot/ShotTimeline', () => ({ default: (props) => { timeline.props = props; return null; } }));

const SCRIPT = draft.activeDraftBody.replace('[[TAKE pier.png | Frame]]\n', '').replace('INT. CABIN - DAY\n\n', '');
const TYPED = SCRIPT.replace('A boat drifts.', 'A boat sails.');
let stored;
let revision;

const current = () => structuredClone({ ...draft, activeDraftBody: stored.body, activeDraftVersionId: 'one', drafts: [{ id: 'one', contentHash: stored.hash, finishing: stored.finishing }] });
const store = (body) => Object.assign(stored, { body, hash: `h${++revision}` });
const offline = async () => { throw new Error('Offline'); };

const openPage = async (path = '/film/example/script/pier') => {
  timeline.props = null;
  open(path);
  await waitFor(() => expect(timeline.props).toBeTruthy());
  await settleFilm();
};
const reload = async () => { cleanup(); await openPage(); };
/** Types `line` over the first line of the shot's text. */
const typeIn = (field, line) => fireEvent.change(field, { target: { value: field.value.replace(/A boat .*/, line) } });
const type = (line) => typeIn(editShot(), line);
const edit = (run) => act(async () => { run(timeline.props); });
const split = (props) => { const pier = props.project.scenes.find(({ sceneId }) => sceneId === 'pier'); props.onSplitShot('pier', pier.startSec + 2); };
const moveCut = (t) => (props) => props.onMoveCut('pier', 'end', t);
const moveShot = (props) => props.onReorder(0, 1);
const removeShot = (props) => props.shotActions.find(({ id }) => id === 'remove').onSelect();
const key = async (init) => {
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true, ...init })); });
  await settleFilm();
};
const undo = () => key();
const redo = () => key({ shiftKey: true });
const order = (body = stored.body) => filmScript(body).scenes.map(({ sceneId }) => sceneId);
const asksBeforeClosing = () => {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};
const expectSaved = () => {
  expect(saveScriptButton()).not.toBeInTheDocument();
  expect(asksBeforeClosing()).toBe(false);
};
const expectUnsaved = () => {
  expect(saveScriptButton()).toBeEnabled();
  expect(asksBeforeClosing()).toBe(true);
};
/** Keeps the next script save open until the returned function is called, which answers it as the server does. */
const holdSave = () => {
  const answer = saveWritersRoomDraft.getMockImplementation();
  const { promise, resolve } = Promise.withResolvers();
  saveWritersRoomDraft.mockImplementationOnce(async (...args) => { await promise; return answer(...args); });
  return async () => { await act(async () => { resolve(); }); await settleFilm(); };
};

describe('Film edits of shots save the script (#28720)', () => {
  let expectedErrors;
  beforeEach(() => {
    expectedErrors = [];
    vi.spyOn(toast, 'error');
    revision = 0;
    stored = { body: SCRIPT, hash: 'h0', finishing: { revision: 'f0', filmLook: null, shots: { pier: { transitionOut: 'fade' } } } };
    getWritersRoomWork.mockImplementation(async () => current());
    saveWritersRoomDraft.mockImplementation(async (_id, body, { baseDraft }) => {
      if (baseDraft.contentHash !== stored.hash) throw Object.assign(new Error('Changed elsewhere'), { status: 409, code: 'DRAFT_CONFLICT' });
      store(body);
      return current();
    });
    saveWritersRoomFinishing.mockImplementation(async (_id, _draftId, { baseRevision: _base, ...finishing }) => {
      stored.finishing = { ...structuredClone(finishing), revision: `f${++revision}` };
      return structuredClone(stored.finishing);
    });
  });
  afterEach(() => {
    const errors = toast.error.mock.calls.map(([message]) => message);
    cleanup();
    vi.restoreAllMocks();
    for (const mock of [getWritersRoomWork, saveWritersRoomDraft, saveWritersRoomFinishing]) mock.mockReset();
    // Last, so that a failure here leaves nothing behind for the next test.
    expect(errors).toEqual(expectedErrors);
  });

  it('stores a typed word with the split made after it, and a reload shows the fade on the second half', async () => {
    await openPage();
    type('A boat sails.');
    await edit(split);
    await settleFilm();
    expect(saveWritersRoomDraft).toHaveBeenCalledOnce();
    expect(stored.body).toContain('A boat sails.');
    expect(order()).toEqual(['pier', 'pier-2', 'cabin']);
    expectSaved();

    await reload();
    expect(screen.getAllByText('A boat sails.').length).toBeGreaterThan(0);
    const fades = timeline.props.project.scenes.map(({ sceneId, transitionOut }) => [sceneId, transitionOut]);
    expect(fades).toEqual([['pier', undefined], ['pier-2', 'fade'], ['cabin', undefined]]);
  });

  it('takes back the split, then what was typed before it, and makes both again, each stored', async () => {
    await openPage();
    type('A boat sails.');
    await edit(split);
    await settleFilm();
    const both = structuredClone(stored);

    await undo();
    expect(stored.body).toBe(TYPED);
    expect(stored.finishing.shots).toEqual({ pier: { transitionOut: 'fade' } });
    await undo();
    expect(stored.body).toBe(SCRIPT);
    expect(screen.getByRole('status', { name: 'Undo status' })).toHaveTextContent('Undid Script typing');
    expectSaved();

    await redo();
    expect(stored.body).toBe(TYPED);
    await redo();
    expect(stored.body).toBe(both.body);
    expect(stored.finishing.shots).toEqual(both.finishing.shots);
    expectSaved();
  });

  it('stores a moved, added and removed shot and a split after them, through a reload, Undo and Redo', async () => {
    await openPage();
    const add = async () => {
      openPanel('shots');
      await act(async () => { fireEvent.click(panel('shots').getByRole('button', { name: 'Add shot' })); });
    };
    const texts = [stored.body];
    for (const make of [() => edit(moveShot), add, () => edit(removeShot), () => edit(split)]) {
      await make();
      await settleFilm();
      expectSaved();
      texts.push(stored.body);
    }
    expect(texts.map((text) => order(text))).toEqual([
      ['pier', 'cabin'], ['cabin', 'pier'], ['cabin', 'pier', 'shot-3'], ['cabin', 'pier'], ['cabin', 'pier', 'pier-2'],
    ]);
    for (const text of texts.slice(0, -1).reverse()) {
      await undo();
      expect(stored.body).toBe(text);
      expectSaved();
    }
    for (const text of texts.slice(1)) {
      await redo();
      expect(stored.body).toBe(text);
      expectSaved();
    }
    await reload();
    expect(timeline.props.project.scenes.map(({ sceneId }) => sceneId)).toEqual(['cabin', 'pier', 'pier-2']);
  });

  it('leaves typing alone unsaved, and asks before the page closes', async () => {
    await openPage();
    type('A boat sails.');
    await settleFilm();
    expect(saveWritersRoomDraft).not.toHaveBeenCalled();
    expectUnsaved();
    await undo();
    expect(stored.body).toBe(SCRIPT);
    await act(async () => { fireEvent.click(allDraftsLink()); });
    expect(screen.getByRole('button', { name: 'Discard' })).toBeInTheDocument();
  });

  it('leaves what is typed during the save of a cut in its field, unsaved', async () => {
    await openPage();
    type('A boat sails.');
    const finish = holdSave();
    await edit(moveCut(3));
    const field = editShot();
    field.focus();
    typeIn(field, 'A boat sails on.');
    field.setSelectionRange(6, 6);
    await finish();
    expect(stored.body).toContain('A boat sails.');
    expect(stored.body).toContain('[[SHOT pier 3s');
    expect(shotText()).toBe(field);
    expect(field).toHaveFocus();
    expect(field.value).toContain('A boat sails on.');
    expect(field.selectionStart).toBe(6);
    expectUnsaved();

    // The next edit saves it, and it is a step of its own.
    await edit(moveCut(2));
    await settleFilm();
    expect(stored.body).toContain('A boat sails on.');
    await undo();
    await undo();
    expect(stored.body).toContain('A boat sails.');
    expect(stored.body).toContain('[[SHOT pier 3s');
    await undo();
    expect(stored.body).toBe(TYPED);
  });

  it('sends the newest cut after the save that runs, without what was typed after it', async () => {
    await openPage();
    const finish = holdSave();
    await edit(moveCut(3));
    await edit(moveCut(2));
    type('A boat sails.');
    await finish();
    expect(filmScript(stored.body).scenes.map(({ sceneId, startSec, endSec }) => [sceneId, startSec, endSec])).toEqual([['pier', 0, 2], ['cabin', 2, 10]]);
    expect(stored.body).toContain('A boat drifts.');
    expectUnsaved();
    saveScript();
    await settleFilm();
    expect(stored.body).toContain('A boat sails.');
    expectSaved();
  });

  it('stores a cut made while Save script runs', async () => {
    await openPage();
    type('A boat sails.');
    const finish = holdSave();
    await act(async () => { saveScript(); });
    await edit(moveCut(3));
    await finish();
    expect(saveWritersRoomDraft.mock.calls[0][1]).toBe(TYPED);
    expect(stored.body).toContain('A boat sails.');
    expect(stored.body).toContain('[[SHOT pier 3s');
    expectSaved();
  });

  it('keeps a cut whose save failed until the next edit saves both', async () => {
    await openPage();
    type('A boat sails.');
    saveWritersRoomDraft.mockImplementationOnce(offline);
    await edit(split);
    await settleFilm();
    expectedErrors = ['Save failed: Offline'];
    expect(stored.body).toBe(SCRIPT);
    expect(saveWritersRoomDraft).toHaveBeenCalledOnce();
    expectUnsaved();

    await undo();
    expect(stored.body).toBe(TYPED);
    await redo();
    expect(order()).toEqual(['pier', 'pier-2', 'cabin']);
    expectSaved();
  });

  it('sends a cut again with a take that the server filed meanwhile, and leaves later typing unsaved', async () => {
    await openPage();
    // A render finished, and the page has not heard of it when the cut is saved.
    store(insertFilmTake(SCRIPT, 'cabin', 'render.mp4', 'Clip 1'));
    const finish = holdSave();
    await edit(moveCut(3));
    type('A boat sails.');
    await finish();
    expectedErrors = ['Save failed: Changed elsewhere'];
    await pushWorkChanged({ draftId: 'one', part: 'body' });
    await settleFilm();
    expect(stored.body).toContain('[[SHOT pier 3s');
    expect(stored.body).toContain('render.mp4');
    expect(stored.body).toContain('A boat drifts.');
    expect(shotText().value).toContain('A boat sails.');
    expectUnsaved();
  });

  it('leaves a chapter for Save script, and the next cut saves it, each as its own step', async () => {
    await openPage();
    type('A boat sails.');
    await openChapters();
    await act(async () => { addChapter('The Harbour'); });
    await settleFilm();
    expect(saveWritersRoomDraft).not.toHaveBeenCalled();
    expectUnsaved();

    await edit(moveCut(3));
    await settleFilm();
    expect(stored.body).toContain('The Harbour');
    expectSaved();
    await undo();
    expect(stored.body).toContain('The Harbour');
    expect(stored.body).toContain('[[SHOT pier 4s');
    await undo();
    expect(stored.body).toBe(TYPED);
    await undo();
    expect(stored.body).toBe(SCRIPT);
    expectSaved();
  });
});
