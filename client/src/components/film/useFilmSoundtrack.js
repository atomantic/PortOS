// Persist the active draft version's soundtrack bindings and speaker voices, one save at a time.

import { useRef, useState } from 'react';
import useDraftSlotSave from './useDraftSlotSave.js';
import { fieldChanges, restoreChanges } from './undo/settingChanges.js';
import useMounted from '../../hooks/useMounted';
import { useSingleFlight } from '../../hooks/useSingleFlight';
import useVideoAudioTrackLimit from '../../hooks/useVideoAudioTrackLimit.js';
import { cuePlaceFrom, reversedCuts, rolledCue, rollShotTracks } from '../../../../server/lib/film/retime/rolledCutPatch.js';
import { mergeShotTrack } from '../../../../server/lib/film/shotMergeCarry.js';
import { splitShotTrack } from '../../../../server/lib/film/shotSplitCarry.js';
import { round3 } from '../../../../server/lib/primitives/roundNumber.js';
import { audioTrackLimitMessage } from '../../../../server/lib/video/videoTimelineConstraints.js';
import { keepTrackTake, removeTrackTake, selectTrackTake, soundtrackTrackKey, takeLimitReason } from '../../lib/filmScript.js';
import { renderFilmVoiceLines, saveWritersRoomSoundtrack } from '../../services/apiFilm';
import { uploadMusicLibraryFile } from '../../services/apiTracks';
import toast from '../ui/Toast';

const EMPTY = [];
const NO_VOICES = {};
const newCueId = () => `cue-${Math.random().toString(36).slice(2, 10)}`;
const byTrackKey = (tracks) => Object.fromEntries(tracks.map((track) => [soundtrackTrackKey(track), track]));

/**
 * `fieldChanges` of tracks. A moved cue records its shot even when that stays, so restoreSound() can tell one anchored elsewhere since.
 * A cue of the shot before one of the moved `cuts` is on record even when it did not change: it can have been after the end of its shot
 * on purpose, and Undo, which moves the cut back past it, would list it under the next shot.
 */
export function soundChanges(before, after, cuts = []) {
  const changes = fieldChanges(before, after);
  for (const [key, { anchorShotId, offsetSec }] of Object.entries(after)) {
    if (changes[key] || !cuts.some(({ previous }) => previous.shotId === anchorShotId)) continue;
    changes[key] = { before: { anchorShotId, offsetSec }, after: { anchorShotId, offsetSec } };
  }
  for (const [key, change] of Object.entries(changes)) {
    const anchorShotId = after[key]?.anchorShotId;
    if (!anchorShotId || 'anchorShotId' in change.after) continue;
    change.before.anchorShotId = anchorShotId;
    change.after.anchorShotId = anchorShotId;
  }
  return changes;
}

const PLACE = ['anchorShotId', 'offsetSec', 'anchorAtSec'];
const samePlace = (track, place) => ['anchorShotId', 'offsetSec'].every((field) => !(field in place) || track[field] === place[field]);

/**
 * `restoreChanges`, except that a cue's anchor and offset move together: an offset changed by hand since gets the same
 * shift taken back, so the cue stays at the film second it was last given. A cue anchored elsewhere since is left alone.
 *
 * `step` is undo/cutChanges.js's: a cue due before its shot goes to the shot of `scenes` that covers it, and a cue that got
 * its place after the edit moved `cuts` keeps its film second as well.
 */
export function restoreSound(tracks, changes, direction, { scenes = [], cuts = [], last = {}, own = tracks } = {}) {
  const [left, wanted] = direction === 'redo' ? ['before', 'after'] : ['after', 'before'];
  const fields = Object.fromEntries(Object.entries(changes).map(([key, change]) => {
    if (!('anchorShotId' in change.after)) return [key, change];
    const { anchorShotId: _a, offsetSec: _o, anchorAtSec: _s, ...before } = change.before;
    const { anchorShotId: _b, offsetSec: _p, anchorAtSec: _t, ...after } = change.after;
    return [key, { before, after }];
  }));
  const moved = direction === 'redo' ? cuts : reversedCuts(cuts);
  const placed = (key, track) => {
    const exact = last[key] && samePlace(track, last[key][left]);
    const { [left]: from, [wanted]: to } = (exact ? last : changes)[key] ?? {};
    if (!to || !('anchorShotId' in to) || track.anchorShotId !== from.anchorShotId) {
      const mine = track.anchorShotId === own[key]?.anchorShotId && track.offsetSec === own[key]?.offsetSec;
      return mine ? rolledCue(track, moved, scenes).cue : track;
    }
    const given = PLACE.filter((field) => field in to);
    if (given.every((field) => track[field] === to[field])) return track;
    // A cue that was never given its shot's second gets none back.
    if (samePlace(track, from)) return { ...track, ...Object.fromEntries(given.map((field) => [field, to[field]])) };
    const { place } = cuePlaceFrom(scenes, to.anchorShotId, track.offsetSec - (from.offsetSec - to.offsetSec));
    const shot = scenes.find(({ sceneId }) => sceneId === place.anchorShotId);
    const isPastEnd = shot && place.offsetSec >= round3(shot.endSec - shot.startSec);
    // By hand it got a time after the end of its old shot, so the rule of a moved cut says which shot has it now.
    if (isPastEnd && cuts.length) return rolledCue(track, moved, scenes).cue;
    return { ...track, ...place, ...(place.anchorShotId === to.anchorShotId && 'anchorAtSec' in to ? { anchorAtSec: to.anchorAtSec } : {}) };
  };
  const next = restoreChanges(tracks, fields, direction);
  return Object.fromEntries(Object.entries(next).map(([key, track]) => [key, placed(key, track)]));
}

// `plan` is the script's parsed shots: it stamps each anchored cue with its shot's film second, kept if the shot later leaves the script.
export default function useFilmSoundtrack({ work, plan, onChange, ownSave, onConflict, onCueConflict }) {
  const draftId = work.activeDraftVersionId;
  const draft = work.drafts?.find((item) => item.id === draftId);
  const stored = draft?.soundtrack;
  const latestWork = useRef(work);
  latestWork.current = work;
  const serverTracks = Array.isArray(stored?.tracks) ? stored.tracks : EMPTY;
  const serverVoices = stored?.voices ?? NO_VOICES;
  const [uploading, setUploading] = useState(false);
  const [rendering, setRendering] = useState(false);
  // Bumps whenever the audio library may have gained a file.
  const [libraryEpoch, setLibraryEpoch] = useState(0);
  // `{ lineCount, overruns }` after a render, `{ error, speakers }` after a refusal.
  const [voiceReport, setVoiceReport] = useState(null);
  const mounted = useMounted();
  const waitingForTake = useRef(null);
  const uploadedOriginals = useRef(new WeakMap());
  // A report belongs to the draft it was rendered for.
  const [reportDraftId, setReportDraftId] = useState(draftId);
  if (reportDraftId !== draftId) {
    setReportDraftId(draftId);
    setVoiceReport(null);
  }
  // A body carries `voices` only once they are edited, so a track edit leaves the saved voices alone.
  const { pending, inFlight, commit, saveStored, whenStored, retry, error } = useDraftSlotSave({
    work, draftId, slot: 'soundtrack', baseRevision: stored?.revision, label: 'Soundtrack', onChange, ownSave, onConflict,
    // A retriable failure keeps the take pending in the slot. Only release
    // the review player once the binding has actually been saved.
    onSettled: outcome => {
      waitingForTake.current?.(outcome);
      waitingForTake.current = null;
    },
    save: ({ draftId: id, body, baseRevision, options }) => saveWritersRoomSoundtrack(work.id, id, {
      tracks: body.tracks, ...(body.voices ? { voices: body.voices } : {}), baseRevision,
    }, options),
  });
  const base = { tracks: serverTracks };
  const audioLimit = useVideoAudioTrackLimit();
  // A new track can lose its place while a take is being made: a master, a stem or the track limit may have arrived first.
  const placementRefusal = (current, { role, cue }) => {
    if (!cue && current.some((track) => track.role === role && !track.id)) return '';
    if (audioLimit != null && current.length >= audioLimit) return audioTrackLimitMessage(audioLimit);
    const has = (...roles) => current.some((track) => roles.includes(track.role));
    if (role === 'master' ? has('score', 'effects') : ['score', 'effects'].includes(role) && has('master')) {
      return 'A master track replaces score and effects. Remove one before adding the other. The audio is in your library.';
    }
    return '';
  };
  // A slider drag previews here (audio and readout follow it) and commits once in `settle`.
  const [live, setLive] = useState(null);
  const liveRef = useRef(null);

  const stampAnchors = (tracks) => tracks.map((track) => {
    const shot = track.anchorShotId ? plan?.scenes?.find((item) => item.sceneId === track.anchorShotId) : null;
    return shot && track.anchorAtSec !== shot.startSec ? { ...track, anchorAtSec: shot.startSec } : track;
  });
  const update = (change) => commit((body) => ({ ...body, tracks: stampAnchors(change(body.tracks)) }), { base });
  // Settings that move between the drafts of the work with their script (undo/useUnsavedSettings.js), by track key: the saved
  // entries of one, an edit of the one on screen or about to be, and an edit of another one (useDraftSlotSave.js). None
  // stamps an anchor: `plan` is the script on screen now, and the recorded second is the right one.
  const tracksOf = (version) => version.soundtrack?.tracks ?? EMPTY;
  const withTracks = (edit) => (body) => {
    const tracks = byTrackKey(body.tracks);
    const next = edit(tracks);
    return Object.keys(fieldChanges(tracks, next)).length ? { ...body, tracks: body.tracks.map((track) => next[soundtrackTrackKey(track)]) } : body;
  };
  const versions = {
    entriesOf: (version) => byTrackKey(tracksOf(version)),
    edit: (edit, version) => commit(withTracks(edit), { base: version ? { tracks: tracksOf(version) } : base, version }),
    editStored: (version, edit) => saveStored(version, withTracks(edit), { tracks: tracksOf(version) }),
    whenStored,
  };
  // Edits the tracks on screen by key, and returns the fields that changed.
  const editTracks = (edit, cuts) => {
    let changes = {};
    versions.edit((entries) => {
      const next = edit(entries);
      changes = soundChanges(entries, next, cuts);
      return next;
    });
    return changes;
  };

  // With `cue` ({ anchorShotId }) a take is added as one more cue; otherwise it plays on the role's film-wide track.
  const placeTake = (role, take, cue) => update((tracks) => {
    const placed = { ...take, role };
    if (cue) {
      return [...tracks, { ...placed, id: cue.id ?? newCueId(), offsetSec: cue.offsetSec ?? 0, gain: 1, muted: false,
        ...(cue.anchorShotId ? { anchorShotId: cue.anchorShotId } : {}) }];
    }
    const current = tracks.find((track) => track.role === role && !track.id);
    return current ? tracks.map((track) => (track === current ? selectTrackTake(track, placed) : track))
      : [...tracks, { ...placed, offsetSec: 0, gain: 1, muted: false }];
  });

  const setVoice = (speaker, voice) => commit((body) => {
    const voices = { ...(body.voices ?? serverVoices) };
    if (voice) voices[speaker] = voice;
    else delete voices[speaker];
    return { ...body, voices };
  }, { base });

  // A finished upload must bind through the latest render's `update`.
  const bindRef = useRef(null);
  bindRef.current = { draftId, placeTake, update, tracks: pending?.tracks ?? serverTracks };

  // Put a file in the audio library and return it as a take. Null after a failure, or once this draft is no longer the open one.
  const importTake = async (file, origin = 'file') => {
    setUploading(true);
    const result = await uploadMusicLibraryFile(file, { silent: true }).catch((err) => {
      if (mounted.current) toast.error(`Audio import failed: ${err.message}`);
      return null;
    });
    if (!mounted.current) return null;
    setUploading(false);
    if (result) setLibraryEpoch((epoch) => epoch + 1);
    return result && bindRef.current.draftId === draftId ? { filename: result.filename, label: file.name, origin } : null;
  };
  // Resolves once the change is saved, or at once when `change` returns false. A retriable failure keeps waiting for its retry.
  const saved = (change) => new Promise((resolve) => {
    waitingForTake.current = resolve;
    if (change() !== false) return;
    waitingForTake.current = null;
    resolve(null);
  });

  /**
   * Put a take where the source chooser was opened: `target` is `{ key }` for a track that exists, or `{ role, cue }` for a new one.
   * With `keep` it joins the track's alternatives and the current take keeps playing. Returns whether anything was applied.
   */
  const applyTake = (target, take, { keep = false, original = null } = {}) => {
    const { tracks: current, placeTake: place, update: change } = bindRef.current;
    const refused = target.key ? '' : placementRefusal(current, target);
    // A role's film-wide track can be filled while its chooser is open. Then the take joins that track.
    const track = current.find((item) => soundtrackTrackKey(item) === (target.key ?? (target.cue ? null : target.role)));
    const withOriginal = track && original ? keepTrackTake(track, original) : track;
    const problem = refused || (target.key && !track ? 'That cue is gone. The audio is in your library.'
      : target.sourceFilename && track?.filename !== target.sourceFilename ? 'The playing take changed. Open the current take to edit it.'
        : withOriginal ? takeLimitReason(withOriginal, take.filename) : '');
    if (problem) {
      toast.error(problem);
      return false;
    }
    const named = { ...take, label: (take.label || take.filename).slice(0, 200) };
    const add = keep ? keepTrackTake : selectTrackTake;
    if (!track) place(target.role, original ? keepTrackTake(named, original) : named, target.cue);
    else change((list) => list.map((item) => {
      if (soundtrackTrackKey(item) !== soundtrackTrackKey(track)) return item;
      return add(original ? keepTrackTake(item, original) : item, named);
    }));
    return true;
  };

  const bind = (role, filename, label, cue) => applyTake({ role, cue }, { filename, label, origin: 'library' });
  const upload = async (role, file, cue) => {
    const take = await importTake(file);
    if (!take) return;
    const place = () => applyTake({ role, cue }, take);
    if (role !== 'voiceover') place();
    else if (await saved(place) === 'saved') return { id: cue.id };
  };

  const renderVoices = useSingleFlight(async (respeak) => {
    if (!draft) return;
    setRendering(true);
    setVoiceReport(null);
    const outcome = await renderFilmVoiceLines(work.id, draftId, {
      contentHash: draft.contentHash, baseRevision: stored?.revision ?? null, respeak,
    }, { silent: true }).then((result) => ({ result }), (err) => ({ err }));
    if (!mounted.current) return;
    setRendering(false);
    if (outcome.err) {
      setVoiceReport({ error: outcome.err.message, speakers: outcome.err.context?.speakers ?? EMPTY });
      if (outcome.err.code === 'FILM_VOICE_LINES_STALE' || outcome.err.code === 'SOUNDTRACK_CONFLICT') onConflict?.();
      return;
    }
    const { soundtrack, lineCount, overruns, warnings } = outcome.result;
    setLibraryEpoch((epoch) => epoch + 1);
    onChange((current) => ({
      ...current,
      drafts: current.drafts.map((item) => (item.id === draftId ? { ...item, soundtrack } : item)),
    }));
    setVoiceReport({ lineCount, overruns, warnings });
  });

  // An overrun is settled once its shot is lengthened; drop it from the report.
  const clearOverrun = (sceneId) => setVoiceReport((report) => (report?.overruns
    ? { ...report, overruns: report.overruns.filter((overrun) => overrun.sceneId !== sceneId) } : report));

  const tracks = pending?.tracks ?? serverTracks;
  const limitReason = audioLimit != null && tracks.length >= audioLimit ? audioTrackLimitMessage(audioLimit) : '';
  const preview = (key, fields) => {
    const current = liveRef.current;
    const next = { key, fields: { ...(current?.key === key ? current.fields : {}), ...fields } };
    liveRef.current = next;
    setLive(next);
  };
  const settle = () => {
    const current = liveRef.current;
    if (!current) return;
    liveRef.current = null;
    setLive(null);
    update((list) => list.map((track) => (soundtrackTrackKey(track) === current.key ? { ...track, ...current.fields } : track)));
  };

  return {
    tracks: live ? tracks.map((track) => (soundtrackTrackKey(track) === live.key ? { ...track, ...live.fields } : track)) : tracks,
    preview,
    settle,
    voices: pending?.voices ?? serverVoices,
    available: Boolean(draftId),
    revision: stored?.revision ?? null,
    audioCue: draft?.audioCue?.candidate ?? null,
    applyAudioCue: ({ candidate, candidateRevision, previousCandidateRevision, soundtrack }) => {
      if (!mounted.current) return;
      if (candidate?.status === 'imported') setLibraryEpoch(epoch => epoch + 1);
      const applies = item => {
        const cueRevision = item?.audioCue?.revision ?? null;
        const trackRevision = item?.soundtrack?.revision ?? null;
        return item && [draft?.audioCue?.revision ?? null, candidateRevision, previousCandidateRevision].includes(cueRevision)
          && (!soundtrack || [stored?.revision ?? null, soundtrack.revision].includes(trackRevision));
      };
      // Socket events can overtake the HTTP response. Each slot has its own revision, including a cleared candidate.
      if (!applies(latestWork.current.drafts?.find(item => item.id === draftId))) {
        onCueConflict?.(draftId);
        return;
      }
      onChange(current => ({ ...current, drafts: current.drafts.map(item => item.id === draftId && applies(item)
        ? { ...item, audioCue: { revision: candidateRevision, candidate }, ...(soundtrack ? { soundtrack } : {}) } : item) }));
    },
    uploading,
    rendering,
    libraryEpoch,
    voiceReport,
    error,
    retry,
    busy: uploading || rendering || pending !== null,
    inFlight: uploading || rendering || inFlight,
    bind,
    upload,
    limitReason,
    importTake,
    applyTake,
    dropTake: (key, filename) => update((list) => list.map((track) => (soundtrackTrackKey(track) === key ? removeTrackTake(track, filename) : track))),
    // Another surface put a file in the audio library.
    libraryChanged: () => setLibraryEpoch((epoch) => epoch + 1),
    // A recording is a new voiceover at `startSec`, or a take for the cue it was recorded for.
    addLayer: async (file, startSec, recording) => {
      if (!recording) {
        const layer = await upload('voiceover', file, { id: newCueId(), offsetSec: startSec });
        if (!layer) throw new Error('Could not attach audio to this draft. Check the soundtrack and try again.');
        return layer;
      }
      const { target, keep, durationSec, original } = recording;
      const destination = target ?? { role: 'voiceover', cue: { id: newCueId(), offsetSec: startSec } };
      const importRecording = async audio => {
        const take = await importTake(audio, target?.sourceFilename ? target.origin ?? 'file' : 'microphone');
        if (!take) throw new Error('Could not attach this take. The current audio is unchanged.');
        return { ...take, label: take.label.replace(/\.wav$/, ''), ...(durationSec ? { durationSec } : {}) };
      };
      // Bind both files in the same draft save. An existing cue's source is already
      // in the library and selectTrackTake keeps it when switching to the edit.
      // A second upload may fail. Reuse the original while the review still owns its File.
      let raw = original && uploadedOriginals.current.get(original);
      if (original && !raw) {
        const name = file.name.replace(/\.wav$/i, ' (original).wav');
        raw = await importRecording(new File([original], name, { type: original.type }));
        uploadedOriginals.current.set(original, raw);
      }
      const take = await importRecording(file);
      const outcome = await saved(() => applyTake(destination, take, { keep, original: raw }));
      if (outcome !== 'saved') throw new Error('Could not attach this take. The current audio is unchanged.');
      return { id: destination.key ?? destination.cue?.id };
    },
    setVoice,
    renderVoices,
    clearOverrun,
    // `key` is a track's role, or a cue's id.
    patch: (key, fields) => update((tracks) => tracks.map((track) => (soundtrackTrackKey(track) === key ? { ...track, ...fields } : track))),
    // `shot` and `entry` are the split shot and its finishing as they were; a track that follows shots keeps sounding across the new cut.
    // Returns the fields it changed by track key, for the undo entry of the split (undo/settingChanges.js).
    splitShot: (shot, entry, split) => editTracks((entries) => byTrackKey(Object.values(entries).map((track) => splitShotTrack(track, shot, entry, split)))),
    // `sound` is `mergedSound` (server/lib/film/shotMergeCarry.js). Returns the changed fields, as `splitShot` does, and `silenced`
    // when a part of a followed sound was left out.
    mergeShot: (sound) => {
      let changes = {};
      let silenced = false;
      if (tracks.some((track) => track.followShots || [sound.keptId, sound.removedId].includes(track.anchorShotId))) {
        commit((body) => {
          const joined = body.tracks.map((track) => mergeShotTrack(track, sound));
          const next = joined.map(({ track }) => track);
          silenced = joined.some((item) => item.silenced);
          changes = soundChanges(byTrackKey(body.tracks), byTrackKey(next));
          return { ...body, tracks: next };
        }, { base });
      }
      return { changes, silenced };
    },
    // Cues stay at their film second when `cuts` moved in the script whose shots are now `scenes` (server/lib/film/retime/
    // rolledCutPatch.js). Returns the changed fields, and the shots whose cue could not and now starts with them.
    rollCuts: (cuts, scenes) => {
      let lost = [];
      const changes = editTracks((entries) => {
        const rolled = rollShotTracks(Object.values(entries), cuts, scenes);
        lost = rolled.lost;
        return byTrackKey(rolled.tracks);
      }, cuts);
      return { changes, lost };
    },
    restoreFields: (changes, direction, step) => editTracks((entries) => restoreSound(entries, changes, direction, step), step?.cuts),
    versions,
    remove: (key) => update((tracks) => tracks.filter((track) => soundtrackTrackKey(track) !== key)),
    canAddCue: !limitReason && !tracks.some((track) => track.role === 'master'),
  };
}
