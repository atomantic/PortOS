/**
 * `[query, setQuery]` for list search, mirrored to the `q` URL param so reloads keep the filter.
 * `setQuery` replaces history (no Back spam while typing) and clears the param when set to ''.
 */

import { useCallback } from 'react';
import useUrlParams from './useUrlParams';

export default function useSearchQuery() {
  const [searchParams, updateParams] = useUrlParams();
  const query = searchParams.get('q') || '';
  const setQuery = useCallback((next) => updateParams({ q: next }, { replace: true }), [updateParams]);
  return [query, setQuery];
}
