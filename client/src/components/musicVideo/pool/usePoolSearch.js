import { useEffect, useState } from 'react';
import { searchMusicVideoMediaPool } from '../../../services/apiMusicVideo.js';
import { poolKey } from './poolItems.js';

/**
 * The keys the server's prompt search found for the current query, or null
 * until it answers. It searches after a short pause in typing, and again when
 * `listed` changes (a file arrived or left), since only the server has whole prompts.
 */
export default function usePoolSearch(projectId, query, enabled, listed) {
  // The server's answer, with the query it answers: `{ query, keys }`.
  const [found, setFound] = useState(null);
  useEffect(() => {
    const q = query.trim();
    if (!enabled || !q) return undefined;
    let active = true;
    const timer = setTimeout(() => {
      searchMusicVideoMediaPool(projectId, q, { silent: true })
        .then((res) => { if (active) setFound({ query: q, keys: new Set((res.items || []).map(poolKey)) }); })
        // A failed search leaves the matches on the prompts already shown here.
        .catch(() => { if (active) setFound({ query: q, keys: new Set() }); });
    }, 300);
    return () => { active = false; clearTimeout(timer); };
  }, [projectId, query, enabled, listed]);
  // An answer to earlier text is no answer.
  return found?.query === query.trim() ? found.keys : null;
}
