// Filter the global catalog while keeping each row's mounted editor and the run selection independent of the view.
import { useCallback, useMemo, useRef, useState } from 'react';
import { groupChecksByScope } from '../../../lib/editorialChecks';

const fieldClass = 'min-w-0 rounded border border-port-border bg-port-bg px-2 py-1.5 text-sm text-port-text';

export default function EditorialCheckCatalog({ checks, selectedIds, onSelect, onToggle, children }) {
  const [query, setQuery] = useState('');
  const [requestedScope, setScope] = useState('');
  const [enabledFilter, setEnabledFilter] = useState('');
  const searchRef = useRef(null);
  const stateFilterRef = useRef(null);
  const groups = useMemo(() => groupChecksByScope(checks), [checks]);
  const scope = groups.some((group) => group.scope === requestedScope) ? requestedScope : '';
  const term = query.trim().toLowerCase();
  const visibleIds = new Set();
  for (const group of groups) {
    if (scope && scope !== group.scope) continue;
    for (const check of group.checks) {
      if (enabledFilter && check.enabled !== (enabledFilter === 'enabled')) continue;
      if (term && ![check.label, check.description].some((value) => value?.toLowerCase().includes(term))) continue;
      visibleIds.add(check.id);
    }
  }
  const hiddenSelected = checks.filter((check) => selectedIds.has(check.id) && !visibleIds.has(check.id));
  const toggleEnabled = useCallback((id, enabled) => {
    // The state filter will hide the switch as soon as the optimistic update lands.
    if (enabledFilter) stateFilterRef.current?.focus();
    onToggle(id, enabled);
  }, [enabledFilter, onToggle]);

  const clearFilters = () => {
    setQuery('');
    setScope('');
    setEnabledFilter('');
    searchRef.current?.focus();
  };

  if (!checks.length) {
    return <p className="rounded-lg border border-dashed border-port-border p-4 text-center text-xs text-port-text-muted">No editorial checks are registered.</p>;
  }

  return (
    <>
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex min-w-0 grow basis-full flex-col gap-1 text-xs text-port-text-muted" htmlFor="ec-query">
          Search checks
          <input ref={searchRef} id="ec-query" type="search" placeholder="Name or description" value={query} onChange={(event) => setQuery(event.target.value)} className={fieldClass} />
        </label>
        <label className="flex min-w-0 flex-col gap-1 text-xs text-port-text-muted" htmlFor="ec-scope">
          Scope
          <select id="ec-scope" value={scope} onChange={(event) => setScope(event.target.value)} className={fieldClass}>
            <option value="">All scopes</option>
            {groups.map((group) => <option key={group.scope} value={group.scope}>{group.label}</option>)}
          </select>
        </label>
        <label className="flex min-w-0 flex-col gap-1 text-xs text-port-text-muted" htmlFor="ec-state">
          State
          <select ref={stateFilterRef} id="ec-state" value={enabledFilter} onChange={(event) => setEnabledFilter(event.target.value)} className={fieldClass}>
            <option value="">Any state</option>
            <option value="enabled">Enabled</option>
            <option value="disabled">Disabled</option>
          </select>
        </label>
        {(query || scope || enabledFilter) && (
          <button type="button" onClick={clearFilters} className="port-btn port-btn-secondary text-xs">Clear filters</button>
        )}
      </div>
      {hiddenSelected.length > 0 && (
        <details className="text-xs text-port-text-muted">
          <summary className="cursor-pointer">{hiddenSelected.length} selected {hiddenSelected.length === 1 ? 'check is' : 'checks are'} hidden by filters.</summary>
          <ul className="mt-1 list-inside list-disc">{hiddenSelected.map((check) => <li key={check.id}>{check.label}</li>)}</ul>
        </details>
      )}
      {!visibleIds.size && <p role="status" className="text-sm text-port-text-muted">No checks match these filters.</p>}
      {groups.map((group) => (
        <div key={group.scope} hidden={Boolean(scope && scope !== group.scope) || !group.checks.some((check) => visibleIds.has(check.id))}>
          <h3 className="mb-1 text-[11px] font-medium uppercase tracking-wider text-port-text-muted">{group.label}</h3>
          <div className="divide-y divide-port-border rounded border border-port-border bg-port-card">
            {group.checks.map((check) => (
              <div key={check.id} hidden={!visibleIds.has(check.id)} className="flex min-w-0 items-start gap-1 px-1.5">
                <label className="flex h-10 shrink-0 items-center justify-center px-1 pointer-coarse:min-h-11 pointer-coarse:min-w-11" htmlFor={`sel-${group.scope}-${check.id}`}>
                  <span className="sr-only">Select {check.label} for a targeted run ({group.label})</span>
                  <input
                    type="checkbox"
                    id={`sel-${group.scope}-${check.id}`}
                    checked={selectedIds.has(check.id)}
                    disabled={!check.enabled}
                    onChange={() => onSelect(check.id)}
                    title={check.enabled ? 'Select for a targeted run' : 'Enable this check to include it in a run'}
                    className="accent-port-accent disabled:opacity-40"
                  />
                </label>
                <div className="min-w-0 flex-1">{children(check, group.scope, toggleEnabled)}</div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </>
  );
}
