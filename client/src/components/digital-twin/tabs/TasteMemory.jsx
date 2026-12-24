/**
 * The aesthetic memory: what the user likes and avoids, by domain, with the open questions first.
 *
 * Opening an entry shows its editor and the choices it was learned from, so the
 * list itself stays plain text.
 */
import { useState } from 'react';
import { Plus, Sparkles } from '../../icons';
import BrailleSpinner from '../../BrailleSpinner';
import ListLoadError from '../../ui/ListLoadError';
import { useSocketResource } from '../../../hooks/useSocketResource';
import useAsyncAction from '../../../hooks/useAsyncAction';
import useSwapFocus from '../../../hooks/useSwapFocus.js';
import useDefaultModel, { defaultModelSelection } from '../../../hooks/useDefaultModel';
import { pickedSelection } from '../../../lib/providers/providerModels';
import { addTasteEntry, deleteTasteEntry, getTasteMemory, learnTasteMemory, updateTasteEntry } from '../../../services/apiDigitalTwin.js';
import { formatDateShort, plural } from '../../../lib/formatters';
import { MEMORY_DOMAINS, TasteEntryEditor, TasteEntryRow } from './TasteMemoryEntry';
import TasteMemoryQuestion from './TasteMemoryQuestion';
import TasteMemoryLearning from './TasteMemoryLearning';

const EVENTS = ['digital-twin:changed'];
const readMemory = ({ signal }) => getTasteMemory({ silent: true, signal });
const silent = { silent: true };

const pinnedThenLikes = (a, b) => Number(b.pinned) - Number(a.pinned)
  || (a.kind === b.kind ? 0 : a.kind === 'like' ? -1 : 1)
  || b.confidence - a.confidence;

function describeRun({ learning, lastRun }) {
  if (learning || !lastRun) return null;
  if (lastRun.status === 'failed') return { failed: true, text: `The last run changed nothing. ${lastRun.error || ''}` };
  if (lastRun.status === 'too-few') return { text: `${plural(lastRun.newReactions, 'new choice')} since the last run. Learning needs at least 5.` };
  const { added = 0, updated = 0, retired = 0, asked = 0 } = lastRun.counts || {};
  const changes = [added && `${added} added`, updated && `${updated} changed`, retired && `${retired} removed`, asked && plural(asked, 'question')].filter(Boolean);
  return { text: `Learned on ${formatDateShort(lastRun.at)} from ${plural(lastRun.newReactions, 'new choice')}: ${changes.join(', ') || 'nothing new'}.` };
}

export default function TasteMemory({ onChanged, changedTexts, onTextChanged, onLeave, exitConfirm }) {
  const { data, error, loading, refetch, updateData } = useSocketResource(readMemory, { events: EVENTS });
  const [adding, setAdding] = useState(false);
  const addRef = useSwapFocus(adding);
  const [openId, setOpenId] = useState(null);
  // One entry is open at a time, so this closes the open one. Its typed text is dropped only after a question.
  const toggleEntry = (id) => {
    const toggle = () => setOpenId(openId === id ? null : id);
    if (changedTexts.includes(openId)) onLeave(toggle);
    else toggle();
  };
  const selection = defaultModelSelection(useDefaultModel());
  const [learn, starting] = useAsyncAction(async () => {
    await learnTasteMemory(pickedSelection(selection), silent);
    updateData((current) => ({ ...current, learning: true }));
  });

  const setEntries = (change) => {
    updateData((current) => ({ ...current, entries: change(current.entries) }));
    onChanged?.();
  };
  const add = async (entry) => {
    const saved = await addTasteEntry(entry, silent);
    setEntries((entries) => [...entries.filter(({ id }) => id !== saved.id), saved]);
    setAdding(false);
  };
  // A change to an entry also answers the questions about it, and an answer can come back as the entry it was about.
  const save = async (id, patch) => {
    const saved = await updateTasteEntry(id, patch, silent);
    setEntries((entries) => entries.filter((entry) => entry.about !== saved.id && (entry.id !== id || id === saved.id))
      .map((entry) => (entry.id === saved.id ? saved : entry)));
  };
  const remove = async (id) => {
    await deleteTasteEntry(id, silent);
    setEntries((entries) => entries.filter((entry) => entry.id !== id && entry.about !== id));
  };

  const entries = data?.entries || [];
  const questions = entries.filter(({ kind }) => kind === 'question');
  const stated = entries.filter(({ kind }) => kind !== 'question');
  const groups = MEMORY_DOMAINS.map(({ id, label }) => ({
    id, label, entries: stated.filter(({ domain }) => domain === id || (id === 'any' && !MEMORY_DOMAINS.some((known) => known.id === domain))).sort(pinnedThenLikes),
  })).filter((group) => group.entries.length > 0);
  // An answer can become an entry: the first of two equally near targets gets focus.
  const questionsRef = useSwapFocus(questions.length);
  const entriesRef = useSwapFocus(stated.map(({ id, domain }) => `${id} ${domain}`).join());
  const run = data && describeRun(data);
  const busy = starting || data?.learning;

  return (
    <section aria-labelledby="taste-memory-heading" className="rounded-lg border border-port-border bg-port-card p-4 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 max-w-2xl">
          <h2 ref={questions.length === 0 ? questionsRef : undefined} id="taste-memory-heading" className="text-base font-semibold text-port-text">What you like and avoid</h2>
          <p className="mt-1 text-sm text-port-text-muted">PortOS reads this before it makes an image, a video, a song or a story for you.</p>
        </div>
        {data && (
          <div className="flex flex-wrap gap-2">
            <button ref={addRef} type="button" className="port-btn port-btn-secondary min-h-[44px]" onClick={() => setAdding(true)} disabled={adding}>
              <Plus size={15} aria-hidden="true" /> Add
            </button>
            <button type="button" className="port-btn port-btn-tint min-h-[44px]" onClick={learn} disabled={busy}>
              {busy ? <BrailleSpinner text="Learning" /> : <><Sparkles size={15} aria-hidden="true" /> Learn now</>}
            </button>
          </div>
        )}
      </div>

      {exitConfirm}

      {loading && !data && <BrailleSpinner text="Reading your taste" />}
      {error && !data && <ListLoadError className="mt-3" what="your taste" error={error} onRetry={refetch} />}

      {data && (
        <>
          {adding && (
            <div className="mt-4">
              <TasteEntryEditor autoFocus saveLabel="Add" textId="new" onTextChanged={onTextChanged} onSave={add} onCancel={() => setAdding(false)} />
            </div>
          )}
          {questions.length > 0 && (
            <div ref={questionsRef} role="group" aria-label="Open questions" className="mt-5 space-y-3">
              {questions.map((question) => (
                <TasteMemoryQuestion key={question.id} question={question} about={stated.find(({ id }) => id === question.about)}
                  onTextChanged={onTextChanged} onAnswer={(answer) => save(question.id, answer)} onDismiss={() => remove(question.id)} onRemoveAbout={() => remove(question.about)} />
              ))}
            </div>
          )}
          {groups.length > 0 ? (
            <div ref={entriesRef} role="group" aria-label="Likes and things to avoid" className="mt-6 gap-x-10 lg:columns-2">
              {groups.map((group) => (
                <div key={group.id} className="mb-6 min-w-0 break-inside-avoid">
                  <h3 className="border-b border-port-border pb-2 text-sm font-medium text-port-text-muted">{group.label}</h3>
                  <ul>
                    {group.entries.map((entry) => (
                      <TasteEntryRow key={entry.id} entry={entry} unused={data.unusedIds?.includes(entry.id)} open={openId === entry.id}
                        onToggle={() => toggleEntry(entry.id)} onClose={() => setOpenId(null)} onTextChanged={onTextChanged}
                        onSave={(patch) => save(entry.id, patch)} onDelete={() => remove(entry.id)} />
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          ) : !adding && (
            <p ref={entriesRef} className="mt-5 max-w-2xl text-sm text-port-text-muted">
              Nothing here yet. Learn now reads your ratings, mood boards and picks once and writes down what they have in common. You can also add something yourself.
            </p>
          )}
          <div className="mt-4 border-t border-port-border pt-3">
            {run?.failed && <p role="alert" className="text-sm text-port-error">{run.text}</p>}
            {/* Stays on the page: a live region is read out only when its text changes. */}
            <p role="status" className="text-sm text-port-text-muted">{run && !run.failed ? run.text : ''}</p>
            <TasteMemoryLearning data={data} selection={selection} onSaved={(settings) => updateData((current) => ({ ...current, settings }))} />
          </div>
        </>
      )}
    </section>
  );
}
