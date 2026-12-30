/**
 * Edit clip (#25120): the form Music Video and Film share for editing a saved video take. It previews first —
 * the server's dry run shows the source range, sound, attachments, exact sent prompt and price — and queues only
 * after that preview matches the form, sending the source revision it showed so a changed clip is refused.
 */
import { useId, useRef, useState } from 'react';
import LimitedTextarea from '../ui/LimitedTextarea.jsx';
import FormAlert from '../ui/FormAlert.jsx';
import { formatUsd } from '../../lib/formatters.js';

const field = 'min-h-11 w-full rounded border border-port-border bg-port-bg px-3 py-2 text-port-text';
const EMPTY_LIGHTING = { change: '', where: '', when: '' };

/** The request body both editors send to preview and to submit. */
function clipRefinementBody({ backend, intent, prompt, lighting, imageIds, includeAudio }) {
  return {
    backend, intent,
    ...(intent === 'lighting' ? { lighting } : { prompt }),
    referenceImages: imageIds,
    ...(includeAudio ? { includeAudio: true } : {}),
  };
}

function PreviewSummary({ preview }) {
  const { source, cost } = preview;
  const range = source.sentRange?.endSec != null ? `0–${source.sentRange.endSec} s` : 'the whole clip';
  return (
    <section aria-label="Request preview" className="space-y-2 rounded border border-port-border p-3">
      <h3 className="font-medium">What will be sent</h3>
      <ul className="list-disc space-y-1 pl-5 text-xs">
        <li>Source: {source.filename}, {range} (the whole file). {source.audio}</li>
        {source.requestedRange && <li>You asked for {source.requestedRange.startSec}–{source.requestedRange.endSec} s only.</li>}
        {preview.attachments.map((item) => (
          <li key={`${item.kind}:${item.id ?? item.filename}`}>{item.name}: {item.kind === 'video' ? 'source clip' : item.label || item.id}</li>
        ))}
        <li>{preview.outputAudio}</li>
        <li>{cost.priced ? `Estimated ${formatUsd(cost.estimateUsd)}.` : 'Price unknown.'} {cost.basis}</li>
      </ul>
      {preview.lighting && (
        <div className="space-y-1 text-xs">
          <p>Asked to keep (check before promoting): {preview.lighting.preserve.map((item) => item.label).join(', ')}.</p>
          <p className="text-port-text-muted">{preview.lighting.localAlternative}</p>
        </div>
      )}
      <p className="text-xs font-medium">Exact prompt sent to {preview.backend.label}</p>
      <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded bg-port-bg p-2 text-xs">{preview.effectivePrompt}</pre>
    </section>
  );
}

export default function ClipRefinementForm({ data, onPreview, onSubmit, onQueued, renderReferences, sourceReady = true, initialPrompt = '', children }) {
  const fieldId = useId();
  const [backend, setBackend] = useState(data.models.find((model) => model.enabled)?.id || '');
  const [intent, setIntent] = useState('free');
  const [prompt, setPrompt] = useState(initialPrompt);
  const [lighting, setLighting] = useState(EMPTY_LIGHTING);
  const [imageIds, setImageIds] = useState([]);
  const [includeAudio, setIncludeAudio] = useState(false);
  const [acceptUnpriced, setAcceptUnpriced] = useState(false);
  const [preview, setPreview] = useState(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(null);
  const busy = useRef(false);
  const model = data.models.find((option) => option.id === backend);
  const limit = model?.limit ?? 0;
  const maxPromptChars = model?.maxPromptChars ?? 5000;
  const keepsAudio = model?.outputAudio === 'optional';
  const body = clipRefinementBody({ backend, intent, prompt, lighting, imageIds, includeAudio: keepsAudio && includeAudio });
  const key = JSON.stringify(body);
  const current = preview?.key === key ? preview.result : null;
  const text = intent === 'lighting' ? lighting.change : prompt;
  const invalid = !sourceReady || !model?.enabled || !text.trim() || (intent === 'free' && prompt.length > maxPromptChars) || imageIds.length > limit;
  const priceBlock = current?.blockers.some((item) => item.code === 'CLIP_REFINEMENT_PRICE_UNKNOWN');
  const otherBlocks = current?.blockers.filter((item) => item.code !== 'CLIP_REFINEMENT_PRICE_UNKNOWN') ?? [];
  const canQueue = Boolean(current) && !otherBlocks.length && (!priceBlock || acceptUnpriced) && !invalid && !pending;

  const run = async (action) => {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(err.message || 'Could not reach the server.');
    } finally {
      busy.current = false;
      setPending(false);
    }
  };
  const runPreview = () => run(async () => setPreview({ key, result: await onPreview(body) }));
  const submit = (event) => {
    event.preventDefault();
    if (!canQueue) return;
    run(async () => {
      await onSubmit({ ...body, expectedSourceRevision: current.source.revision, ...(acceptUnpriced ? { acceptUnpriced: true } : {}) });
      onQueued();
    });
  };
  const setLightingField = (name) => (event) => setLighting((value) => ({ ...value, [name]: event.target.value }));

  return (
    <form onSubmit={submit} aria-describedby={error ? `${fieldId}-error` : undefined} className="space-y-4 text-sm">
      <video controls playsInline preload="metadata" aria-label="Source clip"
        src={`/data/videos/${encodeURIComponent(data.source.filename)}`} className="max-h-64 w-full rounded bg-black" />
      <p className="text-port-text-muted">The result is a new take. The original, its sound and the shot's chosen take stay as they are until you pick it. Only the images you add are sent.</p>
      <label htmlFor={`${fieldId}-model`} className="block space-y-1">
        <span className="font-medium">Video edit model</span>
        <select id={`${fieldId}-model`} className={field} value={backend} disabled={pending} onChange={(event) => setBackend(event.target.value)}>
          {!backend && <option value="">No configured models</option>}
          {data.models.map((entry) => <option key={entry.id} value={entry.id} disabled={!entry.enabled}>{entry.label}{entry.enabled ? '' : ' (not configured)'}</option>)}
        </select>
      </label>
      {model?.note && <p className="text-xs text-port-text-muted">{model.note}</p>}
      {!model?.enabled && <p className="text-port-warning">Sign in to Gemini in PortOS Browser or configure a fal.ai key in Settings to edit this clip.</p>}
      <fieldset className="flex flex-wrap gap-4">
        <legend className="font-medium">Edit type</legend>
        {[['free', 'Free-form edit'], ['lighting', 'Lighting only']].map(([id, label]) => (
          <label key={id} htmlFor={`${fieldId}-intent-${id}`} className="flex min-h-11 items-center gap-2">
            <input id={`${fieldId}-intent-${id}`} type="radio" name={`${fieldId}-intent`} checked={intent === id} disabled={pending} onChange={() => setIntent(id)} />
            {label}
          </label>
        ))}
      </fieldset>
      {intent === 'lighting' ? (
        <div className="space-y-2">
          <p className="text-xs text-port-text-muted">Describe what light changes, where and when. Identity, action, framing, timing and sound are asked to stay the same; compare the result before promoting it.</p>
          {[['change', 'What changes', 'Warm the existing light on the far wall'], ['where', 'Where', 'The far wall only; keep the near face as it is'], ['when', 'When', 'Throughout the clip']].map(([name, label, hint]) => (
            <label key={name} htmlFor={`${fieldId}-${name}`} className="block space-y-1">
              <span className="font-medium">{label}</span>
              <input id={`${fieldId}-${name}`} className={field} value={lighting[name]} maxLength={name === 'change' ? 1000 : 500}
                placeholder={hint} disabled={pending} onChange={setLightingField(name)} />
            </label>
          ))}
        </div>
      ) : (
        <label htmlFor={`${fieldId}-prompt`} className="block space-y-1">
          <span className="font-medium">Edit prompt</span>
          <LimitedTextarea id={`${fieldId}-prompt`} className={field} rows={4} value={prompt} limit={maxPromptChars} disabled={pending}
            placeholder="Keep the camera movement and change only the color of the bike…"
            onChange={(event) => setPrompt(event.target.value)} />
        </label>
      )}
      {intent === 'free' && prompt.length > maxPromptChars && <p role="status" className="text-port-warning">This model accepts an edit prompt of up to {maxPromptChars} characters.</p>}
      {renderReferences({ selected: imageIds, limit, onChange: setImageIds, disabled: pending })}
      {imageIds.length > limit && <p role="status" className="text-port-warning">Remove {imageIds.length - limit} reference images to use this model.</p>}
      {keepsAudio && (
        <label htmlFor={`${fieldId}-audio`} className="flex min-h-11 items-center gap-2">
          <input id={`${fieldId}-audio`} type="checkbox" checked={includeAudio} disabled={pending} onChange={(event) => setIncludeAudio(event.target.checked)} />
          Keep the source sound in the result
        </label>
      )}
      {children}
      {current && <PreviewSummary preview={current} />}
      {otherBlocks.map((item) => <p key={item.code} role="status" className="text-port-warning">{item.message}</p>)}
      {priceBlock && (
        <label htmlFor={`${fieldId}-unpriced`} className="flex min-h-11 items-center gap-2">
          <input id={`${fieldId}-unpriced`} type="checkbox" checked={acceptUnpriced} disabled={pending} onChange={(event) => setAcceptUnpriced(event.target.checked)} />
          I accept an unpriced render
        </label>
      )}
      <FormAlert id={`${fieldId}-error`} as="p" className="text-port-error">{error}</FormAlert>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="port-btn port-btn-secondary" disabled={invalid || pending} onClick={runPreview}>
          {preview && !current ? 'Preview again' : 'Preview request'}
        </button>
        <button type="submit" className="port-btn port-btn-primary" disabled={!canQueue}>{pending ? 'Working…' : 'Queue edit'}</button>
      </div>
    </form>
  );
}
