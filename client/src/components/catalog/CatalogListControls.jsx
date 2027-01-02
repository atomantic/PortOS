// The sort menu and tag filter shared by the Catalog, Casting, Environments and Objects pages.

/** For `useSortParam` and `LibraryToolbar`; the first is the default. */
export const CATALOG_SORTS = [['created', 'Newest'], ['updated', 'Last changed'], ['name', 'Name']];

/** `tags` is the facets list, `[{ tag, count }]`. A selected tag it lacks stays visible. */
export function CatalogTagSelect({ id, value, tags = [], onChange, showCounts = false, className, 'aria-label': ariaLabel }) {
  const listed = tags.some((entry) => entry.tag === value);
  return (
    <select id={id} aria-label={ariaLabel} value={value} onChange={(e) => onChange(e.target.value)} className={className}>
      <option value="">All tags</option>
      {value && !listed && <option value={value}>{value}</option>}
      {tags.map((entry) => (
        <option key={entry.tag} value={entry.tag}>{showCounts ? `${entry.tag} (${entry.count})` : entry.tag}</option>
      ))}
    </select>
  );
}
