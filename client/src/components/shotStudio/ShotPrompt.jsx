// The words one frame or clip is made from, with what they are for and why they are not saved yet.

import { useState } from 'react';
import AutoSizeTextarea from '../ui/AutoSizeTextarea.jsx';
import BlurCommitTextarea from '../ui/BlurCommitTextarea.jsx';
import InfoTooltip from '../ui/InfoTooltip';
import { ShotActions, ShotNotices } from './ShotFormParts.jsx';

const FIELD = 'block w-full min-w-0 rounded border border-port-border bg-port-bg px-2 py-1.5 text-sm text-port-text';

export const OverLimit = ({ length, limit }) => (
  <p role="alert" className="text-[11px] text-port-error">
    This prompt is {length} characters; the limit is {limit}. It is not saved until it is shorter.
  </p>
);

/**
 * `prompt` is `{ id, label, value, help?, placeholder?, rows?, disabled?, limit?, above?, notices? }`. `help` is `{ label, text }`,
 * and `above` and `notices` are `ShotNotices`. It saves in one of two ways:
 * - on blur: `onCommit(text)` gets a changed draft, then `onSave(text)` runs, also when the box closes without a blur.
 *   `onDraft(text | null)` reports what is typed until then.
 * - on a button: `onType(text)` owns the value and `actions` save or drop it.
 * Text over `limit` stays in the box and is not committed.
 */
export default function ShotPrompt({ prompt }) {
  const { id, label, help, value, placeholder, rows = 3, disabled = false, limit = null, above, notices, onCommit, onSave, onDraft, onType, actions } = prompt;
  const [draft, setDraft] = useState(null);
  const text = draft ?? value;
  const over = limit != null && text.length > limit;
  const field = { id, rows, disabled, placeholder, value, className: FIELD, 'aria-invalid': over || undefined };
  return (
    <div className="min-w-0 space-y-1">
      <ShotNotices notices={above} />
      <div className="flex items-center gap-1 text-[11px] text-port-text-muted">
        <label htmlFor={id}>{label}</label>
        {help && <InfoTooltip label={help.label} placement="below" align="start" width={280}>{help.text}</InfoTooltip>}
      </div>
      {onType ? <AutoSizeTextarea {...field} onChange={(event) => onType(event.target.value)} /> : (
        <BlurCommitTextarea {...field} flushOnUnmount canCommit={(typed) => limit == null || typed.length <= limit}
          onCommit={onCommit} onFlush={onSave} onBlur={(event) => onSave?.(event.target.value)}
          onDraftChange={(typed) => { setDraft(typed); onDraft?.(typed); }} />
      )}
      {over && <OverLimit length={text.length} limit={limit} />}
      <ShotNotices notices={notices} />
      <ShotActions actions={actions} />
    </div>
  );
}
