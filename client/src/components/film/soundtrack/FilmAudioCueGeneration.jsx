// Prepare, generate and audition a Runway workspace audio candidate against Film's saved shot range.
import { useEffect, useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { formatBytes, formatCount } from '../../../lib/formatters.js';
import { useSingleFlight } from '../../../hooks/useSingleFlight.js';
import LimitedTextarea, { isTextOverLimit } from '../../ui/LimitedTextarea.jsx';
import useMounted from '../../../hooks/useMounted.js';
import { runwayCreativeModels } from '../../../services/apiRunwayCreative.js';
import { previewFilmAudioCue, actOnFilmAudioCue } from '../../../services/apiFilm.js';
import { resolveSoundtrackCues, soundtrackTrackKey, takeLengthNote, takeLimitReason, trackTakesRole } from '../../../lib/filmScript.js';
import { filmSpokenLines } from '../../../../../server/lib/film/filmScript.js';
import { filmCuePictureStale, filmShotRange } from '../../../../../server/lib/film/soundtrack/cuePicture.js';
import useSwapFocus from '../../../hooks/useSwapFocus.js';

const button = 'port-studio-btn';
const field = 'min-h-7 min-w-0 rounded border border-port-border bg-port-bg px-1.5 text-xs pointer-coarse:min-h-11';
const options = { silent: true };
// Each pass is an explicit Creative tool; none falls back to another.
const PASSES = { seed: 'Seed Audio (picture-synced)', effects: 'Sound effects', score: 'Instrumental score', voice: 'Spoken line' };
const sourceOf = item => item.source ?? 'seed';
// Seed Audio speaks a line from text alone, and also scores picture when its model accepts a reference.
const FITS = {
  seed: item => sourceOf(item) === 'seed' && !!item.videoReference?.localUpload,
  effects: item => sourceOf(item) === 'effects',
  score: item => sourceOf(item) === 'music' && item.instrumental === true,
  voice: item => sourceOf(item) === 'seed',
};
const ROLE_NAMES = { effects: 'Effects', score: 'Score', voiceover: 'Voiceover' };
const PASS_FOR = { score: 'score', effects: 'effects', voiceover: 'voice', dialogue: 'voice' };

/** `request` (`{ target, shotId }`) opens the panel for a cue that is trying another source; its result can then join that cue's takes. */
export default function FilmAudioCueGeneration({ request = null, auditioningFile = null, onAuditionTake, workId, draft, shots, shotId, soundtrack, finishing, scriptDirty, auditioning, auditionError, onAudition, onStopAudition }) {
  const [open, setOpen] = useState(!!request);
  const [start, setStart] = useState(request?.shotId ?? shotId ?? shots[0]?.sceneId ?? '');
  const [end, setEnd] = useState(start);
  const [role, setRole] = useState('effects');
  const [pass, setPass] = useState('seed');
  const [syncPicture, setSyncPicture] = useState(true);
  const [models, setModels] = useState([]);
  const [modelId, setModelId] = useState('');
  const [prompt, setPrompt] = useState('');
  const [notes, setNotes] = useState(false);
  const [label, setLabel] = useState(null);
  const [gain, setGain] = useState(1);
  const [outputIndex, setOutputIndex] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const mounted = useMounted();
  const candidate = soundtrack.audioCue;
  const snapshot = { contentHash: draft.contentHash, finishingRevision: finishing.revision ?? null, soundtrackRevision: soundtrack.revision ?? null };
  const saved = !scriptDirty && !soundtrack.busy && !soundtrack.inFlight && !soundtrack.error
    && !finishing.busy && !finishing.inFlight && !finishing.error;
  const range = filmShotRange(shots, start, end);
  const seconds = range.length ? Math.round((range.at(-1).endSec - range[0].startSec) * 1000) / 1000 : 0;
  const passModels = models.filter(FITS[pass]);
  const model = passModels.find(item => item.id === modelId);
  const speaking = pass === 'voice';
  const source = speaking ? 'voice' : model ? sourceOf(model) : 'seed';
  // Picture is staged only for Seed Audio and an explicitly synced effects pass; score and text-only effects never upload video.
  const sync = source === 'seed' || (source === 'effects' && syncPicture && !!model?.videoReference?.localUpload);
  const needed = Math.ceil(seconds);
  const bounds = speaking ? null : sync ? model?.videoReference : model?.seconds;
  const effectiveRole = pass === 'seed' ? role : speaking ? 'voiceover' : pass;
  const stale = candidate && filmCuePictureStale(candidate, shots, finishing);
  const previewChanged = candidate?.status === 'preview' && Object.entries(snapshot).some(([key, value]) => value !== candidate[key]);
  const run = useSingleFlight(async (action) => {
    setBusy(true);
    setError('');
    try { await action(); } catch (err) { if (mounted.current) setError(err.message); }
    finally { if (mounted.current) setBusy(false); }
  });
  const choosePass = (name, choices = models) => {
    setPass(name);
    setModelId(choices.find(FITS[name])?.id ?? '');
    if (name !== 'voice') return;
    setNotes(false);
    const shot = shots.find(item => item.sceneId === start);
    setPrompt(current => current || (shot ? filmSpokenLines([shot])[0]?.text : '') || '');
  };
  const discover = () => run(async () => {
    const result = await runwayCreativeModels(options);
    if (!mounted.current) return;
    const choices = result.catalog?.status === 'ready' ? result.models.audio.filter(item => Object.values(FITS).some(fits => fits(item))) : [];
    const wanted = PASS_FOR[request?.target.role];
    const first = [wanted, 'seed', 'effects', 'score', 'voice'].find(name => name && choices.some(FITS[name])) ?? 'seed';
    setModels(choices);
    choosePass(first, choices);
    if (wanted === 'score' || wanted === 'effects') setRole(wanted);
    if (!choices.length) setError('Runway Creative does not currently advertise a Film audio model. Connect or refresh Runway Creative.');
  });
  const apply = async (request) => {
    const result = await request;
    soundtrack.applyAudioCue(result);
    if (!mounted.current) return;
    if (result.candidate?.status === 'imported') setLabel(`${ROLE_NAMES[result.candidate.role]} · ${result.candidate.picture[0].shotId}`);
  };
  const action = (name, fields = {}) => run(() => apply(actOnFilmAudioCue(workId, draft.id, { action: name, id: candidate.id, ...fields }, options)));
  const cueName = label ?? (candidate ? `${ROLE_NAMES[candidate.role]} · ${candidate.picture[0]?.shotId}` : '');
  const short = bounds && (sync ? seconds : needed) < bounds.min;
  const long = bounds && (sync ? seconds : needed) > bounds.max;
  const output = candidate?.outputs?.find(item => String(item.index) === outputIndex) ?? candidate?.outputs?.[0];
  // Where the finished audio goes: a new cue, or the takes of a track that already plays.
  const [chosenTrack, setChosenTrack] = useState(request?.target.key ?? '');
  const fitting = candidate ? soundtrack.tracks.filter(track => trackTakesRole(track, candidate.role)) : [];
  const destination = fitting.find(track => soundtrackTrackKey(track) === chosenTrack) ?? null;
  const take = candidate?.filename ? { filename: candidate.filename, label: cueName, origin: 'generated', ...(candidate.mediaSec ? { durationSec: candidate.mediaSec } : {}) } : null;
  const canAttachNew = candidate?.role === 'voiceover' ? !soundtrack.limitReason : soundtrack.canAddCue;
  const refused = !candidate ? '' : destination ? takeLimitReason(destination, candidate.filename)
    : canAttachNew ? '' : soundtrack.limitReason || 'Remove the master to attach a score or effects cue.';
  const playing = auditioning || (!!take && auditioningFile === take.filename);
  const audition = () => (destination
    ? onAuditionTake({ key: chosenTrack, role: destination.role, startSec: resolveSoundtrackCues({ scenes: shots }, [destination])[0].startSec }, take)
    : onAudition(candidate, gain));
  const attach = (fields) => { onStopAudition(); void action('attach', { ...snapshot, label: cueName, gain, ...fields }); };
  const section = useSwapFocus(open || !!candidate);
  useEffect(() => {
    if (!request) return;
    section.current?.focus();
    if (!candidate) void discover();
  }, []);
  if (!open && !candidate) return <button ref={section} type="button" className={button} disabled={!shots.length} onClick={() => {
    setStart(shotId ?? shots[0].sceneId); setEnd(shotId ?? shots[0].sceneId); setOpen(true); void discover();
  }}>Generate audio for shot range</button>;
  return (
    <section ref={section} tabIndex={-1} className="space-y-2 rounded border border-port-border p-2 text-xs" aria-label="Generate audio for shot range">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="font-semibold text-port-text">Generate audio for shot range</h4>
        {!candidate && <button type="button" className={button} onClick={() => setOpen(false)} disabled={busy}>Close</button>}
      </div>
      <p className="text-port-text-muted">Runway Creative workspace credits · {pass === 'seed' || (pass === 'effects' && sync) ? 'Only a silent, trimmed reference of these takes will be uploaded when you generate.' : 'Text only: no picture is uploaded.'}</p>
      {!saved && <p role="status" className="text-port-warning">Save the script, finishing and soundtrack before generating or attaching.</p>}
      {error && <p role="alert" className="text-port-error">{error}</p>}
      {!candidate ? (
        <>
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="grid gap-1">Start shot<select className={field} value={start} onChange={event => { setStart(event.target.value); setEnd(event.target.value); }}>
              {shots.map(shot => <option key={shot.sceneId} value={shot.sceneId}>{shot.sceneId}</option>)}
            </select></label>
            <label className="grid gap-1">End shot<select className={field} value={end} onChange={event => setEnd(event.target.value)}>
              {shots.slice(Math.max(0, shots.findIndex(shot => shot.sceneId === start))).map(shot => <option key={shot.sceneId} value={shot.sceneId}>{shot.sceneId}</option>)}
            </select></label>
            <label className="grid gap-1">Audio pass<select className={field} value={pass} onChange={event => choosePass(event.target.value)}>
              {Object.entries(PASSES).map(([name, text]) => <option key={name} value={name} disabled={!models.some(FITS[name])}>{text}</option>)}
            </select></label>
            {pass === 'seed' && <label className="grid gap-1">Audio role<select className={field} value={role} onChange={event => setRole(event.target.value)}><option value="effects">Effects</option><option value="score">Score</option></select></label>}
            <label className="grid gap-1">Runway Creative model<select className={field} value={modelId} onChange={event => setModelId(event.target.value)}>
              {!passModels.length && <option value="">No model available</option>}
              {passModels.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select></label>
          </div>
          <div className="flex flex-wrap items-center gap-2"><button type="button" className={button} disabled={busy} onClick={discover}>Refresh models</button><Link className="underline" to="/media/runway">Runway Creative connection</Link></div>
          {pass === 'effects' && <label className="flex items-center gap-1"><input type="checkbox" checked={sync} disabled={!model?.videoReference?.localUpload} onChange={event => setSyncPicture(event.target.checked)} />Sync to picture (uploads a silent reference; speech excluded)</label>}
          {speaking ? <p role="status">Runway sets the length of a spoken line. A new cue starts at the first shot.</p> : <p role="status">{formatCount(seconds, { maximumFractionDigits: 3 })} s · {range.length} shots{!sync && needed ? ` · requests ${needed} s, trimmed to the cut` : ''}{bounds && ` · model accepts ${bounds.min}–${bounds.max} s${bounds.maxBytes ? ` · up to ${formatBytes(bounds.maxBytes)}` : ''}`}</p>}
          <p className="text-port-text-muted">{sync ? 'Sends the prompt and a silent picture reference.' : 'Sends the prompt only. Price is shown after preview; it stays unavailable if Runway offers no estimate.'}</p>
          {short && <p className="text-port-warning">Extend the selection to at least {bounds.min} seconds.</p>}
          {long && <p className="text-port-warning">Shorten the selection to at most {bounds.max} seconds.</p>}
          <label className="grid gap-1">{speaking ? 'Line to speak' : 'Audio prompt'}<LimitedTextarea className={`${field} min-h-20`} value={prompt} onChange={event => setPrompt(event.target.value)} limit={model?.promptLimit ?? 8000} /></label>
          {!speaking && <label className="flex items-center gap-1"><input type="checkbox" checked={notes} onChange={event => setNotes(event.target.checked)} />Include sound notes from these shots</label>}
          {notes && <ul className="space-y-1">{range.filter(shot => shot.sound).map(shot => <li key={shot.sceneId}>{shot.sceneId} · {shot.sound}</li>)}</ul>}
          {effectiveRole === 'effects' && pass === 'seed' && <p className="text-port-text-muted">The effects request asks for isolated sounds. Runway may still include music or speech.</p>}
          <button type="button" className={button} disabled={busy || !saved || !model || !range.length || short || long || !prompt.trim() || isTextOverLimit(prompt, model?.promptLimit)} onClick={() => run(() => apply(previewFilmAudioCue(workId, draft.id, {
            ...snapshot, startShotId: start, endShotId: end, role: effectiveRole, model: modelId, prompt, includeSoundNotes: notes,
            source, syncPicture: sync,
          }, options)))}>{busy ? 'Preparing…' : 'Preview reference and prompt'}</button>
        </>
      ) : (
        <>
          <p>{candidate.model} · {ROLE_NAMES[candidate.role]} · {candidate.mediaSec ? `${formatCount(candidate.mediaSec, { maximumFractionDigits: 1 })} s` : candidate.role === 'voiceover' ? 'length set by Runway' : `${candidate.durationSec} s`}{candidate.generatedSeconds ? ` (requests ${candidate.generatedSeconds} s)` : ''}{candidate.size ? ` · ${formatBytes(candidate.size)}` : ' · text only'} · {candidate.credits == null ? 'Price unavailable' : `${formatCount(candidate.credits)} credits`}</p>
          {candidate.limits && <p className="text-port-text-muted">Reference {candidate.referenceDuration} s · model accepts {candidate.limits.min}–{candidate.limits.max} s, up to {formatBytes(candidate.limits.maxBytes)}</p>}
          {candidate.pictureDependent !== false && <p className="text-port-text-muted">Reference uses the saved takes marked In cut and their source trims, without source audio, soundtrack or finishing effects (except mirror).</p>}
          <ol className="space-y-1 text-port-text-muted">{candidate.picture.map(shot => <li key={shot.shotId} className="break-all">{shot.shotId} · {shot.take?.split('/').at(-1) ?? 'no take used'} · {shot.durationSec} s from {shot.clipStartSec} s{shot.holdLastFrame ? ' · hold allowed' : ''}{shot.mirror ? ' · mirrored' : ''}</li>)}</ol>
          <details><summary>Prompt additions ({candidate.additions.length})</summary><ul className="space-y-1">{candidate.additions.map(addition => <li key={addition}>{addition}</li>)}</ul></details>
          <label className="grid gap-1">Exact prompt<textarea className={`${field} min-h-24`} readOnly value={candidate.prompt} /></label>
          {stale && <p role="status" className="text-port-warning">{candidate.pictureDependent === false ? 'The shots anchoring this cue changed.' : 'The picture in this range changed since the reference was prepared.'}</p>}
          {previewChanged && <p className="text-port-warning">Saved draft settings changed. Discard and preview again.</p>}
          {candidate.status === 'preview' && <button type="button" className={`${button} port-studio-btn-primary`} disabled={busy || !saved || stale || previewChanged} onClick={() => action('generate')}>{busy ? 'Submitting…' : 'Generate with Runway credits'}</button>}
          {candidate.status === 'running' && <button type="button" className={button} disabled={busy} onClick={() => action('refresh')}>Refresh Runway task</button>}
          {candidate.status === 'running' && <p role="status">Runway is generating audio. You can return to this draft later.</p>}
          {['submitting', 'unknown'].includes(candidate.status) && <p role="status" className="text-port-warning">Submission is in progress or its response was lost. Check Runway task history before starting another candidate.{candidate.message && <span className="block break-words">{candidate.message}</span>}</p>}
          {candidate.status === 'failed' && <p role="status" className={`break-words ${candidate.failure?.kind === 'moderation' ? 'text-port-warning' : 'text-port-error'}`}>{candidate.failure?.message ?? 'Runway reported that generation failed.'}</p>}
          {candidate.status === 'ready' && <div className="flex flex-wrap gap-2"><label className="flex items-center gap-1">Audio output<select className={field} value={output?.index ?? ''} onChange={event => setOutputIndex(event.target.value)}>{candidate.outputs.map(item => <option key={item.index} value={item.index}>{item.label}</option>)}</select></label><button type="button" className={button} disabled={busy || !output} onClick={() => action('import', { outputIndex: output.index })}>Import for audition</button></div>}
          {candidate.status === 'imported' && <>
            {auditionError && <p role="alert" className="text-port-error">Candidate audio is missing or could not play. Check the audio library and retry audition.</p>}
            {fitting.length > 0 && <label className="grid gap-1">Use this audio for<select className={field} value={destination ? chosenTrack : ''} onChange={event => { onStopAudition(); setChosenTrack(event.target.value); }}>
              <option value="">A new cue at shot {candidate.picture[0].shotId}</option>
              {fitting.map(track => <option key={soundtrackTrackKey(track)} value={soundtrackTrackKey(track)}>{track.id ? 'Cue' : 'Track'}: {track.label || track.filename}</option>)}
            </select></label>}
            <label className="grid gap-1">{destination ? 'Take name' : 'Cue name'}<input className={field} value={cueName} onChange={event => setLabel(event.target.value)} maxLength={200} /></label>
            {!destination && <label className="flex items-center gap-2">Cue level<input type="range" aria-label="Cue level" min="0" max="1" step="0.05" value={gain} onChange={event => { setGain(Number(event.target.value)); onStopAudition(); }} />{Math.round(gain * 100)}%</label>}
            {destination && takeLengthNote(destination, take) && <p role="status" className="text-port-warning">{takeLengthNote(destination, take)}</p>}
            <div className="flex flex-wrap gap-2">
              <button type="button" className={button} disabled={!playing && (busy || stale || !saved)} onClick={playing ? onStopAudition : audition}>{playing ? 'Stop audition' : 'Audition with picture and mix'}</button>
              <button type="button" className={`${button} port-studio-btn-primary`} disabled={busy || stale || !saved || !!refused || !cueName.trim()} onClick={() => attach(destination ? { trackKey: chosenTrack } : {})}>{destination ? 'Use this take' : 'Attach cue'}</button>
              {destination && <button type="button" className={button} disabled={busy || stale || !saved || !!refused || !cueName.trim()} onClick={() => attach({ trackKey: chosenTrack, keep: true })}>Keep as alternative</button>}
            </div>
            {refused && <p className="text-port-warning">{refused}</p>}
          </>}
          <button type="button" className={button} disabled={busy} onClick={() => { onStopAudition(); void action('discard'); }}>{candidate.status === 'imported' ? 'Keep in library only' : 'Discard candidate'}</button>
        </>
      )}
    </section>
  );
}
