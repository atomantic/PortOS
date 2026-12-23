/**
 * AI writer for a board game: the designer's request in, curated proposals out (components, rulebook sections or a rules spec).
 *
 * Request, progress and proposals live in the page's `writer` slot, so they
 * survive this panel unmounting on a filter, gallery or tab change.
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
import InlineConfirmRow from '../ui/InlineConfirmRow';
import { TABLETOP_LIMITS, tabletopKindLabel, tabletopKindPluralLabel } from '../../lib/tabletop.js';
import { previewTabletopWriter, runTabletopWriter } from '../../services/apiTabletop.js';

const silent = { silent: true };

export default function TabletopWriterPanel({ game, target, kind = null, placeholder, onAdd, writer, confirmReplace = false }) {
  const { request, running, preview, result, kept, adding, update } = writer;
  const [confirmingLoad, setConfirmingLoad] = useState(false);
  const inputId = `tabletop-writer-${target}`;
  const overLimit = isTextOverLimit(request, TABLETOP_LIMITS.WRITER_REQUEST_MAX);
  const body = () => ({ target, ...(kind ? { kind } : {}), request: request.trim() });

  // A preview is shown only while it still matches what Draft would send.
  const previewIsCurrent = preview && preview.kind === kind && preview.request === request.trim() && preview.updatedAt === game.updatedAt;
  // Nothing is left to replace once the rules are saved or put back.
  if (confirmingLoad && !confirmReplace) setConfirmingLoad(false);
  const discard = () => {
    setConfirmingLoad(false);
    update({ result: null });
  };
  const loadRules = () => {
    onAdd(result);
    discard();
  };

  const showPrompt = async () => {
    const sent = { kind, request: request.trim(), updatedAt: game.updatedAt };
    const next = await previewTabletopWriter(game.id, body(), silent).catch((err) => {
      toast.error(err.message);
      return null;
    });
    if (next) update({ preview: { ...next, ...sent } });
  };

  const draft = async (event) => {
    event.preventDefault();
    if (running || !request.trim() || overLimit) return;
    update({ running: true });
    const sent = request.trim();
    const next = await runTabletopWriter(game.id, body(), silent).catch((err) => {
      toast.error(`Writer failed: ${err.message}`);
      return null;
    });
    if (!next) {
      update({ running: false });
      return;
    }
    const proposals = next.components || next.sections || [];
    update({ running: false, preview: null, result: { ...next, request: sent }, kept: new Set(proposals.map((_, i) => i)) });
    if (!next.rules && !proposals.length) toast.error('The writer returned no usable proposals — try rephrasing the request.');
  };

  const items = result ? (result.components || result.sections || []) : [];
  const toggle = (i) => update((slot) => {
    const next = new Set(slot.kept);
    if (next.has(i)) next.delete(i); else next.add(i);
    return { kept: next };
  });

  const addSelected = async () => {
    const selected = items.filter((_, i) => kept.has(i));
    if (!selected.length) return;
    update({ adding: true });
    const ok = await onAdd(selected);
    update((slot) => ({ adding: false, ...(ok && slot.result === result ? { result: null, kept: new Set() } : {}) }));
  };

  return (
    <section className="space-y-3 rounded-xl border border-port-border bg-port-card p-4" aria-label="AI writer">
      <form onSubmit={draft} className="space-y-2">
        <label htmlFor={inputId} className="block text-sm font-medium text-white">
          Draft with AI{kind ? ` — ${tabletopKindPluralLabel(kind, game.format).toLowerCase()}` : ''}
        </label>
        <LimitedTextarea
          id={inputId}
          value={request}
          onChange={(e) => update({ request: e.target.value })}
          limit={TABLETOP_LIMITS.WRITER_REQUEST_MAX}
          rows={3}
          placeholder={placeholder}
          className="w-full rounded-lg border border-port-border bg-port-bg px-3 py-2 text-sm text-white"
        />
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="submit"
            disabled={running || !request.trim() || overLimit}
            className="port-btn port-btn-primary min-h-[44px] gap-2"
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

      {previewIsCurrent ? (
        <div className="text-xs">
          <SentPromptPanel prompt={preview.request} sentPrompt={preview.sentPrompt} additions={preview.promptAdditions} asWrittenText="Will be sent exactly as written." />
        </div>
      ) : null}

      {result?.rules ? (
        <div className="space-y-2 border-t border-port-border pt-3">
          <div className="text-xs">
            <SentPromptPanel prompt={result.request} sentPrompt={result.sentPrompt} additions={result.promptAdditions} />
          </div>
          <p className="text-xs text-gray-400">
            Rules spec from {result.llm?.providerId}{result.llm?.model ? ` · ${result.llm.model}` : ''}:{' '}
            {result.valid ? 'well-formed' : 'not well-formed'}, {result.issues.length} issue{result.issues.length === 1 ? '' : 's'}.
            Loading it replaces the editor's unsaved text; nothing is saved until you press Save.
          </p>
          {confirmingLoad ? (
            <InlineConfirmRow
              question="Replace your unsaved rules with this proposal?"
              confirmText="Replace"
              onConfirm={loadRules}
              onCancel={() => setConfirmingLoad(false)}
            />
          ) : null}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => (confirmReplace ? setConfirmingLoad(true) : loadRules())}
              className="port-btn port-btn-primary min-h-[44px]"
            >
              Load into editor
            </button>
            <button
              type="button"
              onClick={discard}
              className="inline-flex min-h-[44px] items-center rounded-lg border border-port-border px-3 py-2 text-sm text-gray-300 hover:text-white"
            >
              Discard
            </button>
          </div>
        </div>
      ) : result ? (
        <div className="space-y-2 border-t border-port-border pt-3">
          <div className="text-xs">
            <SentPromptPanel prompt={result.request} sentPrompt={result.sentPrompt} additions={result.promptAdditions} />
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
                          {tabletopKindLabel(item.kind, game.format)}{item.group ? ` · ${item.group}` : ''} · ×{item.quantity}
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
              className="port-btn port-btn-primary min-h-[44px]"
            >
              {adding ? 'Adding…' : `Add ${kept.size} selected`}
            </button>
            <button
              type="button"
              onClick={discard}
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
