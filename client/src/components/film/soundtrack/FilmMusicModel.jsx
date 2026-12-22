// Render a cue with one of PortOS's music models, on this machine or in the signed-in Gemini app, after showing the exact prompt.
import { useRef, useState } from 'react';
import useModelInputPreview from '../../../hooks/useModelInputPreview.js';
import useMounted from '../../../hooks/useMounted.js';
import { Link } from '../../../lib/router/index.js';
import { generateMusic, previewMusicPrompt } from '../../../services/apiMusic.js';
import ModelInputPreview from '../../media/ModelInputPreview.jsx';
import { isEngineModelReady } from '../../music/musicEngineModels.js';
import { engineOptionLabel, renderHint, renderStatusLabel } from '../../music/musicGenLabels.js';
import useMusicEngineSelection from '../../music/useMusicEngineSelection.js';
import useMusicGenerationJob from '../../music/useMusicGenerationJob.js';
import DraftNumber from '../../ui/DraftNumber';
import LimitedTextarea, { isTextOverLimit } from '../../ui/LimitedTextarea.jsx';
import ListLoadError from '../../ui/ListLoadError.jsx';

const PROMPT_MAX = 2000;
const field = 'min-h-7 min-w-0 rounded border border-port-border bg-port-bg px-1.5 text-xs pointer-coarse:min-h-11';
const ignore = () => {};

export default function FilmMusicModel({ title, target, shot, onTake }) {
  const [prompt, setPrompt] = useState('');
  const [instrumentalOnly, setInstrumentalOnly] = useState(true);
  const [seconds, setSeconds] = useState(target.lengthSec ?? (shot ? shot.endSec - shot.startSec : null));
  const [error, setError] = useState('');
  const mounted = useMounted();
  // What the running render was asked for; the form may change before it finishes.
  const sent = useRef(null);
  const { engines, loading, loadError, engineId, setEngineId, setModelId, engine, selectedModelId, loadEngines } = useMusicEngineSelection({
    remix: null, setDurationSec: setSeconds, setDurationMode: ignore, setInstrumentalOnly,
  });
  // Nothing exists in the library until the render finishes, so the job is followed by its own id.
  const job = useMusicGenerationJob({ track: null, deferredTrack: true, onGenerated: (track) => onTake({
    filename: track.audioFilename, label: track.title, origin: 'generated', ...(track.durationSec ? { durationSec: track.durationSec } : {}),
    generation: sent.current,
  }) });
  const durationSec = engine && !engine.durationFixed && seconds
    ? Math.min(engine.maxDurationSec, Math.max(engine.minDurationSec, Math.ceil(seconds))) : undefined;
  const body = { prompt, instrumentalOnly, engine: engine?.id, modelId: selectedModelId, ...(durationSec ? { durationSec } : {}) };
  const preview = useModelInputPreview(previewMusicPrompt, body, { enabled: !!engine && !!prompt.trim() });
  if (loadError) return <ListLoadError what="music models" error={loadError} onRetry={loadEngines} retrying={loading} />;
  if (!engine) return <p role="status">{loading ? 'Checking music models…' : 'No music models are available.'}</p>;
  const ready = engine.ready && isEngineModelReady(engine, selectedModelId);
  const generate = async () => {
    setError('');
    job.setGenerating(true);
    sent.current = { provider: engine.name, model: selectedModelId, input: preview.preview.sentPrompt };
    const queued = await generateMusic({ ...body, title: `${title} · ${target.label}`.slice(0, 200) }, { silent: true }).catch((err) => {
      if (mounted.current) setError(err.message);
      return null;
    });
    if (!mounted.current) return;
    if (queued?.jobId) job.trackQueuedJob({ id: queued.jobId, status: queued.status, queuedAt: new Date().toISOString() });
    else job.setGenerating(false);
  };
  return (
    <div className="space-y-2">
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="grid gap-1">Music model provider
          <select className={field} value={engineId} disabled={job.isGenerating} onChange={(event) => setEngineId(event.target.value)}>
            {engines.map((item) => <option key={item.id} value={item.id}>{engineOptionLabel(item)}</option>)}
          </select>
        </label>
        <label className="grid gap-1">Model
          <select className={field} value={selectedModelId} disabled={job.isGenerating} onChange={(event) => setModelId(event.target.value)}>
            {engine.models.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>
      </div>
      <p className="text-port-text-muted">{engine.hosted
        ? 'Uses the Google account signed in to the PortOS Browser, and counts against its Gemini plan. Google gives no price in advance, so the cost is unknown.'
        : 'Renders on this machine at no cost.'}</p>
      {!ready && <p role="status">{engine.name} is not set up. <Link className="underline" to="/music/generate/render">Set it up in Music</Link></p>}
      <label className="grid gap-1">Music prompt<LimitedTextarea className={`${field} min-h-16 w-full`} value={prompt} limit={PROMPT_MAX} disabled={job.isGenerating} onChange={(event) => setPrompt(event.target.value)} /></label>
      <label className="flex items-center gap-1"><input type="checkbox" checked={instrumentalOnly} disabled={job.isGenerating} onChange={(event) => setInstrumentalOnly(event.target.checked)} />Instrumental only</label>
      {engine.durationFixed ? <p>{engine.name} chooses the length. You see it before the take is applied.</p> : (
        <label className="flex items-center gap-1">Length to render (s)
          <DraftNumber value={durationSec ?? engine.defaultDurationSec} min={engine.minDurationSec} max={engine.maxDurationSec} onCommit={setSeconds}>
            {(input) => <input type="number" disabled={job.isGenerating} className={`${field} w-20`} {...input} />}
          </DraftNumber>
        </label>
      )}
      <ModelInputPreview preview={preview} prompt={prompt} alwaysShowFull initiallyExpanded />
      {error && <p role="alert" className="text-port-error">{error}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="port-studio-btn" disabled={job.isGenerating || !ready || !preview.preview || isTextOverLimit(prompt, PROMPT_MAX)} onClick={generate}>
          {job.isGenerating ? 'Generating…' : engine.hosted ? 'Generate on Gemini' : 'Generate on this machine'}</button>
        {job.isGenerating && job.activeJobId && <button type="button" className="port-studio-btn" onClick={job.cancel}>Cancel render</button>}
      </div>
      {job.isGenerating && <p role="status">{renderStatusLabel(job.activeJob, engine)}. {renderHint(engine)} If you leave, the finished audio is still saved to the audio library.</p>}
    </div>
  );
}
