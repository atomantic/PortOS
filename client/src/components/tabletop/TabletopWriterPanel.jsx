/**
 * AI writer for a board game: the designer's request in, curated proposals out (components, rulebook sections or a rules spec).
 *
 * The writer runs only when the designer presses Draft, on the game's writer
 * model pin (Overview → Generation). "Show prompt" fetches the exact text the
 * server would send from the same builder the run uses, with every added
 * block as a chip. Proposals are not saved until the designer keeps them: each
 * is checked by default and "Add selected" sends only the kept ones through
 * the normal create route as drafts. A rules spec is one proposal: it shows
 * its issues and "Load into editor" hands it to the rules editor unsaved.
 */

import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import { useState } from 'react';
import { Sparkles } from '../icons';
import SentPromptPanel from '../media/SentPromptPanel';
import toast from '../ui/Toast';
import { TABLETOP_COMPONENT_KIND_LABELS, TABLETOP_LIMITS } from '../../lib/tabletop.js';
import useMounted from '../../hooks/useMounted.js';
import { previewTabletopWriter, runTabletopWriter } from '../../services/apiTabletop.js';

const silent = { silent: true };

export default function TabletopWriterPanel({ game, target, kind = null, placeholder, onAdd }) {
  const [request, setRequest] = useState('');
  const [running, setRunning] = useState(false);
  const [preview, setPreview] = useState(null);
  const [result, setResult] = useState(null);
  const [kept, setKept] = useState(() => new Set());
  const [adding, setAdding] = useState(false);
  const mountedRef = useMounted();
  const inputId = `tabletop-writer-${target}`;
  const overLimit = isTextOverLimit(request, TABLETOP_LIMITS.WRITER_REQUEST_MAX);
  const body = () => ({ target, ...(kind ? { kind } : {}), request: request.trim() });

  const showPrompt = async () => {
    const next = await previewTabletopWriter(game.id, body(), silent).catch((err) => {
      if (mountedRef.current) toast.error(err.message);
      return null;
    });
    if (mountedRef.current && next) setPreview(next);
  };

  const draft = async (event) => {
    event.preventDefault();
    if (running || !request.trim() || overLimit) return;
    setRunning(true);
    const next = await runTabletopWriter(game.id, body(), silent).catch((err) => {
      if (mountedRef.current) toast.error(`Writer failed: ${err.message}`);
      return null;
    });
    if (!mountedRef.current) return;
    setRunning(false);
    if (!next) return;
    const items = next.components || next.sections || [];
    setResult(next);
    setPreview(null);
    setKept(new Set(items.map((_, i) => i)));
    if (!next.rules && !items.length) toast.error('The writer returned no usable proposals — try rephrasing the request.');
  };

  const items = result ? (result.components || result.sections || []) : [];
  const toggle = (i) => setKept((prev) => {
    const next = new Set(prev);
    if (next.has(i)) next.delete(i); else next.add(i);
    return next;
  });

  const addSelected = async () => {
    const selected = items.filter((_, i) => kept.has(i));
    if (!selected.length) return;
    setAdding(true);
    const ok = await onAdd(selected);
    setAdding(false);
    if (ok) {
      setResult(null);
      setKept(new Set());
    }
  };

  return (
    <section className="space-y-3 rounded-xl border border-port-border bg-port-card p-4" aria-label="AI writer">
      <form onSubmit={draft} className="space-y-2">
        <label htmlFor={inputId} className="block text-sm font-medium text-white">
          Draft with AI{kind ? ` — ${TABLETOP_COMPONENT_KIND_LABELS[kind].toLowerCase()}s` : ''}
        </label>
        <LimitedTextarea
          id={inputId}
          value={request}
          onChange={(e) => setRequest(e.target.value)}
          limit={TABLETOP_LIMITS.WRITER_REQUEST_MAX}
          rows={3}
          placeholder={placeholder}
          className="w-full rounded-lg border border-port-border bg-port-bg px-3 py-2 text-sm text-white"
        />
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="submit"
            disabled={running || !request.trim() || overLimit}
            className="inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-port-accent px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
          >
            <Sparkles className="h-4 w-4" aria-hidden="true" />
            {running ? 'Drafting…' : 'Draft'}
          </button>
          <button
            type="button"
            onClick={showPrompt}
            disabled={running || !request.trim() || overLimit}
            className="inline-flex min-h-[44px] items-center rounded-lg border border-port-border px-3 py-2 text-sm text-gray-300 hover:border-port-accent hover:text-white disabled:opacity-50"
          >
            Show prompt
          </button>
          <span className="text-xs text-gray-500">Uses the writer model from Overview → Generation.</span>
        </div>
      </form>

      {preview ? (
        <div className="text-xs">
          <SentPromptPanel prompt={request} sentPrompt={preview.sentPrompt} additions={preview.promptAdditions} asWrittenText="Will be sent exactly as written." />
        </div>
      ) : null}

      {result?.rules ? (
        <div className="space-y-2 border-t border-port-border pt-3">
          <div className="text-xs">
            <SentPromptPanel prompt={request} sentPrompt={result.sentPrompt} additions={result.promptAdditions} />
          </div>
          <p className="text-xs text-gray-400">
            Rules spec from {result.llm?.providerId}{result.llm?.model ? ` · ${result.llm.model}` : ''}:{' '}
            {result.valid ? 'well-formed' : 'not well-formed'}, {result.issues.length} issue{result.issues.length === 1 ? '' : 's'}.
            Loading it replaces the editor's unsaved text; nothing is saved until you press Save.
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => { onAdd(result); setResult(null); }}
              className="inline-flex min-h-[44px] items-center rounded-lg bg-port-accent px-4 py-2 text-sm font-medium text-white"
            >
              Load into editor
            </button>
            <button
              type="button"
              onClick={() => setResult(null)}
              className="inline-flex min-h-[44px] items-center rounded-lg border border-port-border px-3 py-2 text-sm text-gray-300 hover:text-white"
            >
              Discard
            </button>
          </div>
        </div>
      ) : result ? (
        <div className="space-y-2 border-t border-port-border pt-3">
          <div className="text-xs">
            <SentPromptPanel prompt={request} sentPrompt={result.sentPrompt} additions={result.promptAdditions} />
          </div>
          <p className="text-xs text-gray-400">
            {items.length} proposal{items.length === 1 ? '' : 's'} from {result.llm?.providerId}{result.llm?.model ? ` · ${result.llm.model}` : ''}. Untick any you don't want.
          </p>
          <ul className="space-y-2">
            {items.map((item, i) => (
              <li key={`${i}-${item.name || item.title}`} className="flex gap-3 rounded-lg border border-port-border bg-port-bg p-3">
                <input
                  id={`${inputId}-keep-${i}`}
                  type="checkbox"
                  checked={kept.has(i)}
                  onChange={() => toggle(i)}
                  className="mt-1 h-5 w-5 shrink-0"
                />
                <label htmlFor={`${inputId}-keep-${i}`} className="min-w-0 flex-1 cursor-pointer text-sm">
                  {item.title ? (
                    <>
                      <span className="block font-medium text-white break-words">{item.title}</span>
                      <span className="mt-1 block whitespace-pre-wrap text-gray-400 line-clamp-6 break-words">{item.body}</span>
                    </>
                  ) : (
                    <>
                      <span className="block font-medium text-white break-words">
                        {item.name}
                        <span className="ml-2 text-xs font-normal text-gray-400">
                          {TABLETOP_COMPONENT_KIND_LABELS[item.kind]}{item.group ? ` · ${item.group}` : ''} · ×{item.quantity}
                          {item.size ? ` · ${item.size.widthMm}×${item.size.heightMm}mm` : ''}
                        </span>
                      </span>
                      {item.text ? <span className="mt-1 block whitespace-pre-wrap text-gray-300 break-words">{item.text}</span> : null}
                      {item.prompt ? <span className="mt-1 block text-xs text-gray-500 break-words">Art: {item.prompt}</span> : null}
                    </>
                  )}
                </label>
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={addSelected}
              disabled={adding || kept.size === 0}
              className="inline-flex min-h-[44px] items-center rounded-lg bg-port-accent px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
            >
              {adding ? 'Adding…' : `Add ${kept.size} selected`}
            </button>
            <button
              type="button"
              onClick={() => setResult(null)}
              className="inline-flex min-h-[44px] items-center rounded-lg border border-port-border px-3 py-2 text-sm text-gray-300 hover:text-white"
            >
              Discard
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
