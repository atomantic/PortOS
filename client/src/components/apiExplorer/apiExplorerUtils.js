import { useEffect, useMemo, useState } from 'react';

export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD', 'TRACE'];
export const HTTP_METHOD_SET = new Set(HTTP_METHODS);
export const PAGE_SIZE = 100;

export const METHOD_STYLE = {
  GET: 'text-sky-300 bg-sky-500/10 border-sky-500/30',
  POST: 'text-emerald-300 bg-emerald-500/10 border-emerald-500/30',
  PUT: 'text-amber-300 bg-amber-500/10 border-amber-500/30',
  PATCH: 'text-violet-300 bg-violet-500/10 border-violet-500/30',
  DELETE: 'text-red-300 bg-red-500/10 border-red-500/30',
};

export function operationsFromOpenApi(spec) {
  if (!spec?.paths || typeof spec.paths !== 'object') return [];
  return Object.entries(spec.paths).flatMap(([path, item]) => {
    if (!item || typeof item !== 'object') return [];
    return Object.entries(item).flatMap(([method, operation]) => {
      const verb = method.toUpperCase();
      if (!HTTP_METHOD_SET.has(verb) || !operation || typeof operation !== 'object') return [];
      return [{
        method: verb,
        path,
        summary: typeof operation.summary === 'string' ? operation.summary : '',
        tags: Array.isArray(operation.tags) ? operation.tags.filter((tag) => typeof tag === 'string') : [],
      }];
    });
  });
}

export function operationsFromCatalog(catalog) {
  if (!Array.isArray(catalog?.operations)) return [];
  return catalog.operations.map((operation) => ({
    method: String(operation.method || '').toUpperCase(),
    path: operation.path,
    summary: typeof operation.summary === 'string' ? operation.summary : '',
    tags: Array.isArray(operation.tags)
      ? operation.tags.filter((tag) => typeof tag === 'string')
      : operation.domainLabel ? [operation.domainLabel] : [],
  }));
}

export function usePagedList(items, pageSize, resetKey) {
  const [limit, setLimit] = useState(pageSize);
  useEffect(() => {
    if (resetKey !== undefined) setLimit(pageSize);
  }, [pageSize, resetKey]);
  const visible = useMemo(() => items.slice(0, limit), [items, limit]);
  const remaining = Math.max(0, items.length - limit);
  const showMore = () => setLimit((value) => value + pageSize);
  return { visible, remaining, showMore };
}
