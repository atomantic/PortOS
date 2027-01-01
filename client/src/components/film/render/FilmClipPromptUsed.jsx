// Read the exact render provenance only when the director opens the saved take's disclosure.
import { useEffect, useState } from 'react';
import { getFilmClipProvenance } from '../../../services/apiFilm.js';

export default function FilmClipPromptUsed({ workId, shotId, filename, disabled, onRetry }) {
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    if (!open) return undefined;
    let active = true;
    getFilmClipProvenance(workId, shotId, filename, { silent: true }).then(data => {
      if (active) setResult(data);
    }).catch(err => { if (active) setError(err.message || 'Could not read render provenance.'); });
    return () => { active = false; };
  }, [open, workId, shotId, filename]);
  return (
    <details className="min-w-0 rounded border border-port-border p-2 text-xs" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer font-medium text-port-text">Prompt used</summary>
      {open && (
        <div className="mt-2 space-y-2">
          {error ? <p role="alert" className="text-port-warning">{error}</p> : !result ? <p role="status">Reading saved render…</p> : (
            <>
              {result.model && <p className="font-medium">Renderer: {result.model === 'grok' ? 'Grok' : result.model}</p>}
              {result.motion && <><p className="font-medium">{result.custom ? 'Custom motion for this render' : 'Motion used for this render'}</p><p className="whitespace-pre-wrap break-words">{result.motion}</p></>}
              {result.prompt && <><p className="font-medium">{result.promptSource === 'history' ? 'Saved history prompt (may have been edited)' : 'Recorded composed prompt'}</p><p className="whitespace-pre-wrap break-words">{result.prompt}</p></>}
              {result.sentPrompt && <><p className="font-medium">Full prompt sent to the model</p><p className="whitespace-pre-wrap break-words">{result.sentPrompt}</p></>}
              {result.retry ? <button type="button" className="port-studio-btn" disabled={disabled} onClick={() => onRetry(result.retry)}>Retry with edits</button>
                : <p className="text-port-text-muted">{result.retryBlocked}</p>}
            </>
          )}
        </div>
      )}
    </details>
  );
}
