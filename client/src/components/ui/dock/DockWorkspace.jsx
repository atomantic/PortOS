// Theme-aware dockable workspace with draggable tabs, resizable split panes, side-rail collapse, and mobile fallback.
//
// Keeps every panel mounted in a flat positioned layer list so dragging a tab
// across panes never unmounts media players, audio engines, or draft editors.
// Below `mobileBreakpoint` px container width it switches automatically to a
// single-column tabbed view to preserve PortOS's narrow-container contract.

import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  DOCK_GAP_PX,
  DOCK_HEADER_PX,
  DOCK_RAIL_PX,
  activateDockTab,
  computeDockRects,
  equalizeDockSplit,
  findDockNode,
  focusDockPanel,
  listDockPanes,
  moveDockTab,
  resizeDockSplit,
  resolveDockDropTarget,
  toggleDockCollapse,
  toggleDockFold,
} from '../../../lib/dockLayout.js';
import { focusGroup } from '../../../lib/a11yKeyboard';
import { ChevronLeft, ChevronRight } from '../../icons';
import TabPills, { tabButtonId, tabPanelId } from '../TabPills.jsx';
import DockPaneChrome from './DockPaneChrome.jsx';
import DockSplitter from './DockSplitter.jsx';

const DRAG_THRESHOLD_PX = 6;
const DEFAULT_VIRTUAL_SIZE = { width: 1200, height: 760 };

export default function DockWorkspace({
  layout,
  onLayoutChange,
  panels,
  ariaLabel = 'Dockable workspace',
  mobileBreakpoint = 768,
  mobileOverride = null,
  panelRequest = null,
  initialMobilePanel = null,
  interactivePanelId = null,
  gap = DOCK_GAP_PX,
  headerSize = DOCK_HEADER_PX,
  railSize = DOCK_RAIL_PX,
  className = '',
  flush = false,
}) {
  const idPrefix = useId();
  const canvasRef = useRef(null);
  const tabStripNodes = useRef(new Map());
  const tabStripPlaces = useRef(new Map()); // paneId -> { scrollLeft, focusedId }
  const [measured, setMeasured] = useState({ width: 0, height: 0 });
  const [selectedMobilePanel, setMobilePanelId] = useState(() => initialMobilePanel ?? panels[0]?.id ?? '');
  const mobilePanelId = mobileOverride ?? selectedMobilePanel;
  // Where focus goes after a keyboard action has removed the control it was on:
  // applied once the new layout is on the page. A pointer never moves it to a control.
  const [focusNext, setFocusNext] = useState(null); // { id, group? }
  useLayoutEffect(() => {
    if (!focusNext) return;
    const target = document.getElementById(focusNext.id);
    if (focusNext.group) focusGroup(target);
    else target?.focus();
  }, [focusNext]);
  // Track panels that have been shown at least once so inactive tabs and
  // collapsed/folded panes don't mount until first visibility, yet never
  // unmount afterward (preserving players, audio engines, and draft state).
  const [visitedIds, setVisitedIds] = useState(() => new Set());
  const [drag, setDrag] = useState(null); // { panelId, sourcePaneId, startX, startY, x, y, active, dropTarget }
  const [announcement, setAnnouncement] = useState('');

  const panelMap = useMemo(() => new Map(panels.map((p) => [p.id, p])), [panels]);
  const allPanes = useMemo(() => listDockPanes(layout), [layout]);

  // Keep mobilePanelId valid if the panel list changes.
  useEffect(() => {
    if (panels.length && !panelMap.has(mobilePanelId)) setMobilePanelId(panels[0].id);
  }, [panels, panelMap, mobilePanelId]);

  useLayoutEffect(() => {
    const el = canvasRef.current;
    if (!el) return undefined;
    const sync = () => {
      const nextW = el.clientWidth;
      const nextH = el.clientHeight;
      setMeasured((prev) => (prev.width === nextW && prev.height === nextH ? prev : { width: nextW, height: nextH }));
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Unmeasured `0x0` (SSR / happy-dom unit tests / pre-paint) uses virtual desktop bounds so
  // every active pane stays mounted and reachable without collapsing to single-tab mobile mode.
  const isMobile = measured.width > 0 && measured.width < mobileBreakpoint;
  const effectiveSize = measured.width > 0 && measured.height > 0 ? measured : DEFAULT_VIRTUAL_SIZE;
  const mobileIdPrefix = `${idPrefix}-m`;

  // A header shortcut selects a tab once per request. Recording still takes
  // precedence and the user can freely switch tabs after the shortcut. A dock
  // that mounts with an earlier request shows its panel but leaves focus alone.
  // In one column the panel on screen gives way, so focus inside it moves to the
  // new panel, which takes no keys.
  const mountRequest = useRef(panelRequest);
  useEffect(() => {
    if (!panelRequest) return;
    const { panelId, takeFocus } = panelRequest;
    const givesWay = isMobile && panelId !== mobilePanelId && canvasRef.current.contains(document.activeElement);
    setMobilePanelId(panelId);
    if (panelRequest === mountRequest.current) return;
    if (takeFocus) setFocusNext({ id: tabButtonId(isMobile ? mobileIdPrefix : idPrefix, panelId) });
    else if (givesWay) setFocusNext({ id: tabPanelId(mobileIdPrefix, panelId), group: true });
  }, [panelRequest]);

  // A panel opened by code can cover the one that holds focus ("Open Code" in the DAW's inspector): go on in the new panel, not at the top of the page.
  useLayoutEffect(() => {
    const covered = document.activeElement?.closest('[role="tabpanel"][hidden]');
    if (isMobile || !covered || !canvasRef.current.contains(covered)) return;
    const pane = allPanes.find(({ tabs }) => tabs.some((id) => tabPanelId(idPrefix, id) === covered.id));
    if (pane) focusGroup(document.getElementById(tabPanelId(idPrefix, pane.activeTab)));
  }, [allPanes, isMobile, idPrefix]);

  const rects = useMemo(
    () => computeDockRects(layout, effectiveSize, { gap, headerSize, railSize }),
    [layout, effectiveSize, gap, headerSize, railSize],
  );

  // Map each selected panelId to its pane's rect (none for an inactive tab or a collapsed rail; a folded pane shows no body).
  const paneRectByPanel = useMemo(() => new Map([...rects.panes.values()].map((rect) => [rect.pane.activeTab, rect])), [rects]);

  // Map each leaf paneId to its nearest active horizontal (row) and vertical (col) splitters
  // so DockPaneChrome can offer single-pointer resize and equalize controls without dragging.
  const paneSplitsMap = useMemo(() => {
    const splitterByKey = new Map(rects.splitters.map((s) => [s.id, s]));
    const result = new Map();
    const walk = (node, ancestors) => {
      if (!node) return;
      if (node.type === 'pane') {
        result.set(node.id, ancestors);
        return;
      }
      if (node.type !== 'split') return;
      for (let i = 0; i < node.children.length; i += 1) {
        const after = splitterByKey.get(`${node.id}:${i}`);
        const before = i > 0 ? splitterByKey.get(`${node.id}:${i - 1}`) : null;
        const activeSplit = after ? { splitter: after, growSign: 1 } : before ? { splitter: before, growSign: -1 } : null;
        walk(node.children[i], activeSplit ? { ...ancestors, [node.direction]: activeSplit } : ancestors);
      }
    };
    walk(layout, { row: null, col: null });
    return result;
  }, [layout, rects.splitters]);

  useEffect(() => {
    const newlyVisible = [];
    if (isMobile) {
      if (mobilePanelId && !visitedIds.has(mobilePanelId)) newlyVisible.push(mobilePanelId);
    } else {
      for (const [id, { folded }] of paneRectByPanel) {
        if (!folded && !visitedIds.has(id)) newlyVisible.push(id);
      }
    }
    if (newlyVisible.length === 0) return;
    setVisitedIds((prev) => {
      const next = new Set(prev);
      for (const id of newlyVisible) next.add(id);
      return next;
    });
  }, [isMobile, mobilePanelId, paneRectByPanel, visitedIds]);

  // Selecting a tab mounts the pane's frame again beside the new panel: the strip keeps its scroll position and focus.
  const registerTabStrip = useCallback((paneId, el) => {
    if (!el) {
      const strip = tabStripNodes.current.get(paneId);
      const focused = document.activeElement;
      tabStripPlaces.current.set(paneId, { scrollLeft: strip.scrollLeft, focusedId: strip.contains(focused) ? focused.id : null });
      tabStripNodes.current.delete(paneId);
      return;
    }
    tabStripNodes.current.set(paneId, el);
    const place = tabStripPlaces.current.get(paneId);
    if (!place) return;
    el.scrollLeft = place.scrollLeft;
    const tab = document.getElementById(place.focusedId);
    if (el.contains(tab) && document.activeElement === document.body) tab.focus({ preventScroll: true });
  }, []);

  const readTabStripRects = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const canvasBox = canvas.getBoundingClientRect();
    const result = new Map();
    for (const [paneId, strip] of tabStripNodes.current.entries()) {
      const boxes = [];
      for (const btn of strip.querySelectorAll('[role="tab"]')) {
        const b = btn.getBoundingClientRect();
        boxes.push({ left: b.left - canvasBox.left, right: b.right - canvasBox.left });
      }
      result.set(paneId, boxes);
    }
    return result;
  }, []);

  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const rectsRef = useRef(rects);
  rectsRef.current = rects;
  const sizeRef = useRef(effectiveSize);
  sizeRef.current = effectiveSize;
  const onLayoutChangeRef = useRef(onLayoutChange);
  onLayoutChangeRef.current = onLayoutChange;
  const panelMapRef = useRef(panelMap);
  panelMapRef.current = panelMap;

  const suppressClickRef = useRef(false);
  const dragCleanupRef = useRef(null);
  useEffect(() => () => dragCleanupRef.current?.(), []);

  const onTabPointerDown = useCallback((event, panelId, sourcePaneId) => {
    if (event.button > 0) return;
    dragCleanupRef.current?.();

    const state = {
      panelId,
      sourcePaneId,
      startX: event.clientX,
      startY: event.clientY,
      x: event.clientX,
      y: event.clientY,
      active: false,
      dropTarget: null,
    };

    const onMove = (moveEvent) => {
      const dx = moveEvent.clientX - state.startX;
      const dy = moveEvent.clientY - state.startY;
      if (!state.active && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
      state.active = true;
      state.x = moveEvent.clientX;
      state.y = moveEvent.clientY;
      const canvas = canvasRef.current;
      let nextDrop = null;
      if (canvas) {
        const box = canvas.getBoundingClientRect();
        const point = { x: moveEvent.clientX - box.left, y: moveEvent.clientY - box.top };
        nextDrop = resolveDockDropTarget(
          point,
          sizeRef.current,
          rectsRef.current,
          layoutRef.current,
          state.panelId,
          readTabStripRects(),
          { headerSize },
        );
      }
      state.dropTarget = nextDrop;
      setDrag({ ...state });
    };

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKey);
      dragCleanupRef.current = null;
      setDrag(null);
    };

    const onUp = () => {
      const wasActive = state.active;
      const committedDrop = state.dropTarget;
      cleanup();
      if (wasActive) {
        suppressClickRef.current = true;
        queueMicrotask(() => { suppressClickRef.current = false; });
        if (committedDrop) {
          const nextTree = moveDockTab(layoutRef.current, state.panelId, committedDrop);
          if (nextTree !== layoutRef.current) {
            onLayoutChangeRef.current(nextTree);
            const name = panelMapRef.current.get(state.panelId)?.title || state.panelId;
            setAnnouncement(`Moved ${name}`);
          }
        }
      }
    };

    const onCancel = () => cleanup();
    const onKey = (keyEvent) => {
      if (keyEvent.key === 'Escape') cleanup();
    };

    // Attach synchronously on pointerdown so fast drags never drop early frames.
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKey);
    dragCleanupRef.current = cleanup;
  }, [headerSize, readTabStripRects]);

  const handleSelectTab = useCallback((paneId, tabId) => {
    if (suppressClickRef.current) return;
    onLayoutChange((prev) => activateDockTab(prev, paneId, tabId));
  }, [onLayoutChange]);

  const handleMoveTab = useCallback((panelId, target, takeFocus) => {
    onLayoutChange((prev) => moveDockTab(prev, panelId, target));
    if (takeFocus) setFocusNext({ id: tabButtonId(idPrefix, panelId) });
    const name = panelMap.get(panelId)?.title || panelId;
    setAnnouncement(`Moved ${name}`);
  }, [onLayoutChange, panelMap, idPrefix]);

  const handleResize = useCallback((splitId, index, deltaFraction, extentPx, announceMeta = null) => {
    if (!announceMeta) {
      onLayoutChange((prev) => resizeDockSplit(prev, splitId, index, deltaFraction, 0.08, extentPx));
      return;
    }
    const prevTree = layoutRef.current;
    const nextTree = resizeDockSplit(prevTree, splitId, index, deltaFraction, 0.08, extentPx);
    const changed = nextTree !== prevTree;
    if (changed) {
      onLayoutChange((prev) => resizeDockSplit(prev, splitId, index, deltaFraction, 0.08, extentPx));
    }
    const splitNode = findDockNode(nextTree, splitId);
    const rawWeight = splitNode?.sizes?.[announceMeta.childIndex];
    const pct = Number.isFinite(rawWeight)
      ? Math.round((rawWeight / (announceMeta.flexWeightSum || 1)) * 100)
      : null;
    const sizeText = pct != null ? `${pct}%` : '';
    if (changed) {
      setAnnouncement(`${announceMeta.title} ${announceMeta.axis} ${sizeText}`.trim());
    } else {
      const bound = announceMeta.direction > 0 ? 'maximum' : 'minimum';
      setAnnouncement(
        sizeText
          ? `${announceMeta.title} at ${bound} ${announceMeta.axis} (${sizeText})`
          : `${announceMeta.title} at ${bound} ${announceMeta.axis}`,
      );
    }
  }, [onLayoutChange]);

  const handleEqualize = useCallback((splitId) => {
    onLayoutChange((prev) => equalizeDockSplit(prev, splitId));
    setAnnouncement('Reset split proportions');
  }, [onLayoutChange]);

  const handleToggleFold = useCallback((paneId) => {
    onLayoutChange((prev) => toggleDockFold(prev, paneId));
  }, [onLayoutChange]);

  const railButtonId = (paneId) => `${idPrefix}-rail-${paneId}`;
  const handleToggleCollapse = (nodeId, side, paneId, takeFocus) => {
    onLayoutChange((prev) => toggleDockCollapse(prev, nodeId, side));
    if (takeFocus) setFocusNext({ id: railButtonId(paneId) });
  };

  const handleExpandRailPanel = (panelId, takeFocus) => {
    onLayoutChange((prev) => focusDockPanel(prev, panelId));
    if (takeFocus) setFocusNext({ id: tabButtonId(idPrefix, panelId) });
  };

  // Freeze dock controls without unmounting players or locking the one live panel.
  const locked = interactivePanelId != null;
  const activeDrag = drag?.active ? drag : null;
  const draggingPanel = activeDrag ? panelMap.get(activeDrag.panelId) : null;
  const dropTarget = activeDrag?.dropTarget ?? null;
  const mobileTabs = useMemo(
    () => panels.map((panel) => ({ id: panel.id, label: panel.title, icon: panel.icon, count: panel.badge })),
    [panels],
  );

  return (
    <div
      role="region"
      aria-label={ariaLabel}
      className={`port-dock-workspace ${flush ? '' : 'p-1.5'} ${className}`}
    >
      <span role="status" className="sr-only">{announcement}</span>

      <div ref={canvasRef} className={isMobile ? 'flex min-h-0 flex-1 flex-col gap-1.5' : 'port-dock-canvas'}>
      {isMobile ? (
        <>
          <div className="shrink-0" inert={locked || undefined}>
            <TabPills
            variant="pills"
            size="xs"
            tabs={mobileTabs}
            activeTab={mobilePanelId}
            onChange={setMobilePanelId}
            ariaLabel={`${ariaLabel} panels`}
            controlsIdPrefix={mobileIdPrefix}
            />
          </div>
          <div className="relative min-h-0 flex-1 overflow-auto rounded-lg border border-port-border bg-port-card">
            {panels.map((panel) => {
              const active = panel.id === mobilePanelId;
              const mounted = Boolean(panel.eager) || active || visitedIds.has(panel.id);
              return (
                <div
                  key={panel.id}
                  role="tabpanel"
                  id={tabPanelId(mobileIdPrefix, panel.id)}
                  aria-labelledby={tabButtonId(mobileIdPrefix, panel.id)}
                  hidden={!active}
                  inert={(locked && panel.id !== interactivePanelId) || undefined}
                  // A grid row has a definite height, which a panel that fills its pane (`h-full`) needs: the Film picture is 0px high without one.
                  className={panel.padless ? `grid min-h-full grid-cols-[minmax(0,1fr)] ${panel.headerActions && active ? 'grid-rows-[auto_1fr]' : ''}` : 'p-2.5'}
                >
                  {panel.headerActions && active && (
                    <div className="mb-2 flex flex-wrap items-center justify-end gap-1.5 border-b border-port-border/60 pb-2">
                      {panel.headerActions}
                    </div>
                  )}
                  {mounted ? panel.content : null}
                </div>
              );
            })}
          </div>
        </>
      ) : (
        <>
          {/* 1) Collapsed left/right side rails */}
          <div className="contents" inert={locked || undefined}>
          {rects.rails.map((rail) => (
            <div
              key={rail.nodeId}
              className="port-dock-rail"
              style={{ left: rail.x, top: rail.y, width: rail.width, height: rail.height }}
            >
              {rail.panes.map((pane) => {
                const panel = panelMap.get(pane.activeTab) || panelMap.get(pane.tabs[0]);
                if (!panel) return null;
                return (
                  <button
                    key={pane.id}
                    id={railButtonId(pane.id)}
                    type="button"
                    className="port-dock-rail-btn"
                    aria-label={`Expand ${panel.title}`}
                    title={`Expand ${panel.title}`}
                    onClick={(event) => handleExpandRailPanel(panel.id, event.detail === 0)}
                  >
                    {rail.side === 'left'
                      ? <ChevronRight size={13} aria-hidden="true" />
                      : <ChevronLeft size={13} aria-hidden="true" />}
                    <span className="port-dock-rail-label">{panel.title}</span>
                  </button>
                );
              })}
            </div>
          ))}
          </div>

          {/* 2) Flat non-unmounting panel layers positioned over their active pane's body. Tab follows the DOM order, so each pane's
              frame (tabs + fold/collapse/arrange actions) comes just before the panel it shows. Only the frame changes place:
              a layer that moves in the DOM would reload its iframes and stop its players. */}
          {panels.map((panel) => {
            const rect = paneRectByPanel.get(panel.id);
            const visible = !!rect && !rect.folded;
            const mounted = Boolean(panel.eager) || visible || visitedIds.has(panel.id);
            return (
              <Fragment key={panel.id}>
              {rect && (
                <DockPaneChrome
                  key={rect.pane.id}
                  rect={rect}
                  inert={locked || undefined}
                  panelMap={panelMap}
                  allPanes={allPanes}
                  idPrefix={idPrefix}
                  draggingPanelId={activeDrag?.panelId ?? null}
                  dropTarget={dropTarget}
                  registerTabStrip={registerTabStrip}
                  onSelectTab={handleSelectTab}
                  onTabPointerDown={onTabPointerDown}
                  onMoveTab={handleMoveTab}
                  onToggleFold={handleToggleFold}
                  onToggleCollapse={handleToggleCollapse}
                  paneSplits={paneSplitsMap.get(rect.pane.id) ?? null}
                  onResize={handleResize}
                  onEqualize={handleEqualize}
                />
              )}
              <div
                role="tabpanel"
                id={tabPanelId(idPrefix, panel.id)}
                aria-labelledby={tabButtonId(idPrefix, panel.id)}
                hidden={!visible}
                inert={(locked && panel.id !== interactivePanelId) || undefined}
                className={`port-dock-layer ${panel.className || ''}`}
                style={visible ? {
                  left: rect.bodyX,
                  top: rect.bodyY,
                  width: rect.bodyW,
                  height: rect.bodyH,
                } : undefined}
              >
                <div className={panel.padless ? 'flex min-h-0 flex-1 flex-col overflow-hidden' : 'min-h-0 flex-1 overflow-auto p-2.5'}>
                  {mounted ? panel.content : null}
                </div>
              </div>
              </Fragment>
            );
          })}

          {/* 3) Resize splitters inside gaps */}
          <div className="contents" inert={locked || undefined}>
          {rects.splitters.map((splitter) => (
            <DockSplitter
              key={splitter.id}
              splitter={splitter}
              label={`Resize ${splitter.panelIds.map((id) => panelMap.get(id)?.title ?? id).join(' and ')}`}
              onResize={handleResize}
              onEqualize={handleEqualize}
            />
          ))}

          </div>
          {/* 4) Live drop preview overlay */}
          {dropTarget && dropTarget.kind !== 'tab' && dropTarget.previewRect && (
            <div
              aria-hidden="true"
              className="port-dock-dropzone"
              style={{
                left: dropTarget.previewRect.x,
                top: dropTarget.previewRect.y,
                width: dropTarget.previewRect.width,
                height: dropTarget.previewRect.height,
              }}
            >
              <span className="port-dock-drop-label">
                {dropTarget.label || (dropTarget.kind === 'center' ? 'Dock as tab' : `Split ${dropTarget.edge}`)}
              </span>
            </div>
          )}

          {dropTarget && dropTarget.kind === 'tab' && dropTarget.previewRect && (
            <div
              aria-hidden="true"
              className="port-dock-tab-indicator"
              style={{
                left: Math.max(dropTarget.previewRect.x + 2, dropTarget.indicatorX - 1),
                top: dropTarget.previewRect.y + 7,
              }}
            />
          )}
        </>
      )}
      </div>

      {activeDrag && draggingPanel && createPortal(
        <div
          aria-hidden="true"
          className="port-dock-ghost"
          style={{ left: activeDrag.x, top: activeDrag.y }}
        >
          {draggingPanel.icon && <draggingPanel.icon size={13} aria-hidden="true" />}
          <span>{draggingPanel.title}</span>
        </div>,
        document.body,
      )}
    </div>
  );
}
