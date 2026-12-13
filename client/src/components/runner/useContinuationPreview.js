/**
 * The server's exact continuation prompt for a stored run, re-read when the
 * instructions or the selected provider/model change.
 */

import { useEffect, useState } from 'react';
import { previewRunContinuation } from '../../services/apiRuns.js';

// Local debounce, not polling: typing re-previews once the user pauses.
const PREVIEW_DEBOUNCE_MS = 400;

export default function useContinuationPreview({ runId, instructions, providerId, model }) {
  const [state, setState] = useState({ status: 'idle', preview: null, error: null });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!runId) {
      setState({ status: 'idle', preview: null, error: null });
      return undefined;
    }
    let cancelled = false;
    // Drop the last preview: it no longer describes the text a run would send.
    setState({ status: 'loading', preview: null, error: null });
    const debounce = setTimeout(() => {
      previewRunContinuation(runId, {
        prompt: instructions,
        ...(providerId ? { providerId } : {}),
        ...(model ? { model } : {}),
      }, { silent: true }).then(
        (preview) => { if (!cancelled) setState({ status: 'ready', preview, error: null }); },
        (error) => { if (!cancelled) setState({ status: 'error', preview: null, error }); },
      );
    }, PREVIEW_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(debounce);
    };
  }, [runId, instructions, providerId, model, attempt]);

  return { ...state, retry: () => setAttempt(n => n + 1) };
}
