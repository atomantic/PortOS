import { useEffect, useState } from 'react';
import { Plus, X } from '../icons';
import { getTribeMemoryLinks, linkTribeMemory, unlinkTribeMemory } from '../../services/apiTribe.js';
import { getMemories, searchMemories } from '../../services/apiMemory.js';
import toast from '../ui/Toast';
import ListLoadError from '../ui/ListLoadError';
import SearchField from '../ui/SearchField';

const PICKER_LIMIT = 25;
const asError = (err) => (err instanceof Error ? err : new Error('Request failed'));

// Mount with key={personId}: links, the chosen memory and the typed note belong to
// one person, and a late response for the previous person must land nowhere.
export default function MemoryLinksPanel({ personId }) {
  const [links, setLinks] = useState([]);
  const [memories, setMemories] = useState([]);
  const [memoryId, setMemoryId] = useState('');
  const [note, setNote] = useState('');
  const [term, setTerm] = useState('');
  // Searching runs on Enter, not per keystroke: each search may call the embedding provider.
  const [search, setSearch] = useState('');
  const [loadingLinks, setLoadingLinks] = useState(Boolean(personId));
  const [loadingMemories, setLoadingMemories] = useState(false);
  // Each read fails on its own: a failed link read must not say "No memories linked yet",
  // nor a failed picker read render an empty picker.
  const [linksError, setLinksError] = useState(null);
  const [memoriesError, setMemoriesError] = useState(null);
  const [linksAttempt, setLinksAttempt] = useState(0);
  const [memoriesAttempt, setMemoriesAttempt] = useState(0);

  useEffect(() => {
    if (!personId) return;
    let cancelled = false;
    setLoadingLinks(true);
    setLinksError(null);
    getTribeMemoryLinks(personId, { silent: true })
      .then((result) => { if (!cancelled) setLinks(result?.links || []); })
      .catch((err) => { if (!cancelled) setLinksError(asError(err)); })
      .finally(() => { if (!cancelled) setLoadingLinks(false); });
    return () => { cancelled = true; };
  }, [personId, linksAttempt]);

  useEffect(() => {
    let cancelled = false;
    setLoadingMemories(true);
    setMemoriesError(null);
    setMemories([]);
    setMemoryId('');
    const read = search
      ? searchMemories(search, { limit: PICKER_LIMIT }, { silent: true })
      : getMemories({ limit: PICKER_LIMIT, sortBy: 'updatedAt', sortOrder: 'desc' }, { silent: true });
    read
      .then((result) => { if (!cancelled) setMemories(result?.memories || []); })
      .catch((err) => { if (!cancelled) setMemoriesError(asError(err)); })
      .finally(() => { if (!cancelled) setLoadingMemories(false); });
    return () => { cancelled = true; };
  }, [search, memoriesAttempt]);
  const loading = loadingLinks || loadingMemories;
  const retryMemories = () => setMemoriesAttempt((n) => n + 1);
  // Re-read only what failed, so a link retry never discards the chosen memory.
  const retry = () => {
    if (linksError) setLinksAttempt((n) => n + 1);
    if (memoriesError) retryMemories();
  };

  const changeTerm = (value) => {
    setTerm(value);
    if (!value.trim()) setSearch('');
  };
  const submitSearch = (event) => {
    event.preventDefault();
    const next = term.trim();
    // Re-submitting a failed search changes no state, so retry it explicitly.
    if (next === search && memoriesError) retryMemories();
    setSearch(next);
  };

  const linkMemory = async () => {
    if (!memoryId) return;
    const result = await linkTribeMemory(personId, { memoryId, note }, { silent: true }).catch((err) => {
      toast.error(err.message || 'Failed to link memory');
      return null;
    });
    if (!result) return;
    setLinks(result.links || []);
    setMemoryId('');
    setNote('');
  };

  const unlinkMemory = async (id) => {
    const result = await unlinkTribeMemory(personId, id, { silent: true }).catch((err) => {
      toast.error(err.message || 'Failed to unlink memory');
      return null;
    });
    if (!result?.success) return;
    setLinks((current) => current.filter((link) => link.memoryId !== id));
  };

  return (
    <section className="mt-4 border border-port-border bg-port-card rounded p-4">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-semibold text-white">Brain Memories</h2>
        {loading && <span className="text-xs text-gray-500">Loading</span>}
      </div>
      <div className="mt-3 grid gap-2">
        <form onSubmit={submitSearch}>
          <SearchField label="Search memories" value={term} onChange={changeTerm} placeholder="Search all memories, then press Enter" />
        </form>
        {memoriesError && <ListLoadError what={search ? 'matching memories' : 'recent memories'} error={memoriesError} onRetry={retry} retrying={loadingMemories} />}
        <select
          aria-label="Brain memory"
          value={memoryId}
          onChange={(event) => setMemoryId(event.target.value)}
          className="w-full rounded border border-port-border bg-port-bg px-3 py-2 text-sm text-white outline-hidden focus:border-port-accent"
        >
          <option value="">{search ? 'Select matching memory' : 'Select recent memory'}</option>
          {memories.map((memory) => (
            <option key={memory.id} value={memory.id}>{memory.summary || memory.id}</option>
          ))}
        </select>
        {search && !loadingMemories && !memoriesError && !memories.length && (
          <p className="text-sm text-gray-500">No memories match this search.</p>
        )}
        <input
          value={note}
          onChange={(event) => setNote(event.target.value)}
          aria-label="Why this memory matters"
          className="w-full rounded border border-port-border bg-port-bg px-3 py-2 text-sm text-white outline-hidden focus:border-port-accent"
          placeholder="Why this memory matters"
        />
        <button
          type="button"
          onClick={linkMemory}
          disabled={!memoryId}
          className="inline-flex items-center justify-center gap-2 rounded border border-port-border px-3 py-2 text-sm text-gray-300 hover:bg-port-border/40 hover:text-white disabled:opacity-50"
        >
          <Plus size={15} aria-hidden="true" />
          Link Memory
        </button>
      </div>

      <div className="mt-4 grid gap-2">
        {linksError && <ListLoadError what="linked memories" error={linksError} onRetry={retry} retrying={loadingLinks} />}
        {links.length ? links.map((link) => (
          <div key={link.memoryId} className="rounded border border-port-border bg-port-bg p-3">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm font-medium text-white line-clamp-2">{link.memory?.summary || link.memoryId}</p>
                {link.note && <p className="mt-1 text-xs text-gray-500">{link.note}</p>}
              </div>
              <button
                type="button"
                onClick={() => unlinkMemory(link.memoryId)}
                title="Unlink memory"
                aria-label="Unlink memory"
                className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center shrink-0 rounded p-1 text-gray-500 hover:text-rose-300"
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
          </div>
        )) : !linksError && !loadingLinks && (
          <p className="text-sm text-gray-500">No memories linked yet.</p>
        )}
      </div>
    </section>
  );
}
