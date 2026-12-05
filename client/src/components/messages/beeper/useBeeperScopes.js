import { useCallback, useMemo, useRef, useState } from 'react';
import { useSearchParams } from '../../../lib/router/index.js';
import { Archive, Clock, Inbox, TrendingDown } from '../../icons';
import { networkLabel } from './BeeperNetworkLogo';
import toast from '../../ui/Toast';
import { useSocketResource } from '../../../hooks/useSocketResource';
import {
  createBeeperScope,
  deleteBeeperScope,
  getBeeperScopes,
  updateBeeperScope,
} from '../../../services/apiBeeper.js';

// Fixed system scopes. Requests is omitted until implemented
// (tracked in the Beeper enhancements issue, #9985).
const SCOPE_EVENTS = ['beeper:invalidate'];
export const SYSTEM_SCOPES = [
  { id: 'inbox', label: 'Inbox', icon: Inbox },
  { id: 'later', label: 'Later', icon: Clock },
  { id: 'archive', label: 'Archive', icon: Archive },
  { id: 'low', label: 'Low priority', icon: TrendingDown },
];

const LIVE_SYSTEM_SCOPES = new Set(SYSTEM_SCOPES.map((scope) => scope.id));
export const NETWORK_SCOPE_PREFIX = 'net:';

/** The filter set one scope means. Absent keys are absent FILTERS, not `false`. */
function filtersForScope(scope, unreadOnly, search) {
  const base = { ...(unreadOnly ? { unreadOnly: true } : {}), ...(search ? { search } : {}) };
  if (scope === 'later') return { ...base, snoozed: true };
  if (scope === 'archive') return { ...base, archived: true };
  if (scope === 'low') return { ...base, lowPriority: true };
  if (typeof scope === 'string' && scope.startsWith(NETWORK_SCOPE_PREFIX)) {
    return { ...base, network: scope.slice(NETWORK_SCOPE_PREFIX.length), archived: false };
  }
  return { ...base, archived: false, lowPriority: false };
}

const scopeNetwork = (scope) => (
  typeof scope === 'string' && scope.startsWith(NETWORK_SCOPE_PREFIX)
    ? scope.slice(NETWORK_SCOPE_PREFIX.length)
    : null
);

export default function useBeeperScopes({ mountedRef }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const scopeParam = searchParams.get('scope') || 'inbox';

  const scopesResource = useSocketResource(async () => {
    const data = await getBeeperScopes({ silent: true });
    if (!Array.isArray(data?.scopes)) throw new Error('Invalid saved scopes response');
    return data.scopes;
  }, { events: SCOPE_EVENTS, matchesEvent: (payload) => payload?.kind === 'scopes' });

  const savedScopes = scopesResource.data;
  const setSavedScopes = scopesResource.updateData;
  const savedScope = savedScopes?.find((entry) => `saved:${entry.id}` === scopeParam);

  // Missing URL overrides inherit the saved filter. Explicit empty/zero values
  // clear it, so the search and unread controls always describe effective state.
  const unreadOnly = searchParams.has('unread')
    ? searchParams.get('unread') === '1'
    : savedScope?.filters.unreadOnly === true;
  const searchRaw = searchParams.get('q') ?? savedScope?.filters.search ?? '';
  const search = searchRaw.trim();

  const [scopeEditor, setScopeEditor] = useState(null);
  const [scopeName, setScopeName] = useState('');
  const [scopeSaving, setScopeSaving] = useState(false);
  const scopeWriteRef = useRef(false);

  const scope = savedScope || LIVE_SYSTEM_SCOPES.has(scopeParam) || scopeParam.startsWith(NETWORK_SCOPE_PREFIX)
    ? scopeParam
    : 'inbox';
  const activeNetwork = savedScope?.filters.network || scopeNetwork(scope);
  const unified = !activeNetwork;

  const filters = useMemo(() => {
    if (!savedScope) return filtersForScope(scope, unreadOnly, search);
    const { search: _savedSearch, unreadOnly: _savedUnread, ...base } = savedScope.filters;
    return { ...base, ...(unreadOnly ? { unreadOnly: true } : {}), ...(search ? { search } : {}) };
  }, [savedScope, scope, unreadOnly, search]);

  const setParam = useCallback((key, value) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (value === null || value === undefined) next.delete(key);
      else next.set(key, value);
      return next;
    }, { replace: true });
  }, [setSearchParams]);

  const selectScope = useCallback((next) => {
    setSearchParams((prev) => {
      const params = new URLSearchParams(prev);
      params.set('scope', next);
      params.delete('q');
      params.delete('unread');
      return params;
    }, { replace: true });
  }, [setSearchParams]);

  const scopePending = scopeParam.startsWith('saved:') && savedScopes === null;

  // The scope and the unread filter ride along on every selection change, so a
  // shared conversation link reopens the list the sender was looking at.
  const querySuffix = useMemo(() => {
    const encoded = searchParams.toString();
    return encoded ? `?${encoded}` : '';
  }, [searchParams]);

  const scopeLabel = savedScope ? savedScope.name : activeNetwork
    ? networkLabel(activeNetwork)
    : (SYSTEM_SCOPES.find((entry) => entry.id === scope)?.label || 'Inbox');

  const openNewScopeEditor = useCallback(() => {
    setScopeEditor({ filters });
    setScopeName('');
  }, [filters]);

  const openEditScopeEditor = useCallback(() => {
    if (!savedScope) return;
    setScopeEditor(savedScope);
    setScopeName(savedScope.name);
  }, [savedScope]);

  const closeScopeEditor = useCallback(() => {
    setScopeEditor(null);
  }, []);

  const saveScope = useCallback(async () => {
    if (scopeWriteRef.current || !scopeName.trim() || !scopeEditor) return;
    scopeWriteRef.current = true;
    setScopeSaving(true);
    const input = { name: scopeName.trim(), filters: scopeEditor.filters };
    const result = await (scopeEditor.id
      ? updateBeeperScope(scopeEditor.id, input, { silent: true })
      : createBeeperScope(input, { silent: true })).catch((err) => {
      toast.error(err?.message || 'Could not save scope');
      return null;
    });
    scopeWriteRef.current = false;
    if (!mountedRef.current) return;
    setScopeSaving(false);
    if (!result) return;
    setSavedScopes((prev) => [...(prev || []).filter((entry) => entry.id !== result.id), result]);
    setScopeEditor(null);
    selectScope(`saved:${result.id}`);
  }, [mountedRef, scopeEditor, scopeName, selectScope, setSavedScopes]);

  const deleteScope = useCallback(async () => {
    if (scopeWriteRef.current || !scopeEditor?.id) return;
    scopeWriteRef.current = true;
    setScopeSaving(true);
    const id = scopeEditor.id;
    const result = await deleteBeeperScope(id, { silent: true }).catch((err) => {
      toast.error(err?.message || 'Could not delete scope');
      return null;
    });
    scopeWriteRef.current = false;
    if (!mountedRef.current) return;
    setScopeSaving(false);
    if (!result) return;
    setSavedScopes((prev) => (prev || []).filter((entry) => entry.id !== id));
    setScopeEditor(null);
    selectScope('inbox');
  }, [mountedRef, scopeEditor, selectScope, setSavedScopes]);

  return {
    scope,
    savedScopes: savedScopes || [],
    scopesReady: savedScopes !== null,
    scopesError: scopesResource.error,
    refetchScopes: scopesResource.refetch,
    savedScope,
    unreadOnly,
    searchRaw,
    search,
    unified,
    filters,
    scopePending,
    scopeLabel,
    querySuffix,
    setParam,
    selectScope,
    scopeEditor,
    scopeName,
    setScopeName,
    scopeSaving,
    openNewScopeEditor,
    openEditScopeEditor,
    closeScopeEditor,
    saveScope,
    deleteScope,
  };
}
