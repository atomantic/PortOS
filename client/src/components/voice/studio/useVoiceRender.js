// Cancel obsolete renders and admit only results matching the current source, selection and controls.

import { useEffect, useMemo, useState } from 'react';

export default function useVoiceRender(samples, settings, start, end) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState(null);
  const job = useMemo(() => samples ? { samples, settings, start, end } : null, [samples, settings, start, end, attempt]);
  useEffect(() => {
    if (!job) { setResult(null); return undefined; }
    let active = true;
    let worker;
    const finish = data => {
      worker?.terminate();
      if (active) setResult({ ...data, job });
    };
    const timer = setTimeout(() => {
      try {
        worker = new Worker(new URL('./voiceRenderWorker.js', import.meta.url), { type: 'module' });
        worker.onmessage = event => finish(event.data);
        worker.onerror = () => finish({ error: 'Unable to process this selection. Retry or shorten the clip.' });
        worker.postMessage(job);
      } catch (error) {
        finish({ error: error.message });
      }
    }, 140);
    return () => { active = false; clearTimeout(timer); worker?.terminate(); };
  }, [job]);
  const current = result?.job === job ? result : null;
  return { current, previous: result?.samples, pending: Boolean(job && !current), retry: () => setAttempt(n => n + 1) };
}
