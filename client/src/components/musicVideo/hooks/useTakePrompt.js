import { useEffect, useState } from 'react';
import { getMusicVideoSceneTakes } from '../../../services/apiMusicVideo.js';

/**
 * The own prompt of a take the open project left out (`promptOmitted`, #25799), read from its shot when a view
 * shows it. A take keeps its prompt for life, so one read serves every later look at that shot's takes.
 *
 * `prompt` is undefined until it is read, or when `failed`: unknown, not a take that recorded no prompt.
 * Closing the view (no `takeId`) and opening it again retries a failed read.
 */
export default function useTakePrompt(projectId, sceneId, takeId) {
  const [prompts, setPrompts] = useState(() => new Map());
  const [failed, setFailed] = useState(false);
  const unread = Boolean(takeId) && !prompts.has(takeId);

  useEffect(() => {
    if (!projectId || !unread) return undefined;
    let active = true;
    setFailed(false);
    getMusicVideoSceneTakes(projectId, sceneId, { silent: true }).then(({ takes }) => {
      if (active) setPrompts((known) => new Map([...known, ...takes.map((take) => [take.takeId, take.prompt])]));
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [projectId, sceneId, takeId, unread]);

  return { prompt: prompts.get(takeId), failed: failed && unread };
}
