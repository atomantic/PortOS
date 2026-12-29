// Renders single-row grouped route links on desktop and a grouped select on phones.

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate } from '../../lib/router/index.js';
import { ChevronDown } from '../icons';
import useClickOutside from '../../hooks/useClickOutside';
import useEscapeKey from '../../hooks/useEscapeKey';
import { useFocusTrapPortalRef } from '../../hooks/useFocusTrap.js';
import usePopoverPosition, { VIEWPORT_PADDING } from '../../hooks/usePopoverPosition.js';

const ITEM_SELECTOR = '[role="menuitem"]';
const MENU_WIDTH = 224;
const ROUTE_LINK_CLASS = 'flex min-h-11 items-center gap-1.5 whitespace-nowrap rounded border border-transparent px-2 py-1 text-[13px] text-port-text transition-colors hover:bg-port-bg aria-[current=page]:border-port-accent/40 aria-[current=page]:bg-port-accent/20 aria-[current=page]:text-port-accent-text pointer-fine:sm:min-h-0';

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
 * destinations collapse into one `<select>` with an `<optgroup>` per group.
 * The same fallback applies if the desktop row cannot fit its content pane.
 * `groups` is `[{ label, tabs: [{ id, label, to, icon }] }]`; empty groups are
 * the caller's to drop (a feature-gated tab can empty one).
 */
export default function GroupedRouteTabsHeader({ groups, activeTab, ariaLabel, activeLabel = 'Current section', className = '' }) {
  const instanceId = useId();
  const navigate = useNavigate();
  const [openGroup, setOpenGroup] = useState(null);
  const navRef = useRef(null);
  const rowRef = useRef(null);
  const selectRef = useRef(null);
  const [compact, setCompact] = useState(false);
  const pickedTab = useRef(null);
  const moveToSelect = useRef(false);

  // Close the menu in the render that changes the tab. An effect would also run after
  // the first render and undo a click that came before it.
  const [shownTab, setShownTab] = useState(activeTab);
  if (shownTab !== activeTab) {
    setShownTab(activeTab);
    setOpenGroup(null);
  }

  // Width of the actual content pane, not the window: sidebars, embedded views
  // and a wider active group can make even a desktop strip too long. Keep the
  // compact strip measurable (but out of layout/keyboard navigation).
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row) return;
    const measure = () => {
      if (!row.clientWidth) return;
      const next = row.scrollWidth > row.clientWidth + 1;
      if (next && (row.contains(document.activeElement) || openGroup)) moveToSelect.current = true;
      setCompact(next);
      if (next) setOpenGroup(null);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    for (const child of row.children) observer.observe(child);
    return () => observer.disconnect();
  }, [groups, activeTab, openGroup]);

  useLayoutEffect(() => {
    if (compact && moveToSelect.current) {
      moveToSelect.current = false;
      selectRef.current?.focus({ preventScroll: true });
    }
  }, [compact]);

  // Picking a tab from a menu removes both the menu and its button, because that
  // group moves into the row. Keep the keyboard user's place on the picked tab.
  useEffect(() => {
    if (pickedTab.current === activeTab && document.activeElement === document.body) {
      if (compact) selectRef.current?.focus();
      else navRef.current?.querySelector('a[aria-current="page"]')?.focus();
    }
    pickedTab.current = null;
  }, [activeTab, compact]);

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
    <nav ref={navRef} aria-label={ariaLabel} className={`relative w-full min-w-0 shrink-0 ${className}`.trim()}>
      <div className={`${compact ? '' : 'sm:hidden'} border-b border-port-border px-3 py-2`.trim()}>
        <label htmlFor={selectId} className="sr-only">{ariaLabel}</label>
        <select
          id={selectId}
          ref={selectRef}
          value={activeTab}
          onChange={(e) => goTo(e.target.value)}
          className="w-full bg-port-card border border-port-border rounded px-3 py-2 text-port-text text-sm focus:outline-hidden focus:border-port-accent min-h-[44px]"
        >
          {matchedGroupIndex < 0 && <option value={activeTab} disabled hidden>{activeLabel}</option>}
          {groups.map((group) => (
            <optgroup key={group.label} label={group.label}>
              {group.tabs.map((tab) => <option key={tab.id} value={tab.id}>{tab.label}</option>)}
            </optgroup>
          ))}
        </select>
      </div>
      <div
        ref={rowRef}
        aria-hidden={compact || undefined}
        inert={compact || undefined}
        className={`hidden sm:flex flex-nowrap items-center gap-x-2 border-b border-port-border px-3 py-1 ${compact ? 'absolute inset-x-0 top-0 invisible pointer-events-none overflow-hidden' : 'overflow-x-auto scrollbar-hide'}`}
      >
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
                        className={ROUTE_LINK_CLASS}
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
          if (group.tabs.length === 1) {
            const { id, label, to, icon: Icon } = group.tabs[0];
            return (
              <div key={group.label} role="group" aria-labelledby={labelId} className={`flex shrink-0 items-center ${divider}`.trim()}>
                <span id={labelId} className="sr-only">{group.label}</span>
                <Link to={to} aria-current={id === activeTab ? 'page' : undefined} className={ROUTE_LINK_CLASS}>
                  {Icon && <Icon size={14} aria-hidden="true" className="shrink-0" />}
                  {label}
                </Link>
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
