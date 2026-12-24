// Split and audition the saved track's active audio using Demucs.

import { useEffect, useId, useState } from 'react';
import useMounted from '../../hooks/useMounted.js';
import useSseJobSlot from '../../hooks/useSseJobSlot.js';
import useSwapFocus from '../../hooks/useSwapFocus.js';
import {
  TRACK_TITLE_MAX,
  cancelTrackStems,
  createTrack,
  listTrackStems,
  separateTrackStems,
  trackAudioUrl,
  trackStemEventsUrl,
} from '../../services/apiTracks.js';
import ListLoadError from '../ui/ListLoadError';
import toast from '../ui/Toast';

const MODE_LABELS = {
  'vocals-2': '2 stems · Vocals and instrumental',
  '4-stem': '4 stems · Vocals, drums, bass and other',
  '6-stem': '6 stems · Vocals, drums, bass, guitar, piano and other',
};

const actionClass = 'inline-flex min-h-10 items-center rounded-lg border border-port-border bg-port-bg px-3 text-sm text-port-text hover:border-port-accent focus-visible:outline-port-accent disabled:opacity-50 aria-disabled:opacity-50';
const displayName = (stem) => stem[0].toUpperCase() + stem.slice(1);

function TrackStemControls({ track }) {
  const [mode, setMode] = useState('vocals-2');
  const [modes, setModes] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const [renderId, setRenderId] = useState(null);
  const [saving, setSaving] = useState(null);
  const modeId = useId();
  const mounted = useMounted();

  const applyStems = (split, stems) => {
    if (mounted.current) setModes((previous) => ({ ...previous, [split]: stems }));
  };
  const slot = useSseJobSlot({
    startRequest: async (split) => {
      const result = await separateTrackStems(track.id, { mode: split, ...(renderId ? { renderId } : {}) }, { silent: true });
      if (result.cached) applyStems(split, result.stems);
      return result;
    },
    eventsUrl: trackStemEventsUrl,
    cancelRequest: cancelTrackStems,
    onComplete: ({ mode: split, stems }) => applyStems(split, stems),
    onSettled: (reason) => {
      if (reason === 'disconnected') setLoadError(new Error('Could not confirm the separation result.'));
    },
    canceledMessage: 'Stem separation canceled',
    lostConnectionMessage: 'Lost connection to stem separation',
    startErrorFallback: 'Could not start stem separation',
  });

  const jobButtonRef = useSwapFocus(slot.active);

  useEffect(() => {
    let live = true;
    setLoadError(null);
    listTrackStems(track.id, undefined, { silent: true }).then((result) => {
      if (!live) return;
      setModes(result.modes);
      setRenderId(result.renderId);
      const job = result.active[0];
      if (job && slot.attach(job.jobId, job.mode)) setMode(job.mode);
    }).catch((error) => {
      if (live) setLoadError(error);
    });
    return () => { live = false; };
  }, [track.id, attempt]);

  const saveStem = async (stem, filename) => {
    if (saving) return;
    setSaving(filename);
    const suffix = ` - ${displayName(stem)}`;
    const title = `${track.title.slice(0, TRACK_TITLE_MAX - suffix.length)}${suffix}`;
    try {
      await createTrack({ title, audioFilename: filename, artistId: track.artistId || '', artist: track.artist || '' }, { silent: true });
      toast.success(`Saved ${title}`);
    } catch (error) {
      toast.error(error.message || 'Could not save stem as a track');
    } finally {
      if (mounted.current) setSaving(null);
    }
  };

  return (
    <div className="mt-3 space-y-3">
      <div className="flex flex-wrap items-end gap-2">
        <label htmlFor={modeId} className="min-w-0 text-sm text-port-text-muted">
          Split mode
          <select id={modeId} value={mode} onChange={(event) => setMode(event.target.value)}
            disabled={slot.active} className={`${actionClass} mt-1 block max-w-full`}>
            {Object.entries(MODE_LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
        </label>
        {slot.active ? (
          <button key="cancel" ref={jobButtonRef} type="button" className={actionClass} disabled={!slot.jobId} onClick={slot.cancel}>
            Cancel
          </button>
        ) : (
          <button key="separate" ref={jobButtonRef} type="button" className={actionClass} disabled={!modes} onClick={() => slot.start(mode)}>
            Separate stems
          </button>
        )}
      </div>

      {slot.active ? (
        <div className="flex flex-wrap items-center gap-2 text-sm text-port-text-muted">
          <span role="status" className="sr-only">{slot.stage === 'separating' ? 'Separating stems…' : 'Preparing Demucs…'}</span>
          {slot.latest?.detail || (slot.pending ? 'Starting separation…' : 'Preparing Demucs…')}
          {slot.stage === 'separating' ? <progress aria-label="Stem separation progress" value={slot.percent} max="100" /> : null}
        </div>
      ) : null}
      {loadError ? <ListLoadError what="stems" error={loadError} onRetry={() => setAttempt((value) => value + 1)} /> : null}
      {!modes && !loadError ? <p role="status" className="text-sm text-port-text-muted">Loading stems…</p> : null}
      {modes && !Object.keys(modes).length && !slot.active ? <p className="text-sm text-port-text-muted">No stems for this audio yet.</p> : null}
      {Object.entries(modes || {}).map(([split, stems]) => (
        <div key={split} className="space-y-2">
          <h2 className="text-sm font-medium text-port-text">{MODE_LABELS[split]}</h2>
          <ul className="space-y-2">
            {Object.entries(stems).map(([stem, filename]) => (
              <li key={stem} className="flex flex-wrap items-center gap-2 rounded-lg border border-port-border p-2">
                <span className="text-sm text-port-text">{displayName(stem)}</span>
                <audio aria-label={`Audition ${stem}`} controls preload="none" src={trackAudioUrl(filename)} className="h-10 w-56 max-w-full" />
                <a href={trackAudioUrl(filename)} download={`${stem}.wav`} className={actionClass} aria-label={`Download ${stem}`}>Download</a>
                <button type="button" className={actionClass} aria-disabled={Boolean(saving) || undefined} onClick={() => void saveStem(stem, filename)} aria-label={`Save ${stem} as a track`}>
                  {saving === filename ? 'Saving…' : 'Save as track'}
                </button>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

export default function TrackStems({ track }) {
  const [open, setOpen] = useState(false);
  return (
    <section className="rounded-lg border border-port-border p-3">
      <button type="button" aria-expanded={open} className={actionClass} onClick={() => setOpen((value) => !value)}>Stems</button>
      {open ? <TrackStemControls track={track} /> : null}
    </section>
  );
}
