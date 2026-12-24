// `[sort, setSort]` for a library's `?sort=`; the first of `sorts` is the default and is never written to the URL.

import useUrlParams from './useUrlParams.js';

/** `sorts` is `[value, label]` pairs. An unknown value in the URL reads as the default. */
export default function useSortParam(sorts) {
  const [params, updateParams] = useUrlParams();
  const fallback = sorts[0][0];
  const requested = params.get('sort');
  const sort = sorts.some(([value]) => value === requested) ? requested : fallback;
  const setSort = (value) => updateParams({ sort: value === fallback ? null : value }, { replace: true });
  return [sort, setSort];
}
