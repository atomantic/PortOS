/**
 * Harnesses — the coding-agent CLIs/TUIs PortOS drives (Models → Harnesses).
 *
 * Coding-agent harness (CLI/TUI) inventory for Models → Harnesses: installed vs latest version, the providers riding on each, and the model-catalog refresh. Install, update and remove use the same SSE action as the shared `RuntimeInstallModal`
 * (`/api/harnesses/action` with `runtime` and `action` in the query, like every BYO-runtime installer).
 */

import { safeParseJSON } from '../lib/genUtils.js';
import { API_BASE, request } from './apiCore.js';
import { openStreamResponse, readStreamFrames } from './streamResponse.js';

/**
 * Every harness with its installed version, the latest published version and its provider records. `fresh` bypasses the runtime-status TTL and the npm-registry cache (the Refresh button, and the re-read after an action so a just-installed version shows).
 */
export const getHarnesses = ({ fresh = false, ...options } = {}) =>
  request(`/harnesses${fresh ? '?fresh=1' : ''}`, options);

export const getHarnessUpdateReference = (id, options) => request(
  `/harnesses/update-reference?runtime=${encodeURIComponent(id)}`, options,
);

/**
 * Re-read one harness's own model catalog and write it to every provider drawing from it; resolves `{ models, updated }`, rejects with the server's reason when it can't list models or is signed out.
 */
export const refreshHarnessModels = (id, options) => request(
  `/harnesses/models/refresh?runtime=${encodeURIComponent(id)}`,
  { method: 'POST', ...options },
);

/**
 * Install, update or remove one harness and resolve when its SSE stream finishes.
 * `onProgress` receives each stage or log line. Closing `signal` stops the read;
 * the server treats a dropped stream as a cancel.
 */
export async function runHarnessAction(runtime, action, { signal, onProgress } = {}) {
  const response = await openStreamResponse(fetch(
    `${API_BASE}/harnesses/action?runtime=${encodeURIComponent(runtime)}&action=${encodeURIComponent(action)}`,
    { method: 'POST', signal, headers: { 'Content-Type': 'application/json' } },
  ));
  let failure = null;
  let complete = null;
  await readStreamFrames(response, {
    format: 'sse',
    onFrame: ({ data }) => {
      const message = safeParseJSON(data);
      if (!message || typeof message !== 'object') return;
      if (message.message) onProgress?.(message.message);
      if (message.type === 'error') failure = message.message || 'Harness update failed';
      if (message.type === 'complete') complete = message;
    },
  });
  if (signal?.aborted) throw Object.assign(new Error('Harness update cancelled'), { name: 'AbortError' });
  if (failure) throw Object.assign(new Error(failure), { code: 'HARNESS_ACTION_FAILED' });
  if (!complete) throw Object.assign(new Error('Harness update ended before it finished'), { code: 'HARNESS_ACTION_FAILED' });
  return complete;
}
