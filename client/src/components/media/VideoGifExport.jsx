import { useEffect, useId, useRef, useState } from 'react';
import { GIF_DEFAULTS, GIF_LIMITS } from '../../../../server/lib/gifExportSpec.js';
import { request } from '../../services/apiCore';
import FormAlert from '../ui/FormAlert';

const fields = [
  { key: 'startSec', label: 'Start (seconds)', step: 'any' },
  { key: 'durationSec', label: 'Length (seconds)', step: 'any' },
  { key: 'width', label: 'Maximum width', step: 1 },
  { key: 'fps', label: 'Frames per second', step: 1 },
];

/** Shared one-source export; mount with key={videoId} when the source can change. */
export default function VideoGifExport({ videoId, title = 'Make a GIF', compact = false, initiallyOpen = false, initialDuration }) {
  if (!videoId) return null;
  return <details open={initiallyOpen || undefined} className={compact ? 'min-w-0 open:w-full' : 'rounded border border-port-border px-3 py-2'}>
    <summary className={`cursor-pointer py-1 font-medium text-port-accent ${compact ? 'text-xs hover:underline' : 'text-sm'}`}>{title}</summary>
    <GifForm key={videoId} videoId={videoId} initialDuration={initialDuration} />
  </details>;
}

function GifForm({ videoId, initialDuration }) {
  const fieldId = useId();
  const [settings, setSettings] = useState(() => ({
    ...GIF_DEFAULTS,
    durationSec: Number.isFinite(initialDuration) && initialDuration >= GIF_LIMITS.durationSec[0]
      ? Math.min(initialDuration, GIF_LIMITS.durationSec[1]) : GIF_DEFAULTS.durationSec,
  }));
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const controller = useRef(null);
  const objectUrl = useRef(null);
  useEffect(() => () => {
    controller.current?.abort();
    if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
  }, []);

  function dropResult() {
    if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
    objectUrl.current = null;
    setResult(null);
  }

  async function submit(event) {
    event.preventDefault();
    if (controller.current) return;
    const encode = new AbortController();
    controller.current = encode;
    setBusy(true);
    setError('');
    dropResult();
    try {
      const blob = await request(`/video-gen/history/${encodeURIComponent(videoId)}/gif`, {
        method: 'POST',
        responseType: 'blob', silent: true,
        body: JSON.stringify(Object.fromEntries(Object.entries(settings).map(([key, value]) => [key, Number(value)]))),
        signal: encode.signal,
      });
      if (encode.signal.aborted) return;
      if (!blob.size || blob.type !== 'image/gif') throw new Error('The server did not return a GIF.');
      objectUrl.current = URL.createObjectURL(blob);
      setResult({ url: objectUrl.current, bytes: blob.size });
    } catch (err) {
      if (!encode.signal.aborted) setError(err.message || 'GIF export failed');
    } finally {
      controller.current = null;
      if (!encode.signal.aborted) setBusy(false);
    }
  }

  return <form onSubmit={submit} aria-describedby={error ? `${fieldId}-error` : undefined} className="mt-2 space-y-3">
    <p className="text-xs text-port-text-muted">Make a silent loop from the original video. The source is unchanged.</p>
    <div className="grid grid-cols-2 gap-2">
      {fields.map(({ key, label, step }) => <label key={key} htmlFor={`${fieldId}-${key}`} className="text-xs text-port-text-muted">
        {label}
        <input id={`${fieldId}-${key}`} type="number" min={GIF_LIMITS[key][0]} max={GIF_LIMITS[key][1]} step={step} required value={settings[key]}
          disabled={busy} onChange={(e) => { dropResult(); setSettings((old) => ({ ...old, [key]: e.target.value })); }}
          className="mt-1 block w-full min-w-0 rounded border border-port-border bg-port-bg p-1.5 text-port-text" />
      </label>)}
    </div>
    <button type="submit" disabled={busy} className="rounded border border-port-accent px-3 py-1.5 text-sm text-port-accent disabled:opacity-50">
      {busy ? 'Encoding GIF…' : 'Preview GIF'}
    </button>
    <FormAlert id={`${fieldId}-error`} as="p" className="text-sm text-port-error">{error}</FormAlert>
    {result && <div className="space-y-1">
      <img src={result.url} alt="Animated GIF preview" className="max-h-72 max-w-full rounded object-contain" />
      <a href={result.url} download="portos-loop.gif" className="text-sm text-port-accent hover:underline">
        Download GIF ({Math.ceil(result.bytes / 1024)} KB)
      </a>
    </div>}
  </form>;
}
