/**
 * Shared modal for open, onClose, and children with backdrop and Escape handling.
 *
 * The wrapped component owns its own header / footer / form chrome; Modal only
 * owns the outer backdrop and the dialog panel container.
 *
 * Sizing presets: sm max-w-md, md max-w-lg (default), lg max-w-2xl, xl max-w-3xl,
 * '2xl' max-w-4xl, '3xl' max-w-6xl, none (caller owns sizing via panelClassName).
 *
 * Opt-in flags:
 *   closeOnBackdrop=false   long forms where an accidental overlay click would
 *                           lose typed state.
 *   closeOnEsc=false        Modal still registers in the Esc stack as the
 *                           top-most layer so Esc is blocked (no fallthrough to
 *                           underlying modals); it just doesn't dispatch a close.
 *   onEsc                   Esc on the top-most modal invokes `onEsc` instead of
 *                           `onClose` (e.g. cancel an inline mode without
 *                           closing the editor).
 *   highPriority           keep the backdrop and keyboard ownership above other overlays.
 *   align='top'             top-anchored panel.
 *   usePortal=false         render in place instead of escaping stacking-context ancestors.
 *
 * Height: the panel is clamped to the *visible* viewport by Modal itself —
 * `max-h-dvh-cap` (index.css) minus a per-align `--dvh-inset`. Call sites must
 * NOT pass their own `max-h-[NNvh]` in `panelClassName`, nor on a content card
 * wrapping their children (put the card classes on `panelClassName`): the
 * overlay is `fixed inset-0` (the small viewport on iOS Safari) and centres with
 * `items-center`, so a panel taller than the overlay has its overflow split
 * top and bottom, pushing the title AND the Save/Cancel footer off-screen. The
 * clamp lives in the primitive so no call site has to remember it
 * (`client/src/AGENTS.md`); `client/src/test/guards/ui/tailwindClassConventions.test.js` fails the build if the
 * per-caller idiom returns. A caller wanting a *shorter* panel sets the cap, not
 * a raw vh: `panelClassName="… [--dvh-cap:60dvh]"`. Modal also supplies
 * `overflow-auto` unless `panelClassName` already declares an overflow utility;
 * a panel that needs an un-portaled popover to escape its bounds declares
 * `overflow-visible` and keeps the clamp.
 *
 * Stacking: one module-scope bubble-phase `keydown` listener dispatches Esc only
 * to the top-most open layer. Every open Modal registers on the stack (whatever
 * its Esc opt-in), so a closeOnEsc=false top-most layer still blocks the
 * keystroke. Inner widgets that consume Esc themselves (native <select>, custom
 * popovers) call event.preventDefault(); Modal honours `defaultPrevented` and
 * skips the close. The stack is shared with `Drawer` through `useEscLayer`, so
 * layers close innermost-first.
 */

import { useRef } from 'react';
import { createPortal } from 'react-dom';
import { useEscLayer } from '../../hooks/useEscLayer.js';
import useFocusTrap, { FocusTrapParent } from '../../hooks/useFocusTrap.js';
import { useScrollLock } from '../../hooks/useScrollLock.js';

export { useEscLayer };

const SIZE_CLASSES = {
  sm: 'max-w-md',
  md: 'max-w-lg',
  lg: 'max-w-2xl',
  xl: 'max-w-3xl',
  '2xl': 'max-w-4xl',
  '3xl': 'max-w-6xl',
  none: '',
};

// Centre uses `p-4` so the panel doesn't touch the viewport edge on mobile;
// align='none' is for modals that supply their own padding. `backdropClassName`
// is appended last, but Tailwind precedence is CSS source order (see the overlay
// note below).
const ALIGN_CLASSES = {
  center: 'items-center justify-center p-4',
  top: 'items-start justify-center pt-[10dvh] px-4 pb-4',
  // No padding — for callers whose panel supplies its own.
  none: 'items-center justify-center',
};

// Per-align `--dvh-inset` for the panel's `max-h-dvh-cap` clamp: the vertical
// space the overlay's own padding already consumes (center p-4 → 2rem; top
// pt-[10dvh] + pb-4 → 10dvh + 1rem; none → 0). Literal class strings so
// Tailwind's scanner emits the arbitrary-property utilities.
const ALIGN_DVH_INSET = {
  center: '[--dvh-inset:2rem]',
  top: '[--dvh-inset:calc(10dvh_+_1rem)]',
  none: '[--dvh-inset:0px]',
};

export default function Modal({
  open,
  onClose,
  onEsc,
  children,
  size = 'md',
  closeOnBackdrop = true,
  closeOnEsc = true,
  align = 'center',
  usePortal = true,
  zIndexClassName = 'z-50',
  highPriority = false,
  backdropClassName = 'bg-black/70',
  panelClassName = '',
  ariaLabelledBy,
  ariaLabel,
  initialFocusRef,
}) {
  useScrollLock(open);
  const backdropRef = useRef(null);
  const dialogRef = useRef(null);
  // Trap focus inside the dialog while open and restore it to the opener
  // (WCAG 2.4.3 / 2.1.2). Focus otherwise lands on the first focusable
  // descendant — usually a header Close button; pass `initialFocusRef` to aim it.
  useFocusTrap(open, dialogRef, { initialFocusRef, highPriority, isolateBackground: true });
  // Dispatch onEsc if provided, else onClose when closeOnEsc; otherwise nothing,
  // but Esc is still swallowed so it can't fall through to a modal beneath.
  useEscLayer(open, () => {
    if (onEsc) { onEsc(); return; }
    if (closeOnEsc) onClose?.();
  }, highPriority);

  if (!open) return null;

  // Always stop propagation on a backdrop click (even when `closeOnBackdrop` is
  // false) so it cannot bubble to an ancestor modal/lightbox and dismiss that layer.
  const handleBackdropClick = (e) => {
    if (e.target !== backdropRef.current) return;
    e.stopPropagation();
    if (!closeOnBackdrop) return;
    onClose?.();
  };

  const alignClass = ALIGN_CLASSES[align] || ALIGN_CLASSES.center;
  const sizeClass = SIZE_CLASSES[size] ?? SIZE_CLASSES.md;
  const widthClass = size === 'none' ? '' : `w-full ${sizeClass}`;
  const insetClass = ALIGN_DVH_INSET[align] || ALIGN_DVH_INSET.center;
  // Supply scroll behaviour only when the caller declares no UNPREFIXED overflow
  // of its own: Tailwind precedence follows CSS source order, so emitting
  // `overflow-auto` beside a base `overflow-hidden` would be a coin flip. A
  // variant-prefixed utility (`sm:overflow-hidden`) is deliberately NOT a match;
  // suppressing the default would leave the panel unscrollable below that breakpoint.
  const overflowClass = /(^|\s)!?overflow-/.test(panelClassName) ? '' : 'overflow-auto';
  const heightClass = `max-h-dvh-cap ${insetClass} ${overflowClass}`;

  const overlay = (
    <div
      ref={backdropRef}
      // `backdropClassName` is appended last, but Tailwind precedence is CSS source
      // order, not class order, so two same-property utilities (`p-4` vs `p-0`)
      // resolve by which Tailwind emits later. To reliably beat a default, use an
      // arbitrary value (`p-[0px]`), `!important` (`!p-0`) or a different align.
      className={`fixed inset-0 ${highPriority ? 'z-[10000]' : zIndexClassName} flex ${alignClass} ${backdropClassName}`}
      onClick={handleBackdropClick}
      role="presentation"
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={ariaLabelledBy}
        aria-label={!ariaLabelledBy ? ariaLabel : undefined}
        className={`relative ${widthClass} ${heightClass} ${panelClassName}`}
        // Swallow click bubbling at the panel boundary: when this Modal renders
        // inside another modal/portal whose ancestor has a bubble-listening onClick
        // (e.g. MediaLightbox's `onClick={onClose}`), the click would dismiss the parent.
        onClick={(e) => e.stopPropagation()}
        // Let Escape and Tab reach their stack-aware document listeners.
        onKeyDown={(e) => { if (e.key !== 'Escape' && e.key !== 'Tab') e.stopPropagation(); }}
      >
        <FocusTrapParent.Provider value={dialogRef}>{children}</FocusTrapParent.Provider>
      </div>
    </div>
  );

  if (usePortal && typeof document !== 'undefined') {
    return createPortal(overlay, document.body);
  }
  return overlay;
}
