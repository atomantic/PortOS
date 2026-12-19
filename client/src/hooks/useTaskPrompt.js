/**
 * Loads one scheduled task's prompt bodies on demand, since the Schedule list payload omits them.
 *
 * Use when: A drawer shows or edits a task's prompt; `detail` is null until the first response.
 */
import { useEffect, useState } from 'react';
import { getCosTaskPrompt } from '../services/apiAgents.js';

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
