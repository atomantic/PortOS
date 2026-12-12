// Shows a character limit without truncating the draft, including for auto-growing and blur-commit fields.

import { forwardRef, useId, useState } from 'react';
import { formatCount, plural } from '../../lib/formatters.js';
import AutoSizeTextarea from './AutoSizeTextarea.jsx';
import BlurCommitTextarea from './BlurCommitTextarea.jsx';

export const isTextOverLimit = (value, limit) => typeof value === 'string' && Number.isFinite(limit) && value.length > limit;

const LimitedTextarea = forwardRef(function LimitedTextarea({
  value, defaultValue, limit, requireLimit, autoSize, onCommit, onChange, onBlur, maxLength: _maxLength,
  'aria-describedby': describedBy, 'aria-invalid': invalid, ...props
}, ref) {
  const countId = useId();
  const [draft, setDraft] = useState(null);
  const text = (onCommit ? draft ?? value : value ?? draft ?? defaultValue) ?? '';
  const limitUnavailable = requireLimit && !Number.isFinite(limit);
  const over = isTextOverLimit(text, limit);
  const count = limitUnavailable || (Number.isFinite(limit) && text.length >= limit * 0.8);
  const invalidText = over || limitUnavailable;
  const Textarea = onCommit ? BlurCommitTextarea : autoSize ? AutoSizeTextarea : 'textarea';
  return (
    <span className={count ? 'block min-w-0 max-w-full' : 'contents'}>
      <Textarea
        {...props}
        {...(onCommit ? { onCommit, canCommit: next => !limitUnavailable && !isTextOverLimit(next, limit) } : {})}
        ref={ref}
        value={value}
        defaultValue={value == null ? defaultValue : undefined}
        aria-invalid={invalidText || invalid}
        aria-describedby={count ? [describedBy, countId].filter(Boolean).join(' ') : describedBy}
        onChange={event => {
          if (value == null || onCommit) setDraft(event.target.value);
          onChange?.(event);
        }}
        onBlur={event => {
          if (limitUnavailable || isTextOverLimit(event.currentTarget.value, limit)) return;
          if (onCommit) setDraft(null);
          onBlur?.(event);
        }}
      />
      {count && (
        <span id={countId} aria-hidden="true" className={`block min-w-0 max-w-full break-words text-xs ${invalidText ? 'text-port-error' : 'text-port-text-muted'}`}>
          {limitUnavailable ? 'Character limit unavailable' : `${formatCount(text.length)} / ${formatCount(limit)}`}
          {over && ` · ${plural(text.length - limit, 'character')} over the limit`}
        </span>
      )}
    </span>
  );
});

export default LimitedTextarea;
