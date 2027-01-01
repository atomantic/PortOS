// Reusable settings drawer with open, onClose, title, and children.

import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from './icons';
import { useScrollLock } from '../hooks/useScrollLock';
import useFocusTrap, { FocusTrapParent, useFocusTrapPortalRef } from '../hooks/useFocusTrap.js';
import TabPills, { TabPanel } from './ui/TabPills';
import { useEscLayer } from './ui/Modal';

// Overlay panel for the "settings over a feature page" pattern.
// Mobile (<sm): full width. Desktop: a `size` bracket (see SIZE below). Backdrop
// click + Esc close it. Caller controls open state — typically driven by a URL
// search param so the view stays deep-linkable per the project convention.
// Long-lived forms (e.g. the app-edit drawer) can opt out of accidental
// dismissal via closeOnEsc / closeOnBackdrop so an Esc keystroke mid-edit
// doesn't discard the form.
//
// Large config surfaces should group their fields into `tabs` instead of one
// page-length scroll: pass `tabs={[{ id, label, icon?, count? }]}` plus
// `activeTab` / `onTabChange` (drive them from a URL param via `useDrawerTab`
// for deep-linkability) and render only the active tab's fields as `children`.
// The drawer then renders a sticky TabPills bar under the header (collapsing to
// a <select> on mobile) and gives each tab its own scroll region that resets on
// switch — so no single tab is ever page-length. Omit `tabs` and it stays the
// original flat-scroll drawer. `bodyClassName` opts a tab into a multi-column
// layout on wide sizes (e.g. `lg:grid lg:grid-cols-2 lg:gap-x-6`).
//
// For MEDIUM forms that should stay fully visible above the fold, prefer the
// child's own labeled sections over tabs (which hide inactive fields behind a
// click) — e.g. ImageGenSettingsForm's `grouped` prop in the pipeline image-gen
// drawers.
//
// The backdrop + panel are ALWAYS portaled to <body>. Both are `position:fixed`,
// and a `filter` / `backdrop-filter` / `transform` ancestor becomes the
// containing block for fixed descendants — so on the "glass" themes (where
// `index.css` gives every bordered/rounded `.bg-port-card` a `backdrop-filter`)
// an inline drawer nested under such a card was sized to the card instead of the
// viewport. Portaling is unconditional rather than an opt-in flag so no call
// site has to remember it; React still routes events and context through the
// React tree, so nesting a Drawer deep in a page keeps working unchanged.

// Desktop width brackets. Mobile is always `w-full`. `lg`/`xl` intentionally use
// more of the viewport (via extra breakpoints) so wide config forms can lay out
// in columns instead of a cramped single column inside a wide panel.
const SIZE = {
  sm: 'sm:w-[520px]',
  md: 'sm:w-[640px]',
  lg: 'sm:w-[720px] lg:w-[880px]',
  xl: 'sm:w-[720px] lg:w-[960px] xl:w-[1100px]',
};

export default function Drawer({
  open,
  onClose,
  title,
  subtitle,             // optional second header line (e.g. the open record's name)
  children,
  size = 'sm',
  widthClass,           // escape hatch: overrides `size` when provided (back-compat)
  placement = 'right',  // 'bottom' uses a full-width, height-limited sheet
  tabs = null,          // [{ id, label, icon?, count? }] enables the tabbed layout
  activeTab,            // controlled active tab id (falls back to uncontrolled)
  onTabChange,          // (id) => void — required for the controlled form
  bodyClassName = '',   // extra classes on the scroll region (e.g. multi-column grid)
  keepTabContent = false, // keep every tab's children mounted (callers hide inactive tabs); the scroll region still resets per tab
  beforeBody = null,    // status or confirmation outside the body scroll region
  footer = null,        // primary/secondary `.port-btn` actions below the body scroll region
  closeOnEsc = true,
  closeOnBackdrop = true,
  closeLabel,            // close button name; default names the drawer: `Close ${title}`, or `Close` for a non-string title
  headerActions = null,  // buttons beside Close (e.g. previous / next record)
  showHeader = true,     // false: the child draws its own header, Close included (the shot editor)
  aiPrivate = false,     // the whole drawer is content AI prompts must not see (lib/aiPrivate)
}) {
  useScrollLock(open);
  const tabPrefix = useId();

  // Trap keyboard focus inside the panel while open and restore it to the
  // trigger on close (WCAG 2.4.3 / 2.1.2).
  const panelRef = useRef(null);
  const backdropRef = useFocusTrapPortalRef(panelRef);
  const bodyRef = useRef(null);
  useFocusTrap(open, panelRef, { isolateBackground: true });

  // A React-node title cannot be spliced into a name, so it falls back to a bare "Close".
  const defaultCloseLabel = typeof title === 'string' && title.trim() ? `Close ${title}` : 'Close';

  const tabList = Array.isArray(tabs) ? tabs.filter(Boolean) : null;
  const hasTabs = !!(tabList && tabList.length);

  // Support both controlled (activeTab + onTabChange) and uncontrolled tabs, so a
  // caller that doesn't care about deep-linking still gets working tab switching.
  // `tabs` may arrive asynchronously, so the initial selection is derived rather
  // than captured at mount: an absent or stale id falls back to the first tab.
  const [internalTab, setInternalTab] = useState(undefined);
  const tabIds = hasTabs ? tabList.map(t => t.id) : [];
  const currentTab = !hasTabs ? undefined
    : tabIds.includes(activeTab) ? activeTab
    : tabIds.includes(internalTab) ? internalTab
    : tabIds[0];
  const changeTab = onTabChange || setInternalTab;
  // A kept-mounted body would otherwise carry one tab's scroll position into the next.
  useEffect(() => {
    if (keepTabContent && bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [currentTab, keepTabContent]);

  // Esc goes through Modal's shared stack rather than a private window
  // listener: the top-most layer alone receives it (a drawer over a modal, or
  // a modal over a drawer, closes innermost-first), and an inner widget that
  // consumed the key via preventDefault() (EntityCombobox, native <select>)
  // leaves the drawer — and the form it holds — open. A closeOnEsc=false
  // drawer still registers so the keystroke is absorbed at this layer.
  useEscLayer(open, () => { if (closeOnEsc) onClose(); });

  if (!open) return null;

  const placementClasses = placement === 'bottom'
    ? 'inset-x-0 bottom-0 max-h-[88dvh] rounded-t-xl border-t'
    : `inset-y-0 right-0 w-full max-w-full ${widthClass || SIZE[size] || SIZE.sm} border-l`;
  const bodyClasses = `flex-1 overflow-y-auto p-4 ${bodyClassName}`.trim();

  const overlay = (
    // One fixed z-50 layer (like Modal) so a nested drawer's backdrop paints
    // above a parent drawer/modal instead of beneath its z-50 panel.
    <div className="fixed inset-0 z-50">
      <div
        ref={backdropRef}
        className="absolute inset-0 bg-black/60"
        // Stop propagation even when dismissal is disabled so the click cannot
        // reach a parent overlay through the React portal tree.
        onClick={(e) => { e.stopPropagation(); if (closeOnBackdrop) onClose(); }}
        aria-hidden="true"
      />
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: click is only contained, not an action; the dialog stays keyboard-operable through its own controls */}
      <aside
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        data-ai-private={aiPrivate || undefined}
        onClick={(e) => e.stopPropagation()}
        // Keydown is deliberately NOT stopped: a React stopPropagation in a body
        // portal also halts native window listeners, which would kill page-level
        // shortcuts (e.g. the shot editor's j/k) while a drawer is open.
        className={`port-opaque-surface absolute ${placementClasses} bg-port-card border-port-border shadow-2xl flex flex-col`}
      >
        {showHeader && (
        <header className="flex items-center justify-between px-4 py-3 border-b border-port-border">
          <div className="min-w-0 flex-1 pr-2">
            <h2 className="text-base font-medium text-white truncate">{title}</h2>
            {subtitle && <p className="text-xs text-gray-400 truncate">{subtitle}</p>}
          </div>
          {headerActions}
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-lg text-gray-400 hover:text-white hover:bg-port-border/50 min-h-[44px] min-w-[44px] flex items-center justify-center shrink-0"
            aria-label={closeLabel || defaultCloseLabel}
          >
            <X className="w-5 h-5" />
          </button>
        </header>
        )}
        {hasTabs && (
          <div className="px-4 pt-3 shrink-0 border-b border-port-border">
            <TabPills
              tabs={tabList}
              activeTab={currentTab}
              onChange={changeTab}
              ariaLabel={title ? `${title} sections` : 'Sections'}
              controlsIdPrefix={tabPrefix}
            />
          </div>
        )}
        {beforeBody}
        {/* One body element for both modes. When tabbed, `key={currentTab}`
            remounts the panel on switch so each tab's scroll resets — no single
            accumulated page-length scroll. `keepTabContent` skips the remount so
            callers can keep visited tabs mounted (hidden), and resets scroll instead. */}
        <TabPanel
          ref={bodyRef}
          key={hasTabs && !keepTabContent ? currentTab : undefined}
          prefix={tabPrefix}
          tabId={hasTabs ? currentTab : null}
          resetKey={currentTab}
          className={bodyClasses}
        >
          {children}
        </TabPanel>
        {footer && <footer className="shrink-0 border-t border-port-border p-4">{footer}</footer>}
      </aside>
    </div>
  );

  // SSR / non-DOM render falls back to rendering in place — there is no <body>
  // to portal into, and the containing-block trap is a layout concern that only
  // exists in a browser anyway.
  return (
    <FocusTrapParent value={panelRef}>
      {typeof document === 'undefined' ? overlay : createPortal(overlay, document.body)}
    </FocusTrapParent>
  );
}
