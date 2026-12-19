// Case-insensitive name/description filter for list pages that share the `q` URL param.
// `fieldsOf(item)` returns the searchable strings for one row; non-string fields are ignored.
// An empty or whitespace-only query returns the input array unchanged (same reference).
export function filterBySearchQuery(items, query, fieldsOf) {
  const needle = typeof query === 'string' ? query.trim().toLowerCase() : '';
  if (!needle) return items;
  return items.filter((item) => fieldsOf(item).some((field) => typeof field === 'string' && field.toLowerCase().includes(needle)));
}
