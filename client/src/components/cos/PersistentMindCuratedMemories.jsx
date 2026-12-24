import MindInputCount, { overMindLimit } from './MindInputCount.jsx';
import { useId, useState } from 'react';
import { Database, Plus } from '../icons';
import { createPersistentMindMemory } from '../../services/apiAgents.js';
import BrailleSpinner from '../BrailleSpinner';
import Banner from '../ui/Banner';
import FormAlert from '../ui/FormAlert';

const EMPTY_MEMORY = {
  content: '', summary: '', type: 'observation', category: 'other', tags: [], importance: 0.5, protection: 'standard',
};

export default function PersistentMindCuratedMemories({ context, limits }) {
  const { data, loading, error, refetch } = context;
  const memories = data?.memories ?? [];
  if (loading && !data) return <div className="flex justify-center p-10"><BrailleSpinner text="Loading curated memories" /></div>;
  return (
    <div className="space-y-4">
      {error && <Banner tone="error" title="Curated memories unavailable">
        {error.message} <button type="button" onClick={refetch} className="rounded border border-port-border px-3 py-1.5">Retry</button>
      </Banner>}
      {data && (
        <section className="rounded border border-port-border bg-port-card p-4" aria-labelledby="mind-memory-heading">
          <div>
            <h3 id="mind-memory-heading" className="flex items-center gap-2 text-sm font-semibold text-port-text"><Database size={16} aria-hidden="true" /> Curated memories</h3>
            <p className="mt-1 text-xs text-port-text-muted">Memories created by the persistent mind and memories added here enter its bounded context automatically. Core identity and important memories survive cleanup and receive priority in bounded context. Existing memories are standard until explicitly protected; an importance score alone does not protect them.</p>
          </div>
          <MemoryCreator onCreated={refetch} limit={limits?.memory} />
          <div className="mt-3 space-y-2">
            {memories.length === 0 ? (
              <p className="rounded border border-dashed border-port-border p-4 text-center text-xs text-port-text-muted">No curated memories yet.</p>
            ) : memories.map((memory) => <MemoryDetails key={memory.id} memory={memory} />)}
          </div>
        </section>
      )}
    </div>
  );
}

function MemoryProtectionSelect({ id, value, onChange, disabled }) {
  return (
    <label htmlFor={id} className="text-xs font-medium text-port-text">
      Cleanup protection
      <select id={id} value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)} className="mt-1 block w-full rounded border border-port-border bg-port-bg px-3 py-2 text-sm font-normal text-port-text disabled:opacity-50">
        <option value="standard">Standard · eligible for cleanup</option>
        <option value="important">Important · kept during cleanup</option>
        <option value="core-identity">Core identity · kept during cleanup</option>
      </select>
    </label>
  );
}

function MemoryCreator({ onCreated, limit }) {
  const id = useId();
  const [draft, setDraft] = useState(EMPTY_MEMORY);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const create = async (event) => {
    event.preventDefault();
    if (!draft.content.trim() || saving || overMindLimit(draft.content, limit)) return;
    setSaving(true);
    setError(null);
    await createPersistentMindMemory({
      ...draft,
      content: draft.content.trim(),
      summary: draft.summary.trim() || undefined,
    }, { silent: true })
      .then(() => {
        setDraft({ ...EMPTY_MEMORY });
        return onCreated();
      })
      .catch((nextError) => setError(nextError?.message || 'Could not add the memory'))
      .finally(() => setSaving(false));
  };
  return (
    <form onSubmit={create} className="mt-3 rounded border border-port-border bg-port-bg/30 p-3">
      <label htmlFor={`${id}-content`} className="text-xs font-medium text-port-text">Add a durable memory</label>
      <div className="mt-1 flex flex-col gap-2 sm:flex-row">
        <input id={`${id}-content`} aria-invalid={Boolean(error || overMindLimit(draft.content, limit)) || undefined} aria-describedby={error ? `${id}-error` : undefined} value={draft.content} onChange={(event) => setDraft((current) => ({ ...current, content: event.target.value }))} placeholder="A stable fact, preference, decision, or context…" className="min-w-0 flex-1 rounded border border-port-border bg-port-bg px-3 py-2 text-sm text-port-text" />
        <button type="submit" disabled={saving || !draft.content.trim() || overMindLimit(draft.content, limit)} title={overMindLimit(draft.content, limit) ? 'Memory exceeds the limit or limits are unavailable' : undefined} className="flex items-center justify-center gap-2 rounded border border-port-accent px-3 py-2 text-xs font-medium text-port-accent disabled:opacity-50"><Plus size={14} aria-hidden="true" /> {saving ? 'Adding…' : 'Add memory'}</button>
      </div>
      <MindInputCount value={draft.content} limit={limit} />
      <div className="mt-3"><MemoryProtectionSelect id={`${id}-protection`} value={draft.protection} disabled={saving} onChange={(protection) => setDraft((current) => ({ ...current, protection }))} /></div>
      <FormAlert id={`${id}-error`} as="p" className="mt-2 text-xs text-port-error">{error}</FormAlert>
    </form>
  );
}

function MemoryDetails({ memory }) {
  return (
    <details className="rounded border border-port-border p-3">
      <summary className="cursor-pointer text-sm text-port-text"><span className="font-medium">{memory.summary || memory.content}</span> <span className="text-xs text-port-text-muted">· {memory.type}/{memory.category}</span>{memory.protection && memory.protection !== 'standard' && <span className="ml-2 rounded border border-port-success/40 px-2 py-0.5 text-xs text-port-success">{memory.protection === 'core-identity' ? 'Core identity' : 'Important'} · Protected</span>}</summary>
      <p className="mt-3 whitespace-pre-wrap text-sm text-port-text">{memory.content}</p>
      {memory.tags?.length > 0 && <p className="mt-2 text-xs text-port-text-muted">{memory.tags.join(', ')}</p>}
    </details>
  );
}
