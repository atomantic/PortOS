// The work's linked Catalog characters and places, with each place's greybox, for Film blocking.

import { useEffect, useMemo, useState } from 'react';
import useCatalogRefsChanged from '../../hooks/useCatalogRefsChanged.js';
import useCatalogPlaces from '../../hooks/useCatalogPlaces.js';
import { listCatalogIngredientsForRef } from '../../services/apiCatalog.js';

const NONE = Object.freeze([]);

/**
 * Read once `enabled` (the 3D view or the Blocking panel is open), and again on `reload()`, when the Cast tab
 * links or unlinks something (`castRevision` for own edits, `catalog:refs-changed` for any other).
 * Returns `{ status, characters, placeIds, placeNames, places, reload }` in the shape
 * lib/film/filmPreviz.js reads; `status` is 'idle', 'loading', 'ready' or 'error'.
 */
export default function useFilmPrevizCatalog(workId, enabled, castRevision = 0) {
  const [rows, setRows] = useState(null);
  const [status, setStatus] = useState('idle');
  const [attempt, setAttempt] = useState(0);
  useCatalogRefsChanged('work', workId, enabled, () => setAttempt((n) => n + 1));
  useEffect(() => {
    if (!enabled) return undefined;
    let active = true;
    setStatus('loading');
    listCatalogIngredientsForRef('work', workId, { silent: true })
      .then((data) => {
        if (!active) return;
        setRows(Array.isArray(data) ? data : []);
        setStatus('ready');
      })
      .catch(() => { if (active) setStatus('error'); });
    return () => { active = false; };
  }, [workId, enabled, attempt, castRevision]);

  const linked = useMemo(() => {
    const ingredients = (rows || NONE).map((row) => row.ingredient).filter(Boolean);
    const placeRows = ingredients.filter((item) => item.type === 'place');
    return {
      characters: ingredients.filter((item) => item.type === 'character').map((item) => ({ id: item.id, name: item.name })),
      placeIds: placeRows.map((item) => item.id),
      placeNames: Object.fromEntries(placeRows.map((item) => [item.id, item.name])),
    };
  }, [rows]);
  const places = useCatalogPlaces(linked.placeIds);
  return useMemo(() => ({ status, ...linked, places, reload: () => setAttempt((n) => n + 1) }), [status, linked, places]);
}
