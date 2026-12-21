// Prepare, generate and audition a Runway workspace audio candidate against Film's saved shot range.
import { useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { formatBytes, formatCount } from '../../../lib/formatters.js';
import { useSingleFlight } from '../../../hooks/useSingleFlight.js';
import LimitedTextarea, { isTextOverLimit } from '../../ui/LimitedTextarea.jsx';
import useMounted from '../../../hooks/useMounted.js';
import { runwayCreativeModels } from '../../../services/apiRunwayCreative.js';
import { previewFilmAudioCue, actOnFilmAudioCue } from '../../../services/apiFilm.js';
import { filmCuePictureStale, filmShotRange } from '../../../../../server/lib/film/soundtrack/cuePicture.js';

const button = 'port-studio-btn';
const field = 'min-h-7 min-w-0 rounded border border-port-border bg-port-bg px-1.5 text-xs pointer-coarse:min-h-11';
const options = { silent: true };

export default function FilmAudioCueGeneration({ workId, draft, shots, shotId, soundtrack, finishing, scriptDirty, auditioning, auditionError, onAudition, onStopAudition }) {
  const [open, setOpen] = useState(false);
  const [start, setStart] = useState(shotId ?? shots[0]?.sceneId ?? '');
  const [end, setEnd] = useState(start);
  const [role, setRole] = useState('effects');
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
  const model = models.find(item => item.id === modelId);
  const bounds = model?.videoReference;
  const stale = candidate && filmCuePictureStale(candidate, shots, finishing);
  const previewChanged = candidate?.status === 'preview' && Object.entries(snapshot).some(([key, value]) => value !== candidate[key]);
  const run = useSingleFlight(async (action) => {
    setBusy(true);
    setError('');
    try { await action(); } catch (err) { if (mounted.current) setError(err.message); }
    finally { if (mounted.current) setBusy(false); }
  });
  const discover = () => run(async () => {
    const result = await runwayCreativeModels(options);
    if (!mounted.current) return;
    const choices = result.catalog?.status === 'ready' ? result.models.audio.filter(item => item.videoReference?.localUpload) : [];
    setModels(choices);
    setModelId(choices[0]?.id ?? '');
    if (!choices.length) setError('No Runway Creative model currently accepts a local picture reference. Connect or refresh Runway Creative.');
  });
  const apply = async (request) => {
    const result = await request;
    soundtrack.applyAudioCue(result);
    if (!mounted.current) return;
    if (result.candidate?.status === 'imported') setLabel(`${result.candidate.role === 'effects' ? 'Effects' : 'Score'} · ${result.candidate.picture[0].shotId}`);
  };
  const action = (name, fields = {}) => run(() => apply(actOnFilmAudioCue(workId, draft.id, { action: name, id: candidate.id, ...fields }, options)));
  const cueName = label ?? (candidate ? `${candidate.role === 'effects' ? 'Effects' : 'Score'} · ${candidate.picture[0]?.shotId}` : '');
  const short = bounds && seconds < bounds.min;
  const long = bounds && seconds > bounds.max;
  const output = candidate?.outputs?.find(item => String(item.index) === outputIndex) ?? candidate?.outputs?.[0];
  if (!open && !candidate) return <button type="button" className={button} disabled={!shots.length} onClick={() => {
    setStart(shotId ?? shots[0].sceneId); setEnd(shotId ?? shots[0].sceneId); setOpen(true); void discover();
  }}>Generate audio for shot range</button>;
  return (
    <section className="space-y-2 rounded border border-port-border p-2 text-xs" aria-label="Generate audio for shot range">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="font-semibold text-port-text">Generate audio for shot range</h4>
        {!candidate && <button type="button" className={button} onClick={() => setOpen(false)} disabled={busy}>Close</button>}
      </div>
      <p className="text-port-text-muted">Runway Creative workspace credits · Only a silent, trimmed reference of these takes will be uploaded when you generate.</p>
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
            <label className="grid gap-1">Audio role<select className={field} value={role} onChange={event => setRole(event.target.value)}><option value="effects">Effects</option><option value="score">Score</option></select></label>
            <label className="grid gap-1">Runway Creative model<select className={field} value={modelId} onChange={event => setModelId(event.target.value)}>
              {!models.length && <option value="">No model available</option>}
              {models.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select></label>
          </div>
          <div className="flex flex-wrap items-center gap-2"><button type="button" className={button} disabled={busy} onClick={discover}>Refresh models</button><Link className="underline" to="/media/runway">Runway Creative connection</Link></div>
          <p role="status">{formatCount(seconds, { maximumFractionDigits: 3 })} s · {range.length} shots{bounds && ` · model accepts ${bounds.min}–${bounds.max} s${bounds.maxBytes ? ` · up to ${formatBytes(bounds.maxBytes)}` : ''}`}</p>
          {short && <p className="text-port-warning">Extend the selection to at least {bounds.min} seconds.</p>}
          {long && <p className="text-port-warning">Shorten the selection to at most {bounds.max} seconds.</p>}
          <label className="grid gap-1">Audio prompt<LimitedTextarea className={`${field} min-h-20`} value={prompt} onChange={event => setPrompt(event.target.value)} limit={model?.promptLimit ?? 8000} /></label>
          <label className="flex items-center gap-1"><input type="checkbox" checked={notes} onChange={event => setNotes(event.target.checked)} />Include sound notes from these shots</label>
          {notes && <ul className="space-y-1">{range.filter(shot => shot.sound).map(shot => <li key={shot.sceneId}>{shot.sceneId} · {shot.sound}</li>)}</ul>}
          {role === 'effects' && <p className="text-port-text-muted">The effects request asks for isolated sounds. Runway may still include music or speech.</p>}
          <button type="button" className={button} disabled={busy || !saved || !model || !range.length || short || long || !prompt.trim() || isTextOverLimit(prompt, model?.promptLimit)} onClick={() => run(() => apply(previewFilmAudioCue(workId, draft.id, {
            ...snapshot, startShotId: start, endShotId: end, role, model: modelId, prompt, includeSoundNotes: notes,
          }, options)))}>{busy ? 'Preparing…' : 'Preview reference and prompt'}</button>
        </>
      ) : (
        <>
          <p>{candidate.model} · {candidate.role === 'effects' ? 'Effects' : 'Score'} · {candidate.durationSec} s · {formatBytes(candidate.size)} · {candidate.credits == null ? 'Cost unknown' : `${formatCount(candidate.credits)} credits`}</p>
          {candidate.limits && <p className="text-port-text-muted">Reference {candidate.referenceDuration} s · model accepts {candidate.limits.min}–{candidate.limits.max} s, up to {formatBytes(candidate.limits.maxBytes)}</p>}
          <p className="text-port-text-muted">Reference uses the saved default takes and source trims, without source audio, soundtrack or finishing effects (except mirror).</p>
          <ol className="space-y-1 text-port-text-muted">{candidate.picture.map(shot => <li key={shot.shotId} className="break-all">{shot.shotId} · {shot.take.split('/').at(-1)} · {shot.durationSec} s from {shot.clipStartSec} s{shot.holdLastFrame ? ' · hold allowed' : ''}{shot.mirror ? ' · mirrored' : ''}</li>)}</ol>
          <details><summary>Prompt additions ({candidate.additions.length})</summary><ul className="space-y-1">{candidate.additions.map(addition => <li key={addition}>{addition}</li>)}</ul></details>
          <label className="grid gap-1">Exact prompt<textarea className={`${field} min-h-24`} readOnly value={candidate.prompt} /></label>
          {stale && <p role="status" className="text-port-warning">The picture in this range changed since the reference was prepared.</p>}
          {previewChanged && <p className="text-port-warning">Saved draft settings changed. Discard and preview again.</p>}
          {candidate.status === 'preview' && <button type="button" className={`${button} port-studio-btn-primary`} disabled={busy || !saved || stale || previewChanged} onClick={() => action('generate')}>{busy ? 'Submitting…' : 'Generate with Runway credits'}</button>}
          {candidate.status === 'running' && <button type="button" className={button} disabled={busy} onClick={() => action('refresh')}>Refresh Runway task</button>}
          {candidate.status === 'running' && <p role="status">Runway is generating audio. You can return to this draft later.</p>}
          {['submitting', 'unknown'].includes(candidate.status) && <p role="status" className="text-port-warning">Submission is in progress or its response was lost. Check Runway task history before starting another candidate.</p>}
          {candidate.status === 'failed' && <p role="status" className="text-port-error">Runway reported that generation failed.</p>}
          {candidate.status === 'ready' && <div className="flex flex-wrap gap-2"><label className="flex items-center gap-1">Audio output<select className={field} value={output?.index ?? ''} onChange={event => setOutputIndex(event.target.value)}>{candidate.outputs.map(item => <option key={item.index} value={item.index}>{item.label}</option>)}</select></label><button type="button" className={button} disabled={busy || !output} onClick={() => action('import', { outputIndex: output.index })}>Import for audition</button></div>}
          {candidate.status === 'imported' && <>
            {auditionError && <p role="alert" className="text-port-error">Candidate audio is missing or could not play. Check the audio library and retry audition.</p>}
            <label className="grid gap-1">Cue name<input className={field} value={cueName} onChange={event => setLabel(event.target.value)} maxLength={200} /></label>
            <label className="flex items-center gap-2">Cue level<input type="range" aria-label="Cue level" min="0" max="1" step="0.05" value={gain} onChange={event => { setGain(Number(event.target.value)); onStopAudition(); }} />{Math.round(gain * 100)}%</label>
            <div className="flex flex-wrap gap-2">
              <button type="button" className={button} disabled={!auditioning && (busy || stale || !saved)} onClick={auditioning ? onStopAudition : () => onAudition(candidate, gain)}>{auditioning ? 'Stop audition' : 'Audition with picture and mix'}</button>
              <button type="button" className={`${button} port-studio-btn-primary`} disabled={busy || stale || !saved || !soundtrack.canAddCue || !cueName.trim()} onClick={() => { onStopAudition(); void action('attach', { ...snapshot, label: cueName, gain }); }}>Attach cue</button>
            </div>
            {!soundtrack.canAddCue && <p className="text-port-warning">{soundtrack.limitReason || 'Remove the master to attach a score or effects cue.'}</p>}
          </>}
          <button type="button" className={button} disabled={busy} onClick={() => { onStopAudition(); void action('discard'); }}>{candidate.status === 'imported' ? 'Keep in library only' : 'Discard candidate'}</button>
        </>
      )}
    </section>
  );
}
