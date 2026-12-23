import { useId, useRef, useState } from 'react';
import { FormField } from '../../ui/FormField';
import { Save, Upload } from '../../icons';
import { plural } from '../../../lib/formatters.js';
import { LEARN_LIMITS, parseLearnCards } from '../../../../../server/lib/post/postLearnCards.js';

const FIELD_CLASS = 'w-full bg-port-bg border border-port-border rounded-lg px-3 py-2 text-port-text text-sm focus:border-port-accent focus:outline-none';
const PREVIEW_COUNT = 3;

/**
 * Paste a card list or load it from a text file, see what it will become, then
 * save. With `withTitle` it creates a deck; without, it adds cards to one.
 * `onSubmit({ title, cards })` rejects to keep the text and show the reason.
 */
export default function LearnCardForm({ withTitle = false, submitLabel, onSubmit, onCancel }) {
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const fileRef = useRef(null);
  const fileId = useId();

  const { cards, skippedLines } = parseLearnCards(text);
  const tooMany = cards.length > LEARN_LIMITS.cardsPerDeck;
  const ready = cards.length > 0 && !tooMany && (!withTitle || title.trim() !== '');

  async function handleFile(event) {
    const file = event.target.files?.[0];
    // Clearing the input lets the same file be chosen again after an edit.
    event.target.value = '';
    if (!file) return;
    const loaded = await file.text().catch(() => null);
    if (loaded === null) {
      setError(`Could not read ${file.name}.`);
      return;
    }
    setError('');
    setText(loaded);
    if (withTitle && !title.trim()) setTitle(file.name.replace(/\.[^.]+$/, '').slice(0, LEARN_LIMITS.titleChars));
  }

  async function handleSubmit(event) {
    event.preventDefault();
    if (!ready || saving) return;
    setSaving(true);
    setError('');
    const failure = await onSubmit({ title: title.trim(), cards }).then(() => null, (err) => err);
    setSaving(false);
    if (failure) {
      setError(failure.message || 'Could not save these cards.');
      return;
    }
    setText('');
    setTitle('');
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4 rounded-lg border border-port-border bg-port-card p-4">
      {withTitle && (
        <FormField label="Deck name">
          <input
            type="text"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            maxLength={LEARN_LIMITS.titleChars}
            placeholder="Example: Spanish verbs"
            className={FIELD_CLASS}
          />
        </FormField>
      )}
      <FormField label="Cards" hint="One card per line: the prompt, then a | and the answer. Two columns copied from a spreadsheet also work.">
        <textarea
          value={text}
          onChange={(event) => setText(event.target.value)}
          rows={7}
          placeholder={'capital of France | Paris\nhablar | to speak'}
          className={`${FIELD_CLASS} resize-y`}
        />
      </FormField>

      {/* Reached through the button below; the input itself is never shown. */}
      <label htmlFor={fileId} className="sr-only">Card list file</label>
      <input
        id={fileId}
        ref={fileRef}
        type="file"
        accept=".txt,.tsv,.md,text/plain,text/tab-separated-values"
        onChange={handleFile}
        tabIndex={-1}
        className="sr-only"
      />

      {text.trim() !== '' && (
        <div className="space-y-1 text-sm" aria-live="polite">
          <p className={tooMany ? 'text-port-error' : 'text-port-text-muted'}>
            {tooMany
              ? `That is ${cards.length} cards. A deck holds at most ${LEARN_LIMITS.cardsPerDeck}.`
              : `${plural(cards.length, 'card')} ready`}
          </p>
          {cards.slice(0, PREVIEW_COUNT).map((card) => (
            <p key={JSON.stringify(card)} className="break-words text-port-text">{card.prompt} → {card.answer}</p>
          ))}
          {skippedLines.length > 0 && (
            <p className="text-port-warning">
              {skippedLines.length === 1 ? 'Line' : 'Lines'} {skippedLines.slice(0, 10).join(', ')}{skippedLines.length > 10 ? ` and ${skippedLines.length - 10} more` : ''} will be left out: each needs a prompt and an answer of at most {LEARN_LIMITS.textChars} characters.
            </p>
          )}
        </div>
      )}
      {error && <p role="alert" className="text-sm text-port-error">{error}</p>}

      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={!ready || saving} className="port-btn port-btn-primary min-h-11 flex gap-1.5">
          <Save size={14} />
          {saving ? 'Saving...' : submitLabel}
        </button>
        <button type="button" onClick={() => fileRef.current?.click()} className="port-btn port-btn-secondary min-h-11 flex gap-1.5">
          <Upload size={14} />
          Choose a file
        </button>
        {onCancel && (
          <button type="button" onClick={onCancel} className="port-btn port-btn-secondary min-h-11">Cancel</button>
        )}
      </div>
    </form>
  );
}
