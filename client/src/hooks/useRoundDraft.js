/**
 * Hook for the Round editor's draft lifecycle: loads `/rounds/:id`, resets on id change, holds the
 * in-memory draft and handles saving.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import toast from '../components/ui/Toast';
import { useAsyncAction } from './useAsyncAction';
import { getRound, updateRound, refreshRoundTemplate } from '../services/apiRounds.js';
import { buildRoundPatch } from '../lib/roundDraft.js';
import { keepTyped } from '../lib/changedFields.js';
import { sameJsonShape } from '../lib/sameJsonShape.js';

// The draft fields an AI draft may replace, with the name the editor shows.
const GENERATED_FIELDS = {
  title: 'title', artist: 'artist', key: 'key', tempo: 'tempo', rhythmShapeId: 'rhythm shape',
  notation: 'notation', notes: 'notes', sections: 'lyrics', layers: 'voice layers',
};

/**
 * The Round editor's draft lifecycle (`/rounds/:id`): load the server record,
 * hold the in-memory draft, and persist it.
 *
 * Saves are explicit (a Save button) rather than per-keystroke — the workbench
 * is a focused editing surface, and a single PUT keeps the merge simple.
 *
 * `savedBase` snapshots the last server-persisted base melody (score + key) so
 * `baseDirty` can gate the AI "Derive harmony parts" action, which reads the
 * SAVED score server-side (the project's "Run Now actions gate on saved state"
 * rule). It is re-snapshotted wherever a canonical server song lands (load,
 * save, refresh-from-template).
 *
 * `analyzeId` / `setAnalyze` are threaded in because saving re-ids a freshly
 * added reference, which has to re-point an open `?analyze=` deep link.
 *
 * @param {object} args
 * @param {string} args.id The round id from the route.
 * @param {string|null} args.analyzeId The open reference-analysis id, if any.
 * @param {(refId: string|null) => void} args.setAnalyze Re-points that deep link.
 */
export default function useRoundDraft({ id, analyzeId, setAnalyze }) {
  const [song, setSong] = useState(null);
  const songRef = useRef(song);
  songRef.current = song;
  const [loading, setLoading] = useState(true);
  // A failed read other than 404 — the page offers Retry instead of "not found".
  const [loadError, setLoadError] = useState(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const reload = useCallback(() => setLoadAttempt((n) => n + 1), []);
  const [savedBase, setSavedBase] = useState({ score: '', key: '' });
  // The last canonical server song — the whole-draft dirty comparison baseline.
  const [serverSong, setServerSongState] = useState(null);

  // Adopt a server-canonical song: set the draft AND snapshot its saved base. After a save, `submitted`
  // is the draft it sent: a field edited since then keeps the edit.
  const setServerSong = useCallback((s, submitted = null) => {
    setSong((prev) => (submitted && prev ? { ...s, ...keepTyped(prev, submitted, s) } : s));
    setServerSongState(s);
    setSavedBase({ score: s?.score || '', key: s?.key || '' });
  }, []);

  useEffect(() => {
    let cancelled = false;
    // Reset to the loading state on every id change — partner links navigate
    // song→song without unmounting the page, so without this the previous
    // draft would render under the new id and a Save during the load window would
    // write the old draft into the new song's record. The page's loading guard
    // hides the editor (and its Save button) until the new song arrives.
    setLoading(true);
    setSong(null);
    setServerSongState(null);
    setLoadError(null);
    getRound(id, { silent: true })
      .then((data) => { if (!cancelled) setServerSong(data?.round || null); })
      .catch((err) => { if (!cancelled && err?.status !== 404) setLoadError(err); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [id, setServerSong, loadAttempt]);

  // Field setters merge into the in-memory draft; nothing persists until Save.
  const setField = useCallback((key, value) => {
    setSong((prev) => (prev ? { ...prev, [key]: value } : prev));
  }, []);

  const [save, saving] = useAsyncAction(async () => {
    const data = await updateRound(id, buildRoundPatch(song, serverSong), { silent: true });
    if (data?.round) {
      setServerSong(data.round, song);
      // Saving strips temp reference ids, so a freshly-added reference gets a
      // new server uuid — re-point an open ?analyze= deep link at its saved
      // twin (matched by url + audioFilename) instead of stranding the
      // workbench on a "no longer exists" fallback.
      if (analyzeId && !(data.round.references || []).some((r) => r.id === analyzeId)) {
        const old = (song.references || []).find((r) => r.id === analyzeId);
        const twin = old && (data.round.references || []).find(
          (r) => r.url === old.url && (r.audioFilename || '') === (old.audioFilename || ''),
        );
        setAnalyze(twin ? twin.id : null);
      }
    }
    toast.success('Round saved');
    return data?.round;
  }, { errorMessage: 'Failed to save round' });

  // Restore a built-in default to its shipped content (lyrics, layers,
  // references). Persists server-side immediately and preserves the user's
  // recordings + learned progress, also the ones not saved yet; replaces the
  // other unsaved edits, so the BuiltInBanner gates this behind an inline confirm.
  const [refreshTemplate, refreshing] = useAsyncAction(async () => {
    const data = await refreshRoundTemplate(id, { silent: true });
    if (data?.round) {
      const { recordings, learned, progress } = songRef.current;
      setServerSong(data.round);
      setSong({ ...data.round, ...keepTyped({ recordings, learned, progress }, serverSong, data.round) });
    }
    toast.success('Refreshed from the bundled template');
    return data?.round;
  }, { errorMessage: 'Failed to refresh from template' });

  // Merge an AI-generated draft into the editor. It replaces the metadata, lyrics,
  // layers, notation and notes the answer holds, and never the recordings or the
  // `learned` flag. `startedFrom` is the draft when the run began: a field edited
  // since then keeps the edit, and the names of those fields are returned. Nothing
  // persists until the user hits Save.
  const applyGenerated = useCallback((generated, startedFrom) => {
    const fields = Object.keys(GENERATED_FIELDS).filter((key) => generated[key] != null && (key !== 'title' || generated.title));
    const kept = fields.filter((key) => !sameJsonShape(songRef.current[key], startedFrom[key]));
    setSong((prev) => ({
      ...prev,
      ...Object.fromEntries(fields.filter((key) => !kept.includes(key)).map((key) => [key, generated[key]])),
    }));
    return kept.map((key) => GENERATED_FIELDS[key]);
  }, []);

  // True while the base melody carries unsaved edits — the AI derive reads the
  // SAVED score, so it must be disabled until this clears.
  const baseDirty = useMemo(
    () => (song?.score || '') !== savedBase.score || (song?.key || '') !== savedBase.key,
    [song?.score, song?.key, savedBase],
  );

  // True while ANY draft field differs from the last server song (a recorded
  // take, training progress, an edit). Comparing against the canonical server
  // object also settles after Save, which swaps temp reference ids for
  // server-assigned ones in the same setServerSong call.
  const dirty = useMemo(
    () => !!song && !!serverSong && JSON.stringify(song) !== JSON.stringify(serverSong),
    [song, serverSong],
  );

  // Drop every unsaved edit back to the last server song (no refetch).
  const discard = useCallback(() => setSong(serverSong), [serverSong]);

  return {
    discard,
    song, setSong, loading, loadError, reload, savedBase, baseDirty, dirty,
    setField, save, saving, refreshTemplate, refreshing, applyGenerated,
  };
}
