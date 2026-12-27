// Shows an inline confirmation for pending edits with guard, question, and label.

import { useEffect, useRef, useState } from 'react';
import InlineConfirmRow from './InlineConfirmRow';
import Modal from './Modal';

// The discard confirm every `useUnsavedChangesGuard` consumer renders from
// `blocked` (#3958/#3995) — one styling contract instead of a copy per editor.
// Pass the guard straight through; it renders nothing unless a navigation is
// actually parked.
//
//   <UnsavedChangesConfirm
//     guard={routeGuard}
//     when={!saving}
//     question="Discard your unsaved changes to this song?"
//     label={`Discard unsaved changes to ${song.title}`}
//     onDiscard={discardAndExit}
//   />
//
// The question is a row in the editor. When a drawer or dialog covers the
// editor, that row could be neither seen nor focused, so the same question opens
// in a dialog above the overlay instead (#26228). Long editors and global
// navigation surfaces can explicitly request that dialog even without an inert ancestor.
//
// A page that ALSO defers a non-router exit of its own (SongBookViewer parks
// its View toggle, which only flips a search param) passes its own
// `{ blocked, reset }` built from both. Keep `reset` stable between renders: a
// new one means a new navigation was parked. Other `InlineConfirmRow` props
// (`alternateAction`, `variant`, ...) pass through.
//
// `when` (default true) is the caller's extra render gate — pass `!saving` when
// a save is in flight. The navigation stays PARKED either way; suppressing the
// row just avoids flashing a confirm for a draft that is about to settle clean
// and auto-proceed on its own. Discarding is the caller's job (only it knows
// how to reset its draft), so `onDiscard` resets state and then calls
// `guard.proceed()`.
export default function UnsavedChangesConfirm({ guard, when = true, ...question }) {
  if (!guard.blocked || !when) return null;
  return <DiscardQuestion onKeep={guard.reset} {...question} />;
}

function DiscardQuestion({ onKeep, onDiscard, label, presentation = 'inline', autoFocus = true, ...row }) {
  const markerRef = useRef(null);
  const focusRef = useRef(null);
  // null until measured. An overlay that closes in the same commit lifts its
  // `inert` in an effect cleanup, which has run by the time this effect does.
  const [covered, setCovered] = useState(null);
  const forceDialog = presentation === 'dialog';
  useEffect(() => {
    if (!forceDialog) setCovered(markerRef.current.closest('[inert]') !== null);
  }, [onKeep, forceDialog]);
  const showDialog = forceDialog || covered === true;

  const shared = { tone: 'warning', confirmText: 'Discard', cancelText: 'Keep editing', ...row, onConfirm: onDiscard, onCancel: onKeep };
  return (
    <>
      <span ref={markerRef} hidden />
      {!showDialog && covered === false && (
        <InlineConfirmRow className="shrink-0" variant="separator" {...shared} autoFocus={autoFocus} aria-label={label} />
      )}
      {showDialog && (
        <Modal open highPriority size="sm" ariaLabel={label || row.question} onClose={onKeep} initialFocusRef={focusRef} panelClassName="port-opaque-surface bg-port-card rounded-lg shadow-2xl">
          <div ref={focusRef} tabIndex={-1} className="focus:outline-hidden">
            <InlineConfirmRow {...shared} className="border-b-0!" variant="separator" stacked />
          </div>
        </Modal>
      )}
    </>
  );
}
