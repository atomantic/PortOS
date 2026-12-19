/**
 * `useMindConfigDraft({ id, server, comparators, onSavingChange })` is the one draft contract for the
 * Persistent Mind config editors, and `useMindDraftTracker()` is what `MindTab` uses to collect them.
 *
 * Use when: an editor holds a local edit of a server-owned value (profile, capabilities, maintainer role).
 * It wraps `useSettingsForm` and adds the three behaviors every editor had hand-rolled:
 *   - a new server value is adopted only while the draft is clean and no save is in flight;
 *   - a server value that moves under a dirty draft leaves the edit alone and sets `serverChanged`;
 *   - saves in flight are counted, and `{ dirty, saving }` is reported to the tab's tracker.
 */

import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import useSettingsForm, { settingsValuesDiffer } from '../../../hooks/useSettingsForm.js';

// Only the stable `report` function travels through context, so an editor never re-renders
// because a sibling editor's dirty or saving state moved.
export const MindDraftReportContext = createContext(null);

const trackerReducer = (entries, { id, status }) => {
  if (!status) {
    if (!(id in entries)) return entries;
    const { [id]: _removed, ...rest } = entries;
    return rest;
  }
  const current = entries[id];
  if (current?.dirty === status.dirty && current?.saving === status.saving) return entries;
  return { ...entries, [id]: status };
};

/** `{ report, anyDirty, anySaving }`: a reducer keyed by editor id. Provide `report` via `MindDraftReportContext`. */
export function useMindDraftTracker() {
  const [entries, dispatch] = useReducer(trackerReducer, {});
  const report = useCallback((id, status) => dispatch({ id, status }), []);
  return useMemo(() => {
    const statuses = Object.values(entries);
    return {
      report,
      anyDirty: statuses.some((status) => status.dirty),
      anySaving: statuses.some((status) => status.saving),
    };
  }, [entries, report]);
}

export default function useMindConfigDraft({ id, server, comparators, onSavingChange }) {
  const report = useContext(MindDraftReportContext);
  const form = useSettingsForm(server, { comparators });
  const { saved, isDirty, load } = form;
  const [saveCount, setSaveCount] = useState(0);
  const saving = saveCount > 0;
  const serverRef = useRef(server);
  serverRef.current = server;
  const savedRef = useRef(saved);
  savedRef.current = saved;
  const serverMoved = settingsValuesDiffer(server, saved, comparators);

  // Adopt a NEW server value only into a clean, idle draft: an external change must never replace
  // what the user is typing, and a stale pre-save refresh must never overwrite an optimistic value.
  // A value that arrived under a dirty draft is adopted once the draft settles clean on its own
  // (typed back to the saved value); starting a save supersedes it.
  const serverKey = JSON.stringify(server);
  const lastServerKey = useRef(serverKey);
  const adoptWhenClean = useRef(false);
  useEffect(() => {
    const arrived = serverKey !== lastServerKey.current;
    lastServerKey.current = serverKey;
    if (arrived && (isDirty || saving)) adoptWhenClean.current = true;
    if (!isDirty && !saving && (arrived || adoptWhenClean.current)) {
      adoptWhenClean.current = false;
      if (settingsValuesDiffer(serverRef.current, savedRef.current, comparators)) load(serverRef.current);
    }
  }, [serverKey, isDirty, saving, load, comparators]);

  useEffect(() => {
    if (!report) return undefined;
    report(id, { dirty: isDirty, saving });
    return undefined;
  }, [report, id, isDirty, saving]);
  useEffect(() => () => report?.(id, null), [report, id]);

  const previousSaving = useRef(false);
  useEffect(() => {
    if (previousSaving.current !== saving) onSavingChange?.(saving);
    previousSaving.current = saving;
  }, [saving, onSavingChange]);

  // Counts overlapping saves so `saving` stays true until the last one settles.
  const runSave = useCallback(async (save) => {
    adoptWhenClean.current = false;
    setSaveCount((count) => count + 1);
    try {
      return await save();
    } finally {
      setSaveCount((count) => count - 1);
    }
  }, []);
  // Drops the edit and takes the latest server value.
  const discard = useCallback(() => load(serverRef.current), [load]);

  return { ...form, saving, runSave, discard, serverChanged: isDirty && !saving && serverMoved };
}
