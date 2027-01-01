// Local input draft that commits on blur.
//
// Use when: Bible-editor-style single-field input that must dedupe sibling races.
//
// Local draft buffer that commits on blur. Bible-editor inputs buffer
// keystrokes locally so a textarea keystroke doesn't fire a universe-wide
// round-trip per character. `onChange` accepts either a synthetic event or
// a raw string. `onBlur` is a no-op when the draft equals the persisted
// value, so a focus-without-edit doesn't fire a redundant PATCH. Persisted
// `null`/`undefined` coerces to `''` so the input doesn't flip between
// controlled and uncontrolled.
//
// An `onCommit` that returns a promise keeps the typed text in the field until
// the save answers, and after a failed save until the next blur.
import { useRef, useState } from 'react';
import { useDraftCommitMode } from './useDraftCommitMode';

// Returned by an `onCommit` that declines the draft, or resolved by one whose
// save failed. The draft then stays in the field so the user can see and
// correct what they typed, and the next blur sends it again.
export const REFUSED = Symbol('useFieldDraft.refused');

const isPromise = (value) => typeof value?.then === 'function';
const refuseUnsaved = (answer) => (answer === false || answer === null ? REFUSED : answer);

/** `onCommit` result for a save that reports its own failure and answers `false` or `null`: that answer becomes `REFUSED`. */
export const refuseFailed = (save) => (isPromise(save) ? save.then(refuseUnsaved) : refuseUnsaved(save));

/**
 * Sends one blurred draft and clears it once it is saved. Shared with `useRowDraft`.
 *
 * @param {object} draft
 * @param {{ current: { text: string }|null }} draft.inFlight - the newest save without an answer. Only that one settles the draft.
 * @param {string} draft.text - what the field shows
 * @param {string} draft.persisted - the saved value
 * @param {() => unknown} draft.send - a promise keeps the draft until it settles. `REFUSED` or a rejection keeps it after that.
 * @param {(text: string) => void} draft.clear - drops the draft if it still is `text`
 */
export function commitDraft({ inFlight, text, persisted, send, clear }) {
  // One edit can leave the field twice: a slider commits on pointer-up and again on blur.
  if (inFlight.current?.text === text) return;
  // During a save the saved value is about to change, so the old text typed back is an edit too.
  if (!inFlight.current && text === persisted) { clear(text); return; }
  const answer = send();
  if (answer === REFUSED) return;
  if (!isPromise(answer)) { inFlight.current = null; clear(text); return; }
  const save = { text };
  inFlight.current = save;
  const settle = (result) => {
    if (inFlight.current !== save) return;
    inFlight.current = null;
    if (result !== REFUSED) clear(text);
  };
  answer.then(settle, () => settle(REFUSED));
}

export default function useFieldDraft(persisted, onCommit) {
  const immediate = useDraftCommitMode() === 'change';
  const [draft, setDraft] = useState(undefined);
  const persistedStr = persisted == null ? '' : String(persisted);
  const previous = useRef(persistedStr);
  const localChange = useRef(false);
  const inFlight = useRef(null);
  // Preserve raw punctuation during the immediate parent echo, but let an
  // explicit reload/save normalization replace a focused field's old buffer.
  if (immediate && previous.current !== persistedStr) {
    previous.current = persistedStr;
    if (!localChange.current && draft !== undefined) setDraft(undefined);
  }
  localChange.current = false;
  const value = draft !== undefined ? draft : persistedStr;

  const onChange = (e) => {
    const next = e && e.target ? e.target.value : e;
    if (immediate) { localChange.current = true; setDraft(next); onCommit(next); return; }
    setDraft(next);
  };

  const onBlur = () => {
    if (immediate) { setDraft(undefined); return; }
    if (draft === undefined) return;
    commitDraft({
      inFlight,
      text: draft,
      persisted: persistedStr,
      send: () => onCommit(draft),
      clear: (text) => setDraft((now) => (now === text ? undefined : now)),
    });
  };

  // Discards the draft without firing onCommit, including one whose save has
  // not answered yet — for a caller whose `persisted` identity can change out
  // from under a still-focused input (e.g. the user navigates to a different
  // record before blurring), so the stale draft can't be blurred onto the new
  // record on the next unrelated blur.
  const reset = () => { inFlight.current = null; setDraft(undefined); };

  // A buffered edit that only a blur would persist, for unsaved-changes guards.
  const isDirty = draft !== undefined && draft !== persistedStr && !immediate;

  return { value, onChange, onBlur, reset, isDirty };
}
