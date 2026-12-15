import { useRef, useState } from 'react';
import toast from '../ui/Toast';
import { renderTrackCode } from '../../services/apiTracks.js';

import { TAKE_SEC } from './codePanelLanguages';

export default function useCodeTake({ trackId, description, title, onRendered, resolveTrackId, mountedRef,
  takeLength, fixedLengthSec, lengthTypedRef, lang, saveBlocked }) {
  // null → not saving; 'recording' → the frame is capturing; 'uploading' → sending the WAV.
  const [savePhase, setSavePhase] = useState(null);
  const [recordedSec, setRecordedSec] = useState(0);
  const [takeSec, setTakeSec] = useState(TAKE_SEC.DEFAULT);
  const saveContextRef = useRef({});
  // The track resolveTrackId created, held across re-renders until the parent passes it down.
  const createdTrackRef = useRef(null);
  saveContextRef.current = { trackId: trackId || createdTrackRef.current, description, title, onRendered };
  const uploadTake = async (id, wav, durationSec, provenance = null) => {
    const { description: prompt, title: takeTitle, onRendered: done } = saveContextRef.current;
    setSavePhase('uploading');
    const form = new FormData();
    form.append('track', new Blob([wav], { type: 'audio/wav' }), 'code-take.wav');
    if (prompt.trim()) form.append('prompt', prompt.trim());
    if (takeTitle.trim()) form.append('title', takeTitle.trim());
    if (provenance?.codeLanguage) form.append('codeLanguage', provenance.codeLanguage);
    if (provenance?.codeSource) form.append('codeSource', provenance.codeSource);
    if (provenance?.runtimeVersion) form.append('runtimeVersion', provenance.runtimeVersion);
    if (Number.isInteger(provenance?.seed)) form.append('seed', String(provenance.seed));
    if (Number.isInteger(provenance?.tempoBpm)) form.append('tempoBpm', String(provenance.tempoBpm));
    const res = await renderTrackCode(id, form, { silent: true })
      .catch((err) => { toast.error(err?.message || 'Could not save the take'); return null; });
    if (!mountedRef.current) return;
    setSavePhase(null);
    if (!res?.track || saveContextRef.current.trackId !== id) return;
    toast.success(`Saved the code take (${res.durationSec ?? Math.round(durationSec)}s)`);
    done?.(res.track);
  };

  // A soundtrack's track is created on the first save, so viewing never makes one.
  const ensureTrackId = async () => {
    if (trackId || createdTrackRef.current) return trackId || createdTrackRef.current;
    const id = await resolveTrackId?.().catch((err) => { toast.error(err?.message || 'Could not create the track'); return null; });
    if (id) {
      createdTrackRef.current = id;
      saveContextRef.current = { ...saveContextRef.current, trackId: id };
    }
    return id || null;
  };

  const beginRecording = (seconds) => {
    setTakeSec(seconds);
    setRecordedSec(0);
    setSavePhase('recording');
  };
  return {
    takeLength, fixedLengthSec, lengthTypedRef, savePhase, setSavePhase, setRecordedSec, beginRecording,
    saveContextRef, mountedRef, uploadTake, trackId: trackId || createdTrackRef.current, ensureTrackId, lang,
    clearCreatedTrack: () => { createdTrackRef.current = null; },
    saveBlocked, recordedSec, takeSec,
  };
}
