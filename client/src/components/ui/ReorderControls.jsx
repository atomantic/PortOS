// Shared single-pointer reorder controls (WCAG 2.2 SC 2.5.7 / Technique G219).
//
// Provides compact directional Move buttons or a portaled OverflowMenu for
// within-container reordering and cross-container moves, plus focus restoration
// and polite live-region announcements.

import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, ChevronDown, ChevronLeft, ChevronRight, ChevronUp } from '../icons';
import { returnFocus } from '../../lib/a11yKeyboard.js';
import OverflowMenu from './OverflowMenu.jsx';

const COMPACT_TRIGGER_CLASS = 'min-h-[44px] min-w-[44px] pointer-fine:sm:min-h-7 pointer-fine:sm:min-w-7 inline-flex items-center justify-center rounded border border-transparent text-gray-400 hover:text-white hover:bg-port-border/70 transition-colors focus:outline-hidden focus:ring-2 focus:ring-port-accent disabled:opacity-30 disabled:pointer-events-none';
const BUTTON_BASE_CLASS = 'min-h-[44px] min-w-[44px] pointer-fine:sm:min-h-8 pointer-fine:sm:min-w-8 inline-flex items-center justify-center rounded text-gray-400 hover:text-white hover:bg-port-bg transition-colors focus:outline-hidden focus:ring-2 focus:ring-port-accent disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-gray-400';

/**
 * Manages polite live-region announcements and post-move focus restoration
 * across single-pointer reorder actions.
 */
export function useReorderFeedback() {
  const [announcement, setAnnouncement] = useState('');
  const [focusTick, setFocusTick] = useState(0);
  const controlsRef = useRef(new Map());
  const pendingFocusRef = useRef(null);

  const registerControl = useCallback((id) => (node) => {
    if (node) controlsRef.current.set(id, node);
    else controlsRef.current.delete(id);
  }, []);

  const focusControl = useCallback((id) => {
    const entry = controlsRef.current.get(id);
    if (!entry) return false;
    if (typeof entry.focus === 'function') {
      if (entry.disabled) return false;
      returnFocus(entry);
      return true;
    }
    // Group wrapper for button variant: prefer the last-used enabled button,
    // falling back to whichever move button is still enabled at a list boundary.
    const buttons = Array.from(entry.querySelectorAll?.('button:not(:disabled)') || []);
    if (buttons.length > 0) {
      returnFocus(buttons[0]);
      return true;
    }
    return false;
  }, []);

  useEffect(() => {
    const id = pendingFocusRef.current;
    if (!id) return;
    pendingFocusRef.current = null;
    focusControl(id);
  }, [focusTick, focusControl]);

  const announceMove = useCallback((message, focusId = null) => {
    setAnnouncement(message);
    if (focusId != null) {
      pendingFocusRef.current = focusId;
      setFocusTick((t) => t + 1);
    }
  }, []);

  return { announcement, registerControl, announceMove, focusControl };
}

/** Polite status live region paired with `useReorderFeedback`. */
export function ReorderLiveRegion({ announcement, className = 'sr-only' }) {
  return (
    <div role="status" aria-live="polite" className={className}>
      {announcement}
    </div>
  );
}

/**
 * Single-pointer alternative for drag-and-drop reordering and cross-container moves.
 *
 * - `variant="menu"` (default): renders a portaled `OverflowMenu` with optional
 *   within-container Move Up/Down (or Left/Right) actions and optional
 *   `destinations` for cross-container moves.
 * - `variant="buttons"`: renders direct Move Up/Down (or Left/Right) buttons.
 */
export default function ReorderControls({
  itemLabel,
  menuLabel,
  variant = 'menu',
  orientation = 'vertical',
  canMoveUp = false,
  canMoveDown = false,
  onMoveUp,
  onMoveDown,
  destinations = [],
  destinationsLabel = 'Move to',
  disabled = false,
  compact = true,
  className = '',
  triggerClassName = '',
  controlRef,
  stopPropagation = false,
}) {
  const internalTriggerRef = useRef(null);
  const prevBtnRef = useRef(null);
  const nextBtnRef = useRef(null);
  const groupRef = useRef(null);
  const lastClickedDir = useRef(null);

  const isHorizontal = orientation === 'horizontal';
  const prevLabel = isHorizontal ? 'Move left' : 'Move up';
  const nextLabel = isHorizontal ? 'Move right' : 'Move down';
  const PrevMenuIcon = isHorizontal ? ArrowLeft : ArrowUp;
  const NextMenuIcon = isHorizontal ? ArrowRight : ArrowDown;
  const PrevBtnIcon = isHorizontal ? ChevronLeft : ChevronUp;
  const NextBtnIcon = isHorizontal ? ChevronRight : ChevronDown;

  // Keep the caller's controlRef synced to the live focusable control.
  useEffect(() => {
    if (!controlRef) return undefined;
    const node = variant === 'menu' ? internalTriggerRef.current : {
      focus: () => {
        const preferred = lastClickedDir.current === 'prev' ? prevBtnRef.current
          : lastClickedDir.current === 'next' ? nextBtnRef.current
            : null;
        if (preferred && !preferred.disabled) {
          preferred.focus();
          return;
        }
        const fallback = [prevBtnRef.current, nextBtnRef.current].find((el) => el && !el.disabled);
        fallback?.focus();
      },
    };
    if (typeof controlRef === 'function') {
      controlRef(node);
      return () => controlRef(null);
    }
    controlRef.current = node;
    return () => { controlRef.current = null; };
  }, [controlRef, variant]);

  const stopEvent = (e) => {
    if (stopPropagation) e.stopPropagation();
  };

  if (variant === 'buttons') {
    if (!onMoveUp && !onMoveDown) return null;
    return (
      <div
        ref={groupRef}
        className={`inline-flex items-center shrink-0 ${className}`.trim()}
        onPointerDown={stopEvent}
      >
        {onMoveUp && (
          <button
            ref={prevBtnRef}
            type="button"
            disabled={disabled || !canMoveUp}
            onClick={(e) => {
              stopEvent(e);
              lastClickedDir.current = 'prev';
              onMoveUp();
            }}
            aria-label={`${prevLabel} ${itemLabel}`}
            title={prevLabel}
            className={BUTTON_BASE_CLASS}
          >
            <PrevBtnIcon size={16} aria-hidden="true" />
          </button>
        )}
        {onMoveDown && (
          <button
            ref={nextBtnRef}
            type="button"
            disabled={disabled || !canMoveDown}
            onClick={(e) => {
              stopEvent(e);
              lastClickedDir.current = 'next';
              onMoveDown();
            }}
            aria-label={`${nextLabel} ${itemLabel}`}
            title={nextLabel}
            className={BUTTON_BASE_CLASS}
          >
            <NextBtnIcon size={16} aria-hidden="true" />
          </button>
        )}
      </div>
    );
  }

  const menuItems = [];
  const hasOrderActions = Boolean(onMoveUp || onMoveDown);
  const hasDestinations = destinations.length > 0;
  const orderGroup = hasOrderActions && hasDestinations ? 'Reorder' : undefined;

  if (onMoveUp) {
    menuItems.push({
      id: 'move-prev',
      label: prevLabel,
      icon: PrevMenuIcon,
      group: orderGroup,
      disabled: disabled || !canMoveUp,
      onSelect: onMoveUp,
    });
  }
  if (onMoveDown) {
    menuItems.push({
      id: 'move-next',
      label: nextLabel,
      icon: NextMenuIcon,
      group: orderGroup,
      disabled: disabled || !canMoveDown,
      onSelect: onMoveDown,
    });
  }
  for (const dest of destinations) {
    menuItems.push({
      id: `dest-${dest.id}`,
      label: dest.label,
      icon: dest.icon,
      group: dest.group ?? destinationsLabel,
      disabled: disabled || Boolean(dest.disabled),
      onSelect: dest.onSelect,
    });
  }

  if (menuItems.length === 0) return null;

  return (
    <div
      className={`inline-flex items-center shrink-0 ${className}`.trim()}
      onPointerDown={stopEvent}
    >
      <OverflowMenu
        label={menuLabel || `Move ${itemLabel}`}
        items={menuItems}
        triggerRef={internalTriggerRef}
        triggerClassName={triggerClassName || (compact ? COMPACT_TRIGGER_CLASS : '')}
      />
    </div>
  );
}
