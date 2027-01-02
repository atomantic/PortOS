/**
 * `useModelInputPreview(fetchPreview, body, { enabled })` — the server's preview of what a render
 * would send to its model (#11317), refreshed 500 ms after the form stops changing.
 *
 * Superseded responses dropped, a refusal returned as `error`. Use when: Showing the exact prompt
 * and its additions beside a render form before Generate.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useHouseRulesRevision } from './useHouseRulesRevision';

const PREVIEW_DELAY_MS = 500;

/**
 * The server's preview of what a render would send to its model (#11317),
 * refreshed a moment after the form stops changing. `body` must be plain JSON
 * (uploads named by count); `fetchPreview(body, { silent })` is the route
 * wrapper. A superseded response is dropped, and a refusal comes back as
 * `error` so the form can show why the render would be refused. `revision`
 * invalidates previews when saved context changes outside the request body, as
 * a changed house rule does.
 * `retainOnContextChange` keeps a successful preview visible as `refreshing`
 * while that context is checked again, never across request-body changes.
 * `retry()` re-fetches immediately for the current inputs and clears any prior
 * error while pending.
 */
export function useModelInputPreview(fetchPreview, body, { enabled = true, revision: context, retainOnContextChange = false } = {}) {
  const revision = `${useHouseRulesRevision()}:${context}`;
  const [state, setState] = useState({ keySeq: -1, revSeq: -1, preview: null, error: null });
  const [attempt, setAttempt] = useState(0);
  const generation = useRef(0);
  const lastTrigger = useRef({ fetchPreview: null, key: null, revision: null });
  const key = enabled ? JSON.stringify(body) : null;
  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  // Track monotonic request generations so returning to an older serialized key (A→B→A)
  // or toggling enabled (true→false→true) cannot treat a previous response as fresh.
  const [req, setReq] = useState({ fetchPreview, key, revision, attempt, keySeq: 0, revSeq: 0 });
  let activeReq = req;
  if (req.fetchPreview !== fetchPreview || req.key !== key || req.attempt !== attempt) {
    activeReq = { fetchPreview, key, revision, attempt, keySeq: req.keySeq + 1, revSeq: req.revSeq + 1 };
    setReq(activeReq);
  } else if (req.revision !== revision) {
    activeReq = { ...req, revision, revSeq: req.revSeq + 1 };
    setReq(activeReq);
  }
  const { keySeq, revSeq } = activeReq;

  useEffect(() => {
    if (key === null) {
      lastTrigger.current = { fetchPreview, key: null, revision };
      return undefined;
    }
    const immediate = attempt > 0
      && lastTrigger.current.fetchPreview === fetchPreview
      && lastTrigger.current.key === key
      && lastTrigger.current.revision === revision;
    lastTrigger.current = { fetchPreview, key, revision };
    const current = ++generation.current;
    const run = () => {
      fetchPreview(JSON.parse(key), { silent: true })
        .then((preview) => { if (current === generation.current) setState({ keySeq, revSeq, preview, error: null }); })
        .catch((err) => { if (current === generation.current) setState({ keySeq, revSeq, preview: null, error: err?.message || 'Preview failed' }); });
    };
    if (immediate) {
      run();
      return () => { generation.current++; };
    }
    const timer = setTimeout(run, PREVIEW_DELAY_MS);
    return () => {
      clearTimeout(timer);
      generation.current++;
    };
  }, [fetchPreview, key, revision, attempt, keySeq, revSeq]);

  if (enabled && state.keySeq === keySeq) {
    if (state.revSeq === revSeq) return { preview: state.preview, error: state.error, retry };
    if (retainOnContextChange && state.preview) return { preview: state.preview, error: null, refreshing: true, retry };
  }
  return { preview: null, error: null, retry };
}

export default useModelInputPreview;
