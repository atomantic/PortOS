// Pure split-tree layout engine for dockable, resizable, tab-grouped PortOS workspaces.
//
// Models a workspace as a recursive tree of `split` nodes (`direction: 'row' | 'col'`)
// and `pane` leaves (`tabs: string[]`, `activeTab: string`). All geometry calculations,
// drag-and-drop moves, resizes, side-rail collapses, vertical folds, and storage
// reconciliation live here as pure functions so Film Editor, Music DAW, Dashboard, and
// future studios share one tested layout core.

export const DOCK_GAP_PX = 6;
export const DOCK_HEADER_PX = 34;
export const DOCK_RAIL_PX = 32;
export const DOCK_MIN_PANE_W = 160;
export const DOCK_MIN_PANE_H = 96;
export const DOCK_EDGE_DROP_PX = 16;

let nextGeneratedId = 1;
const makeId = (prefix) => `${prefix}-${Date.now().toString(36)}-${nextGeneratedId++}`;

/** Create a leaf pane node. */
export function createDockPane(id, tabs, activeTab = tabs[0], extra = {}) {
  const uniqueTabs = [...new Set(tabs.filter(Boolean))];
  const resolvedActive = uniqueTabs.includes(activeTab) ? activeTab : uniqueTabs[0] ?? '';
  return {
    type: 'pane',
    id,
    tabs: uniqueTabs,
    activeTab: resolvedActive,
    ...(extra.collapsed ? { collapsed: extra.collapsed } : {}),
    ...(extra.folded ? { folded: true } : {}),
  };
}

/** Create a split container node (`row` = side-by-side columns, `col` = stacked rows). */
export function createDockSplit(id, direction, children, sizes = null, extra = {}) {
  const count = children.length;
  const raw = Array.isArray(sizes) && sizes.length === count
    ? sizes.map((n) => (Number.isFinite(n) && n > 0 ? n : 1))
    : Array.from({ length: count }, () => 1);
  const sum = raw.reduce((a, b) => a + b, 0) || 1;
  return {
    type: 'split',
    id,
    direction: direction === 'col' ? 'col' : 'row',
    sizes: raw.map((n) => n / sum),
    children,
    ...(extra.collapsed ? { collapsed: extra.collapsed } : {}),
  };
}

/** List every leaf pane node in reading order. */
export function listDockPanes(node, out = []) {
  if (!node) return out;
  if (node.type === 'pane') {
    out.push(node);
    return out;
  }
  for (const child of node.children || []) listDockPanes(child, out);
  return out;
}

/** Find the pane currently hosting `panelId`. */
export function findPaneForPanel(node, panelId) {
  if (!node) return null;
  if (node.type === 'pane') return node.tabs.includes(panelId) ? node : null;
  for (const child of node.children || []) {
    const found = findPaneForPanel(child, panelId);
    if (found) return found;
  }
  return null;
}

/** Find any node (split or pane) by its `id`. */
export function findDockNode(node, id) {
  if (!node) return null;
  if (node.id === id) return node;
  if (node.type === 'split') {
    for (const child of node.children || []) {
      const found = findDockNode(child, id);
      if (found) return found;
    }
  }
  return null;
}

function normalizeSizes(sizes, count) {
  if (count <= 0) return [];
  const base = Array.isArray(sizes) && sizes.length === count
    ? sizes.map((v) => (Number.isFinite(v) && v > 0 ? v : 1))
    : Array.from({ length: count }, () => 1);
  const sum = base.reduce((a, b) => a + b, 0) || count;
  return base.map((v) => v / sum);
}

/**
 * Prune empty panes, unwrap single-child splits, flatten same-direction nested
 * splits, normalize split ratios, and ensure at least one sibling stays open.
 */
export function normalizeDockTree(node) {
  if (!node || typeof node !== 'object') return null;
  if (node.type === 'pane') {
    const tabs = Array.isArray(node.tabs) ? [...new Set(node.tabs.filter((t) => typeof t === 'string' && t))] : [];
    if (!tabs.length) return null;
    const activeTab = tabs.includes(node.activeTab) ? node.activeTab : tabs[0];
    const next = { type: 'pane', id: node.id || makeId('pane'), tabs, activeTab };
    if (node.collapsed === 'left' || node.collapsed === 'right') next.collapsed = node.collapsed;
    if (node.folded) next.folded = true;
    return next;
  }
  if (node.type !== 'split' || !Array.isArray(node.children)) return null;

  const direction = node.direction === 'col' ? 'col' : 'row';
  const rawSizes = normalizeSizes(node.sizes, node.children.length);
  const nextChildren = [];
  const nextSizes = [];

  for (let i = 0; i < node.children.length; i += 1) {
    const child = normalizeDockTree(node.children[i]);
    if (!child) continue;
    const weight = rawSizes[i];
    if (child.type === 'split' && child.direction === direction && !child.collapsed) {
      for (let j = 0; j < child.children.length; j += 1) {
        nextChildren.push(child.children[j]);
        nextSizes.push(weight * child.sizes[j]);
      }
    } else {
      nextChildren.push(child);
      nextSizes.push(weight);
    }
  }

  if (!nextChildren.length) return null;
  if (nextChildren.length === 1) {
    const sole = nextChildren[0];
    // Preserve edge-collapse only if the outer split was collapsed and the child is a pane/split.
    if (sole.type === 'pane' && sole.folded) {
      const { folded: _drop, ...unfolded } = sole;
      return unfolded;
    }
    return sole;
  }

  // Ensure a column split never ends up with every pane folded, and a row split
  // never ends up with every child collapsed.
  let safeChildren = nextChildren;
  if (direction === 'col' && safeChildren.every((c) => c.type === 'pane' && c.folded)) {
    const { folded: _drop, ...firstOpen } = safeChildren[0];
    safeChildren = [firstOpen, ...safeChildren.slice(1)];
  }
  if (direction === 'row' && safeChildren.every((c) => c.collapsed)) {
    const { collapsed: _drop, ...firstOpen } = safeChildren[0];
    safeChildren = [firstOpen, ...safeChildren.slice(1)];
  }

  const result = {
    type: 'split',
    id: node.id || makeId('split'),
    direction,
    sizes: normalizeSizes(nextSizes, safeChildren.length),
    children: safeChildren,
  };
  if (node.collapsed === 'left' || node.collapsed === 'right') result.collapsed = node.collapsed;
  return result;
}

/**
 * Reconcile a saved layout against the current list of valid panel IDs and a
 * default tree. Strips unknown panels, deduplicates, and adds any new panels
 * into their default pane from `defaultTree`.
 */
export function reconcileDockTree(savedTree, defaultTree, validPanelIds) {
  const valid = new Set(validPanelIds);
  const fallback = normalizeDockTree(filterTreePanels(defaultTree, valid));
  if (!savedTree || !valid.size) return fallback;

  const seen = new Set();
  const pruned = normalizeDockTree(filterTreePanels(savedTree, valid, seen));
  if (!pruned) return fallback;

  // Append any valid panels missing from `pruned` into their default pane (if it still exists)
  // or into the first available pane.
  let next = pruned;
  const defaultPanes = listDockPanes(fallback);
  for (const panelId of validPanelIds) {
    if (seen.has(panelId)) continue;
    const defaultHome = defaultPanes.find((p) => p.tabs.includes(panelId));
    const existingHome = defaultHome ? findDockNode(next, defaultHome.id) : null;
    const targetPaneId = existingHome?.type === 'pane' ? existingHome.id : listDockPanes(next)[0]?.id;
    if (targetPaneId) {
      next = updatePane(next, targetPaneId, (pane) => ({
        ...pane,
        tabs: [...pane.tabs, panelId],
      }));
    }
  }
  return normalizeDockTree(next) || fallback;
}

function filterTreePanels(node, valid, seen = new Set()) {
  if (!node || typeof node !== 'object') return null;
  if (node.type === 'pane') {
    const tabs = [];
    for (const id of node.tabs || []) {
      if (valid.has(id) && !seen.has(id)) {
        seen.add(id);
        tabs.push(id);
      }
    }
    if (!tabs.length) return null;
    return {
      ...node,
      tabs,
      activeTab: tabs.includes(node.activeTab) ? node.activeTab : tabs[0],
    };
  }
  if (node.type === 'split' && Array.isArray(node.children)) {
    const children = [];
    const sizes = [];
    const baseSizes = normalizeSizes(node.sizes, node.children.length);
    for (let i = 0; i < node.children.length; i += 1) {
      const child = filterTreePanels(node.children[i], valid, seen);
      if (child) {
        children.push(child);
        sizes.push(baseSizes[i]);
      }
    }
    if (!children.length) return null;
    return { ...node, children, sizes };
  }
  return null;
}

function mapTree(node, fn) {
  if (!node) return node;
  if (node.type === 'pane') return fn(node);
  const mappedChildren = node.children.map((child) => mapTree(child, fn));
  const changed = mappedChildren.some((c, i) => c !== node.children[i]);
  const updated = changed ? { ...node, children: mappedChildren } : node;
  return fn(updated);
}

function updatePane(tree, paneId, updater) {
  return mapTree(tree, (node) => (node.type === 'pane' && node.id === paneId ? updater(node) : node));
}

/** Select a tab in `paneId` and unfold/expand its ancestors if hidden. */
export function activateDockTab(tree, paneId, tabId) {
  if (!tree) return tree;
  const target = findDockNode(tree, paneId);
  if (!target || target.type !== 'pane' || !target.tabs.includes(tabId)) return tree;
  return expandPathToPanel(
    updatePane(tree, paneId, (pane) => {
      const { folded: _drop, collapsed: _c, ...rest } = pane;
      return { ...rest, activeTab: tabId };
    }),
    tabId,
  );
}

function containsPanel(node, panelId) {
  if (!node) return false;
  if (node.type === 'pane') return node.tabs.includes(panelId);
  return node.children.some((c) => containsPanel(c, panelId));
}

function expandPathToPanel(node, panelId) {
  if (!node || !containsPanel(node, panelId)) return node;
  if (node.type === 'pane') {
    const { folded: _f, collapsed: _c, ...rest } = node;
    return { ...rest, activeTab: panelId };
  }
  const { collapsed: _c, ...rest } = node;
  return {
    ...rest,
    children: node.children.map((child) => (containsPanel(child, panelId) ? expandPathToPanel(child, panelId) : child)),
  };
}

/** Focus `panelId` wherever it currently lives, expanding any collapsed rail or folded pane. */
export function focusDockPanel(tree, panelId) {
  if (!tree || !containsPanel(tree, panelId)) return tree;
  return expandPathToPanel(tree, panelId);
}

/** Toggle side-rail collapse on an edge column node (either a pane or a stacked col split). */
export function toggleDockCollapse(tree, nodeId, side) {
  if (!tree || tree.type !== 'split' || tree.direction !== 'row') return tree;
  const index = tree.children.findIndex((c) => c.id === nodeId);
  if (index === -1) return tree;
  const target = tree.children[index];
  const isCollapsing = !target.collapsed;
  if (isCollapsing) {
    const openCount = tree.children.filter((c) => !c.collapsed).length;
    if (openCount <= 1) return tree;
  }
  const children = tree.children.map((child, i) => {
    if (i !== index) return child;
    if (isCollapsing) return { ...child, collapsed: side };
    const { collapsed: _drop, ...open } = child;
    return open;
  });
  return { ...tree, children };
}

/** Toggle vertical fold on a pane inside a `col` split (keeps at least one sibling open). */
export function toggleDockFold(tree, paneId) {
  if (!tree) return tree;
  const next = mapTree(tree, (node) => {
    if (node.type !== 'split' || node.direction !== 'col') return node;
    const index = node.children.findIndex((c) => c.type === 'pane' && c.id === paneId);
    if (index === -1) return node;
    const target = node.children[index];
    const willFold = !target.folded;
    if (willFold) {
      const openCount = node.children.filter((c) => !(c.type === 'pane' && c.folded)).length;
      if (openCount <= 1) return node;
    }
    const children = node.children.map((child, i) => {
      if (i !== index) return child;
      if (willFold) return { ...child, folded: true };
      const { folded: _drop, ...open } = child;
      return open;
    });
    return { ...node, children };
  });
  return next;
}

/** Minimum fraction for a split axis so panes stay >= DOCK_MIN_PANE_W / DOCK_MIN_PANE_H. */
export function dockSplitMinFraction(direction, extentPx = 0, minFraction = 0.08) {
  const minPx = direction === 'row' ? DOCK_MIN_PANE_W : DOCK_MIN_PANE_H;
  if (!Number.isFinite(extentPx) || extentPx <= 0) return minFraction;
  return Math.max(minFraction, minPx / extentPx);
}

/** Resize the boundary between `children[index]` and `children[index + 1]` in `splitId`. */
export function resizeDockSplit(tree, splitId, index, deltaFraction, minFraction = 0.08, extentPx = 0) {
  if (!tree || !Number.isFinite(deltaFraction) || deltaFraction === 0) return tree;
  return mapTree(tree, (node) => {
    if (node.type !== 'split' || node.id !== splitId) return node;
    if (index < 0 || index >= node.children.length - 1) return node;
    const sizes = [...node.sizes];
    const pairTotal = sizes[index] + sizes[index + 1];
    const effectiveMin = dockSplitMinFraction(node.direction, extentPx, minFraction);
    const floor = Math.min(effectiveMin, pairTotal / 2);
    const nextA = Math.max(floor, Math.min(pairTotal - floor, sizes[index] + deltaFraction));
    const nextB = pairTotal - nextA;
    if (Math.abs(nextA - sizes[index]) < 1e-6) return node;
    sizes[index] = nextA;
    sizes[index + 1] = nextB;
    return { ...node, sizes };
  });
}

/** Equalize all sibling sizes inside `splitId` (e.g. double-click on a splitter). */
export function equalizeDockSplit(tree, splitId) {
  if (!tree) return tree;
  return mapTree(tree, (node) => {
    if (node.type !== 'split' || node.id !== splitId) return node;
    const count = node.children.length;
    return { ...node, sizes: Array.from({ length: count }, () => 1 / count) };
  });
}

function removePanelFromTree(node, panelId) {
  if (!node) return node;
  if (node.type === 'pane') {
    if (!node.tabs.includes(panelId)) return node;
    const tabs = node.tabs.filter((t) => t !== panelId);
    const activeTab = tabs.includes(node.activeTab) ? node.activeTab : tabs[0] ?? '';
    return { ...node, tabs, activeTab };
  }
  return { ...node, children: node.children.map((c) => removePanelFromTree(c, panelId)) };
}

/**
 * Move `panelId` to a tab slot, pane center, pane edge split, or workspace outer edge.
 * Automatically prunes empty source panes and normalizes the split tree.
 */
export function moveDockTab(tree, panelId, target) {
  if (!tree || !panelId || !target) return tree;
  const sourcePane = findPaneForPanel(tree, panelId);
  if (!sourcePane) return tree;

  // Same-pane tab reorder
  if (target.kind === 'tab' && target.paneId === sourcePane.id) {
    const from = sourcePane.tabs.indexOf(panelId);
    const clampedTo = Math.max(0, Math.min(sourcePane.tabs.length, target.index));
    if (from === clampedTo || from + 1 === clampedTo) return activateDockTab(tree, sourcePane.id, panelId);
    const remaining = sourcePane.tabs.filter((t) => t !== panelId);
    const insertAt = clampedTo > from ? clampedTo - 1 : clampedTo;
    remaining.splice(insertAt, 0, panelId);
    return updatePane(tree, sourcePane.id, (pane) => ({ ...pane, tabs: remaining, activeTab: panelId }));
  }

  // Guard no-op drops of a sole tab onto its own pane
  if (sourcePane.tabs.length === 1 && target.paneId === sourcePane.id && (target.kind === 'center' || target.kind === 'split')) {
    return tree;
  }

  // Remove from source first (do NOT prune until insertion completes if target pane still exists)
  const withoutSource = removePanelFromTree(tree, panelId);

  if (target.kind === 'tab' || target.kind === 'center') {
    const inserted = updatePane(withoutSource, target.paneId, (pane) => {
      const nextTabs = [...pane.tabs];
      const at = target.kind === 'tab' ? Math.max(0, Math.min(nextTabs.length, target.index)) : nextTabs.length;
      nextTabs.splice(at, 0, panelId);
      const { folded: _f, collapsed: _c, ...open } = pane;
      return { ...open, tabs: nextTabs, activeTab: panelId };
    });
    return expandPathToPanel(normalizeDockTree(inserted), panelId);
  }

  if (target.kind === 'split') {
    const newPane = createDockPane(makeId('pane'), [panelId], panelId);
    const direction = target.edge === 'left' || target.edge === 'right' ? 'row' : 'col';
    const before = target.edge === 'left' || target.edge === 'top';
    const inserted = mapTree(withoutSource, (node) => {
      if (node.type !== 'pane' || node.id !== target.paneId) return node;
      const children = before ? [newPane, node] : [node, newPane];
      return createDockSplit(makeId('split'), direction, children, [0.5, 0.5]);
    });
    return expandPathToPanel(normalizeDockTree(inserted), panelId);
  }

  if (target.kind === 'edge') {
    const pruned = normalizeDockTree(withoutSource);
    if (!pruned) return tree;
    const newPane = createDockPane(makeId('pane'), [panelId], panelId);
    const direction = target.edge === 'left' || target.edge === 'right' ? 'row' : 'col';
    const before = target.edge === 'left' || target.edge === 'top';
    const edgeWeight = direction === 'row' ? 0.24 : 0.3;
    const wrapped = createDockSplit(
      makeId('split'),
      direction,
      before ? [newPane, pruned] : [pruned, newPane],
      before ? [edgeWeight, 1 - edgeWeight] : [1 - edgeWeight, edgeWeight],
    );
    return normalizeDockTree(wrapped);
  }

  return tree;
}

/**
 * Compute pixel rectangles for every leaf pane, collapsed edge rail, and resize
 * splitter in `tree` inside `{ width, height }`.
 */
export function computeDockRects(tree, bounds, options = {}) {
  const {
    gap = DOCK_GAP_PX,
    headerSize = DOCK_HEADER_PX,
    railSize = DOCK_RAIL_PX,
  } = options;
  const panes = new Map();
  const rails = [];
  const splitters = [];

  if (!tree || !bounds || bounds.width <= 0 || bounds.height <= 0) {
    return { panes, rails, splitters };
  }

  function layout(node, rect, meta) {
    if (node.type === 'pane') {
      if (meta.collapsedRailSide) {
        rails.push({
          nodeId: node.id,
          side: meta.collapsedRailSide,
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
          panes: [node],
        });
        return;
      }
      const folded = !!node.folded && meta.canFold;
      panes.set(node.id, {
        pane: node,
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        bodyX: rect.x + 1,
        bodyY: rect.y + headerSize + 1,
        bodyW: Math.max(0, rect.width - 2),
        bodyH: folded ? 0 : Math.max(0, rect.height - headerSize - 2),
        folded,
        canFold: meta.canFold,
        foldDir: meta.foldDir,
        collapseNodeId: meta.collapseNodeId,
        collapseSide: meta.collapseSide,
      });
      return;
    }

    if (meta.collapsedRailSide) {
      rails.push({
        nodeId: node.id,
        side: meta.collapsedRailSide,
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        panes: listDockPanes(node),
      });
      return;
    }

    const isRow = node.direction === 'row';
    const count = node.children.length;
    const totalGap = gap * Math.max(0, count - 1);
    const axisTotal = Math.max(0, (isRow ? rect.width : rect.height) - totalGap);
    const isRootRow = meta.isRoot && isRow;

    // Identify fixed-size children (collapsed edge columns in root row, or folded panes in a col)
    const openCount = isRow
      ? node.children.filter((c) => !c.collapsed).length
      : node.children.filter((c) => !(c.type === 'pane' && c.folded)).length;

    const fixedSizes = node.children.map((child, i) => {
      if (isRootRow && child.collapsed && (i === 0 || i === count - 1) && openCount >= 1) {
        return railSize;
      }
      if (!isRow && child.type === 'pane' && child.folded && openCount >= 1) {
        return headerSize;
      }
      return null;
    });

    const fixedSum = fixedSizes.reduce((acc, v) => acc + (v ?? 0), 0);
    const flexTotal = Math.max(0, axisTotal - fixedSum);
    const flexWeightSum = node.children.reduce((acc, _c, i) => (fixedSizes[i] == null ? acc + node.sizes[i] : acc), 0) || 1;
    const childSpans = node.children.map((_c, i) => (
      fixedSizes[i] != null ? fixedSizes[i] : (node.sizes[i] / flexWeightSum) * flexTotal
    ));

    let cursor = isRow ? rect.x : rect.y;
    for (let i = 0; i < count; i += 1) {
      const child = node.children[i];
      const span = childSpans[i];
      const childRect = isRow
        ? { x: cursor, y: rect.y, width: span, height: rect.height }
        : { x: rect.x, y: cursor, width: rect.width, height: span };

      const edgeSide = isRootRow && i === 0 ? 'left' : isRootRow && i === count - 1 ? 'right' : null;
      const collapsedRailSide = edgeSide && child.collapsed && openCount >= 1 ? edgeSide : null;
      const collapseSide = edgeSide && openCount > 1 ? edgeSide : meta.collapseSide;
      const collapseNodeId = edgeSide && openCount > 1 ? child.id : meta.collapseNodeId;
      const canFold = !isRow && child.type === 'pane' && count >= 2 && (child.folded || openCount > 1);
      const foldDir = !isRow ? (i === 0 ? 'up' : 'down') : null;

      layout(child, childRect, {
        isRoot: false,
        collapsedRailSide,
        collapseSide,
        collapseNodeId,
        canFold,
        foldDir,
      });

      if (i < count - 1) {
        const bothFlex = fixedSizes[i] == null && fixedSizes[i + 1] == null;
        if (bothFlex && flexTotal > 0) {
          const prevWeight = node.sizes[i];
          const pairWeight = prevWeight + node.sizes[i + 1];
          const valueNow = Math.round((prevWeight / (pairWeight || 1)) * 100);
          splitters.push({
            id: `${node.id}:${i}`,
            splitId: node.id,
            index: i,
            orientation: isRow ? 'vertical' : 'horizontal',
            x: isRow ? cursor + span : rect.x,
            y: isRow ? rect.y : cursor + span,
            width: isRow ? gap : rect.width,
            height: isRow ? rect.height : gap,
            flexTotal,
            flexWeightSum,
            valueNow,
          });
        }
      }
      cursor += span + gap;
    }
  }

  layout(tree, { x: 0, y: 0, width: bounds.width, height: bounds.height }, {
    isRoot: true,
    collapsedRailSide: null,
    collapseSide: null,
    collapseNodeId: null,
    canFold: false,
    foldDir: null,
  });

  return { panes, rails, splitters };
}

/**
 * Resolve the active drop zone and preview overlay rect for a pointer position
 * relative to the workspace canvas during a tab drag.
 */
export function resolveDockDropTarget(point, canvasSize, rects, tree, draggingPanelId, tabStripRects = null, options = {}) {
  const { headerSize = DOCK_HEADER_PX, edgeDrop = DOCK_EDGE_DROP_PX } = options;
  if (!point || !canvasSize || canvasSize.width <= 0 || canvasSize.height <= 0) return null;
  const { x, y } = point;
  if (x < 0 || y < 0 || x > canvasSize.width || y > canvasSize.height) return null;

  const sourcePane = findPaneForPanel(tree, draggingPanelId);
  const soleInSource = sourcePane?.tabs.length === 1;

  // 1) Outer workspace edges -> create a full-span side column or top/bottom dock
  if (x <= edgeDrop) {
    return {
      kind: 'edge',
      edge: 'left',
      label: 'Dock left',
      previewRect: { x: 0, y: 0, width: Math.min(180, canvasSize.width * 0.25), height: canvasSize.height },
    };
  }
  if (x >= canvasSize.width - edgeDrop) {
    const w = Math.min(180, canvasSize.width * 0.25);
    return {
      kind: 'edge',
      edge: 'right',
      label: 'Dock right',
      previewRect: { x: canvasSize.width - w, y: 0, width: w, height: canvasSize.height },
    };
  }
  if (y >= canvasSize.height - edgeDrop) {
    const h = Math.min(180, canvasSize.height * 0.28);
    return {
      kind: 'edge',
      edge: 'bottom',
      label: 'Dock bottom',
      previewRect: { x: 0, y: canvasSize.height - h, width: canvasSize.width, height: h },
    };
  }

  // 2) Hit-test visible panes
  for (const [paneId, rect] of rects.panes.entries()) {
    if (x < rect.x || x > rect.x + rect.width || y < rect.y || y > rect.y + rect.height) continue;

    // Header band -> merge/reorder tab inside this pane's tab strip
    if (y <= rect.y + headerSize || rect.folded) {
      let index = rect.pane.tabs.length;
      let indicatorX = rect.x + 8;
      const tabBoxes = tabStripRects?.get(paneId);
      if (tabBoxes && tabBoxes.length) {
        index = tabBoxes.length;
        indicatorX = tabBoxes[tabBoxes.length - 1].right;
        for (let i = 0; i < tabBoxes.length; i += 1) {
          const mid = (tabBoxes[i].left + tabBoxes[i].right) / 2;
          if (x < mid) {
            index = i;
            indicatorX = tabBoxes[i].left;
            break;
          }
        }
      }
      return {
        kind: 'tab',
        paneId,
        index,
        indicatorX,
        previewRect: { x: rect.x, y: rect.y, width: rect.width, height: headerSize },
      };
    }

    // Cannot split or center-drop a sole tab onto its own pane
    if (soleInSource && sourcePane.id === paneId) return null;

    // Body 5-zone hit test: outer 26% splits, center 48% docks as tab
    const bx = x - rect.x;
    const by = y - (rect.y + headerSize);
    const bw = Math.max(1, rect.width);
    const bh = Math.max(1, rect.height - headerSize);
    const rx = bx / bw;
    const ry = by / bh;
    const edgeThreshold = 0.26;
    const distances = [
      { edge: 'left', d: rx },
      { edge: 'right', d: 1 - rx },
      { edge: 'top', d: ry },
      { edge: 'bottom', d: 1 - ry },
    ].sort((a, b) => a.d - b.d);

    if (distances[0].d <= edgeThreshold) {
      const { edge } = distances[0];
      const previewRect = edge === 'left'
        ? { x: rect.x, y: rect.y, width: rect.width / 2, height: rect.height }
        : edge === 'right'
          ? { x: rect.x + rect.width / 2, y: rect.y, width: rect.width / 2, height: rect.height }
          : edge === 'top'
            ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height / 2 }
            : { x: rect.x, y: rect.y + rect.height / 2, width: rect.width, height: rect.height / 2 };
      return { kind: 'split', paneId, edge, previewRect };
    }

    return {
      kind: 'center',
      paneId,
      previewRect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    };
  }

  return null;
}

/** Build a balanced default multi-column dock tree for an arbitrary list of panel IDs (e.g. Dashboard widgets). */
export function buildGridDockTree(panelIds, columns = 3) {
  const unique = [...new Set(panelIds.filter(Boolean))];
  if (!unique.length) return null;
  if (unique.length === 1) return createDockPane('pane-0', unique, unique[0]);
  const colCount = Math.min(Math.max(1, columns), unique.length);
  const buckets = Array.from({ length: colCount }, () => []);
  unique.forEach((id, i) => { buckets[i % colCount].push(id); });
  const cols = buckets.map((ids, colIdx) => (
    ids.length === 1
      ? createDockPane(`col-${colIdx}-0`, [ids[0]], ids[0])
      : createDockSplit(`col-${colIdx}`, 'col', ids.map((id, rowIdx) => createDockPane(`col-${colIdx}-${rowIdx}`, [id], id)))
  ));
  return cols.length === 1 ? cols[0] : createDockSplit('root', 'row', cols);
}
