// Renders one docked pane frame with draggable tabs, panel actions, fold, collapse, and keyboard dock menu.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowDown, ArrowLeft, ArrowRight, ArrowUp, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Move,
} from '../../icons';
import TabPills from '../TabPills.jsx';
import useDismissablePopover from '../../../hooks/useDismissablePopover.js';
import { MENU_ITEM_SELECTOR, onRovingMenuKeyDown } from '../../../lib/a11yKeyboard.js';

const ICON_BTN = 'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-port-text-muted hover:bg-port-border/40 hover:text-port-text pointer-coarse:min-h-11 pointer-coarse:min-w-11';

function DockMovePopover({ triggerRef, pane, activePanel, allPanes, panelMap, onMove, onClose }) {
  const menuRef = useRef(null);
  const [pos, setPos] = useState({ top: 0, left: 0 });

  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const menuWidth = 216;
    const left = Math.max(8, Math.min(window.innerWidth - menuWidth - 8, rect.right - menuWidth));
    const top = Math.max(8, Math.min(window.innerHeight - 240, rect.bottom + 4));
    setPos({ top, left });
  }, [triggerRef]);

  // Mount only: a parent re-render must not pull focus back to the first item.
  useEffect(() => {
    menuRef.current?.querySelector(MENU_ITEM_SELECTOR)?.focus();
  }, []);

  useDismissablePopover(true, onClose, { triggerRef, ref: [menuRef, triggerRef], event: 'pointerdown' });

  const closeToTrigger = () => { onClose(); triggerRef.current?.focus(); };

  const tabIndex = pane.tabs.indexOf(activePanel.id);
  const otherPanes = allPanes.filter((candidate) => candidate.id !== pane.id);
  const canSplitSelf = pane.tabs.length > 1;
  // Enter, Space and assistive technology send detail 0: focus then follows the panel to its new place.
  const moveTo = (target) => (event) => { onMove(activePanel.id, target, event.detail === 0); onClose(); };
  const itemCls = 'flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-port-text hover:bg-port-border/40 pointer-coarse:min-h-11';

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={`Arrange ${activePanel.title}`}
      onKeyDown={(event) => onRovingMenuKeyDown(event, closeToTrigger)}
      className="port-opaque-surface fixed z-[9980] w-54 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-lg border border-port-border p-1.5 shadow-xl"
      style={{ top: pos.top, left: pos.left, maxHeight: `calc(100dvh - ${pos.top + 8}px)` }}
    >
      <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-port-text-muted">
        Dock {activePanel.title}
      </div>
      {pane.tabs.length > 1 && (
        <div className="mb-1 border-b border-port-border/60 pb-1">
          {tabIndex > 0 && (
            <button type="button" role="menuitem" className={itemCls}
              onClick={moveTo({ kind: 'tab', paneId: pane.id, index: tabIndex - 1 })}>
              <ArrowLeft size={13} aria-hidden="true" /> Move tab left
            </button>
          )}
          {tabIndex < pane.tabs.length - 1 && (
            <button type="button" role="menuitem" className={itemCls}
              onClick={moveTo({ kind: 'tab', paneId: pane.id, index: tabIndex + 2 })}>
              <ArrowRight size={13} aria-hidden="true" /> Move tab right
            </button>
          )}
        </div>
      )}
      {otherPanes.length > 0 && (
        <div className="mb-1 border-b border-port-border/60 pb-1">
          <div className="px-2 py-0.5 text-[10px] text-port-text-subtle">Group into pane</div>
          {otherPanes.map((target) => {
            const label = panelMap.get(target.activeTab)?.title || target.id;
            return (
              <button key={target.id} type="button" role="menuitem" className={itemCls}
                onClick={moveTo({ kind: 'center', paneId: target.id })}>
                <Move size={13} aria-hidden="true" /> Into {label}
              </button>
            );
          })}
        </div>
      )}
      <div>
        <div className="px-2 py-0.5 text-[10px] text-port-text-subtle">Dock to edge</div>
        {[
          ['left', 'Left column', ArrowLeft],
          ['right', 'Right column', ArrowRight],
          ['bottom', 'Bottom dock', ArrowDown],
          ...(canSplitSelf ? [['top', 'Split top', ArrowUp]] : []),
        ].map(([edge, label, Icon]) => (
          <button key={edge} type="button" role="menuitem" className={itemCls}
            onClick={moveTo(edge === 'top' ? { kind: 'split', paneId: pane.id, edge: 'top' } : { kind: 'edge', edge })}>
            <Icon size={13} aria-hidden="true" /> {label}
          </button>
        ))}
      </div>
    </div>,
    document.body,
  );
}

export default function DockPaneChrome({
  rect,
  panelMap,
  allPanes,
  idPrefix,
  draggingPanelId,
  dropTarget,
  registerTabStrip,
  onSelectTab,
  onTabPointerDown,
  onMoveTab,
  onToggleFold,
  onToggleCollapse,
}) {
  const { pane, x, y, width, height, folded, canFold, foldDir, collapseNodeId, collapseSide } = rect;
  const [menuOpen, setMenuOpen] = useState(false);
  const moveBtnRef = useRef(null);
  const activePanel = panelMap.get(pane.activeTab) || panelMap.get(pane.tabs[0]);
  const isHeaderDrop = dropTarget?.kind === 'tab' && dropTarget.paneId === pane.id;
  const isPaneDrop = (dropTarget?.kind === 'center' || dropTarget?.kind === 'split') && dropTarget.paneId === pane.id;

  const handleStripRef = useCallback((el) => registerTabStrip(pane.id, el), [pane.id, registerTabStrip]);

  const dockTabs = useMemo(() => pane.tabs.map((tabId) => {
    const panel = panelMap.get(tabId);
    if (!panel) return null;
    return {
      id: tabId,
      label: panel.title,
      icon: panel.icon,
      count: panel.badge,
      title: `Drag to move ${panel.title}`,
      dragging: draggingPanelId === tabId,
      onPointerDown: (event) => onTabPointerDown(event, tabId, pane.id),
    };
  }).filter(Boolean), [pane.id, pane.tabs, panelMap, draggingPanelId, onTabPointerDown]);

  return (
    <div
      data-pane-id={pane.id}
      data-folded={folded ? 'true' : undefined}
      data-drop-active={isPaneDrop ? 'true' : undefined}
      className="port-dock-pane"
      style={{ left: x, top: y, width, height }}
    >
      <div
        className="port-dock-header"
        data-header-drop={isHeaderDrop ? 'true' : undefined}
      >
        <TabPills
          variant="dock"
          tabs={dockTabs}
          activeTab={pane.activeTab}
          onChange={(tabId) => onSelectTab(pane.id, tabId)}
          ariaLabel={`${activePanel?.title || 'Pane'} tabs`}
          controlsIdPrefix={idPrefix}
          onStripRef={handleStripRef}
        />

        <div className="flex shrink-0 items-center gap-0.5">
          {!folded && activePanel?.headerActions}
          {activePanel && (
            <button
              ref={moveBtnRef}
              type="button"
              className={ICON_BTN}
              aria-label={`Arrange ${activePanel.title}`}
              aria-expanded={menuOpen}
              aria-haspopup="menu"
              title={`Move or dock ${activePanel.title}`}
              onClick={() => setMenuOpen((v) => !v)}
            >
              <Move size={12} aria-hidden="true" />
            </button>
          )}
          {collapseNodeId && collapseSide && (
            <button
              type="button"
              className={ICON_BTN}
              aria-label={`Collapse ${activePanel?.title || 'column'}`}
              title={`Collapse ${collapseSide} rail`}
              onClick={(event) => onToggleCollapse(collapseNodeId, collapseSide, pane.id, event.detail === 0)}
            >
              {collapseSide === 'left'
                ? <ChevronLeft size={14} aria-hidden="true" />
                : <ChevronRight size={14} aria-hidden="true" />}
            </button>
          )}
          {canFold && (
            <button
              type="button"
              className={ICON_BTN}
              aria-label={folded ? `Unfold ${activePanel?.title || 'pane'}` : `Fold ${activePanel?.title || 'pane'}`}
              aria-expanded={!folded}
              title={folded ? 'Expand pane' : 'Fold pane to header bar'}
              onClick={() => onToggleFold(pane.id)}
            >
              {(folded ? foldDir === 'down' : foldDir === 'up')
                ? <ChevronUp size={14} aria-hidden="true" />
                : <ChevronDown size={14} aria-hidden="true" />}
            </button>
          )}
        </div>
      </div>

      {menuOpen && activePanel && (
        <DockMovePopover
          triggerRef={moveBtnRef}
          pane={pane}
          activePanel={activePanel}
          allPanes={allPanes}
          panelMap={panelMap}
          onMove={onMoveTab}
          onClose={() => setMenuOpen(false)}
        />
      )}
    </div>
  );
}
