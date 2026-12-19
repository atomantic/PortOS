/**
 * `[query, setQuery]` — the list search text, mirrored to the `q` URL param so a reload or shared
 * link keeps the filter. `setQuery` replaces the history entry (no Back-button spam while typing)
 * and clears the param when set to an empty string.
 */

import { useCallback } from 'react';
import useUrlParams from './useUrlParams';

export default function useSearchQuery() {
  const [searchParams, updateParams] = useUrlParams();
  const query = searchParams.get('q') || '';
  const setQuery = useCallback((next) => updateParams({ q: next }, { replace: true }), [updateParams]);
  return [query, setQuery];
}
