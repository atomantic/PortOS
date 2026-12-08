import { useCallback, useId, useState } from 'react';
import { usePagedCollection } from '../../hooks/usePagedCollection';
import useCancelableDebounce from '../../hooks/useCancelableDebounce';
import { listVoiceDesigns } from '../../services/apiVoiceDesigns';
import InfiniteScrollFooter from '../ui/InfiniteScrollFooter';

export const voiceDesignField = 'w-full min-w-0 rounded border border-port-border bg-port-bg p-2 text-sm';
export const voiceDesignButton = 'min-h-11 inline-flex items-center justify-center rounded border border-port-border px-3 py-1 text-sm hover:border-port-accent disabled:opacity-40';

export default function VoiceDesignList({ renderRow }) {
  const searchId = useId();
  const [input, setInput] = useState('');
  const [q, setQ] = useState('');
  const [schedule] = useCancelableDebounce();
  const fetchPage = useCallback(({ cursor, signal }) => listVoiceDesigns({ q, cursor }, { signal, silent: true }), [q]);
  const page = usePagedCollection(fetchPage);
  return <section aria-label="Saved voice designs" className="min-w-0 space-y-3">
    <label htmlFor={searchId} className="block text-sm">Search voices</label>
    <input id={searchId} type="search" value={input} maxLength={120} placeholder="Name, timbre, delivery…"
      onChange={event => { setInput(event.target.value); const value = event.target.value.trim(); schedule(() => setQ(value), 225); }} className={voiceDesignField} />
    {page.meta?.unavailable > 0 && <p role="alert" className="text-sm text-port-warning">Some saved voices could not be read.</p>}
    {page.loaded && !page.items.length && <p className="text-sm text-port-text-muted">{q ? 'No matching voices.' : 'No saved voice designs yet.'}</p>}
    <ul className="space-y-2">{page.items.map(item => <li key={item.id}>{renderRow(item)}</li>)}</ul>
    <InfiniteScrollFooter hasMore={page.hasMore} loading={page.loading} error={page.error}
      onLoadMore={page.loadMore} autoLoad={false} label="Load more voices" />
  </section>;
}
