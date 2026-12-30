import { useEffect, useRef, useState } from 'react';
import useMounted from '../../../hooks/useMounted.js';
import { parseRunwayCreativeRemix, runwayCreativeRemixForm } from '../../../lib/runwayCreativeRemix.js';
import { fetchMediaRecord } from '../../media/mediaDetail.js';
import { hasRunwayOAuthParams, stripSearchParams } from './runwayCreativeSearchParams.js';

const REMIX_MISSING = 'That result is no longer in Media History, so it cannot be remixed.';

export default function useRunwayCreativeRemix({
  routerSearchParams, setRouterSearchParams, routerHasOAuth, connected, models,
  act, loadModels, refreshModels, setError, hydrateForm,
}) {
  const mountedRef = useMounted();
  // A Remix hand-off: the stored record waits here until the catalog is loaded, then fills the form once.
  const [remixSource, setRemixSource] = useState(null);
  const [remixNote, setRemixNote] = useState(null);
  // True from reading a remix URL until its record fills the form, so the form never shows blank first.
  const [remixPending, setRemixPending] = useState(false);
  const checkedWindowRemixRef = useRef(false);
  const consumedRemixRef = useRef(null);
  const remixRequestIdRef = useRef(0);
  const loadModelsForRemix = useRef(false);
  const routerRemixParam = routerSearchParams?.get('remix') ?? null;

  // Consume each Creative remix handoff from router state (with a one-time window.location fallback
  // for standalone renders without router entries), stripping `remix` while preserving other params
  // such as `backend=runway` so background refreshes never overwrite subsequent user edits.
  useEffect(() => {
    if (routerHasOAuth) return;
    let remixParam = routerRemixParam;
    const fromRouter = remixParam !== null;
    if (!fromRouter && !checkedWindowRemixRef.current) {
      checkedWindowRemixRef.current = true;
      const currentUrl = new URL(window.location.href);
      if (!hasRunwayOAuthParams(currentUrl.searchParams)) {
        remixParam = currentUrl.searchParams.get('remix');
      }
    } else {
      checkedWindowRemixRef.current = true;
    }
    if (remixParam === null) {
      consumedRemixRef.current = null;
      return;
    }
    const remix = parseRunwayCreativeRemix(remixParam);
    if (!remix) {
      consumedRemixRef.current = null;
      return;
    }
    if (consumedRemixRef.current === remixParam) return;
    consumedRemixRef.current = remixParam;
    stripSearchParams(['remix'], { fromRouter, setRouterSearchParams });
    const requestId = ++remixRequestIdRef.current;
    setRemixPending(true);
    setRemixSource(null);
    setError(null);
    loadModelsForRemix.current = true;
    fetchMediaRecord(remix.kind, remix.ref).then(
      (record) => {
        if (!mountedRef.current || remixRequestIdRef.current !== requestId) return;
        if (record) setRemixSource({ kind: remix.kind, record });
        else { setRemixPending(false); setError(REMIX_MISSING); }
      },
      (err) => {
        if (!mountedRef.current || remixRequestIdRef.current !== requestId) return;
        setRemixPending(false);
        setError(err.message || REMIX_MISSING);
      },
    );
  }, [routerRemixParam, routerHasOAuth, setRouterSearchParams, mountedRef, setError]);

  // Remix from one of this page's saved results: the same lookup the URL hand-off uses.
  const remixResult = (item) => act(`task-remix:${item.id}`, async () => {
    const requestId = ++remixRequestIdRef.current;
    const target = parseRunwayCreativeRemix(item.key);
    const record = target && await fetchMediaRecord(target.kind, target.ref);
    if (!record) throw new Error(REMIX_MISSING);
    if (!models) await loadModels();
    if (mountedRef.current && remixRequestIdRef.current === requestId) {
      setRemixSource({ kind: target.kind, record });
    }
  });
  // A remix arriving by URL loads the catalog itself, since the form (and the model check) needs it.
  useEffect(() => {
    if (!remixPending || connected !== true || models || !loadModelsForRemix.current) return;
    loadModelsForRemix.current = false;
    void refreshModels();
  }, [remixPending, connected, models, refreshModels]);
  // Fill the form from the record once the catalog is known. It never submits; the user reviews and generates.
  useEffect(() => {
    if (!remixSource || !models) return;
    const form = runwayCreativeRemixForm(remixSource.kind, remixSource.record, models);
    hydrateForm(form);
    setError(null);
    setRemixNote(form.modelGone ? 'That model is no longer offered. Choose another model before generating.' : null);
    setRemixSource(null);
    setRemixPending(false);
  }, [remixSource, models, hydrateForm, setError]);

  return { remixPending, remixNote, clearRemixNote: () => setRemixNote(null), remixResult };
}
