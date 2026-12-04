/**
 * `{ values, saved, set, isDirty, state, loadError, retry, save, saving, saveError, discard, guard, ... }`
 * — the whole load / retry / save / unsaved-changes lifecycle of one Settings tab.
 *
 * `read(settings)` maps the loaded settings to form values and `write(values)` returns the patch to
 * persist. Use when: A Settings tab edits one slice of `/api/settings` behind a Save button — instead
 * of hand-rolling loading, load failure, stale-response guard, saving flag, save error, toast and
 * navigation guard per tab. Requires a router context (the unsaved-changes guard blocks navigation).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import toast from '../components/ui/Toast';
import { failureMessage } from '../components/messages/failureMessage';
import { getSettings, patchSettingsSlice, updateSettings } from '../services/apiSystem.js';
import useSettingsForm from './useSettingsForm.js';
import useUnsavedChangesGuard from './useUnsavedChangesGuard.js';

const pick = (object, keys) => Object.fromEntries(keys.map((key) => [key, object?.[key]]));
const without = (object, key) => Object.fromEntries(Object.entries(object).filter(([name]) => name !== key));
// Two saves conflict when they share a scope or a field; a save with no `fields` covers the whole form.
const conflicts = (inFlight, scope, fields) => [...inFlight].some(([otherScope, otherFields]) => otherScope === scope
  || !fields || !otherFields || fields.some((field) => otherFields.includes(field)));
const asError = (err) => (err instanceof Error ? err : new Error('Request failed'));
const fetchSettings = () => getSettings({ silent: true });

/**
 * Options (callbacks may be inline; the latest render's are used):
 * - `read(raw)` / `write(values, saved)`: see above; `saved` is the snapshot, for a patch of only what changed. `write` may be omitted when every `save` passes its own
 *   `patch`, and may throw to refuse a save (validation): the message becomes `saveError` and a toast,
 *   and the form stays dirty.
 * - `slicePath`: save through the atomic slice PATCH (`patchSettingsSlice(slicePath, write(values))`)
 *   instead of `updateSettings(write(values))`. The server accepts only its registered slice paths.
 * - `load()`: replaces the default `getSettings` read when the tab also needs another request;
 *   its result is what `read` receives. Failure of either is a load failure. `onLoaded(raw)` runs after a
 *   successful load, for state the tab keeps beside the form (status, option lists).
 * - `normalize(values)`: the values the server will report back (trimmed, clamped), computed before the
 *   request (a throw refuses the save); a successful save adopts them into fields the user has not
 *   edited since submitting.
 * - `send(body)`: replaces the settings write for a slice that has its own endpoint. Its result reaches
 *   `normalizeResult(normalized, result)` (the values the server actually saved, e.g. its reconciled
 *   config), `successMessage(body, values, result)` and `onSaved`. These run after the write has
 *   committed, so a throw in any of them is logged and never turns a saved write into a failure.
 * - `initial`: values to render before the first load lands (default `{}`); gate controls on `state`.
 * - `comparators`: forwarded to `useSettingsForm`. Pass a stable object.
 * - `successMessage`: toast text for a save, a string or `(patch, values) => string` (`null` for no toast,
 *   e.g. a toggle that saves as it flips); `failureLabel` is the action phrase in the failure toast ("Could not save …").

 * - `guardUnsaved`: park router navigation and tab close behind a confirm while dirty (or while `guardDirty`
 *   is true, for a draft the tab keeps outside this form). `guard` is
 *   what `<UnsavedChangesConfirm guard={guard} />` renders from. `guardScopePath` is the path prefix the tab
 *   owns, for one whose in-page views change the pathname (see `useUnsavedChangesGuard`).
 *
 * `save({ patch, fields, scope, successMessage, failureLabel, normalize })` resolves `true` on success
 * and `false` when refused or failed. It is refused until a load has succeeded, so defaults shown after
 * a failed read can never be written over stored settings, and while a save with the same `scope` is in
 * flight, or whose `fields` overlap another in-flight save's (a save with no `fields` covers the whole
 * form). Saves in different scopes over different fields may overlap: `saving` is true for any,
 * `isSaving(scope)` for one.
 * `slicePath` routes this one save through the slice PATCH (its patch is then the slice's partial, not `{ slice: partial }`), for a tab whose
 * sections write different slices or mix an object slice with a scalar.
 * `fields` limits which values join the saved snapshot (a tab whose sections save separately); `patch`
 * (an object, or a function of the values that may throw like `write`) replaces `write(values)`;
 * `scope` keys the failure so a section reads only its own (`saveErrorFor(scope)`, retired by
 * `clearSaveError(scope)`; `saveError` is the unscoped one); `successMessage`,
 * `failureLabel` (`null` for no toast; the error is still in `saveErrorFor`) and `normalize` override the
 * hook-level options for this save; `onSaved(result, { body, submitted })` / `onFailed(error)` run after it. `discard(fields?)`
 * returns the form, or just those fields, to the saved snapshot.
 */
export default function useSettingsSlice({
  read, write, slicePath, send, load = fetchSettings, onLoaded, normalize, normalizeResult, initial = {}, comparators,
  successMessage = 'Settings saved', failureLabel = 'Could not save settings', guardUnsaved = false, guardScopePath, guardDirty = false,
}) {
  const form = useSettingsForm(initial, { comparators });
  const { values, saved, isDirty, set, markSaved, markFieldsSaved } = form;
  const loadForm = form.load;
  const [state, setState] = useState('loading');
  const [loadError, setLoadError] = useState(null);
  const [attempt, setAttempt] = useState(0);
  // Scopes with a save in flight, and each scope's unresolved failure message (the unscoped save is `''`).
  const [savingScopes, setSavingScopes] = useState([]);
  const [failures, setFailures] = useState({});

  // Latest-render snapshot so callbacks stay stable and `save` sees the current form, never a closure.
  const latest = useRef({});
  const inFlight = useRef(new Map());
  latest.current = { read, write, load, onLoaded, send, normalize, normalizeResult, values, saved, state, successMessage, failureLabel, slicePath };

  // Each attempt owns its own `active` flag: a slow response from an earlier attempt resolves after the
  // cleanup ran and is dropped, so it cannot overwrite what a newer attempt (or an edit) put there.
  useEffect(() => {
    let active = true;
    Promise.resolve().then(() => latest.current.load())
      .then((raw) => {
        if (!active) return;
        loadForm(latest.current.read(raw));
        latest.current.onLoaded?.(raw);
        setLoadError(null);
        setState('ready');
      })
      .catch((err) => {
        if (!active) return;
        setLoadError(asError(err));
        setState('load-failed');
      });
    return () => { active = false; };
  }, [attempt, loadForm]);

  // Re-reads until the first load has landed (a hung read may be abandoned too); a ready form is never
  // reloaded, because that would discard the user's edits.
  const retry = useCallback(() => {
    if (latest.current.state === 'ready') return;
    setState('loading');
    setLoadError(null);
    setAttempt((n) => n + 1);
  }, []);

  const save = useCallback(async ({
    patch, fields, scope = '', slicePath: slicePathOverride, successMessage: successOverride, failureLabel, normalize, onSaved, onFailed,
  } = {}) => {
    const current = latest.current;
    if (current.state !== 'ready' || conflicts(inFlight.current, scope, fields)) return false;
    const submitted = current.values;
    // A ref, not state, so two clicks in one tick cannot both pass the check above.
    inFlight.current.set(scope, fields ?? null);
    setSavingScopes([...inFlight.current.keys()]);
    setFailures((previous) => without(previous, scope));
    // `failureLabel: null` silences the toast; the error is still recorded and reported to `onFailed`.
    const fail = (err, text) => {
      setFailures((previous) => ({ ...previous, [scope]: err?.message || 'Failed to save settings' }));
      if (failureLabel !== null) toast.error(text);
      onFailed?.(err);
      return false;
    };
    const release = () => {
      inFlight.current.delete(scope);
      setSavingScopes([...inFlight.current.keys()]);
    };
    // Everything that can throw before the request runs first, so a refusal or a bad normalizer leaves
    // both the server and the form baseline untouched. A refusal is not a request failure: its own text
    // is the whole message.
    let body;
    let normalized;
    try {
      body = typeof patch === 'function' ? patch(submitted, current.saved) : (patch ?? current.write(submitted, current.saved));
      const normalizer = normalize ?? current.normalize;
      normalized = normalizer ? normalizer(submitted) : submitted;
    } catch (err) {
      release();
      return fail(err, err?.message || 'Invalid settings');
    }
    let result;
    try {
      if (current.send) result = await current.send(body);
      else if (slicePathOverride ?? current.slicePath) result = await patchSettingsSlice(slicePathOverride ?? current.slicePath, body, { silent: true });
      else result = await updateSettings(body, { silent: true });
    } catch (err) {
      release();
      return fail(err, failureMessage(failureLabel ?? current.failureLabel, err));
    }
    // The write has committed: nothing below may report this save as failed.
    const settle = (step, fallback) => {
      try { return step(); } catch (err) {
        console.log(`⚠️ Settings save follow-up failed after the write committed: ${err?.message || err}`);
        return fallback;
      }
    };
    try {
      const adopted = current.normalizeResult ? settle(() => current.normalizeResult(normalized, result), normalized) : normalized;
      if (fields) markFieldsSaved(pick(adopted, fields), pick(submitted, fields));
      else markSaved(adopted, submitted);
      const message = successOverride === undefined ? current.successMessage : successOverride;
      const text = typeof message === 'function' ? settle(() => message(body, submitted, result), null) : message;
      if (text) toast.success(text);
      settle(() => onSaved?.(result, { body, submitted }));
      return true;
    } finally {
      release();
    }
  }, [markSaved, markFieldsSaved]);

  // Back to the saved snapshot (the Discard half of the unsaved-changes confirm), or only `fields` of it.
  const discard = useCallback((fields) => {
    const { saved: snapshot } = latest.current;
    if (!fields) loadForm(snapshot);
    else fields.forEach((key) => set(key, snapshot[key]));
  }, [loadForm, set]);

  const guard = useUnsavedChangesGuard(guardUnsaved && (isDirty || guardDirty), { scopePath: guardScopePath });

  const saving = savingScopes.length > 0;
  const isSaving = useCallback((scope = '') => savingScopes.includes(scope), [savingScopes]);
  const saveErrorFor = useCallback((scope = '') => failures[scope] ?? null, [failures]);
  // Editing the rejected input retires its error; the next save would replace it anyway.
  const clearSaveError = useCallback((scope = '') => setFailures((previous) => without(previous, scope)), []);

  return useMemo(() => ({
    values, saved, isDirty, set, state, loadError, retry, save, saving, isSaving, saveError: saveErrorFor(), saveErrorFor, clearSaveError,
    discard, guard, markFieldsSaved,
  }), [values, saved, isDirty, set, state, loadError, retry, save, saving, isSaving, saveErrorFor, clearSaveError, discard, guard, markFieldsSaved]);
}
