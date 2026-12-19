import { useEffect, useState } from 'react';
import { getCosTaskPrompt } from '../services/apiAgents.js';

/**
 * Loads one task's prompt bodies, which the Schedule list payload omits.
 * `detail` stays null until the first response (distinct from an empty prompt);
 * `refetchKey` reloads after something the server derives the prompt flags from changes.
 */
export default function useTaskPrompt(taskType, refetchKey) {
  const [detail, setDetail] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    let cancelled = false;
    getCosTaskPrompt(taskType, { silent: true })
      .then(next => { if (!cancelled) { setDetail(next); setError(null); } })
      .catch(err => { if (!cancelled) setError(err?.message || 'Prompt failed to load'); });
    return () => { cancelled = true; };
  }, [taskType, refetchKey]);
  return { detail, error, setPrompt: prompt => setDetail(current => ({ ...current, prompt })) };
}
