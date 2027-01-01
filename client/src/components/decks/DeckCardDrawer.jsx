import { useEffect, useRef, useState } from 'react';
import { BadgeCheck, Copy, Link2, Loader2, Sparkles, Star, Trash2 } from '../icons';
import Drawer from '../Drawer';
import UnsavedChangesConfirm from '../ui/UnsavedChangesConfirm';
import { cardActiveImageRef, cardApproved, composeCardRenderPrompt, deckCardAspectStyle } from '../../lib/decks';
import { copyToClipboard } from '../../lib/clipboard';
import useSwapFocus from '../../hooks/useSwapFocus.js';
import useUnsavedChangesGuard from '../../hooks/useUnsavedChangesGuard.js';

const INPUT_CLASS = 'w-full bg-port-bg border border-port-border rounded-lg px-3 py-2 text-sm text-white focus:outline-hidden focus:border-port-accent';

/**
 * Per-card editor: the subject prompt and negative (saved explicitly), the
 * composed prompt the renderer will actually send, the canon link, the render
 * history (pick a primary, drop a stale render), approval of the active
 * render, and a re-render button.
 */
export default function DeckCardDrawer({ deck, card, open, inFlight, onClose, onSave, onRender, onPreview, saving = false }) {
  const [prompt, setPrompt] = useState('');
  const [negative, setNegative] = useState('');
  const swapRef = useSwapFocus(!!card && cardApproved(card));
  const filledRef = useRef(null);
  // Opening a card fills both fields. A later change to that card (a save, or prompts generated in the
  // background) updates only a field that still holds the stored text, so typed text survives it.
  useEffect(() => {
    const stored = { id: card?.id, prompt: card?.prompt || '', negative: card?.negativePrompt || '' };
    const filled = filledRef.current;
    filledRef.current = stored;
    const sameCard = filled !== null && filled.id === stored.id;
    setPrompt((typed) => (sameCard && typed !== filled.prompt ? typed : stored.prompt));
    setNegative((typed) => (sameCard && typed !== filled.negative ? typed : stored.negative));
  }, [card?.id, card?.prompt, card?.negativePrompt]);
  // Compared trimmed because the server trims on save: a whitespace-only difference is nothing to lose.
  const dirty = !!card && (prompt.trim() !== (card.prompt || '').trim() || negative.trim() !== (card.negativePrompt || '').trim());
  // The open card is `?card=`, so Close, Back and a card switch are all navigations the guard parks.
  const leaveGuard = useUnsavedChangesGuard(dirty, { searchParam: 'card' });

  if (!card) return null;
  const discardAndLeave = () => {
    setPrompt(card.prompt || '');
    setNegative(card.negativePrompt || '');
    leaveGuard.proceed();
  };
  const composed = composeCardRenderPrompt(deck, { ...card, prompt, negativePrompt: negative });
  const refs = Array.isArray(card.imageRefs) ? card.imageRefs : [];
  const activeRef = cardActiveImageRef(card);

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={card.name}
      subtitle={card.groupLabel}
      size="md"
      closeLabel="Close card"
      closeOnEsc={!dirty && !saving}
      closeOnBackdrop={!dirty && !saving}
      beforeBody={(
        <UnsavedChangesConfirm
          guard={leaveGuard}
          when={!saving}
          question="Discard your unsaved changes to this card?"
          label={`Discard unsaved changes to ${card.name}`}
          onDiscard={discardAndLeave}
        />
      )}
    >
      <div className="p-4 space-y-4">
        {card.canonRef?.name ? (
          <p className="inline-flex items-center gap-1.5 text-xs text-gray-300 rounded border border-port-border px-2 py-1">
            <Link2 size={12} aria-hidden="true" /> Depicts <span className="text-white">{card.canonRef.name}</span> <span className="text-gray-500">({card.canonRef.kind})</span>
          </p>
        ) : null}
        {card.motif ? <p className="text-xs text-gray-500">Traditional motif: {card.motif}</p> : null}

        <div>
          <label htmlFor="deck-card-prompt" className="block text-xs text-gray-400 mb-1">Subject prompt</label>
          <textarea id="deck-card-prompt" rows={6} value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="Figures, pose, setting, symbols, the suit emblem count…" className={INPUT_CLASS} />
        </div>
        <div>
          <label htmlFor="deck-card-negative" className="block text-xs text-gray-400 mb-1">Extra negative (this card only)</label>
          <input id="deck-card-negative" value={negative} onChange={(e) => setNegative(e.target.value)} className={INPUT_CLASS} />
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={() => onSave({ prompt, negativePrompt: negative })}
            disabled={!dirty || saving}
            className="port-btn port-btn-primary min-h-[38px]"
          >
            {saving ? 'Saving…' : 'Save prompt'}
          </button>
          <button
            type="button"
            onClick={onRender}
            disabled={!prompt.trim() || dirty || !!inFlight || saving}
            title={dirty ? 'Save the prompt first' : 'Queue a render for this card'}
            className="inline-flex min-h-[38px] items-center gap-1.5 rounded border border-port-accent/40 px-3 py-2 text-sm text-port-accent hover:bg-port-accent/10 disabled:opacity-50"
          >
            {inFlight ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <Sparkles size={14} aria-hidden="true" />}
            {inFlight ? 'Rendering…' : refs.length ? 'Re-render' : 'Render'}
          </button>
        </div>

        <section className="rounded border border-port-border bg-port-bg/40 p-3 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs text-gray-400">What the renderer receives</h3>
            <button
              type="button"
              onClick={() => copyToClipboard(composed.prompt, 'Render prompt')}
              className="inline-flex min-h-[32px] items-center gap-1 rounded px-2 text-xs text-gray-400 hover:text-white"
              title="Copy the whole composed prompt"
            >
              <Copy size={12} aria-hidden="true" /> Copy
            </button>
          </div>
          <PromptPart label="Deck style" hint="from the style guide" value={composed.parts.style} />
          <PromptPart label="Layout" hint="shared by every card" value={composed.parts.layout} />
          <PromptPart label="Face orientation" hint="shared by every card" value={composed.parts.orientation} />
          <PromptPart label="Subject" hint="this card" value={composed.parts.subject} />
          <PromptPart label="Negative" value={composed.negativePrompt} tone="error" />
          <details>
            <summary className="text-xs text-gray-400 cursor-pointer">Full composed prompt</summary>
            <p className="mt-2 text-xs text-gray-300 whitespace-pre-wrap">{composed.prompt}</p>
          </details>
        </section>

        {refs.length ? (
          <section className="flex flex-wrap items-center gap-2 rounded border border-port-border p-3" aria-label="Review">
            {cardApproved(card) ? (
              <>
                <span className="inline-flex items-center gap-1.5 text-sm text-port-success"><BadgeCheck size={16} aria-hidden="true" /> Approved</span>
                <button
                  ref={swapRef}
                  type="button"
                  onClick={() => onSave({ approved: false })}
                  disabled={saving}
                  className="min-h-[38px] pointer-coarse:min-h-11 rounded border border-port-border px-3 text-sm text-gray-300 hover:text-white disabled:opacity-50"
                >
                  Withdraw approval
                </button>
              </>
            ) : (
              <>
                <button
                  ref={swapRef}
                  type="button"
                  onClick={() => onSave({ approved: true, approvalImageRef: activeRef })}
                  disabled={saving || !!inFlight}
                  className="inline-flex min-h-[38px] pointer-coarse:min-h-11 items-center gap-1.5 rounded border border-port-success/40 px-3 text-sm text-port-success hover:bg-port-success/10 disabled:opacity-50"
                >
                  <BadgeCheck size={14} aria-hidden="true" /> Approve v{refs.indexOf(activeRef) + 1}
                </button>
                <span className="text-xs text-gray-500">
                  {card.approvedImageRef ? 'A newer render is active since you approved this card.' : 'Approve the active render once it fits the deck.'}
                </span>
              </>
            )}
          </section>
        ) : null}

        <section>
          <h3 className="text-xs text-gray-400 mb-2">Renders ({refs.length})</h3>
          {refs.length ? (
            <ul className="grid grid-cols-3 gap-2 sm:grid-cols-4">
              {[...refs].reverse().map((filename) => {
                const activeRef = (card.primaryImageRef && refs.includes(card.primaryImageRef)) ? card.primaryImageRef : refs.at(-1);
                const isPrimary = filename === activeRef;
                const versionNum = refs.indexOf(filename) + 1;
                return (
                  <li key={filename} className="space-y-1">
                    <button type="button" onClick={() => onPreview(filename)} className="block w-full" title={`Open v${versionNum} preview`}>
                      <img
                        src={`/data/images/${encodeURIComponent(filename)}`}
                        alt={`${card.name} v${versionNum} render`}
                        style={deckCardAspectStyle(deck)}
                        className={`w-full object-contain bg-port-bg border ${isPrimary ? 'border-port-accent' : 'border-port-border'}`}
                      />
                    </button>
                    <div className="flex items-center justify-between gap-1 text-[11px]">
                      <span className="font-mono text-gray-400">v{versionNum}</span>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => onSave({ primaryImageRef: filename })}
                          disabled={isPrimary || saving}
                          className={`pointer-coarse:min-h-11 pointer-coarse:min-w-11 min-h-[32px] min-w-[32px] inline-flex items-center justify-center rounded ${isPrimary ? 'text-port-accent' : 'text-gray-500 hover:text-white'}`}
                          aria-label={isPrimary ? `v${versionNum} is active` : `Set v${versionNum} as active`}
                          title={isPrimary ? `v${versionNum} is active` : `Set v${versionNum} as active`}
                        >
                          <Star size={13} fill={isPrimary ? 'currentColor' : 'none'} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          onClick={() => onSave({ imageRefs: refs.filter((f) => f !== filename) })}
                          disabled={saving}
                          className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 min-h-[32px] min-w-[32px] inline-flex items-center justify-center rounded text-gray-500 hover:text-port-error"
                          aria-label={`Remove v${versionNum} from card`}
                          title="Remove from card (the gallery keeps the image)"
                        >
                          <Trash2 size={13} aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="text-xs text-gray-600">Nothing rendered yet.</p>
          )}
        </section>
        {card.render?.status === 'failed' && card.render.error ? (
          <p className="text-xs text-port-error">Last render failed: {card.render.error}</p>
        ) : null}
      </div>
    </Drawer>
  );
}

/**
 * One read-only clause of the composed render prompt. Empty clauses still
 * render their label — "Deck style: —" is the answer to "why does my card
 * look nothing like the deck?", and hiding the row hides the answer.
 */
function PromptPart({ label, hint, value, tone }) {
  return (
    <div>
      <p className="text-[11px] uppercase tracking-wide text-gray-500">
        {label}{hint ? <span className="normal-case tracking-normal text-gray-600"> · {hint}</span> : null}
      </p>
      <p className={`text-xs whitespace-pre-wrap ${value ? (tone === 'error' ? 'text-port-error/80' : 'text-gray-300') : 'text-gray-600'}`}>
        {value || '—'}
      </p>
    </div>
  );
}
