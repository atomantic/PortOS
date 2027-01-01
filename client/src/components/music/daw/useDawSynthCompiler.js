/**
 * useDawSynthCompiler — compiles DAW Synth lane sources in the browser so
 * lanes can play live.
 *
 * Song modules are arbitrary JavaScript, so they compile in the Code tab's
 * opaque-origin `<iframe sandbox="allow-scripts">` with a zero-network CSP
 * (`synthFrame.js`); only the plain JSON score comes back. The page validates
 * it with the Synth player's validator and resolves any local samples, the same
 * path `ScoreStage` takes. The host renders `<iframe {...frameProps} />` and
 * calls `compile(source)`, which resolves to the validated score plus `raw`,
 * the frame's plain score a bounce sends to the server, or rejects with the
 * compile error.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { resolveSamples } from '../studio/sampleBank';
import { SYNTH_FRAME_SOURCE, SYNTH_VERSION, buildSynthFrameDoc } from '../synthFrame';

export const loadSynthPlayer = () => import('../synthPlayer');

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};

export default function useDawSynthCompiler() {
  const frameRef = useRef(null);
  const readyRef = useRef(null);
  if (!readyRef.current) readyRef.current = deferred();
  const jobsRef = useRef(new Map()); // requestId → { resolve, reject }
  const serialRef = useRef(0);
  const [srcDoc] = useState(buildSynthFrameDoc);

  useEffect(() => {
    const jobs = jobsRef.current;
    const onMessage = (event) => {
      // Only our own frame's window, speaking the frame protocol, is heard.
      if (!frameRef.current || event.source !== frameRef.current.contentWindow) return;
      const msg = event.data;
      if (!msg || msg.source !== SYNTH_FRAME_SOURCE) return;
      if (msg.type === 'ready') {
        readyRef.current.resolve();
        return;
      }
      const job = jobs.get(msg.requestId);
      if (!job) return;
      jobs.delete(msg.requestId);
      if (msg.type === 'compiled') job.resolve(msg.result);
      else job.reject(new Error(String(msg.message || 'PortOS Synth compile failed')));
    };
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
      for (const job of jobs.values()) job.reject(Object.assign(new Error('The Synth compiler closed'), { code: 'DAW_ENGINE_CLOSED' }));
      jobs.clear();
    };
  }, []);

  const compile = useCallback(async (source) => {
    await readyRef.current.promise;
    const requestId = ++serialRef.current;
    const result = await new Promise((resolve, reject) => {
      jobsRef.current.set(requestId, { resolve, reject });
      frameRef.current?.contentWindow?.postMessage({ type: 'compile', code: source, requestId }, '*');
    });
    const { validateSynthScore } = await loadSynthPlayer();
    const validated = validateSynthScore(result, source);
    if (!validated.ok) throw new Error(validated.error);
    if (validated.engineScore.tracks.some((track) => track.layers?.some((layer) => layer.sample))) {
      await resolveSamples(validated.engineScore);
    }
    return { ...validated, raw: result.score };
  }, []);

  const frameProps = {
    ref: frameRef,
    title: `PortOS Synth ${SYNTH_VERSION} lane compiler`,
    // Opaque origin (no allow-same-origin) and a zero-network CSP. It shows
    // nothing, so it takes no room; it must stay rendered to run.
    sandbox: 'allow-scripts',
    srcDoc,
    tabIndex: -1,
    'aria-hidden': 'true',
    className: 'pointer-events-none absolute h-0 w-0 border-0 opacity-0',
  };
  return { frameProps, compile };
}
