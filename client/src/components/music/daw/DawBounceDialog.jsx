/**
 * DawBounceDialog — export the session through the server bounce (FFmpeg):
 * the full mix, the loop range, or every lane and bus as aligned stems, in
 * WAV, FLAC or MP3, optionally saved as a take on a new or existing track.
 * The session is saved first, so the bounce renders exactly what is on screen,
 * and each Synth lane is sent as the score it compiled to here (`live`), so the
 * bounce renders what plays. Progress streams over SSE and the job can be
 * canceled until it commits.
 */

import { useEffect, useRef, useState } from 'react';
import { Download, Loader2 } from '../../icons';
import Modal from '../../ui/Modal';
import ProgressBar from '../../ui/ProgressBar';
import { JobStage } from '../../ui/JobProgress.jsx';
import { Link } from '../../../lib/router/index.js';
import { formatLoudness, formatTimecode } from '../../../lib/formatters';
import { trackOptionLabels } from '../../../lib/trackOptionLabels.js';
import useCurrentSseRun from '../../../hooks/useCurrentSseRun.js';
import { isTerminalSseFrame } from '../../../hooks/useSseProgress';
import { bounceDawSession, cancelDawBounce, dawBounceEventsUrl } from '../../../services/apiDaw.js';
import { listTrackSummaries, trackAudioUrl } from '../../../services/apiTracks.js';
import { FIELD_CLASS, GHOST_BTN, LABEL_CLASS, PRIMARY_BTN } from '../designerStyles';
import { bounceSynthScores } from './dawBounceScores.js';
import DawCreateMusicVideoButton from './DawCreateMusicVideoButton.jsx';
import useSwapFocus from '../../../hooks/useSwapFocus.js';

const FORMATS = [['wav', 'WAV (24-bit)'], ['flac', 'FLAC'], ['mp3', 'MP3 (320k)']];

/** The request body for the chosen options; exported for tests of the dialog's contract. */
function bounceRequest({ scope, range, loopRange, format, destination, trackTitle, trackId, synthScores }) {
  return {
    format,
    ...(synthScores && Object.keys(synthScores).length ? { synthScores } : {}),
    scope: scope === 'stems' ? 'stems' : 'mix',
    ...(range === 'loop' && loopRange ? { range: loopRange } : {}),
    ...(destination === 'new' ? { createTrackTitle: trackTitle.trim() } : {}),
    ...(destination === 'existing' && trackId ? { saveToTrackId: trackId } : {}),
  };
}

export default function DawBounceDialog({ open, onClose, session, live, flush, onBounceComplete, onOpenTrack }) {
  // A null destination or track means the user has not chosen one: it follows the project's song and the range.
  const [options, setOptions] = useState({ scope: 'mix', range: 'full', format: 'wav', destination: null, trackTitle: session.title, trackId: null });
  const [tracks, setTracks] = useState(null);
  // The track list loads on open, so its failure is not the bounce's: the bounce can still run.
  const [tracksError, setTracksError] = useState('');
  const [job, setJob] = useState(null); // { jobId, syncSession }
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  // A failed cancel request is not the job's error: the bounce is still running.
  const [cancelError, setCancelError] = useState('');
  const [starting, setStarting] = useState(false);
  const handledRef = useRef(null);
  const set = (fields) => setOptions((prev) => ({ ...prev, ...fields }));
  const songId = session.trackId ?? '';
  const song = tracks?.find((track) => track.id === songId);
  const songDeleted = !!tracks && !!songId && !song;
  const trackLabels = trackOptionLabels(tracks ?? []);
  // A loop range is a fragment, so it does not default to the song's playing take.
  const destination = options.destination ?? (songId && !songDeleted && options.range === 'full' ? 'existing' : 'new');
  const trackId = options.trackId ?? (songDeleted ? '' : songId);

  useEffect(() => {
    if (!open || destination !== 'existing' || tracks) return undefined;
    let live = true;
    setTracksError('');
    listTrackSummaries({ silent: true })
      .then((list) => live && setTracks(Array.isArray(list) ? list : []))
      .catch((err) => live && setTracksError(err?.message || 'Could not load tracks'));
    return () => { live = false; };
  }, [open, destination, tracks]);

  const running = !!job && !result && !error;
  const swapRef = useSwapFocus(running);
  const eventsUrl = running ? dawBounceEventsUrl(job.jobId) : null;
  const { frame: latest, closed } = useCurrentSseRun(eventsUrl, { maxFrames: 0 });
  useEffect(() => {
    if (!job || !latest) return;
    const terminal = isTerminalSseFrame(latest);
    const key = terminal ? `${job.jobId}:${latest.type}` : latest;
    if (handledRef.current === key) return;
    handledRef.current = key;
    if (terminal) setCancelError('');
    if (latest.type === 'complete') {
      setResult(latest.result);
      // A bounce can create a track, so the loaded list may not hold the project's new song.
      if (latest.result?.trackId) setTracks(null);
      job.syncSession?.().catch(() => {
        if (handledRef.current === key) setError('The bounce was saved, but the project could not be refreshed.');
      });
    }
    else if (latest.type === 'canceled') setError('Bounce canceled');
    else if (latest.type === 'error') setError(String(latest.error || 'The bounce failed'));
  }, [job, latest]);
  useEffect(() => {
    if (running && closed && !isTerminalSseFrame(latest)) {
      setCancelError('');
      setError('The bounce stopped before it finished. Try again.');
    }
  }, [running, closed, latest]);

  const start = async () => {
    handledRef.current = null;
    setJob(null);
    setStarting(true);
    setError('');
    setCancelError('');
    setResult(null);
    try {
      await flush();
      const { synthScores, problem } = bounceSynthScores(session, live);
      if (problem) throw new Error(problem);
      const { jobId } = await bounceDawSession(session.id, bounceRequest({ ...options, destination, trackId, loopRange: session.loopRange, synthScores }), { silent: true });
      setJob({ jobId, syncSession: onBounceComplete });
    } catch (err) {
      setError(err?.message || 'Could not start the bounce');
    } finally {
      setStarting(false);
    }
  };
  const cancel = () => {
    setCancelError('');
    cancelDawBounce(job.jobId, { silent: true }).catch((err) => setCancelError(err?.message || 'The server did not accept the request'));
  };
  const close = () => {
    handledRef.current = null;
    setJob(null);
    setResult(null);
    setError('');
    setCancelError('');
    onClose();
  };
  const synthProblem = bounceSynthScores(session, live).problem;
  const invalid = (destination === 'new' && !options.trackTitle.trim()) || (destination === 'existing' && !trackId) || !!synthProblem;
  const stemOwners = { lane: session.lanes, group: session.groups, return: session.returns ?? [] };
  const stemLabels = { lane: 'Lane', group: 'Bus', return: 'Return' };
  const files = result ? [{ label: 'Mix', audioFilename: result.audioFilename }, ...(result.stems ?? []).map((stem) => ({
    label: `${stemLabels[stem.kind]} ${stemOwners[stem.kind]?.find(({ id }) => id === stem.id)?.name ?? stem.id}`,
    audioFilename: stem.audioFilename,
  }))] : [];

  return (
    <Modal open={open} onClose={running ? () => {} : close} closeOnBackdrop={!running} size="lg" ariaLabelledBy="daw-bounce-title"
      panelClassName="rounded-lg border border-port-border bg-port-card p-4">
      <h2 id="daw-bounce-title" className="mb-3 text-base font-semibold text-port-text">Bounce &amp; export</h2>
      <fieldset disabled={running || starting} className="grid gap-3 sm:grid-cols-2">
        <div role="group" aria-labelledby="daw-bounce-what">
          <span id="daw-bounce-what" className={LABEL_CLASS}>What</span>
          {[['mix', 'Full mix'], ['stems', 'Mix and every lane or bus as stems']].map(([value, label]) => (
            <label key={value} className="flex min-h-9 items-center gap-2 text-sm text-port-text">
              <input type="radio" name="daw-bounce-scope" checked={options.scope === value} onChange={() => set({ scope: value })} /> {label}
            </label>
          ))}
        </div>
        <div role="group" aria-labelledby="daw-bounce-range">
          <span id="daw-bounce-range" className={LABEL_CLASS}>Range</span>
          <label className="flex min-h-9 items-center gap-2 text-sm text-port-text">
            <input type="radio" name="daw-bounce-range" checked={options.range === 'full'} onChange={() => set({ range: 'full' })} /> Whole arrangement
          </label>
          <label className="flex min-h-9 items-center gap-2 text-sm text-port-text">
            <input type="radio" name="daw-bounce-range" disabled={!session.loopRange} checked={options.range === 'loop'} onChange={() => set({ range: 'loop' })} />
            Loop range{session.loopRange ? ` (${formatTimecode(session.loopRange.startSec)}–${formatTimecode(session.loopRange.endSec)})` : ' (none — set one in the timeline)'}
          </label>
        </div>
        <div>
          <label htmlFor="daw-bounce-format" className={LABEL_CLASS}>Format</label>
          <select id="daw-bounce-format" className={FIELD_CLASS} value={options.format} onChange={(event) => set({ format: event.target.value })}>
            {FORMATS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="daw-bounce-destination" className={LABEL_CLASS}>Save as a take on</label>
          <select id="daw-bounce-destination" className={FIELD_CLASS} value={destination} onChange={(event) => set({ destination: event.target.value })}
            aria-describedby={destination === 'existing' ? 'daw-bounce-take-note' : undefined}>
            <option value="new">A new track</option>
            <option value="existing">An existing track</option>
            <option value="none">No track (library file only)</option>
          </select>
        </div>
        {destination === 'new' && (
          <div className="sm:col-span-2">
            <label htmlFor="daw-bounce-title-input" className={LABEL_CLASS}>Track title</label>
            <input id="daw-bounce-title-input" className={FIELD_CLASS} maxLength={200} value={options.trackTitle} onChange={(event) => set({ trackTitle: event.target.value })} />
          </div>
        )}
        {destination === 'existing' && (
          <div className="sm:col-span-2">
            <label htmlFor="daw-bounce-track" className={LABEL_CLASS}>Track</label>
            {/* Choosing a track also chooses the destination, so a later range change keeps both. */}
            <select id="daw-bounce-track" className={FIELD_CLASS} value={trackId} onChange={(event) => set({ destination: 'existing', trackId: event.target.value })}>
              <option value="">{tracks ? 'Choose a track' : 'Loading tracks…'}</option>
              {(tracks ?? []).map((track) => <option key={track.id} value={track.id}>{trackLabels.get(track.id)}</option>)}
            </select>
            <p id="daw-bounce-take-note" className="mt-1 text-[11px] text-port-text-muted">
              {song && trackId === songId ? `This song (${song.title}). ` : ''}Becomes the take this song plays. Older takes stay.
            </p>
          </div>
        )}
      </fieldset>
      <p className="mt-2 text-[11px] text-port-text-muted">
        Muted lanes stay silent and solo is honored, as in playback. Sidechain ducking and the master loudness target are applied here.
      </p>

      {running && (
        <div className="mt-3 space-y-1">
          <ProgressBar percent={typeof latest?.progress === 'number' ? Math.round(latest.progress * 100) : null} label="Bounce progress" />
          <p className="text-xs text-port-text-muted"><JobStage icon={null} label={latest?.message || (latest?.type === 'queued' ? 'Waiting in the media queue…' : 'Bouncing…')} /></p>
        </div>
      )}
      {synthProblem && !running && <p role="status" className="mt-3 text-xs text-port-warning">{synthProblem}</p>}
      {destination === 'existing' && tracksError && <p role="alert" className="mt-3 text-xs text-port-error">{tracksError}</p>}
      {error && <p role="alert" className="mt-3 text-xs text-port-error">{error}</p>}
      {running && cancelError && <p role="alert" className="mt-3 text-xs text-port-error">Cancelling the bounce failed: {cancelError}</p>}
      {/* The status is there before its text, and holds no buttons: a screen reader then reads the result once, without the downloads. */}
      <div className={result ? 'mt-3 space-y-2 rounded border border-port-success/40 p-2 text-sm' : undefined}>
        <p className="text-port-success">
          <span role="status">{result && `Bounced ${formatTimecode(result.durationSec)}${result.loudness ? ` · ${formatLoudness(result.loudness)}` : ''}.`}</span>
          {result?.trackId && (
            onOpenTrack
              ? <> Saved to <button type="button" className="text-port-accent hover:underline" onClick={(event) => { close(); onOpenTrack(result.trackId, event.detail === 0); }}>the track</button>.</>
              : <> Saved to <Link className="text-port-accent hover:underline" to={`/music/daw/track/${encodeURIComponent(result.trackId)}`}>the track</Link>.</>
          )}
        </p>
        {result?.trackId && <DawCreateMusicVideoButton key={result.trackId} trackId={result.trackId} className={GHOST_BTN} />}
        {result && (
          <ul className="space-y-1">
            {files.map((file) => (
              <li key={file.audioFilename} className="flex items-center justify-between gap-2 text-xs text-port-text">
                <span className="truncate">{file.label}</span>
                <a className={GHOST_BTN} href={trackAudioUrl(file.audioFilename)} download aria-label={`Download ${file.label}`}><Download className="h-4 w-4" /> Download</a>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="mt-4 flex justify-end gap-2">
        {running ? (
          <button key="cancel" ref={swapRef} type="button" className={GHOST_BTN} onClick={cancel}>Cancel bounce</button>
        ) : (
          <button key="close" ref={swapRef} type="button" className={GHOST_BTN} onClick={close}>{result ? 'Done' : 'Close'}</button>
        )}
        {!running && (
          <button type="button" className={PRIMARY_BTN} disabled={starting || invalid} onClick={start}>
            {starting ? <Loader2 className="h-4 w-4 animate-spin" /> : null} {result || error ? 'Bounce again' : 'Bounce'}
          </button>
        )}
      </div>
    </Modal>
  );
}
