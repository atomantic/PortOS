// Both tabletop deck pickers keep their built-in rosters usable if Decks cannot load.
import { useEffect, useState } from 'react';
import { listDeckNames } from '../../services/apiDecks.js';

const NO_DECKS = [];

export default function useTabletopDeckChoices(enabled = true) {
  const [result, setResult] = useState(null);
  useEffect(() => {
    if (!enabled || result) return undefined;
    let live = true;
    listDeckNames({ silent: true }).then(
      (rows) => { if (live) setResult(Array.isArray(rows) ? { rows } : { failed: true }); },
      () => { if (live) setResult({ failed: true }); },
    );
    return () => { live = false; };
  }, [enabled, result]);
  return {
    decks: result?.rows || NO_DECKS,
    loading: enabled && !result,
    failed: result?.failed === true,
    retry: () => setResult(null),
  };
}
