// Attach, mix and remove the screenplay's saved soundtrack tracks.

import { RemoveTrack } from '../videoEditor/VideoEditorWorkspace.jsx';
import { useRef, useState } from 'react';
import useMounted from '../../hooks/useMounted';
import useSwapFocus from '../../hooks/useSwapFocus.js';
import { Link } from '../../lib/router/index.js';
import { listMusicLibrary } from '../../services/apiTracks';
import { readFilmLine } from '../../services/apiFilm';
import { useAsyncAction } from '../../hooks/useAsyncAction.js';
import { libraryAudioName } from '../../lib/formatters';
import { FILM_VOICE_RECORDED, canFollowShots, filmCastVoices, filmChangedLines, resolveSoundtrackCues, soundtrackTrackKey } from '../../lib/filmScript.js';
import DraftNumber from '../ui/DraftNumber';
import FilePickerButton from '../ui/FilePickerButton';
import toast from '../ui/Toast';
import FilmAudioCueGeneration from './soundtrack/FilmAudioCueGeneration.jsx';
import FilmAudioSources from './soundtrack/FilmAudioSources.jsx';
import FilmFollowShots from './soundtrack/FilmFollowShots.jsx';
import FilmTakes from './soundtrack/FilmTakes.jsx';
import VoiceLineList from './soundtrack/VoiceLineList.jsx';
import { filmCuePictureStale } from '../../../../server/lib/film/soundtrack/cuePicture.js';
import { soundtrackGainLimit } from '../../../../server/lib/film/soundtrack/cues.js';
import VoicePicker from '../voice/VoicePicker';

const NO_BROKEN_FILES = Object.freeze({});

const SOUNDTRACK_ROLES = [
  { role: 'master', label: 'Master' },
  { role: 'score', label: 'Score' },
  { role: 'effects', label: 'Effects' },
  { role: 'dialogue', label: 'Dialogue' },
];

// A full-length master stands in for the score and effects stems.
function blockedReason(role, bound) {
  if (role === 'master' && (bound.has('score') || bound.has('effects'))) return 'Remove Score and Effects to use a master.';
  if ((role === 'score' || role === 'effects') && bound.has('master')) return 'The master carries this. Remove it to use stems.';
  return '';
}

// A read by a catalog voice names that voice as its model. A directed take names an engine instead.
const isCatalogRead = (track) => track.generation?.provider === 'Local voice' && /^[a-z0-9-]+:[\w.-]+$/.test(track.generation.model ?? '');

// The same words and voice as a new file; the current read stays as an alternative.
function SpeakAgain({ workId, target, track, label, disabled, soundtrack }) {
  const mounted = useMounted();
  const [speak, busy] = useAsyncAction(async () => {
    const read = await readFilmLine(workId, { text: track.generation.input, voice: track.generation.model, again: true }, { silent: true });
    // The new read says the same words, so it keeps the script line they came from.
    const take = track.lines ? { ...read, lines: track.lines } : read;
    if (!mounted.current) return;
    soundtrack.libraryChanged();
    soundtrack.applyTake(target, take);
  }, { errorMessage: 'The line could not be spoken again' });
  return (
    <button type="button" className="port-studio-btn" aria-label={`Speak ${label} again`} disabled={disabled || busy} onClick={() => speak()}>
      {busy ? 'Speaking…' : 'Speak again'}
    </button>
  );
}

// A cue already has its file; it only mixes and places it.
function TrackRow({ role, label, track, missing, blocked, soundtrack, library, loadLibrary, sources, following, cue = null, shots = [] }) {
  const [choosing, setChoosing] = useState(false);
  const key = track ? soundtrackTrackKey(track) : role;
  const target = { ...(track ? { key } : {}), role, label, startSec: cue?.startSec ?? track?.offsetSec ?? 0, lengthSec: track?.endSec ?? null };
  // An edit during a voice render bumps the slot revision and fails the render with a conflict.
  const locked = soundtrack.rendering;
  const [changed] = track ? filmChangedLines(shots, [track]) : [];
  // `choosing` is the changed line when "Speak the new line" opened the chooser.
  const start = choosing && choosing.text ? { line: choosing.line, source: track?.generation?.provider === 'ElevenLabs' ? 'elevenlabs' : 'voice' } : null;
  return (
    <li className="space-y-1.5 rounded border border-port-border/80 bg-port-bg/40 p-2">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <h4 className="text-xs font-semibold text-port-text">{label}</h4>
        {track && (
          <RemoveTrack key={track.filename} name={label + ' track'} disabled={locked} onRemove={() => soundtrack.remove(key)} />
        )}
      </div>
      {track ? (
        <>
          <p className="break-all text-[11px] text-port-text-muted">{track.label || track.filename}</p>
          {cue?.anchorMissing && (
            <p role="status" className="text-[11px] text-port-warning">
              Anchor missing: shot {track.anchorShotId} is no longer in the script. This cue stays at its last known time.
            </p>
          )}
          {cue?.pictureStale && <p role="status" className="text-[11px] text-port-warning">The picture range changed since Runway generated this cue.</p>}
          {changed && (
            <div role="status" className="space-y-1 text-[11px] text-port-warning">
              <p>The script line changed since this was spoken.</p>
              {changed.text && (
                <>
                  <p className="break-words text-port-text">{changed.speaker}: {changed.text}</p>
                  <button type="button" className="port-studio-btn" disabled={locked || Boolean(blocked)} onClick={() => setChoosing(changed)}>Speak the new line</button>
                </>
              )}
            </div>
          )}
          {missing && (
            <p role="alert" className="text-[11px] text-port-error">
              {label} audio is missing or unreadable on this machine. Replace or remove it.
            </p>
          )}
          {canFollowShots(track) && (
            <FilmFollowShots key={track.filename} {...following} label={label} track={track} disabled={locked} onChange={(fields) => soundtrack.patch(key, fields)} />
          )}
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-port-text-muted">
            {!track.followShots && <label className="flex items-center gap-1">
              {cue?.anchorLabel ? 'After shot start (s)' : 'Start (s)'}
              <DraftNumber value={track.offsetSec} min={0} max={36000} onCommit={(offsetSec) => soundtrack.patch(key, { offsetSec })}>
                {(field) => (
                  <input
                    type="number"
                    step="0.1"
                    aria-label={`${label} start in seconds`}
                    disabled={locked}
                    className="min-h-7 w-20 rounded border border-port-border bg-port-bg px-1.5 text-xs pointer-coarse:min-h-11"
                    {...field}
                  />
                )}
              </DraftNumber>
            </label>}
            {cue && !track.followShots && (
              <label className="flex items-center gap-1">
                Length (s)
                <DraftNumber value={track.endSec} min={0} max={36000} blankable onCommit={(endSec) => soundtrack.patch(key, { endSec: endSec > 0 ? endSec : undefined })}>
                  {(field) => (
                    <input
                      type="number"
                      step="0.1"
                      placeholder="whole file"
                      aria-label={`${label} length in seconds`}
                      disabled={locked}
                      className="min-h-7 w-24 rounded border border-port-border bg-port-bg px-1.5 text-xs pointer-coarse:min-h-11"
                      {...field}
                    />
                  )}
                </DraftNumber>
              </label>
            )}
            <label className="flex min-w-0 grow basis-52 items-center gap-1">
              Level
              <input
                type="range"
                min="0"
                max={soundtrackGainLimit(track.role)}
                step="0.05"
                aria-label={`${label} level`}
                disabled={locked}
                className="min-w-0 flex-1"
                value={track.gain}
                onChange={(event) => soundtrack.preview(key, { gain: Number(event.target.value) })}
                onPointerUp={soundtrack.settle}
                onKeyUp={soundtrack.settle}
                onBlur={soundtrack.settle}
              />
              <span className="w-9 text-right tabular-nums">{Math.round(track.gain * 100)}%</span>
            </label>
            <label className="flex min-h-7 items-center gap-1 pointer-coarse:min-h-11">
              <input
                type="checkbox"
                aria-label={`Mute ${label}`}
                disabled={locked}
                checked={track.muted}
                onChange={(event) => soundtrack.patch(key, { muted: event.target.checked })}
              />
              Mute
            </label>
          </div>
        </>
      ) : blocked ? (
        <p className="text-[11px] text-port-text-subtle">{blocked}</p>
      ) : null}
      {!blocked && !cue && (
        <div className="flex flex-wrap items-center gap-1.5">
          <FilePickerButton
            className="port-studio-btn"
            accept="audio/*,.wav,.mp3,.m4a,.ogg,.flac"
            ariaLabel={`Upload ${label} audio`}
            disabled={soundtrack.uploading || locked}
            onChange={(event) => {
              const file = event.target.files[0];
              return file ? soundtrack.upload(role, file) : undefined;
            }}
          >
            Upload
          </FilePickerButton>
          <select
            aria-label={`${label} from audio library`}
            className="min-h-7 min-w-0 flex-1 rounded border border-port-border bg-port-bg px-1.5 text-xs pointer-coarse:min-h-11"
            value=""
            disabled={locked}
            onFocus={loadLibrary}
            onPointerDown={loadLibrary}
            onChange={(event) => {
              const item = library.find((entry) => entry.filename === event.target.value);
              if (item) soundtrack.bind(role, item.filename, libraryAudioName(item));
            }}
          >
            <option value="">{library ? 'From audio library…' : 'Audio library…'}</option>
            {library?.map((item) => <option key={item.filename} value={item.filename}>{libraryAudioName(item)}</option>)}
          </select>
        </div>
      )}
      {track && sources.workId && isCatalogRead(track) && (
        <SpeakAgain key={track.filename} workId={sources.workId} target={{ ...target, sourceFilename: track.filename }} track={track} label={label}
          disabled={locked || soundtrack.busy} soundtrack={soundtrack} />
      )}
      {track && (
        <FilmTakes shot={cue?.shot} target={target} track={track} disabled={locked || soundtrack.busy} auditioning={sources.auditioning} brokenFiles={sources.brokenFiles} filing={sources.filing}
          onAudition={sources.onAudition} onStopAudition={sources.onStopAudition}
          onUse={(take) => { sources.onStopAudition?.(); soundtrack.applyTake(target, take); }} onRemove={(take) => soundtrack.dropTake(key, take.filename)} />
      )}
      {!blocked && (choosing ? (
        <FilmAudioSources key={start ? `${key}:${choosing.shot.sceneId}:${start.line}` : key} {...sources} start={start} target={target} track={track} shot={start ? choosing.shot : cue?.shot ?? null} soundtrack={soundtrack} library={library} loadLibrary={loadLibrary} onClose={() => setChoosing(false)} />
      ) : (
        <button type="button" className="port-studio-btn" disabled={locked} aria-label={`${track ? 'Try another source' : 'Choose source'} for ${label}`} onClick={() => setChoosing(true)}>{track ? 'Try another source' : 'Choose source'}</button>
      ))}
    </li>
  );
}

const CUE_ROLES = [{ role: 'score', label: 'Score' }, { role: 'effects', label: 'Effects' }, { role: 'voiceover', label: 'Voiceover' }];

// Score, effects and voice cues placed at a shot: they follow it when the script is retimed.
function Cues({ soundtrack, shots, shotId, missing, library, loadLibrary, finishing, sources, following }) {
  const [chosenRole, setRole] = useState('score');
  const [direct, setDirect] = useState(false);
  // The open chooser keeps the shot it was opened at, and a picker the shot its label named when opened:
  // `shotId` follows the playhead while the film plays.
  const [chooser, setChooser] = useState(null);
  const choosing = !!chooser;
  const held = useRef(null);
  const swapRef = useSwapFocus(choosing);
  const placed = resolveSoundtrackCues({ scenes: shots }, soundtrack.tracks.filter((track) => track.id))
    .sort((left, right) => left.startSec - right.startSec);
  const locked = soundtrack.rendering;
  // A voice cue plays over a master; score and effects cues cannot.
  const voiceOnly = !soundtrack.canAddCue && !soundtrack.limitReason && soundtrack.tracks.some((track) => track.role === 'master');
  const role = voiceOnly ? 'voiceover' : chosenRole;
  const addable = (soundtrack.canAddCue || voiceOnly) && !locked;
  const anchorAt = (id) => {
    const shot = shots.find((item) => item.sceneId === id) ?? null;
    return { shot, cue: shot ? { anchorShotId: id } : {}, where: shot ? `at shot ${id}` : 'at the start of the film' };
  };
  const { cue: anchor, where } = anchorAt(shotId);
  const chosen = chooser && anchorAt(chooser.shotId);
  const hold = () => { held.current = anchor; };
  const release = () => {
    const at = held.current ?? anchor;
    held.current = null;
    return at;
  };
  const groups = [...new Set(placed.map((cue) => cue.anchorShotId ?? ''))];
  return (
    <section aria-labelledby="film-cues" className="space-y-1.5 rounded border border-port-border/80 bg-port-bg/40 p-2">
      <h4 id="film-cues" className="text-xs font-semibold text-port-text">Cues</h4>
      <p className="text-[11px] text-port-text-muted">
        Place music, an effect or a spoken line at a shot. A cue starts at its shot and moves with it when the shot moves in the film. When only the cut before the shot moves, the cue keeps its time. Set a length to stop it early with a short fade.
      </p>
      {groups.map((group) => (
        <div key={group || 'film'} className="space-y-1.5">
          <h5 className="text-[11px] font-semibold text-port-text-muted">{group ? `Shot ${group}` : 'Whole film'}</h5>
          <ul className="space-y-2">
            {placed.filter((cue) => (cue.anchorShotId ?? '') === group).map((cue) => (
              <TrackRow
                key={cue.id}
                role={cue.role}
                label={`${cue.role === 'voiceover' ? 'Voiceover' : cue.role === 'effects' ? 'Effects' : 'Score'} cue ${cue.label || cue.filename}`.slice(0, 80)}
                track={soundtrack.tracks.find((track) => track.id === cue.id)}
                missing={missing[cue.id]}
                blocked=""
                soundtrack={soundtrack}
                library={library}
                loadLibrary={loadLibrary}
                sources={sources}
                following={following}
                shots={shots}
                cue={{ startSec: cue.startSec, shot: shots.find((shot) => shot.sceneId === cue.anchorShotId) ?? null, anchorLabel: group, anchorMissing: cue.anchorMissing, pictureStale: cue.runwayCue && filmCuePictureStale(cue.runwayCue, shots, finishing) }}
              />
            ))}
          </ul>
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-1.5" onPointerDownCapture={hold} onKeyDownCapture={hold}>
        <select aria-label="Cue type" className="min-h-7 rounded border border-port-border bg-port-bg px-1.5 text-xs pointer-coarse:min-h-11"
          value={role} disabled={!addable} onChange={(event) => setRole(event.target.value)}>
          {CUE_ROLES.filter((item) => !voiceOnly || item.role === 'voiceover').map((item) => <option key={item.role} value={item.role}>{item.label}</option>)}
        </select>
        <FilePickerButton
          className="port-studio-btn"
          accept="audio/*,.wav,.mp3,.m4a,.ogg,.flac"
          ariaLabel={`Upload cue audio ${where}`}
          disabled={soundtrack.uploading || !addable}
          onChange={(event) => {
            const file = event.target.files[0];
            return file ? soundtrack.upload(role, file, release()) : undefined;
          }}
        >
          Add cue {where}
        </FilePickerButton>
        <select
          aria-label={`Cue from audio library ${where}`}
          className="min-h-7 min-w-0 grow basis-40 rounded border border-port-border bg-port-bg px-1.5 text-xs pointer-coarse:min-h-11"
          value=""
          disabled={!addable}
          onFocus={loadLibrary}
          onPointerDown={loadLibrary}
          onChange={(event) => {
            const item = library?.find((entry) => entry.filename === event.target.value);
            if (item) soundtrack.bind(role, item.filename, libraryAudioName(item), release());
          }}
        >
          <option value="">{library ? 'Cue from audio library…' : 'Audio library…'}</option>
          {library?.map((item) => <option key={item.filename} value={item.filename}>{libraryAudioName(item)}</option>)}
        </select>
        {!choosing && <button ref={swapRef} type="button" className="port-studio-btn" disabled={!addable} onClick={() => { setDirect(false); setChooser({ shotId }); }}>New cue from another source</button>}
        {!choosing && <button type="button" className="port-studio-btn" disabled={!addable}
          onClick={() => { setRole('voiceover'); setDirect(true); setChooser({ shotId }); }}>Direct voice</button>}
      </div>
      {choosing && addable && (
        <FilmAudioSources direct={direct && role === 'voiceover'} ref={swapRef} key={`${role}:${chosen.cue.anchorShotId ?? ''}`} {...sources} shot={chosen.shot} soundtrack={soundtrack} library={library} loadLibrary={loadLibrary} onClose={() => setChooser(null)}
          target={{ role, cue: chosen.cue, label: `new ${CUE_ROLES.find((item) => item.role === role).label.toLowerCase()} cue ${chosen.where}`, startSec: chosen.shot?.startSec ?? 0 }} />
      )}
      {!soundtrack.canAddCue && <p className="text-[11px] text-port-text-subtle">{soundtrack.limitReason || (voiceOnly ? 'The master carries score and effects. A voiceover cue can play over it.' : 'Use separate stems to add cues alongside the score.')}</p>}
    </section>
  );
}

// Speak each saved line with its speaker's local voice, bound as the Dialogue track.
function VoiceLines({ soundtrack, shots, speakers, castVoices = filmCastVoices(speakers, soundtrack.voices), castStatus = 'ready', scriptDirty, voiceStale, onLengthenShot, onLineStart }) {
  const report = soundtrack.voiceReport;
  const unvoiced = speakers.filter((speaker) => !castVoices[speaker]?.voice);
  const allRecorded = speakers.length > 0 && speakers.every((speaker) => soundtrack.voices[speaker] === FILM_VOICE_RECORDED);
  // A cast that is loading or failed to load is not a cast without voices.
  const castUnread = castStatus !== 'ready' && speakers.some((speaker) => !soundtrack.voices[speaker]);
  const blocked = scriptDirty ? 'Save the script to render its voice lines.'
    : !speakers.length ? 'Put a speaker in capitals above their lines to voice them.'
      : allRecorded ? 'Every speaker is recorded, so there is nothing to speak.'
      : castUnread ? (castStatus === 'error' ? 'Casting voices could not be read. Reload the film, or choose a voice for each speaker.' : 'Reading Casting voices…')
        : unvoiced.length ? `Choose a voice for ${unvoiced.join(', ')}.`
          : soundtrack.tracks.some(track => track.role === 'dialogue') ? '' : soundtrack.limitReason;
  // Only lines of the render that is playing can be spoken again; a take in its place has no `source`.
  const rendered = soundtrack.tracks.find(track => track.role === 'dialogue');
  const [listed, setListed] = useState(false);
  return (
    <section aria-labelledby="film-voice-lines" className="space-y-1.5 rounded border border-port-border/80 bg-port-bg/40 p-2">
      <h4 id="film-voice-lines" className="text-xs font-semibold text-port-text">Voice lines</h4>
      <p className="text-[11px] text-port-text-muted">
        Speak each line with a local voice, as the Dialogue track. A line starts with its shot or after the line before it, or where you set it under Lines. Unchanged lines are reused. A speaker you record yourself is left out.
      </p>
      {speakers.length > 0 && (
        <ul className="space-y-1.5">
          {speakers.map((speaker) => {
            const recorded = soundtrack.voices[speaker] === FILM_VOICE_RECORDED;
            const { cast, fromCast } = (!recorded && castVoices[speaker]) || {};
            const studio = fromCast ? cast.studio : null;
            return (
              <li key={speaker} className="min-w-0">
                {recorded ? <p className="text-[10px] uppercase tracking-wider text-port-text-muted">{speaker}</p> : (
                  // A Studio voice is not in the catalog list, so the empty choice names it.
                  <VoicePicker value={studio ? '' : soundtrack.voices[speaker] ?? cast?.voice ?? ''} label={speaker}
                    placeholder={studio ? `Voice Studio voice of ${cast.name}${studio.voiceId ? ` (${studio.voiceId})` : ''}` : 'Choose a local voice'}
                    disabled={soundtrack.rendering} onChange={(voice) => soundtrack.setVoice(speaker, voice || '')} />
                )}
                <label className="flex min-h-7 items-center gap-1 text-[11px] text-port-text-muted pointer-coarse:min-h-11">
                  <input type="checkbox" aria-label={`Recorded, don't speak ${speaker}`} checked={recorded} disabled={soundtrack.rendering}
                    onChange={(event) => soundtrack.setVoice(speaker, event.target.checked ? FILM_VOICE_RECORDED : '')} />
                  Recorded, don&apos;t speak
                </label>
                {fromCast && <p className="text-[11px] text-port-text-muted">From Casting</p>}
                {fromCast && cast.warning && <p role="status" className="text-[11px] text-port-warning">{cast.warning}</p>}
                {!fromCast && cast && (
                  <button type="button" className="port-studio-btn" aria-label={`Use Casting voice for ${speaker}`} disabled={soundtrack.rendering}
                    onClick={() => soundtrack.setVoice(speaker, '')}>Use Casting voice</button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-1.5">
        <button type="button" className="port-studio-btn port-studio-btn-primary" disabled={Boolean(blocked) || soundtrack.busy}
          onClick={() => soundtrack.renderVoices()}>
          {soundtrack.rendering ? 'Rendering voice lines…' : 'Render voice lines'}
        </button>
        {blocked && <span className="text-[11px] text-port-text-subtle">{blocked}</span>}
      </div>
      {voiceStale && (
        <p role="status" className="text-[11px] text-port-warning">
          Voice lines are out of date. Since they were rendered, a spoken line, when it starts or a voice changed, or the film got longer and now has room for a line that was cut off.
        </p>
      )}
      {speakers.length > 0 && (
        <details className="text-[11px]" onToggle={(event) => setListed(event.currentTarget.open)}>
          <summary className="cursor-pointer text-port-text-muted">Lines</summary>
          {listed && (
            <VoiceLineList shots={shots} voices={soundtrack.voices} onLineStart={onLineStart}
              onSpeakAgain={rendered?.source && rendered.lines ? soundtrack.renderVoices : null} speakBlocked={Boolean(blocked) || voiceStale || soundtrack.busy} />
          )}
        </details>
      )}
      {report?.error && (
        <p role="alert" className="text-[11px] text-port-error">
          {report.error}{' '}
          {report.speakers.length > 0 && <Link to="/settings/voice" className="underline">Open Settings → Voice</Link>}
        </p>
      )}
      {report?.overruns && (
        <div role="status" className="space-y-0.5 text-[11px] text-port-text-muted">
          <p>Bound {report.lineCount === 1 ? '1 line' : `${report.lineCount} lines`} as the Dialogue track.</p>
          {report.warnings?.map((warning) => <p key={warning} className="text-port-warning">{warning}</p>)}
          {report.overruns.map(({ sceneId, overSec }) => (
            <p key={sceneId} className="flex flex-wrap items-center gap-1.5 text-port-warning">
              Shot {sceneId}: lines run {overSec.toFixed(1)} s over
              <button type="button" className="port-studio-btn" onClick={() => onLengthenShot(sceneId, overSec)}>
                Lengthen shot by {overSec.toFixed(1)} s
              </button>
            </p>
          ))}
        </div>
      )}
    </section>
  );
}

export default function FilmSoundtrackPanel({ soundtrack, follow, missing, shots = [], shotId = null, speakers = [], castVoices, castStatus, scriptDirty = false, voiceStale = false, onLengthenShot, onLineStart = null, cueScriptDirty = scriptDirty, workId, title, draft, finishing, auditioning, auditionError, onAudition, onStopAudition, auditioningFile = null, brokenFiles = NO_BROKEN_FILES, onAuditionTake }) {
  const [library, setLibrary] = useState(null);
  // The cue whose chooser asked for Runway. Each request reopens the one Runway panel for that cue.
  const [runway, setRunway] = useState(null);
  const mounted = useMounted();
  // An upload or render may add files; refetch on the next open. A fetch begun
  // for an older epoch must not repopulate the list.
  const [seenEpoch, setSeenEpoch] = useState(soundtrack.libraryEpoch);
  const epochRef = useRef(soundtrack.libraryEpoch);
  epochRef.current = soundtrack.libraryEpoch;
  if (seenEpoch !== soundtrack.libraryEpoch) {
    setSeenEpoch(soundtrack.libraryEpoch);
    setLibrary(null);
  }
  if (!soundtrack.available) {
    return <p className="text-xs text-port-text-muted">Save this draft to attach a soundtrack.</p>;
  }
  const loadLibrary = async () => {
    if (library) return;
    const epoch = epochRef.current;
    const result = await listMusicLibrary({ silent: true }).catch((err) => {
      toast.error(`Audio library unavailable: ${err.message}`);
      return null;
    });
    if (result && mounted.current && epoch === epochRef.current) setLibrary(result.tracks);
  };
  const bound = new Set(soundtrack.tracks.filter((track) => !track.id).map((track) => track.role));
  const roles = new Set(soundtrack.tracks.map((track) => track.role));
  const filing = { workId, draftId: draft?.id, finishing, selectedShot: shots.find((shot) => shot.sceneId === shotId) ?? null };
  const sources = { filing, workId, title, auditioning: auditioningFile, brokenFiles, onAudition: onAuditionTake, onStopAudition, onRunway: (request) => setRunway((current) => ({ ...request, id: (current?.id ?? 0) + 1 })) };
  const following = { workId, follow, scriptDirty };
  return (
    <div className="space-y-2">
      <p role="status" className="text-[11px] text-port-text-muted">
        {soundtrack.uploading ? 'Importing audio…' : soundtrack.error ? `Not saved: ${soundtrack.error}` : soundtrack.busy ? 'Saving soundtrack…' : 'Tracks save with this draft version and play on the picture clock.'}
        {soundtrack.error && (
          <button type="button" onClick={soundtrack.retry} className="ml-2 min-h-[44px] px-3 rounded border border-port-border text-port-text hover:bg-port-border/50 focus:outline-hidden focus:ring-2 focus:ring-port-accent">
            Retry
          </button>
        )}
      </p>
      <ul className="space-y-2">
        {SOUNDTRACK_ROLES.map(({ role, label }) => (
          <TrackRow
            key={role}
            role={role}
            label={label}
            track={soundtrack.tracks.find((track) => track.role === role && !track.id)}
            missing={missing[role]}
            blocked={bound.has(role) ? '' : soundtrack.limitReason || blockedReason(role, roles)}
            soundtrack={soundtrack}
            library={library}
            loadLibrary={loadLibrary}
            sources={sources}
            following={following}
            shots={shots}
          />
        ))}
      </ul>
      <Cues soundtrack={soundtrack} shots={shots} shotId={shotId} missing={missing} library={library} loadLibrary={loadLibrary} finishing={finishing} sources={sources} following={following} />
      {workId && draft && finishing && <FilmAudioCueGeneration key={runway?.id ?? 0} request={runway} auditioningFile={auditioningFile} onAuditionTake={onAuditionTake} workId={workId} draft={draft} shots={shots} shotId={shotId} soundtrack={soundtrack} finishing={finishing} scriptDirty={cueScriptDirty} auditioning={auditioning} auditionError={auditionError} onAudition={onAudition} onStopAudition={onStopAudition} />}
      <VoiceLines soundtrack={soundtrack} shots={shots} onLineStart={onLineStart} speakers={speakers} castVoices={castVoices} castStatus={castStatus} scriptDirty={scriptDirty} voiceStale={voiceStale} onLengthenShot={onLengthenShot} />
    </div>
  );
}
