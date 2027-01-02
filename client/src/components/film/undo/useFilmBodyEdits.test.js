import { useRef, useState } from 'react';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import useFilmBodyEdits from './useFilmBodyEdits.js';
import { showBoardUndoToast } from '../../ui/BoardUndoToast.jsx';
import toast from '../../ui/Toast';

vi.mock('../../ui/BoardUndoToast.jsx', () => ({ showBoardUndoToast: vi.fn() }));
vi.mock('../../ui/Toast', () => ({ default: vi.fn() }));

const script = '[[SHOT a 4s]]\nOne.\n[[TAKE one.mp4 | One | approved]]\n\n[[SHOT b 6s]]\nTwo.\n[[TAKE two.mp4 | Two]]';
const merged = '[[SHOT a 10s]]\nOne.\nTwo.\n[[TAKE one.mp4 | One | approved]]\n[[TAKE two.mp4 | Two]]';
const longer = merged.replace('10s', '12s');

// The draft as the page holds it: a save stores what is on screen.
function mount(extra = {}) {
  const saves = vi.fn();
  const hook = renderHook(() => {
    const [body, setBody] = useState(script);
    const [savedBody, setSavedBody] = useState(script);
    const bodyRef = useRef(body);
    bodyRef.current = body;
    const savedBodyRef = useRef(savedBody);
    savedBodyRef.current = savedBody;
    const [saveQuietly] = useState(() => () => { saves(bodyRef.current); setSavedBody(bodyRef.current); });
    const edits = useFilmBodyEdits({
      draft: { body, savedBody, setBody, bodyRef, savedBodyRef, saveQuietly }, activeDraftVersionId: 'v1', setScriptEditReset: vi.fn(), ...extra,
    });
    return { ...edits, body };
  });
  const run = (fn) => act(() => { fn(hook.result.current); });
  return { saves, page: () => hook.result.current, run };
}

describe('useFilmBodyEdits discarding text whose settings are saved (#28318)', () => {
  const settings = (name) => ({ finishing: { [name]: { before: {}, after: {} } } });
  // A draft whose saves start with `start()` and end with `land(ok)`, as the page's do.
  function mountSaving() {
    const restoreFields = vi.fn();
    const hook = renderHook(() => {
      const [body, setBody] = useState(script);
      const [savedBody, setSavedBody] = useState(script);
      const [saving, setSaving] = useState(false);
      const bodyRef = useRef(body);
      bodyRef.current = body;
      const savedBodyRef = useRef(savedBody);
      savedBodyRef.current = savedBody;
      const sent = useRef(null);
      const [start] = useState(() => () => { sent.current = bodyRef.current; setSaving(true); });
      const edits = useFilmBodyEdits({
        draft: { body, savedBody, saving, setBody, bodyRef, savedBodyRef, saveQuietly: start }, activeDraftVersionId: 'v1', setScriptEditReset: vi.fn(),
        finishing: { restoreFields },
      });
      return { ...edits, body, start, land: (ok) => { setSaving(false); if (ok) setSavedBody(sent.current); } };
    });
    const run = (fn) => act(() => { fn(hook.result.current); });
    return { restoreFields, run };
  }

  it('takes back only the edits made after the text a save is carrying, newest first', () => {
    const { restoreFields, run } = mountSaving();
    run((p) => p.replaceBody(merged, 'Saved split', { settings: settings('saved') }));
    run((p) => p.start());
    run((p) => p.replaceBody(longer, 'Second split', { settings: settings('second') }));
    run((p) => p.replaceBody(`${longer}!`, 'Third split', { settings: settings('third') }));
    run((p) => p.land(true));
    run((p) => p.revertUnsavedSettings());
    expect(restoreFields.mock.calls).toEqual([[settings('third').finishing, 'undo'], [settings('second').finishing, 'undo']]);
    run((p) => p.revertUnsavedSettings());
    expect(restoreFields).toHaveBeenCalledTimes(2);
  });

  it('makes a saved edit again when the save of its undo failed and the director discards that', () => {
    const { restoreFields, run } = mountSaving();
    run((p) => p.replaceBody(merged, 'Split shot', { save: true, settings: settings('split') }));
    run((p) => p.land(true));
    run((p) => p.lastEdit.undo());
    run((p) => p.land(false));
    restoreFields.mockClear();
    run((p) => p.revertUnsavedSettings());
    expect(restoreFields.mock.calls).toEqual([[settings('split').finishing, 'redo']]);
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
