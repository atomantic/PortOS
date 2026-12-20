// The work's linked Catalog characters and places as flat records for composing a shot's visual prompt.

import { useEffect, useMemo, useState } from 'react';
import { listCatalogIngredientsForRef } from '../../services/apiCatalog.js';

const NONE = Object.freeze([]);

/** Read once when `enabled`; `{ status: 'idle' | 'loading' | 'ready' | 'error', characters, places }`. */
export default function useFilmPromptCast(workId, enabled) {
  const [rows, setRows] = useState(null);
  const [status, setStatus] = useState('idle');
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
  }, [workId, enabled]);
  return useMemo(() => {
    const flat = (rows || NONE).map((row) => row.ingredient).filter(Boolean)
      .map((item) => ({ ...item.payload, id: item.id, name: item.name, type: item.type }));
    return {
      status,
      characters: flat.filter((item) => item.type === 'character'),
      places: flat.filter((item) => item.type === 'place'),
    };
  }, [rows, status]);
}
