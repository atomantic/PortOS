// The work's cast (its Writers Room bible merged with the Catalog cast linked in Film) as flat records for composing a shot's visual prompt.

import { useCallback, useEffect, useMemo, useState } from 'react';
import useCatalogRefsChanged from '../../hooks/useCatalogRefsChanged.js';
import { chooseWorkCastGuideSheet, getWorkCast } from '../../services/apiWritersRoom.js';

const NONE = Object.freeze([]);

const castOf = (data) => ({
  characters: Array.isArray(data?.characters) ? data.characters : NONE,
  places: Array.isArray(data?.places) ? data.places : NONE,
  references: Array.isArray(data?.references) ? data.references : NONE,
});

/**
 * Read when `enabled`, and again when the Cast tab links or unlinks something (`castRevision` for own edits,
 * `catalog:refs-changed` for any other); `{ status: 'idle' | 'loading' | 'ready' | 'error', characters, places, references }`,
 * where `references` are the pictures a shot can send with a render.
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
        setCast(castOf(data));
        setStatus('ready');
      })
      .catch(() => { if (active) setStatus('error'); });
    return () => { active = false; };
  }, [workId, enabled, castRevision, pushed]);
  // `request` toasts a refused pick; the cast shown stays as it was.
  const chooseGuide = useCallback(({ ingredientId, filename }) => chooseWorkCastGuideSheet(workId, { ingredientId, filename })
    .then((data) => setCast(castOf(data)), () => {}), [workId]);
  return useMemo(() => ({ status, characters: cast?.characters ?? NONE, places: cast?.places ?? NONE, references: cast?.references ?? NONE, chooseGuide }), [status, cast, chooseGuide]);
}
