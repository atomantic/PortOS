import { useRef, useState } from 'react';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { restoreChanges } from './settingChanges.js';
import useFilmBodyEdits from './useFilmBodyEdits.js';

vi.mock('../../ui/BoardUndoToast.jsx', () => ({ showBoardUndoToast: vi.fn() }));

/** The settings slots as the page holds them, each keeping what an edit leaves. */
const fakeSlots = (shots = {}) => {
  const finishing = {
    shots,
    editShots: (edit) => { finishing.shots = edit(finishing.shots); return {}; },
    restoreFields: (changes, direction) => { finishing.editShots((entries) => restoreChanges(entries, changes, direction)); },
  };
  return { finishing, soundtrack: { editTracks: () => ({}) } };
};

const script = '[[SHOT a 4s]]\nOne.\n[[TAKE one.mp4 | One | approved]]\n\n[[SHOT b 6s]]\nTwo.\n[[TAKE two.mp4 | Two]]';
const merged = '[[SHOT a 10s]]\nOne.\nTwo.\n[[TAKE one.mp4 | One | approved]]\n[[TAKE two.mp4 | Two]]';
const longer = merged.replace('10s', '12s');

// The draft as the page holds it: a save stores what is on screen.
function mount() {
  const saves = vi.fn();
  const slots = fakeSlots();
  const hook = renderHook(() => {
    const [body, setBody] = useState(script);
    const [savedBody, setSavedBody] = useState(script);
    const bodyRef = useRef(body);
    bodyRef.current = body;
    const savedBodyRef = useRef(savedBody);
    savedBodyRef.current = savedBody;
    const [saveQuietly] = useState(() => () => { saves(bodyRef.current); setSavedBody(bodyRef.current); });
    const edits = useFilmBodyEdits({
      draft: { body, savedBody, setBody, bodyRef, savedBodyRef, saveQuietly }, activeDraftVersionId: 'v1', setScriptEditReset: vi.fn(), ...slots,
    });
    return { ...edits, body };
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
      const sent = useRef(null);
      const [start] = useState(() => () => { sent.current = bodyRef.current; setSaving(true); });
      const edits = useFilmBodyEdits({
        draft: { body, savedBody, saving, setBody, bodyRef, savedBodyRef, saveQuietly: start }, activeDraftVersionId: 'v1', setScriptEditReset: vi.fn(),
        ...slots,
      });
      return { ...edits, body, start, land: (ok) => { setSaving(false); if (ok) setSavedBody(sent.current); } };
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
