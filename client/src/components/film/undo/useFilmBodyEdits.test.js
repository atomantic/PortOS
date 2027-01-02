import { useRef, useState } from 'react';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { restoreChanges } from './settingChanges.js';
import useFilmBodyEdits from './useFilmBodyEdits.js';
import { showBoardUndoToast } from '../../ui/BoardUndoToast.jsx';
import toast from '../../ui/Toast';

vi.mock('../../ui/BoardUndoToast.jsx', () => ({ showBoardUndoToast: vi.fn() }));
vi.mock('../../ui/Toast', () => ({ default: vi.fn() }));

/** The settings slots as the page holds them, each keeping what an edit leaves. */
const fakeSlots = (shots = {}) => {
  const edit = (change) => { finishing.shots = change(finishing.shots); };
  const finishing = {
    shots,
    versions: { edit },
    restoreFields: (changes, direction) => edit((entries) => restoreChanges(entries, changes, direction)),
  };
  return { finishing, soundtrack: { versions: { edit: () => {} } } };
};

const script = '[[SHOT a 4s]]\nOne.\n[[TAKE one.mp4 | One | approved]]\n\n[[SHOT b 6s]]\nTwo.\n[[TAKE two.mp4 | Two]]';
const merged = '[[SHOT a 10s]]\nOne.\nTwo.\n[[TAKE one.mp4 | One | approved]]\n[[TAKE two.mp4 | Two]]';
const longer = merged.replace('10s', '12s');

// The draft as the page holds it: a save stores what is on screen.
function mount(extra = {}) {
  const saves = vi.fn();
  const slots = fakeSlots();
  const hook = renderHook(() => {
    const [body, setBody] = useState(script);
    const [savedBody, setSavedBody] = useState(script);
    const [switchingDraft, setSwitching] = useState(false);
    const bodyRef = useRef(body);
    bodyRef.current = body;
    const savedBodyRef = useRef(savedBody);
    savedBodyRef.current = savedBody;
    const selfSave = useRef(null);
    const sentBodyRef = useRef(null);
    const [saveQuietly] = useState(() => () => {
      const { text } = selfSave.current;
      selfSave.current = { text, sent: true };
      sentBodyRef.current = text;
      saves(text);
      setSavedBody(text);
    });
    const edits = useFilmBodyEdits({
      draft: { body, savedBody, switchingDraft, setBody, bodyRef, savedBodyRef, selfSave, sentBodyRef, saveQuietly }, activeDraftVersionId: 'v1', setScriptEditReset: vi.fn(), ...slots, ...extra,
    });
    return { ...edits, body, setSwitching };
  });
  const run = (fn) => act(() => { fn(hook.result.current); });
  return { saves, page: () => hook.result.current, run };
}

describe('useFilmBodyEdits discarding text whose settings are saved (#28318)', () => {
  // An edit that moved the clip start of shot `a`. Edits taken back in another order than newest first stop half-way.
  const settings = (from, to) => ({ finishing: { a: { before: { clipStartSec: from }, after: { clipStartSec: to } } } });
  // A draft whose saves start with `start()` and end with `land(ok)`, as the page's do. Its edits left shot `a` at `clipStartSec`.
  function mountSaving(clipStartSec) {
    const slots = fakeSlots({ a: { clipStartSec } });
    const hook = renderHook(() => {
      const [body, setBody] = useState(script);
      const [savedBody, setSavedBody] = useState(script);
      const [saving, setSaving] = useState(false);
      const bodyRef = useRef(body);
      bodyRef.current = body;
      const savedBodyRef = useRef(savedBody);
      savedBodyRef.current = savedBody;
      const selfSave = useRef(null);
      const sentBodyRef = useRef(null);
      const [start] = useState(() => () => { sentBodyRef.current = bodyRef.current; setSaving(true); });
      const saveQuietly = () => { selfSave.current.sent = true; start(); };
      const edits = useFilmBodyEdits({
        draft: { body, savedBody, saving, setBody, bodyRef, savedBodyRef, selfSave, sentBodyRef, saveQuietly }, activeDraftVersionId: 'v1', setScriptEditReset: vi.fn(),
        ...slots,
      });
      return { ...edits, body, start, land: (ok) => { setSaving(false); if (ok) setSavedBody(sentBodyRef.current); } };
    });
    const run = (fn) => act(() => { fn(hook.result.current); });
    return { clipStart: () => slots.finishing.shots.a.clipStartSec, run };
  }

  it('takes back only the edits made after the text a save is carrying, newest first', () => {
    const { clipStart, run } = mountSaving(4);
    run((p) => p.replaceBody(merged, 'Saved split', { settings: settings(1, 2) }));
    run((p) => p.start());
    run((p) => p.replaceBody(longer, 'Second split', { settings: settings(2, 3) }));
    run((p) => p.replaceBody(`${longer}!`, 'Third split', { settings: settings(3, 4) }));
    run((p) => p.land(true));
    run((p) => p.revertUnsavedSettings());
    expect(clipStart()).toBe(2);
    run((p) => p.revertUnsavedSettings());
    expect(clipStart()).toBe(2);
  });

  it('makes a saved edit again when the save of its undo failed and the director discards that', () => {
    const { clipStart, run } = mountSaving(2);
    run((p) => p.replaceBody(merged, 'Split shot', { save: true, settings: settings(1, 2) }));
    run((p) => p.land(true));
    run((p) => p.lastEdit.undo());
    run((p) => p.land(false));
    expect(clipStart()).toBe(1);
    run((p) => p.revertUnsavedSettings());
    expect(clipStart()).toBe(2);
  });
});

describe('useFilmBodyEdits with changes of settings alone (#28323)', () => {
  const change = (fields) => ({ finishing: { a: { before: {}, after: fields } } });
  const mountSettings = () => mount({ finishing: { canRestore: () => true, restoreFields: vi.fn() }, scenes: [{ sceneId: 'a' }] });
  const pressInMessage = async () => {
    let undone;
    await act(async () => { undone = await vi.mocked(showBoardUndoToast).mock.lastCall[1](); });
    return undone;
  };

  it('says in the message of a script edit that newer changes come first, and undoes it once they are undone', async () => {
    const { page, run } = mountSettings();
    run((p) => p.replaceBody(merged, 'Merge with next shot', { save: true }));
    run((p) => p.recordSettings(change({ speedFps: 12 })));
    expect(await pressInMessage()).toBe(false);
    expect(vi.mocked(toast).mock.lastCall[0]).toBe('Undo your newer changes first.');
    expect(page().body).toBe(merged);
    run((p) => p.lastEdit.undo());
    expect(await pressInMessage()).toBe(true);
    expect(page().body).toBe(script);
    expect(await pressInMessage()).toBe(false);
    expect(vi.mocked(toast).mock.lastCall[0]).toBe('That edit can no longer be undone.');
  });

  it('shows a message with Undo for an announced change, which no later one joins (#28329)', async () => {
    const { page, run } = mountSettings();
    vi.mocked(showBoardUndoToast).mockClear();
    run((p) => p.recordSettings({ ...change({ speedFps: 12 }), announce: true }));
    expect(vi.mocked(showBoardUndoToast).mock.lastCall[0]).toBe('Change speed of shot a');
    run((p) => p.recordSettings(change({ speedFps: 13 })));
    expect(showBoardUndoToast).toHaveBeenCalledOnce();
    expect(await pressInMessage()).toBe(false);
    expect(vi.mocked(toast).mock.lastCall[0]).toBe('Undo your newer changes first.');
    run((p) => p.lastEdit.undo());
    expect(await pressInMessage()).toBe(true);
    expect(page().lastEdit).toBeNull();
  });

  it('undoes and redoes changes of finishing, 3D blocking and the script in the order they were made (#28671)', () => {
    const shot = (x) => ({ blocking: [{ instanceId: 'ana', keys: [{ at: 0, position: [x, 0, 0] }] }] });
    const slots = fakeSlots();
    slots.finishing.canRestore = (settings, direction) => restoreChanges(slots.finishing.shots, settings.finishing, direction) !== slots.finishing.shots;
    const previz = { available: true, previz: { cast: [{ id: 'ana', name: 'Ana' }], shots: { a: shot(0) } } };
    previz.commit = (transform) => { previz.previz = transform(previz.previz); };
    const { page, run } = mount({ ...slots, previz, scenes: [{ sceneId: 'a' }] });
    const state = () => [slots.finishing.shots.a?.speedFps, previz.previz.shots.a.blocking[0].keys[0].position[0], page().body === merged];
    const setSpeed = (speedFps) => run((p) => {
      slots.finishing.shots = { a: { speedFps } };
      p.recordSettings({ finishing: { a: { before: { speedFps: undefined }, after: { speedFps } } } });
    });
    const move = (from, to) => run((p) => {
      const next = { ...previz.previz, shots: { a: shot(to) } };
      previz.previz = next;
      p.recordSettings({ previz: { before: { shots: { a: shot(from) } }, after: { shots: { a: shot(to) } } }, label: 'Move Ana' });
    });
    setSpeed(12);
    move(0, 1);
    run((p) => p.replaceBody(merged, 'Merge with next shot', { save: true }));
    move(1, 2);
    move(2, 3);
    const states = [[12, 3, true], [12, 1, true], [12, 1, false], [12, 0, false], [undefined, 0, false]];
    expect(state()).toEqual(states[0]);
    for (const [index, label] of ['Move Ana', 'Merge with next shot', 'Move Ana', 'Change speed of shot a'].entries()) {
      expect(page().lastEdit.label).toBe(label);
      run((p) => p.lastEdit.undo());
      expect(state()).toEqual(states[index + 1]);
    }
    expect(page().lastEdit).toBeNull();
    for (const expected of states.slice(0, -1).reverse()) {
      run((p) => p.nextEdit.redo());
      expect(state()).toEqual(expected);
    }
  });

  it('says in the message to wait while a version is being made, and undoes the edit after that (#28448)', async () => {
    const { page, run } = mountSettings();
    run((p) => p.replaceBody(merged, 'Merge with next shot'));
    run((p) => p.setSwitching(true));
    expect(await pressInMessage()).toBe(false);
    expect(vi.mocked(toast).mock.lastCall[0]).toBe('A version is still being made or opened. Choose Undo again in a moment.');
    expect(page().body).toBe(merged);
    run((p) => p.setSwitching(false));
    expect(await pressInMessage()).toBe(true);
    expect(page().body).toBe(script);
  });

  it('does not promise that in the message when the script was typed in since', async () => {
    const { run } = mountSettings();
    run((p) => p.replaceBody(merged, 'Merge with next shot'));
    run((p) => p.editBody(`${merged}!`));
    run((p) => p.recordSettings(change({ speedFps: 12 })));
    expect(await pressInMessage()).toBe(false);
    expect(vi.mocked(toast).mock.lastCall[0]).toBe('That edit can no longer be undone.');
  });

  it('keeps them when a take’s file is deleted, except one that would bring the file back', () => {
    const { page, run } = mountSettings();
    run((p) => p.recordSettings(change({ speedFps: 12 })));
    run((p) => p.editBody(merged, 'Merge with next shot'));
    run((p) => p.recordSettings({ finishing: { a: { before: { endFrame: 'two.png' }, after: { endFrame: undefined } } } }));
    run((p) => p.dropDeletedTake(longer, 'two.png'));
    expect(page().lastEdit.label).toBe('Change speed of shot a');
    run((p) => p.lastEdit.undo());
    expect(page().lastEdit).toBeNull();
    expect(page().body).toBe(longer);
  });

  it('keeps a change of 3D blocking when a take of the film is deleted (#28671)', () => {
    const room = (id) => ({ cast: [], shots: { a: { set: { kind: 'builtin', id } } } });
    const { page, run } = mount({ previz: { available: true, previz: room('plaza'), commit: vi.fn() }, scenes: [{ sceneId: 'a' }] });
    run((p) => p.recordSettings({ previz: { before: room('floor'), after: room('plaza') }, label: 'Change set' }));
    run((p) => p.dropDeletedTake(script.replace('\n[[TAKE two.mp4 | Two]]', ''), 'two.mp4'));
    expect(page().lastEdit?.label).toBe('Change set');
  });
});

describe('useFilmBodyEdits redo', () => {
  it('makes a merge and a length change again with the takes, saving each as the edit did', () => {
    const { page, run, saves } = mount();
    run((p) => p.replaceBody(merged, 'Merge with next shot', { save: true }));
    run((p) => p.replaceBody(longer, 'Change shot length', { save: true }));
    run((p) => p.lastEdit.undo());
    run((p) => p.lastEdit.undo());
    expect(page().body).toBe(script);
    run((p) => p.nextEdit.redo());
    expect(page().body).toBe(merged);
    expect(page().announcement.message).toBe('Redid Merge with next shot');
    run((p) => p.nextEdit.redo());
    expect(page().body).toBe(longer);
    expect(page().nextEdit).toBeNull();
    expect(saves.mock.lastCall).toEqual([longer]);
    run((p) => p.lastEdit.undo());
    expect(page().body).toBe(merged);
  });

  it('leaves a redone edit that waited for Save waiting for it', () => {
    const { page, run, saves } = mount();
    run((p) => p.replaceBody(merged, 'Merge with next shot'));
    run((p) => p.lastEdit.undo());
    run((p) => p.nextEdit.redo());
    expect(page().body).toBe(merged);
    expect(saves).not.toHaveBeenCalled();
  });

  it('does not redo over typing, and drops Redo on a new edit but not on one that changes nothing', () => {
    const { page, run } = mount();
    run((p) => p.editBody(merged, 'Remove shot'));
    run((p) => p.lastEdit.undo());
    run((p) => p.editBody(`${script}!`));
    expect(page().nextEdit).toBeNull();
    run(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true, shiftKey: true })); });
    expect(page().body).toBe(`${script}!`);
    run((p) => p.editBody(script));
    run((p) => p.editBody(script, 'Move cut'));
    expect(page().nextEdit.label).toBe('Remove shot');
    run((p) => p.editBody(longer, 'Change shot length'));
    expect(page().nextEdit).toBeNull();
  });
});
