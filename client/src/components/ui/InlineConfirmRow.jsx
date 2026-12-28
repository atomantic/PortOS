// Asks a confirmation question in place with question, confirmText, and confirm and cancel callbacks.

import { useId, useLayoutEffect, useRef } from 'react';
import { questionTakesFocus } from '../../lib/keyboardControl.js';

// Inline "question + confirm + cancel" row for destructive actions — the
// inline-confirmation pattern PortOS prefers over a two-click-arm button or a
// window.confirm() modal. Shaped for confirm/cancel prompts, which is why these
// don't reuse <Banner> (that's "icon + content + actions" alerts).
//
// Tones pre-compose full Tailwind class names — the JIT scans for complete
// tokens, so `bg-port-${tone}/10` would NOT generate the utility. Spell it out.
// `error` for destructive confirms; `warning` for expensive-but-safe confirms
// (e.g. a long-running re-embed) where the action isn't destructive.
const TONES = {
  error: {
    wrapper: 'bg-port-error/10 border-port-error/30',
    confirm: 'bg-port-error text-port-on-error hover:bg-port-error/80',
  },
  warning: {
    wrapper: 'bg-port-warning/10 border-port-warning/30',
    confirm: 'bg-port-warning text-port-on-warning hover:bg-port-warning/80',
  },
};

// Layout variants share the same tone + button styling and differ only in the
// frame: `box` is a standalone rounded card (inline, text-xs); `separator` is a
// full-width strip with a bottom border (text-sm), used as an attached header/
// footer band above panel content. Button styling is identical across variants.
const VARIANTS = {
  box: { frame: 'p-2 border rounded', question: 'text-xs' },
  separator: { frame: 'px-4 py-2 border-b', question: 'text-sm' },
};

export default function InlineConfirmRow({
  question,
  description,
  confirmText = 'Delete',
  confirmDisabled = false,
  alternateAction,
  cancelText = 'Cancel',
  cancelDisabled = false,
  confirmTitle,
  cancelTitle,
  onConfirm,
  onCancel,
  tone = 'error',
  variant = 'box',
  className = '',
  autoFocus = false,
  dismissOnEscape = false,
  returnFocusRef,
  stacked = false,
  ...rest
}) {
  const t = TONES[tone] || TONES.error;
  const v = VARIANTS[variant] || VARIANTS.box;
  const rowRef = useRef(null);
  const openerRef = useRef(null);
  const questionId = useId();
  const descriptionId = description ? `${questionId}-details` : undefined;

  useLayoutEffect(() => {
    const row = rowRef.current;
    const doc = row.ownerDocument;
    if (!row.contains(doc.activeElement) && doc.activeElement !== doc.body) {
      openerRef.current = doc.activeElement;
    }
    return () => {
      if (!row.contains(doc.activeElement)) return;
      queueMicrotask(() => {
        if (row.isConnected || doc.activeElement !== doc.body) return;
        const opener = returnFocusRef?.current || openerRef.current;
        if (opener?.isConnected) opener.focus();
      });
    };
  }, [returnFocusRef]);

  // Opened from the keyboard, the row itself takes focus, so a screen reader says the question. Not the
  // destructive button: a held Enter must not delete anything. `autoFocus` does so after a mouse press too.
  useLayoutEffect(() => {
    if (autoFocus || questionTakesFocus()) rowRef.current?.focus();
  }, [autoFocus]);

  return (
    <div
      ref={rowRef}
      role="group"
      aria-labelledby={rest['aria-label'] ? undefined : questionId}
      aria-describedby={descriptionId}
      onKeyDown={dismissOnEscape ? (event) => {
        if (event.key !== 'Escape' || event.defaultPrevented || cancelDisabled) return;
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      } : undefined}
      tabIndex={-1}
      className={`flex flex-col items-stretch gap-2 ${stacked ? '' : 'sm:flex-row sm:items-center'} ${v.frame} ${t.wrapper} focus:outline-hidden focus:ring-2 focus:ring-port-accent ${className}`.trim()}
      {...rest}
    >
      {description ? (
        <div className="flex-1 min-w-0">
          <span id={questionId} className={`${v.question} text-port-text`}>{question}</span>
          <p id={descriptionId} className="mt-1 text-xs text-port-text-muted">{description}</p>
        </div>
      ) : (
        <span id={questionId} className={`${v.question} text-port-text flex-1 min-w-0`}>{question}</span>
      )}
      <div className={`grid grid-cols-2 gap-2 ${stacked ? '' : 'sm:flex sm:shrink-0'}`}>
        <button
          type="button"
          onClick={onConfirm}
          disabled={confirmDisabled}
          title={confirmTitle}
          className={`min-w-0 min-h-9 pointer-coarse:min-h-11 px-2 py-1 text-xs rounded transition-colors disabled:opacity-50 ${t.confirm}`}
        >
          {confirmText}
        </button>
        {alternateAction}
        <button
          type="button"
          onClick={onCancel}
          disabled={cancelDisabled}
          title={cancelTitle}
          className="min-w-0 min-h-9 pointer-coarse:min-h-11 px-2 py-1 text-xs text-port-text-muted hover:text-port-text transition-colors disabled:opacity-50"
        >
          {cancelText}
        </button>
      </div>
    </div>
  );
}
