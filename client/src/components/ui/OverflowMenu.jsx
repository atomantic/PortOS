// Opens an overflow action menu with label, items, and optional controlled open state.

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from '../../lib/router/index.js';
import { Check, MoreHorizontal } from '../icons';
import { returnFocus } from '../../lib/a11yKeyboard.js';
import useClickOutside from '../../hooks/useClickOutside';
import useEscapeKey from '../../hooks/useEscapeKey';
import { useFocusTrapPortalRef } from '../../hooks/useFocusTrap.js';
import usePopoverPosition, { VIEWPORT_PADDING } from '../../hooks/usePopoverPosition.js';

// "…" overflow menu for demoting rare/destructive row actions out of the
// always-visible control set, so the row keeps a single primary affordance.
// An item is `{ id, label, icon?, tone?, group?, checked? }` plus one of
// `onSelect` (a callback, which may also take `disabled`), `to` (a router
// route, with optional router `state`), or `href` (a direct link, optionally with `download`, or `external`
// to open another site in a new tab). A `to` item
// renders a real `<Link>` and an `href` item renders a real `<a>` so
// middle-click, Save As and open-in-new-tab keep working. Navigation is never
// conditionally unavailable here, so `to` / `href` items have no disabled
// state; omit the item instead. An optional `onNavigate` dismisses caller UI
// when following a link in this tab. Setting `group` partitions consecutive
// items into labeled sections separated by `role="separator"`.
// Keyboard: ArrowDown from the trigger opens and focuses the first item,
// ArrowUp/ArrowDown cycle, Escape closes and returns focus to the trigger.
// Trigger and items are >=44px on phones (the repo's touch-target floor) and
// relax to the denser desktop sizing from `sm` up.
// The menu is portaled and fixed-positioned so clipped cards and dashboard
// stacking contexts cannot move or hide the app row when it opens, and it
// layers above Drawer / Modal (z-50) so a menu opened inside one shows.
//
// Tones pre-compose full Tailwind class names — the JIT scans for complete
// tokens, so `text-port-${tone}` would NOT generate the utility.
const TONES = {
  default: 'text-gray-300 hover:bg-port-border hover:text-white',
  danger: 'text-port-error hover:bg-port-error/15',
};

const ITEM_SELECTOR = '[role="menuitem"]:not(:disabled), [role="menuitemcheckbox"]:not(:disabled)';
const MENU_WIDTH = 176;

function groupMenuItems(items) {
  const sections = [];
  for (const item of items) {
    const group = item.group || null;
    const last = sections[sections.length - 1];
    if (last && last.group === group) last.items.push(item);
    else sections.push({ group, items: [item] });
  }
  return sections;
}

// `open` + `onOpenChange` make it controlled, for a host that also opens the
// menu another way (a right-click or long-press on the card it belongs to).
// An item's optional `shortcut` text shows at the row's end. `showLabel` puts the label on the trigger
// instead of "…". `width` widens the menu for labels the default would truncate.
export default function OverflowMenu({
  label, items = [], className = '', triggerClassName = '', triggerRef: externalTriggerRef, open: openProp, onOpenChange, showLabel = false, width = MENU_WIDTH,
}) {
  const [innerOpen, setInnerOpen] = useState(false);
  const open = openProp ?? innerOpen;
  const openRef = useRef(open);
  openRef.current = open;
  const setOpen = useCallback((next) => {
    const value = typeof next === 'function' ? next(openRef.current) : next;
    if (onOpenChange) onOpenChange(value);
    else setInnerOpen(value);
  }, [onOpenChange]);
  const wrapperRef = useRef(null);
  // Callers that dismiss follow-up UI opened from an item (an inline confirm)
  // pass `triggerRef` so they can hand focus back to the trigger it came from.
  const { triggerRef, popoverRef, style } = usePopoverPosition({
    open,
    anchorRef: externalTriggerRef || null,
    width,
    minWidth: width,
    gap: 4,
    position: 'below',
    constrainHeight: true,
    contentDeps: [items.length],
  });
  const menuRef = useFocusTrapPortalRef(triggerRef, popoverRef);

  const focusLastOnOpen = useRef(false);

  const close = useCallback((refocus) => {
    setOpen(false);
    if (refocus) returnFocus(triggerRef.current);
  }, [setOpen]);

  useClickOutside([wrapperRef, popoverRef], open, () => setOpen(false));
  useEscapeKey(open, () => close(true));

  // Focus only once placement has made the menu visible. Reflow changes the
  // coordinates, but must not reset the user's selection within the menu.
  const ready = open && Boolean(style);
  useEffect(() => {
    if (!ready) return;
    const nodes = popoverRef.current?.querySelectorAll(ITEM_SELECTOR) || [];
    const target = focusLastOnOpen.current ? nodes[nodes.length - 1] : nodes[0];
    focusLastOnOpen.current = false;
    target?.focus();
  }, [ready]);

  // Nothing to demote (e.g. a row whose destructive actions are all withheld) —
  // render no trigger rather than an empty menu.
  if (items.length === 0) return null;

  const moveFocus = (dir) => {
    const nodes = Array.from(popoverRef.current?.querySelectorAll(ITEM_SELECTOR) || []);
    if (!nodes.length) return;
    const idx = nodes.indexOf(document.activeElement);
    const next = idx === -1 ? nodes[dir > 0 ? 0 : nodes.length - 1] : nodes[(idx + dir + nodes.length) % nodes.length];
    next?.focus();
  };

  const handleMenuKeyDown = (e) => {
    if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      const nodes = popoverRef.current?.querySelectorAll(ITEM_SELECTOR) || [];
      nodes[e.key === 'Home' ? 0 : nodes.length - 1]?.focus();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      moveFocus(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      moveFocus(-1);
    } else if (e.key === 'Tab') {
      // Restore the trigger before unmounting the focused item, then let the
      // browser perform this Tab's default action. Native tab order accounts
      // for hidden/inert controls, negative tabindex and disclosure state.
      close(true);
    }
  };

  const sections = groupMenuItems(items);
  const hasGroups = sections.some((section) => section.group !== null);

  const renderItem = (item) => {
    const itemClass = `w-full px-3 py-2 min-h-[44px] text-left text-xs flex items-center gap-2 transition-colors disabled:opacity-50 focus:outline-hidden focus:bg-port-border/70 ${TONES[item.tone] || TONES.default}`;
    const isToggle = typeof item.checked === 'boolean';
    const content = (
      <>
        {item.icon ? <item.icon size={14} className="shrink-0" aria-hidden="true" /> : null}
        <span className="truncate">{item.label}</span>
        {isToggle && item.checked ? <Check size={12} className="ml-auto shrink-0" aria-hidden="true" /> : null}
        {item.shortcut ? <span className="ml-auto text-[10px] text-gray-500">{item.shortcut}</span> : null}
      </>
    );
    // A navigating item is an anchor, not a button. Hand focus back to
    // the trigger the same way an action item does: the anchor unmounts
    // with the menu, so without this a keyboard activation would strand
    // focus on <body> whenever the route renders in place.
    if (item.to) {
      return (
        <Link key={item.id} to={item.to} state={item.state} role="menuitem" title={item.title} className={itemClass}
          onClick={(event) => {
            close(true);
            if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) item.onNavigate?.();
          }}>
          {content}
        </Link>
      );
    }
    if (item.href) {
      return (
        <a key={item.id} href={item.href} download={item.download} role="menuitem" title={item.title} className={itemClass}
          target={item.external ? '_blank' : undefined} rel={item.external ? 'noopener noreferrer' : undefined}
          onClick={() => close(true)}>
          {content}
        </a>
      );
    }
    return (
      <button
        key={item.id}
        type="button"
        role={isToggle ? 'menuitemcheckbox' : 'menuitem'}
        aria-checked={isToggle ? item.checked : undefined}
        title={item.title}
        disabled={item.disabled}
        // Close first so focus lands somewhere real; an item that reveals
        // follow-up UI (an inline confirm) owns moving focus onward from
        // there — its mount effect runs after this commit and wins.
        onClick={() => { close(true); item.onSelect?.(); }}
        className={itemClass}
      >
        {content}
      </button>
    );
  };

  return (
    <div className={`relative ${className}`.trim()} ref={wrapperRef}>
      <button
        type="button"
        ref={triggerRef}
        onClick={() => setOpen(v => !v)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); focusLastOnOpen.current = true; setOpen(true); }
        }}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        title={label}
        className={triggerClassName || 'px-2 py-1.5 min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-lg border border-port-border text-gray-400 hover:text-white hover:bg-port-border transition-colors focus:outline-hidden focus:ring-2 focus:ring-port-accent'}
      >
        {showLabel ? label : <MoreHorizontal size={16} aria-hidden="true" />}
      </button>
      {open && createPortal(
        <div
          ref={menuRef}
          role="menu"
          aria-label={label}
          data-overflow-menu=""
          onKeyDown={handleMenuKeyDown}
          className="fixed z-[100] max-w-[calc(100vw-1rem)] overflow-y-auto rounded-lg border border-port-border bg-port-card port-opaque-surface shadow-lg py-1"
          style={{
            left: style?.left ?? `${VIEWPORT_PADDING}px`,
            top: style?.top ?? `${VIEWPORT_PADDING}px`,
            width: style?.width ?? `${width}px`,
            maxHeight: style?.maxHeight,
            visibility: style ? 'visible' : 'hidden',
          }}
        >
          {hasGroups ? sections.map((section, idx) => (
            <div key={section.group ? `group-${section.group}-${idx}` : `section-${idx}`}>
              {idx > 0 && <div role="separator" className="my-1 border-t border-port-border" />}
              {section.group ? (
                <div role="group" aria-label={section.group}>
                  <div aria-hidden="true" className="px-3 pt-1 pb-0.5 text-[10px] font-semibold uppercase tracking-wide text-port-text-muted">
                    {section.group}
                  </div>
                  {section.items.map(renderItem)}
                </div>
              ) : section.items.map(renderItem)}
            </div>
          )) : items.map(renderItem)}
        </div>,
        document.body,
      )}
    </div>
  );
}
