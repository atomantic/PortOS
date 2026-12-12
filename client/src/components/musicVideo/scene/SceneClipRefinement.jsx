import LimitedTextarea from '../../ui/LimitedTextarea.jsx';
import { useEffect, useId, useRef, useState } from 'react';
import Drawer from '../../Drawer.jsx';
import MediaImage from '../../MediaImage.jsx';
import toast from '../../ui/Toast';
import { getClipRefinementOptions, refineMusicVideoClip } from '../../../services/apiMusicVideo.js';
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from './sceneCardProps.js';
import SceneReferencePicker from './SceneReferencePicker.jsx';

const field = 'min-h-11 w-full rounded border border-port-border bg-port-bg px-3 py-2 text-port-text';

function RefinementReferences({ options, selected, limit, onChange, disabled }) {
  const [adding, setAdding] = useState(false);
  const available = options.filter((ref) => !selected.includes(ref.id));
  const open = adding && selected.length < limit && !disabled;
  return (
    <div className="space-y-2" role="group" aria-label="Image references">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">Image references ({selected.length}/{limit})</span>
        <button type="button" className={SECONDARY_BUTTON} disabled={disabled || selected.length >= limit || !available.length}
          onClick={() => setAdding(true)}>Add reference images</button>
      </div>
      {!options.length && <p className="text-xs text-port-text-muted">No saved shot or project reference images are available.</p>}
      <ol className="flex flex-wrap gap-2">
        {selected.map((id, index) => {
          const ref = options.find((item) => item.id === id);
          if (!ref) return null;
          const label = ref.label || ref.role || 'Reference';
          return (
            <li key={id} className="flex max-w-full items-center gap-1 rounded border border-port-border p-1 text-xs">
              <MediaImage thumbnail src={`/data/images/${encodeURIComponent(ref.imageId)}`} fallbackSrc={`/data/image-refs/${encodeURIComponent(ref.imageId)}`}
                alt="" className="h-8 w-8 shrink-0 rounded object-cover" />
              <span className="min-w-0 break-words">Image {index + 1}: {label}</span>
              <button type="button" className={SECONDARY_BUTTON} disabled={disabled} aria-label={`Remove ${label}`}
                onClick={() => onChange(selected.filter((entry) => entry !== id))}>Remove</button>
            </li>
          );
        })}
      </ol>
      <SceneReferencePicker open={open} references={available} label="Refinement references to add"
        hint="Only images you select here are sent." onClose={() => setAdding(false)}
        tileProps={(ref) => ({ onClick: () => { onChange([...selected, ref.id]); setAdding(false); } })} />
    </div>
  );
}

function RefineForm({ data, projectId, sceneId, sourceId, onClose }) {
  const fieldId = useId();
  const [backend, setBackend] = useState(data.models.find((model) => model.enabled)?.id || '');
  const [confirmedGuide, setConfirmedGuide] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [imageIds, setImageIds] = useState([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(null);
  const submitting = useRef(false);
  const model = data.models.find((option) => option.id === backend);
  const limit = model?.limit ?? 0;
  const maxPromptChars = model?.maxPromptChars ?? 5000;
  const blocked = (data.source.motionReference && !confirmedGuide) || !model?.enabled || !prompt.trim() || prompt.length > maxPromptChars || imageIds.length > limit || pending;
  const submit = async (event) => {
    event.preventDefault();
    if (blocked || submitting.current) return;
    submitting.current = true;
    setPending(true);
    setError(null);
    try {
      await refineMusicVideoClip(projectId, sceneId, sourceId, { backend, prompt, referenceImages: imageIds }, { silent: true });
      toast.success('Clip refinement queued. The result will appear as a new take.');
      onClose();
    } catch (err) {
      setError(err.message || 'Could not queue clip refinement.');
    } finally {
      submitting.current = false;
      setPending(false);
    }
  };
  return (
    <form onSubmit={submit} className="space-y-4 text-sm">
      <video controls playsInline preload="metadata" aria-label="Source clip"
        src={`/data/videos/${encodeURIComponent(data.source.filename)}`} className="max-h-64 w-full rounded bg-black" />
      <p className="text-port-text-muted">Sends the full source clip, its audio if present, your prompt, and only the images selected below. The original and the shot’s current selection stay intact.</p>
      <label htmlFor={`${fieldId}-model`} className="block space-y-1">
        <span className="font-medium">Video edit model</span>
        <select id={`${fieldId}-model`} className={field} value={backend} disabled={pending} onChange={(event) => setBackend(event.target.value)}>
          {!backend && <option value="">No configured models</option>}
          {data.models.map((entry) => <option key={entry.id} value={entry.id} disabled={!entry.enabled}>{entry.label}{entry.enabled ? '' : ' (not configured)'}</option>)}
        </select>
      </label>
      {model?.note && <p className="text-xs text-port-text-muted">{model.note}</p>}
      {!model?.enabled && <p className="text-port-warning">Sign in to Gemini in PortOS Browser or configure a fal.ai key in Settings to refine this clip.</p>}
      <label htmlFor={`${fieldId}-prompt`} className="block space-y-1">
        <span className="font-medium">Edit prompt</span>
        <LimitedTextarea id={`${fieldId}-prompt`} className={field} rows={4} value={prompt} limit={maxPromptChars} disabled={pending}
          placeholder="Keep the camera movement and change only the color of the bike…"
          onChange={(event) => setPrompt(event.target.value)} />
      </label>
      {prompt.length > maxPromptChars && <p role="status" className="text-port-warning">This model accepts an edit prompt of up to {maxPromptChars} characters.</p>}
      <RefinementReferences options={data.references} selected={imageIds} limit={limit} onChange={setImageIds} disabled={pending} />
      {imageIds.length > limit && <p role="status" className="text-port-warning">Remove {imageIds.length - limit} reference images to use this model.</p>}
      {data.source.motionReference && <label htmlFor={`${fieldId}-confirm-guide`} className="flex min-h-11 items-center gap-2">
        <input id={`${fieldId}-confirm-guide`} type="checkbox" checked={confirmedGuide} disabled={pending}
          onChange={(event) => setConfirmedGuide(event.target.checked)} />
        Use this motion guide as the source clip for refinement
      </label>}
      {error && <p role="alert" className="text-port-error">{error}</p>}
      <button type="submit" className={PRIMARY_BUTTON} disabled={blocked}>{pending ? 'Queuing…' : 'Queue refinement'}</button>
    </form>
  );
}

export default function SceneClipRefinement({ projectId, sceneId, sourceId, onClose }) {
  const [state, setState] = useState({ data: null, error: null });
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    getClipRefinementOptions(projectId, sceneId, sourceId, { silent: true }).then(
      (data) => { if (active) setState({ data, error: null }); },
      (err) => { if (active) setState({ data: null, error: err.message || 'Could not load this clip.' }); },
    );
    return () => { active = false; };
  }, [projectId, sceneId, sourceId, retry]);
  const retryLoad = () => { setState({ data: null, error: null }); setRetry((value) => value + 1); };
  return (
    <Drawer open onClose={onClose} closeLabel="Close clip refinement" title="Refine clip" size="lg">
      {state.data ? <RefineForm data={state.data} projectId={projectId} sceneId={sceneId} sourceId={sourceId} onClose={onClose} />
        : state.error ? <div className="space-y-2"><p role="alert" className="text-port-error">{state.error}</p>
          <button type="button" className={SECONDARY_BUTTON} onClick={retryLoad}>Retry</button></div>
          : <p role="status" className="text-port-text-muted">Loading clip and video edit models…</p>}
    </Drawer>
  );
}
