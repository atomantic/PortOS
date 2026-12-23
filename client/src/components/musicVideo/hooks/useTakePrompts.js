import { useCallback, useEffect, useState } from 'react';
import { getMusicVideoSceneTakes } from '../../../services/apiMusicVideo.js';

/**
 * The own prompts of takes the open project left out (`promptOmitted`, #25799), read from their shot when a view
 * that needs them opens. A take keeps its prompt for life, so one read serves every later look at it.
 *
 * `resolve(take)` answers the take with its prompt once read; until then, or when `failed`, it still says
 * `promptOmitted`, which callers must treat as unknown rather than as a take that recorded no prompt.
 */
export default function useTakePrompts(projectId, sceneId, takes) {
  const [prompts, setPrompts] = useState(() => new Map());
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const unread = takes.filter((take) => take.promptOmitted && !prompts.has(take.takeId)).map((take) => take.takeId).join();

  useEffect(() => {
    if (!projectId || !sceneId || !unread) return undefined;
    let active = true;
    setFailed(false);
    getMusicVideoSceneTakes(projectId, sceneId, { silent: true }).then(({ takes: full }) => {
      if (active) setPrompts((known) => new Map([...known, ...full.map((take) => [take.takeId, take.prompt])]));
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [projectId, sceneId, unread, attempt]);

  const resolve = useCallback((take) => {
    if (!take?.promptOmitted || !prompts.has(take.takeId)) return take;
    const { promptOmitted, ...rest } = take;
    return { ...rest, prompt: prompts.get(take.takeId) };
  }, [prompts]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { resolve, failed: failed && Boolean(unread), retry };
}
