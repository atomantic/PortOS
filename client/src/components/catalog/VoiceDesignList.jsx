import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useSocketEvent } from '../../hooks/useSocketEvent';
import { usePagedCollection } from '../../hooks/usePagedCollection';
import useCancelableDebounce from '../../hooks/useCancelableDebounce';
import { listVoiceDesigns } from '../../services/apiVoiceDesigns';
import CollapsibleListItem from '../ui/CollapsibleListItem';
import InfiniteScrollFooter from '../ui/InfiniteScrollFooter';

export const voiceDesignField = 'w-full min-w-0 rounded border border-port-border bg-port-bg p-2 text-sm';
export const voiceDesignButton = 'min-h-11 inline-flex items-center justify-center rounded border border-port-border px-3 py-1 text-sm hover:border-port-accent disabled:opacity-40';

export default function VoiceDesignList({ renderRow, change }) {
  const searchId = useId();
  const [input, setInput] = useState('');
  const [q, setQ] = useState('');
  const [schedule] = useCancelableDebounce();
  const fetchPage = useCallback(({ cursor, signal }) => listVoiceDesigns({ q, cursor }, { signal, silent: true }), [q]);
  const page = usePagedCollection(fetchPage);
  const { replaceFirst, setItems } = page;
  const appliedChange = useRef(change);
  useSocketEvent('voice-designs:changed', replaceFirst, { reconcile: replaceFirst });
  useEffect(() => {
    if (!change?.saved || appliedChange.current === change) return;
    appliedChange.current = change;
    const { saved } = change;
    setItems(items => items.map(item => item.id === saved.id ? saved : item));
    replaceFirst();
  }, [change, replaceFirst, setItems]);
  const finishRemoval = id => {
    setItems(items => items.filter(item => item.id !== id));
    replaceFirst();
  };
  return <section aria-label="Saved voice designs" className="min-w-0 space-y-3">
    <label htmlFor={searchId} className="block text-sm">Search voices</label>
    <input id={searchId} type="search" value={input} maxLength={120} placeholder="Name, timbre, delivery…"
      onChange={event => { setInput(event.target.value); const value = event.target.value.trim(); schedule(() => setQ(value), 225); }} className={voiceDesignField} />
    {page.loaded && !page.items.length && <p className="text-sm text-port-text-muted">{q ? 'No matching voices.' : 'No saved voice designs yet.'}</p>}
    <div role="list" tabIndex={-1}>{page.items.map(item => (
      <CollapsibleListItem key={item.id} role="listitem" removing={item.id === change?.removedId}
        onExited={() => finishRemoval(item.id)}>
        {renderRow(item)}
      </CollapsibleListItem>
    ))}</div>
    <InfiniteScrollFooter hasMore={page.hasMore} loading={page.loading} error={page.error}
      onLoadMore={page.loadMore} autoLoad={false} label="Load more voices" />
  </section>;
}
