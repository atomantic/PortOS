// Persist the active draft version's soundtrack bindings and speaker voices, one save at a time.

import { useRef, useState } from 'react';
import useDraftSlotSave from './useDraftSlotSave.js';
import useMounted from '../../hooks/useMounted';
import { useSingleFlight } from '../../hooks/useSingleFlight';
import useVideoAudioTrackLimit from '../../hooks/useVideoAudioTrackLimit.js';
import { audioTrackLimitMessage } from '../../../../server/lib/video/videoTimelineConstraints.js';
import { soundtrackTrackKey } from '../../lib/filmScript.js';
import { renderFilmVoiceLines, saveWritersRoomSoundtrack } from '../../services/apiFilm';
import { uploadMusicLibraryFile } from '../../services/apiTracks';
import toast from '../ui/Toast';

const EMPTY = [];
const NO_VOICES = {};

// `plan` is the script's parsed shots: it stamps each anchored cue with its shot's film second, kept if the shot later leaves the script.
export default function useFilmSoundtrack({ work, plan, onChange, onConflict, onCueConflict }) {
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
  // A report belongs to the draft it was rendered for.
  const [reportDraftId, setReportDraftId] = useState(draftId);
  if (reportDraftId !== draftId) {
    setReportDraftId(draftId);
    setVoiceReport(null);
  }
  // A body carries `voices` only once they are edited, so a track edit leaves the saved voices alone.
  const { pending, inFlight, commit, retry, error } = useDraftSlotSave({
    work, draftId, slot: 'soundtrack', baseRevision: stored?.revision, label: 'Soundtrack', onChange, onConflict,
    // A retriable failure keeps the take pending in the slot. Only release
    // the review player once the binding has actually been saved.
    onSettled: outcome => {
      waitingForTake.current?.(outcome);
      waitingForTake.current = null;
    },
    save: ({ draftId: id, body, baseRevision }) => saveWritersRoomSoundtrack(work.id, id, {
      tracks: body.tracks, ...(body.voices ? { voices: body.voices } : {}), baseRevision,
    }, { silent: true }),
  });
  const base = { tracks: serverTracks };
  // A slider drag previews here (audio and readout follow it) and commits once in `settle`.
  const [live, setLive] = useState(null);
  const liveRef = useRef(null);

  const stampAnchors = (tracks) => tracks.map((track) => {
    const shot = track.anchorShotId ? plan?.scenes?.find((item) => item.sceneId === track.anchorShotId) : null;
    return shot && track.anchorAtSec !== shot.startSec ? { ...track, anchorAtSec: shot.startSec } : track;
  });
  const update = (change) => commit((body) => ({ ...body, tracks: stampAnchors(change(body.tracks)) }), { base });

  // With `cue` ({ anchorShotId }) a file is added as one more cue; otherwise it replaces the role's film-wide track.
  const bind = (role, filename, label, cue) => update((tracks) => (cue ? [
    ...tracks,
    { role, id: cue.id ?? `cue-${Math.random().toString(36).slice(2, 10)}`, filename, label: label.slice(0, 200), offsetSec: cue.offsetSec ?? 0, gain: 1, muted: false,
      ...(cue.anchorShotId ? { anchorShotId: cue.anchorShotId } : {}) },
  ] : [
    ...tracks.filter((track) => track.role !== role || track.id),
    { role, filename, label: label.slice(0, 200), offsetSec: 0, gain: 1, muted: false },
  ]));

  const setVoice = (speaker, voice) => commit((body) => {
    const voices = { ...(body.voices ?? serverVoices) };
    if (voice) voices[speaker] = voice;
    else delete voices[speaker];
    return { ...body, voices };
  }, { base });

  // A finished upload must bind through the latest render's `update`.
  const bindRef = useRef(bind);
  bindRef.current = { bind, draftId };

  const upload = async (role, file, cue) => {
    setUploading(true);
    const result = await uploadMusicLibraryFile(file, { silent: true }).catch((err) => {
      if (mounted.current) toast.error(`Audio import failed: ${err.message}`);
      return null;
    });
    if (!mounted.current) return;
    setUploading(false);
    if (result) setLibraryEpoch((epoch) => epoch + 1);
    if (!result || bindRef.current.draftId !== draftId) return;
    if (role !== 'voiceover') {
      bindRef.current.bind(role, result.filename, file.name, cue);
      return;
    }
    const outcome = await new Promise(resolve => {
      waitingForTake.current = resolve;
      bindRef.current.bind(role, result.filename, file.name, cue);
    });
    if (outcome === 'saved') return { id: cue.id };
  };

  const renderVoices = useSingleFlight(async () => {
    if (!draft) return;
    setRendering(true);
    setVoiceReport(null);
    const outcome = await renderFilmVoiceLines(work.id, draftId, {
      contentHash: draft.contentHash, baseRevision: stored?.revision ?? null,
    }, { silent: true }).then((result) => ({ result }), (err) => ({ err }));
    if (!mounted.current) return;
    setRendering(false);
    if (outcome.err) {
      setVoiceReport({ error: outcome.err.message, speakers: outcome.err.context?.speakers ?? EMPTY });
      if (outcome.err.code === 'FILM_VOICE_LINES_STALE' || outcome.err.code === 'SOUNDTRACK_CONFLICT') onConflict?.();
      return;
    }
    const { soundtrack, lineCount, overruns } = outcome.result;
    setLibraryEpoch((epoch) => epoch + 1);
    onChange((current) => ({
      ...current,
      drafts: current.drafts.map((item) => (item.id === draftId ? { ...item, soundtrack } : item)),
    }));
    setVoiceReport({ lineCount, overruns });
  });

  // An overrun is settled once its shot is lengthened; drop it from the report.
  const clearOverrun = (sceneId) => setVoiceReport((report) => (report?.overruns
    ? { ...report, overruns: report.overruns.filter((overrun) => overrun.sceneId !== sceneId) } : report));

  const tracks = pending?.tracks ?? serverTracks;
  const audioLimit = useVideoAudioTrackLimit();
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
    addLayer: async (file, startSec) => {
      const layer = await upload('voiceover', file, { id: `cue-${Math.random().toString(36).slice(2, 10)}`, offsetSec: startSec });
      if (!layer) throw new Error('Could not attach audio to this draft. Check the soundtrack and try again.');
      return layer;
    },
    setVoice,
    renderVoices,
    clearOverrun,
    // `key` is a track's role, or a cue's id.
    patch: (key, fields) => update((tracks) => tracks.map((track) => (soundtrackTrackKey(track) === key ? { ...track, ...fields } : track))),
    remove: (key) => update((tracks) => tracks.filter((track) => soundtrackTrackKey(track) !== key)),
    canAddCue: !limitReason && !tracks.some((track) => track.role === 'master'),
  };
}
