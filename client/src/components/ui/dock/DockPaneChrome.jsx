// Renders one docked pane frame with draggable tabs, panel actions, fold, collapse, and keyboard dock menu.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowDown, ArrowLeft, ArrowRight, ArrowUp, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Move,
} from '../../icons';
import TabPills from '../TabPills.jsx';

const ICON_BTN = 'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-port-text-muted hover:bg-port-border/40 hover:text-port-text pointer-coarse:min-h-11 pointer-coarse:min-w-11';
const MENU_ITEM_SELECTOR = '[role^="menuitem"]:not(:disabled)';

function DockMovePopover({ triggerRef, pane, activePanel, allPanes, panelMap, onMove, onClose }) {
  const menuRef = useRef(null);
  const [pos, setPos] = useState({ top: 0, left: 0 });

  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const menuWidth = 216;
    const left = Math.max(8, Math.min(window.innerWidth - menuWidth - 8, rect.right - menuWidth));
    const top = Math.min(window.innerHeight - 240, rect.bottom + 4);
    setPos({ top, left });
  }, [triggerRef]);

  useEffect(() => {
    const first = menuRef.current?.querySelector(MENU_ITEM_SELECTOR);
    first?.focus();
    const onKey = (event) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
        triggerRef.current?.focus();
      }
    };
    const onPointerDown = (event) => {
      if (menuRef.current?.contains(event.target) || triggerRef.current?.contains(event.target)) return;
      onClose();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onPointerDown);
    };
  }, [onClose, triggerRef]);

  const onMenuKeyDown = (event) => {
    const nodes = Array.from(menuRef.current?.querySelectorAll(MENU_ITEM_SELECTOR) || []);
    if (!nodes.length) return;
    const idx = nodes.indexOf(document.activeElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      nodes[idx === -1 ? 0 : (idx + 1) % nodes.length]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      nodes[idx === -1 ? nodes.length - 1 : (idx - 1 + nodes.length) % nodes.length]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      nodes[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      nodes[nodes.length - 1]?.focus();
    } else if (event.key === 'Tab') {
      onClose();
      triggerRef.current?.focus();
    }
  };

  const tabIndex = pane.tabs.indexOf(activePanel.id);
  const otherPanes = allPanes.filter((candidate) => candidate.id !== pane.id);
  const canSplitSelf = pane.tabs.length > 1;
  const itemCls = 'flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-port-text hover:bg-port-border/40 pointer-coarse:min-h-11';

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={`Arrange ${activePanel.title}`}
      onKeyDown={onMenuKeyDown}
      className="port-opaque-surface fixed z-[9980] w-54 max-w-[calc(100vw-1rem)] rounded-lg border border-port-border p-1.5 shadow-xl"
      style={{ top: pos.top, left: pos.left }}
    >
      <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-port-text-muted">
        Dock {activePanel.title}
      </div>
      {pane.tabs.length > 1 && (
        <div className="mb-1 border-b border-port-border/60 pb-1">
          {tabIndex > 0 && (
            <button type="button" role="menuitem" className={itemCls}
              onClick={() => { onMove(activePanel.id, { kind: 'tab', paneId: pane.id, index: tabIndex - 1 }); onClose(); }}>
              <ArrowLeft size={13} aria-hidden="true" /> Move tab left
            </button>
          )}
          {tabIndex < pane.tabs.length - 1 && (
            <button type="button" role="menuitem" className={itemCls}
              onClick={() => { onMove(activePanel.id, { kind: 'tab', paneId: pane.id, index: tabIndex + 2 }); onClose(); }}>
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
                onClick={() => { onMove(activePanel.id, { kind: 'center', paneId: target.id }); onClose(); }}>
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
            onClick={() => {
              onMove(activePanel.id, edge === 'top' ? { kind: 'split', paneId: pane.id, edge: 'top' } : { kind: 'edge', edge });
              onClose();
            }}>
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
              onClick={() => onToggleCollapse(collapseNodeId, collapseSide)}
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
