// Read the same bounded Writers Room library pages in the editor and Film.

import { useCallback } from 'react';
import { listWritersRoomWorks } from '../services/apiWritersRoom.js';
import { usePagedCollection } from './usePagedCollection.js';

export default function useWritingLibrary({ kind, q, sort, status } = {}) {
  const fetchWorks = useCallback(({ cursor, signal }) =>
    listWritersRoomWorks({ limit: 50, cursor, ...(kind ? { kind } : {}), ...(q ? { q } : {}), ...(sort ? { sort } : {}), ...(status ? { status } : {}) }, { signal, silent: true }), [kind, q, sort, status]);
  return usePagedCollection(fetchWorks);
}
