/** One line of the aesthetic memory, and the editor that opens under it. */
import { useEffect, useId, useRef, useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { Pin, PinOff, ThumbsDown, ThumbsUp, Trash2 } from '../../icons';
import AutoSizeTextarea from '../../ui/AutoSizeTextarea';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair';
import useAsyncAction from '../../../hooks/useAsyncAction';
import useSwapFocus from '../../../hooks/useSwapFocus.js';
import { formatDateShort } from '../../../lib/formatters';

export const MEMORY_DOMAINS = [
  { id: 'any', label: 'Everything' },
  { id: 'image', label: 'Images' },
  { id: 'video', label: 'Video' },
  { id: 'music', label: 'Music' },
  { id: 'text', label: 'Writing' },
];
export const KINDS = {
  like: { label: 'Like', Icon: ThumbsUp, tone: 'text-port-success' },
  dislike: { label: 'Avoid', Icon: ThumbsDown, tone: 'text-port-error' },
};
const MAX_CHARS = 300;

/** The choices an entry was learned from, each with a link where one exists. */
export function TasteEvidence({ evidence }) {
  return (
    <ul className="space-y-1.5">
      {evidence.map(({ key, link, at, label }) => (
        <li key={key} className="flex gap-3 text-xs">
          <span className="min-w-0 flex-1 truncate">
            {link ? <Link to={link} className="text-port-accent hover:underline">{label || key}</Link> : <span className="text-port-text-muted">{label || key}</span>}
          </span>
          {at && <span className="shrink-0 text-port-text-muted">{formatDateShort(at)}</span>}
        </li>
      ))}
    </ul>
  );
}

/** Text, like or avoid, and domain. `onSave` gets all three. `onTextChanged(textId, changed)` says whether typed text is unsaved. */
export function TasteEntryEditor({ entry = { kind: 'like', domain: 'any', text: '' }, saveLabel = 'Save', autoFocus = false, textId, onTextChanged, onSave, onCancel, children }) {
  const id = useId();
  const [draft, setDraft] = useState({ kind: entry.kind, domain: entry.domain, text: entry.text });
  const [save, saving] = useAsyncAction(() => onSave({ ...draft, text: draft.text.trim() }));
  const change = (patch) => setDraft((current) => ({ ...current, ...patch }));
  const unchanged = ['kind', 'domain', 'text'].every((field) => draft[field] === entry[field]);
  const changed = !saving && draft.text.trim() !== entry.text.trim();
  useEffect(() => {
    if (!changed) return undefined;
    onTextChanged(textId, true);
    return () => onTextChanged(textId, false);
  }, [changed, textId, onTextChanged]);
  const tooLong = draft.text.trim().length > MAX_CHARS;

  return (
    <form className="space-y-3 rounded-lg border border-port-border bg-port-bg p-3" onSubmit={(event) => { event.preventDefault(); save(); }}>
      <label htmlFor={id} className="sr-only">What you like or avoid</label>
      <AutoSizeTextarea id={id} value={draft.text} rows={2} autoFocus={autoFocus}
        onChange={(event) => change({ text: event.target.value })}
        placeholder="Soft handheld 16mm, the camera low and close"
        className="w-full rounded border border-port-border bg-port-card px-3 py-2 text-base text-port-text sm:text-sm" />
      {/* The count changes with every key, so only the advice is announced. */}
      {tooLong && <p role="status" className="text-xs text-port-error"><span aria-hidden="true">{draft.text.trim().length} of {MAX_CHARS} characters. </span>Too long. Split it into two entries.</p>}
      <div className="flex flex-wrap items-center gap-2">
        <div role="group" aria-label="Like or avoid" className="flex overflow-hidden rounded border border-port-border">
          {Object.entries(KINDS).map(([kind, { label, Icon, tone }]) => (
            <button key={kind} type="button" aria-pressed={draft.kind === kind} onClick={() => change({ kind })}
              className={`flex min-h-[40px] items-center gap-1.5 px-3 text-sm ${draft.kind === kind ? 'bg-port-border/60 text-port-text' : 'text-port-text-muted hover:text-port-text'}`}>
              <Icon size={14} className={draft.kind === kind ? tone : ''} aria-hidden="true" /> {label}
            </button>
          ))}
        </div>
        <select aria-label="Applies to" value={draft.domain} onChange={(event) => change({ domain: event.target.value })}
          className="min-h-[40px] rounded border border-port-border bg-port-card px-2 text-base text-port-text sm:text-sm">
          {MEMORY_DOMAINS.map(({ id: domain, label }) => <option key={domain} value={domain}>{label}</option>)}
        </select>
        <div className="ml-auto flex gap-2">
          {onCancel && <button type="button" className="port-btn port-btn-secondary min-h-[40px]" onClick={onCancel}>Cancel</button>}
          <button type="submit" className="port-btn port-btn-tint min-h-[40px]" disabled={saving || unchanged || tooLong || draft.text.trim().length < 3}>
            {saveLabel}
          </button>
        </div>
      </div>
      {children}
    </form>
  );
}

const origin = (entry) => {
  if (entry.source === 'owner') return 'You wrote or changed this. PortOS never changes it.';
  if (entry.confidence === 1) return 'A guess so far, from these choices:';
  return 'Learned from these choices:';
};

export function TasteEntryRow({ entry, unused = false, open, onToggle, onClose, onTextChanged, onSave, onDelete }) {
  const { Icon, label, tone } = KINDS[entry.kind] || KINDS.like;
  const panelId = useId();
  const deleteRef = useRef(null);
  const toggleRef = useSwapFocus(open);
  const [confirming, setConfirming] = useState(false);
  const [pin, pinning] = useAsyncAction(() => onSave({ pinned: !entry.pinned }));
  const [remove, removing] = useAsyncAction(onDelete);

  return (
    <li className="border-b border-port-border/50 last:border-0">
      <button ref={toggleRef} type="button" aria-expanded={open} aria-controls={open ? panelId : undefined} onClick={onToggle}
        className="flex min-h-[44px] w-full items-start gap-3 py-2.5 text-left text-sm text-port-text hover:text-port-accent">
        <Icon size={15} className={`mt-0.5 shrink-0 ${tone}`} aria-label={label} />
        <span className="min-w-0 flex-1 break-words leading-relaxed">{entry.text}</span>
        {entry.confidence === 1 && entry.source !== 'owner' && <span className="mt-0.5 shrink-0 text-xs text-port-text-muted">guess</span>}
        {unused && <span className="mt-0.5 shrink-0 text-xs text-port-warning">Not used: no room</span>}
        {entry.pinned && <Pin size={13} className="mt-1 shrink-0 text-port-text-muted" aria-label="Pinned" />}
      </button>
      {open && (
        <div id={panelId} className="pb-3">
          <TasteEntryEditor entry={entry} textId={entry.id} onTextChanged={onTextChanged} onSave={async (draft) => { await onSave(draft); onClose(); }} onCancel={onClose}>
            {(entry.source === 'owner' || entry.evidence?.length > 0) && (
              <div className="space-y-2 border-t border-port-border pt-3">
                <p className="text-xs text-port-text-muted">{origin(entry)}</p>
                {entry.evidence?.length > 0 && <TasteEvidence evidence={entry.evidence} />}
              </div>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-port-border pt-2">
              <button type="button" onClick={pin} disabled={pinning} className="flex min-h-[40px] items-center gap-1.5 text-sm text-port-text-muted hover:text-port-text">
                {entry.pinned ? <><PinOff size={14} aria-hidden="true" /> Unpin</> : <><Pin size={14} aria-hidden="true" /> Pin so it never changes</>}
              </button>
              {confirming
                ? <ConfirmButtonPair prompt="Delete this?" onConfirm={remove} onCancel={() => setConfirming(false)} busy={removing} returnFocusRef={deleteRef} responsiveTouchTargets />
                : (
                  <button ref={deleteRef} type="button" onClick={() => setConfirming(true)} className="flex min-h-[40px] items-center gap-1.5 text-sm text-port-text-muted hover:text-port-error">
                    <Trash2 size={14} aria-hidden="true" /> Delete
                  </button>
                )}
            </div>
          </TasteEntryEditor>
        </div>
      )}
    </li>
  );
}
