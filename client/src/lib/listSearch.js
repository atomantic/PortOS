// Case-insensitive filter for list pages sharing the `q` URL param.
// `fieldsOf(item)` gives searchable strings per row; non-strings are skipped.
export function filterBySearchQuery(items, query, fieldsOf) {
  const needle = typeof query === 'string' ? query.trim().toLowerCase() : '';
  if (!needle) return items;
  return items.filter((item) => fieldsOf(item).some((field) => typeof field === 'string' && field.toLowerCase().includes(needle)));
}
