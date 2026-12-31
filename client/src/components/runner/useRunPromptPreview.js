/**
 * The server's exact prompt for a run PortOS adds to (a continuation, or one
 * with screenshots), re-read when the instructions, additions or selected
 * provider/model change. Idle when the run sends the typed text alone.
 */

import { useEffect, useState } from 'react';
import { previewRunContinuation, previewRunPrompt } from '../../services/apiRuns.js';

// Local debounce, not polling: typing re-previews once the user pauses.
const PREVIEW_DEBOUNCE_MS = 400;

export default function useRunPromptPreview({ runId, instructions, providerId, model, screenshots, systemDefaultKey }) {
  const [state, setState] = useState({ status: 'idle', preview: null, error: null });
  const [attempt, setAttempt] = useState(0);
  const screenshotKey = JSON.stringify(screenshots);

  // `systemDefaultKey` re-reads when a blank selection starts resolving elsewhere.
  useEffect(() => {
    const files = JSON.parse(screenshotKey);
    if (!runId && !files.length) {
      setState({ status: 'idle', preview: null, error: null });
      return undefined;
    }
    let cancelled = false;
    // Drop the last preview: it no longer describes the text a run would send.
    setState({ status: 'loading', preview: null, error: null });
    const debounce = setTimeout(() => {
      const body = {
        prompt: instructions,
        ...(providerId ? { providerId } : {}),
        ...(model ? { model } : {}),
        ...(files.length ? { screenshots: files } : {}),
      };
      const request = runId
        ? previewRunContinuation(runId, body, { silent: true })
        : previewRunPrompt(body, { silent: true });
      request.then(
        (preview) => { if (!cancelled) setState({ status: 'ready', preview, error: null }); },
        (error) => { if (!cancelled) setState({ status: 'error', preview: null, error }); },
      );
    }, PREVIEW_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(debounce);
    };
  }, [runId, instructions, providerId, model, screenshotKey, systemDefaultKey, attempt]);

  return { ...state, retry: () => setAttempt(n => n + 1) };
}
