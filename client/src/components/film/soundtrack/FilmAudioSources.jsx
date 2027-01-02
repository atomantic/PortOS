// Pick where a soundtrack cue's audio comes from, hear the result against the picture, then apply it.
import { Suspense, useEffect, useRef, useState } from 'react';
import { useEditorAudio } from '../../../hooks/useEditorMonitor.js';
import useMounted from '../../../hooks/useMounted.js';
import { lazyWithReload } from '../../../lib/lazyWithReload.js';
import { formatDurationSec, formatTimecode, libraryAudioName } from '../../../lib/formatters.js';
import { takeLengthNote } from '../../../lib/filmScript.js';
import { trackAudioUrl } from '../../../services/apiTracks.js';
import { CaptionedAudio } from '../../media/CaptionedMedia.jsx';
import FilePickerButton from '../../ui/FilePickerButton';
import { describeTake, filmAudioSources } from './filmAudioSources.js';
import FilmElevenLabsRead from './FilmElevenLabsRead.jsx';
import FilmMusicModel from './FilmMusicModel.jsx';
import FilmSunoSource from './FilmSunoSource.jsx';
import AnimateVoice from './AnimateVoice.jsx';
import FilmVoiceRead from './FilmVoiceRead.jsx';

const FilmCodeSource = lazyWithReload(() => import('./FilmCodeSource.jsx'));
const button = 'port-studio-btn';
const field = 'min-h-7 min-w-0 rounded border border-port-border bg-port-bg px-1.5 text-xs pointer-coarse:min-h-11';

function Microphone({ target, track }) {
  const voice = useEditorAudio()?.voice;
  const blocked = !voice ? 'Open this film in the editor to record.' : (target.key ? voice.targetBlocked : voice.newTrackBlocked)
    || (voice.take ? 'Save or discard the take waiting above the editor first.' : voice.phase !== 'idle' ? 'A recording is in progress.' : '');
  return (
    <div className="space-y-1">
      <p className="text-port-text-muted">The picture plays silently from {formatTimecode(target.startSec)} while you speak. Review the take above the editor: use it, record again or discard it.</p>
      <button type="button" className={button} disabled={!!blocked}
        onClick={() => voice.startFor({ ...target, lengthNote: (durationSec) => (track ? takeLengthNote(track, { durationSec }) : '') })}>Record from {formatTimecode(target.startSec)}</button>
      {blocked && <p role="status">{blocked}</p>}
    </div>
  );
}

function Review({ shot, filing, target, track, take, disabled, auditioning, broken, onLength, onAudition, onStopAudition, onApply, onDiscard }) {
  const playing = auditioning === take.filename;
  const lengthNote = track ? takeLengthNote(track, take) : '';
  const [unreadable, setUnreadable] = useState(false);
  const [noLength, setNoLength] = useState(false);
  // A length conflict has to show before it applies, so wait for the file's length unless it cannot be read.
  const measuring = !!track && take.durationSec === undefined && !unreadable && !noLength;
  return (
    <div role="group" aria-label={`Review take for ${target.label}`} className="space-y-1.5 rounded border border-port-accent/40 p-2">
      <p className="break-all font-semibold">{take.label || take.filename}{describeTake(take) && <span className="font-normal text-port-text-muted"> · {describeTake(take)}</span>}</p>
      <CaptionedAudio
        controls
        preload="metadata"
        className="h-9 w-full max-w-sm"
        aria-label="Review take"
        src={trackAudioUrl(take.filename)}
        onError={() => setUnreadable(true)}
        onLoadedMetadata={({ currentTarget: { duration } }) => (Number.isFinite(duration) && duration > 0 ? onLength(duration) : setNoLength(true))}
      />
      {take.generation && <details><summary>Exact input</summary><p className="whitespace-pre-wrap break-words">{take.generation.input}</p></details>}
      {lengthNote && <p role="status" className="text-port-warning">{lengthNote}</p>}
      {(broken || unreadable) && <p role="alert" className="text-port-error">This take is missing or could not play. Check the audio library and try again.</p>}
      <div className="flex flex-wrap gap-1.5">
        <AnimateVoice target={target} shot={shot} take={take} filing={filing} />
        {onAudition && <button type="button" className={button} disabled={disabled && !playing}
          onClick={() => (playing ? onStopAudition() : onAudition(target, take))}>{playing ? 'Stop audition' : 'Audition with picture and mix'}</button>}
        <button type="button" className={`${button} port-studio-btn-primary`} disabled={disabled || measuring} onClick={() => onApply(false)}>{track ? 'Use this take' : 'Add to soundtrack'}</button>
        {track && <button type="button" className={button} disabled={disabled} onClick={() => onApply(true)}>Keep as alternative</button>}
        <button type="button" className={button} onClick={onDiscard}>Keep in library only</button>
      </div>
    </div>
  );
}

/**
 * `target` names the cue: `{ key, role, label, startSec, lengthSec }` for a track that exists (`track`), or `{ role, cue, … }`
 * for a new one. Nothing changes on the soundtrack until a take is applied. `start` (`{ source, line }`) opens that source with
 * that line of the shot filled in.
 */
export default function FilmAudioSources({ direct = false, start = null, target, track = null, workId, title = 'Film', shot = null, filing, soundtrack, library, loadLibrary, auditioning, brokenFiles, onAudition, onStopAudition, onRunway, onClose, ref }) {
  const sources = filmAudioSources(target.role);
  const [picked, setPicked] = useState(start?.source ?? (direct ? 'voice' : sources[0].id));
  const source = sources.some((item) => item.id === picked) ? picked : sources[0].id;
  const [take, setTake] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [cancellable, setCancellable] = useState(false);
  const [coding, setCoding] = useState(false);
  const mounted = useMounted();
  // A result that arrives after the user moved on stays in the library instead of replacing what they are looking at.
  const request = useRef(0);
  const flightRef = useRef(null);
  const abortCancellable = () => {
    const active = flightRef.current;
    if (!active?.cancellable) return false;
    request.current += 1;
    active.controller.abort();
    flightRef.current = null;
    return true;
  };
  useEffect(() => () => {
    const active = flightRef.current;
    if (active?.cancellable) {
      active.controller.abort();
      flightRef.current = null;
    }
  }, []);
  const stopAudition = () => { if (take && auditioning === take.filename) onStopAudition?.(); };
  const offer = (next) => {
    stopAudition();
    setTake(next);
    setCoding(false);
  };
  const received = (next) => {
    soundtrack.libraryChanged();
    offer(next);
  };
  const leave = () => {
    const aborted = abortCancellable();
    request.current += 1;
    stopAudition();
    setTake(null);
    setError('');
    if (aborted) {
      setBusy(false);
      setCancellable(false);
    }
  };
  const cancel = () => {
    if (!abortCancellable()) return;
    setError('');
    setBusy(false);
    setCancellable(false);
  };
  const run = async (work, { cancellable: isCancellable = false } = {}) => {
    if (flightRef.current) return;
    const mine = ++request.current;
    const controller = isCancellable ? new AbortController() : null;
    const flight = { cancellable: isCancellable, controller };
    flightRef.current = flight;
    setBusy(true);
    setCancellable(isCancellable);
    setError('');
    try {
      await work((next) => {
        if (controller?.signal.aborted) return;
        soundtrack.libraryChanged();
        if (mounted.current && mine === request.current && next) offer(next);
      }, controller ? { signal: controller.signal } : {});
    } catch (err) {
      if (mounted.current && mine === request.current && !controller?.signal.aborted && err?.name !== 'AbortError') {
        setError(err.message);
      }
    } finally {
      if (flightRef.current === flight) {
        flightRef.current = null;
        if (mounted.current) {
          setBusy(false);
          setCancellable(false);
        }
      }
    }
  };
  const bringFile = (file) => run(async (done) => done(await soundtrack.importTake(file)));
  const disabled = soundtrack.busy || Boolean(soundtrack.error);
  const apply = (keep) => {
    stopAudition();
    if (soundtrack.applyTake(target, take, { keep })) setTake(null);
  };
  return (
    <section ref={ref} aria-label={`Audio source for ${target.label}`} className="space-y-2 rounded border border-port-border p-2 text-[11px]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="flex min-w-0 items-center gap-1">Source
          <select className={field} value={source} onChange={(event) => { leave(); setPicked(event.target.value); }}>
            {sources.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select>
        </label>
        <button type="button" className={button} onClick={() => { leave(); onClose(); }}>Close</button>
      </div>
      {source === 'microphone' && <Microphone target={target} track={track} />}
      {source === 'file' && (
        <FilePickerButton className={button} accept="audio/*,.wav,.mp3,.m4a,.ogg,.flac" ariaLabel={`Choose file for ${target.label}`} disabled={disabled || busy}
          onChange={(event) => (event.target.files[0] ? bringFile(event.target.files[0]) : undefined)}>{busy ? 'Importing…' : 'Choose file'}</FilePickerButton>
      )}
      {source === 'library' && (
        <select aria-label={`Library audio for ${target.label}`} className={`${field} w-full`} value="" onFocus={loadLibrary} onPointerDown={loadLibrary}
          onChange={(event) => {
            const item = library?.find((entry) => entry.filename === event.target.value);
            if (item) offer({ filename: item.filename, label: libraryAudioName(item), origin: 'library', ...(item.durationSec ? { durationSec: item.durationSec } : {}) });
          }}>
          <option value="">{library ? 'Choose audio…' : 'Audio library…'}</option>
          {library?.map((item) => <option key={item.filename} value={item.filename}>
              {libraryAudioName(item)}{item.durationSec > 0 ? ` · ${formatDurationSec(item.durationSec)}` : ''}
            </option>)}
        </select>
      )}
      {source === 'voice' && <FilmVoiceRead direct={direct} key={shot?.sceneId} workId={workId} shot={shot} startLine={start?.line ?? undefined} voices={soundtrack.voices} busy={busy} run={run} cancel={cancellable ? cancel : null} />}
      {source === 'elevenlabs' && <FilmElevenLabsRead key={shot?.sceneId} workId={workId} shot={shot} startLine={start?.line ?? undefined} busy={busy} run={run} />}
      {source === 'runway' && (
        <div className="space-y-1">
          <p className="text-port-text-muted">Spends Runway Creative workspace credits, not an ElevenLabs or Runway developer account. You see the exact prompt and Runway's estimate, if it gives one, before you generate.</p>
          {soundtrack.audioCue && <p role="status">This draft already has a Runway candidate. Finish or discard it there first.</p>}
          <button type="button" className={button} onClick={() => onRunway({ target, shotId: shot?.sceneId ?? null })}>Open Runway Creative</button>
        </div>
      )}
      {source === 'music' && <FilmMusicModel title={title} target={target} shot={shot} onTake={received} />}
      {source === 'suno' && <FilmSunoSource title={title} target={target} busy={disabled || busy} onTake={received} onFile={bringFile} />}
      {(source === 'synth' || source === 'supercollider') && (
        <div className="space-y-1">
          <p className="text-port-text-muted">{source === 'synth' ? 'Write the cue as code and render it on this machine with the built-in synth. No cost.'
            : 'Write the cue as SuperCollider code and render it in the contained runtime on this machine. The studio shows whether the runtime is set up. No cost.'}</p>
          <button type="button" className={button} onClick={() => setCoding(true)}>Open {source === 'synth' ? 'PortOS Synth' : 'SuperCollider'}</button>
        </div>
      )}
      {error && <p role="alert" className="text-port-error">{error}</p>}
      {take && (
        <Review shot={shot} filing={filing} key={take.filename} target={target} track={track} take={take} disabled={disabled} auditioning={auditioning} broken={!!brokenFiles[take.filename]}
          onLength={(seconds) => setTake((current) => (current === take ? { ...take, durationSec: Math.round(seconds * 1000) / 1000 } : current))}
          onAudition={onAudition} onStopAudition={onStopAudition} onApply={apply} onDiscard={leave} />
      )}
      {coding && (
        <Suspense fallback={<p role="status">Opening the code studio…</p>}>
          <FilmCodeSource workId={workId} title={title} target={target} shot={shot} language={source}
            onTake={received} onClose={() => setCoding(false)} />
        </Suspense>
      )}
    </section>
  );
}
