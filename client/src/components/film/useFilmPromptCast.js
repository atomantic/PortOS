// The work's cast (its Writers Room bible merged with the Catalog cast linked in Film) as flat records for composing a shot's visual prompt.

import { useEffect, useMemo, useState } from 'react';
import useCatalogRefsChanged from '../../hooks/useCatalogRefsChanged.js';
import { getWorkCast } from '../../services/apiWritersRoom.js';

const NONE = Object.freeze([]);

/**
 * Read when `enabled`, and again when the Cast tab links or unlinks something (`castRevision` for own edits,
 * `catalog:refs-changed` for any other); `{ status: 'idle' | 'loading' | 'ready' | 'error', characters, places }`.
 */
export default function useFilmPromptCast(workId, enabled, castRevision = 0) {
  const [cast, setCast] = useState(null);
  const [status, setStatus] = useState('idle');
  const [pushed, setPushed] = useState(0);
  useCatalogRefsChanged('work', workId, enabled, () => setPushed((n) => n + 1));
  useEffect(() => {
    if (!enabled) return undefined;
    let active = true;
    setStatus('loading');
    getWorkCast(workId, { silent: true })
      .then((data) => {
        if (!active) return;
        setCast({
          characters: Array.isArray(data?.characters) ? data.characters : NONE,
          places: Array.isArray(data?.places) ? data.places : NONE,
        });
        setStatus('ready');
      })
      .catch(() => { if (active) setStatus('error'); });
    return () => { active = false; };
  }, [workId, enabled, castRevision, pushed]);
  return useMemo(() => ({ status, characters: cast?.characters ?? NONE, places: cast?.places ?? NONE }), [status, cast]);
}
