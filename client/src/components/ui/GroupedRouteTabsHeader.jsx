// Renders single-row grouped route links on desktop and a grouped select on phones.

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate } from '../../lib/router/index.js';
import { ChevronDown } from '../icons';
import useClickOutside from '../../hooks/useClickOutside';
import useEscapeKey from '../../hooks/useEscapeKey';
import { useFocusTrapPortalRef } from '../../hooks/useFocusTrap.js';
import usePopoverPosition, { VIEWPORT_PADDING } from '../../hooks/usePopoverPosition.js';

const ITEM_SELECTOR = '[role="menuitem"]';
const MENU_WIDTH = 224;

function GroupMenu({ group, activeTab, open, onOpenChange, onPick }) {
  const wrapperRef = useRef(null);
  const focusLastOnOpen = useRef(false);
  const { triggerRef, popoverRef, style } = usePopoverPosition({
    open,
    width: MENU_WIDTH,
    minWidth: 180,
    gap: 4,
    position: 'below',
    align: 'start',
    constrainHeight: true,
    contentDeps: [group.tabs.length],
  });
  const menuRef = useFocusTrapPortalRef(triggerRef, popoverRef);

  const close = useCallback((refocus = false) => {
    onOpenChange(false);
    if (refocus) triggerRef.current?.focus();
  }, [onOpenChange, triggerRef]);

  useClickOutside([wrapperRef, popoverRef], open, () => onOpenChange(false));
  useEscapeKey(open, () => close(true));

  const ready = open && Boolean(style);
  useEffect(() => {
    if (!ready) return;
    const nodes = popoverRef.current?.querySelectorAll(ITEM_SELECTOR) || [];
    const target = focusLastOnOpen.current ? nodes[nodes.length - 1] : nodes[0];
    focusLastOnOpen.current = false;
    target?.focus();
  }, [ready, popoverRef]);

  const moveFocus = (dir) => {
    const nodes = Array.from(popoverRef.current?.querySelectorAll(ITEM_SELECTOR) || []);
    if (!nodes.length) return;
    const idx = nodes.indexOf(document.activeElement);
    const next = idx === -1 ? nodes[dir > 0 ? 0 : nodes.length - 1] : nodes[(idx + dir + nodes.length) % nodes.length];
    next?.focus();
  };

  const handleMenuKeyDown = (event) => {
    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      const nodes = popoverRef.current?.querySelectorAll(ITEM_SELECTOR) || [];
      nodes[event.key === 'Home' ? 0 : nodes.length - 1]?.focus();
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      moveFocus(1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      moveFocus(-1);
    } else if (event.key === 'Tab') {
      close(true);
    }
  };

  return (
    <div ref={wrapperRef} className="relative shrink-0">
      <button
        type="button"
        ref={triggerRef}
        aria-haspopup="menu"
        aria-expanded={open}
        title={group.label}
        onClick={() => onOpenChange(!open)}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            onOpenChange(true);
          } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            focusLastOnOpen.current = true;
            onOpenChange(true);
          }
        }}
        className={`flex min-h-11 shrink-0 items-center gap-1 whitespace-nowrap rounded border px-2 py-1 text-[13px] transition-colors pointer-fine:sm:min-h-0 ${
          open
            ? 'border-port-border bg-port-bg text-port-text'
            : 'border-transparent text-port-text-muted hover:bg-port-bg hover:text-port-text'
        }`}
      >
        <span>{group.label}</span>
        <ChevronDown
          size={13}
          aria-hidden="true"
          className={`shrink-0 transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>
      {open && createPortal(
        <div
          ref={menuRef}
          role="menu"
          aria-label={group.label}
          onKeyDown={handleMenuKeyDown}
          className="fixed z-[100] hidden sm:block max-w-[calc(100vw-1rem)] overflow-y-auto rounded-lg border border-port-border bg-port-card port-opaque-surface py-1 shadow-lg"
          style={{
            left: style?.left ?? `${VIEWPORT_PADDING}px`,
            top: style?.top ?? `${VIEWPORT_PADDING}px`,
            width: style?.width ?? `${MENU_WIDTH}px`,
            maxHeight: style?.maxHeight,
            visibility: style ? 'visible' : 'hidden',
          }}
        >
          {group.tabs.map(({ id, label, to, icon: Icon }) => (
            <Link
              key={id}
              to={to}
              role="menuitem"
              aria-current={id === activeTab ? 'page' : undefined}
              onClick={() => { onPick(id); onOpenChange(false); }}
              className="flex min-h-[44px] w-full items-center gap-2 px-3 py-2 text-left text-[13px] text-port-text transition-colors hover:bg-port-border/60 focus:bg-port-border/70 focus:outline-hidden aria-[current=page]:bg-port-accent/20 aria-[current=page]:text-port-accent-text pointer-fine:sm:min-h-9"
            >
              {Icon && <Icon size={14} aria-hidden="true" className="shrink-0" />}
              <span className="truncate">{label}</span>
            </Link>
          ))}
        </div>,
        document.body,
      )}
    </div>
  );
}

/**
 * Desktop renders one horizontal row with the active group's tabs inline and
 * sibling groups collapsed into compact trigger menus; below `sm` the same
 * destinations collapse into one `<select>` with an `<optgroup>` per group, so
 * a long section never becomes a horizontally scrolled strip on a phone.
 * `groups` is `[{ label, tabs: [{ id, label, to, icon }] }]`; empty groups are
 * the caller's to drop (a feature-gated tab can empty one).
 */
export default function GroupedRouteTabsHeader({ groups, activeTab, ariaLabel, className = '' }) {
  const instanceId = useId();
  const navigate = useNavigate();
  const [openGroup, setOpenGroup] = useState(null);
  const navRef = useRef(null);
  const pickedTab = useRef(null);

  // Close the menu in the render that changes the tab. An effect would also run after
  // the first render and undo a click that came before it.
  const [shownTab, setShownTab] = useState(activeTab);
  if (shownTab !== activeTab) {
    setShownTab(activeTab);
    setOpenGroup(null);
  }

  // Picking a tab from a menu removes both the menu and its button, because that
  // group moves into the row. Keep the keyboard user's place on the picked tab.
  useEffect(() => {
    if (pickedTab.current === activeTab && document.activeElement === document.body) {
      navRef.current?.querySelector('a[aria-current="page"]')?.focus();
    }
    pickedTab.current = null;
  }, [activeTab]);

  // Close any open desktop group menu portal when crossing below the `sm` breakpoint
  // so it never lingers over the mobile grouped `<select>`.
  useEffect(() => {
    if (!openGroup || typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const media = window.matchMedia('(min-width: 40rem)');
    if (!media.matches) {
      setOpenGroup(null);
      return undefined;
    }
    const onMediaChange = (event) => {
      if (!event.matches) setOpenGroup(null);
    };
    media.addEventListener?.('change', onMediaChange);
    return () => media.removeEventListener?.('change', onMediaChange);
  }, [openGroup]);

  if (!groups || groups.length === 0) return null;

  const matchedGroupIndex = groups.findIndex((group) => group.tabs.some((tab) => tab.id === activeTab));
  const activeGroupIndex = matchedGroupIndex >= 0 ? matchedGroupIndex : 0;

  const goTo = (tabId) => {
    const target = groups.flatMap((group) => group.tabs).find((tab) => tab.id === tabId);
    if (target) navigate(target.to);
  };
  const selectId = `${instanceId}-select`;

  return (
    <nav ref={navRef} aria-label={ariaLabel} className={`w-full min-w-0 shrink-0 ${className}`.trim()}>
      <div className="sm:hidden border-b border-port-border px-3 py-2">
        <label htmlFor={selectId} className="sr-only">{ariaLabel}</label>
        <select
          id={selectId}
          value={activeTab}
          onChange={(e) => goTo(e.target.value)}
          className="w-full bg-port-card border border-port-border rounded px-3 py-2 text-port-text text-sm focus:outline-hidden focus:border-port-accent min-h-[44px]"
        >
          {groups.map((group) => (
            <optgroup key={group.label} label={group.label}>
              {group.tabs.map((tab) => <option key={tab.id} value={tab.id}>{tab.label}</option>)}
            </optgroup>
          ))}
        </select>
      </div>
      <div className="hidden sm:flex flex-nowrap items-center gap-x-2 overflow-x-auto scrollbar-hide border-b border-port-border px-3 py-1">
        {groups.map((group, index) => {
          const labelId = `${instanceId}-group-${index}`;
          const divider = index > 0 ? 'border-l border-port-border pl-2' : '';
          if (index === activeGroupIndex) {
            return (
              <div
                key={group.label}
                role="group"
                aria-labelledby={labelId}
                title={group.label}
                className={`flex shrink-0 items-center ${divider}`.trim()}
              >
                <span id={labelId} className="sr-only">{group.label}</span>
                <ul className="flex flex-nowrap items-center gap-1">
                  {group.tabs.map(({ id, label, to, icon: Icon }) => (
                    <li key={id} className="shrink-0">
                      <Link
                        to={to}
                        aria-current={id === activeTab ? 'page' : undefined}
                        className="flex min-h-11 items-center gap-1.5 whitespace-nowrap rounded border border-transparent px-2 py-1 text-[13px] text-port-text transition-colors hover:bg-port-bg aria-[current=page]:border-port-accent/40 aria-[current=page]:bg-port-accent/20 aria-[current=page]:text-port-accent-text pointer-fine:sm:min-h-0"
                      >
                        {Icon && <Icon size={14} aria-hidden="true" className="shrink-0" />}
                        {label}
                      </Link>
                    </li>
                  ))}
                </ul>
              </div>
            );
          }
          return (
            <div key={group.label} className={`flex shrink-0 items-center ${divider}`.trim()}>
              <GroupMenu
                group={group}
                activeTab={activeTab}
                open={openGroup === group.label}
                onOpenChange={(next) => setOpenGroup(next ? group.label : null)}
                onPick={(id) => { pickedTab.current = id; }}
              />
            </div>
          );
        })}
      </div>
    </nav>
  );
}
