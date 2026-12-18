// Translate the grid's masonry rectangles into resizable Dock splits.
import { createDockPane, createDockSplit, DOCK_GAP_PX, DOCK_HEADER_PX } from '../../lib/dockLayout.js';
import { packVertically, rowsToPx } from './DashboardGrid.jsx';
import { GRID_DEFAULT_H } from './widgetRegistry.jsx';

// Partition at every clear divider on this axis, keeping overlapping spans
// together (e.g. Focus's two left panes beside one tall right pane).
function bands(rects, start, end) {
  const groups = [];
  for (const rect of [...rects].sort((a, b) => a[start] - b[start])) {
    const prev = groups.at(-1);
    if (prev && rect[start] < prev.end) {
      prev.items.push(rect);
      prev.end = Math.max(prev.end, rect[end]);
    } else {
      groups.push({ start: rect[start], end: rect[end], items: [rect] });
    }
  }
  return groups;
}

function buildArrangedTree(items) {
  const ordered = [...items].sort((a, b) => a.order - b.order || a.x - b.x);
  const pack = (grid) => {
    // A Grid pin sets the source height, not an unscaled Dock height.
    const positions = packVertically(
      grid.map((item) => item.fixedH ? { ...item, fixedH: false } : item),
      Object.fromEntries(grid.map(({ id, h }) => [id, dockPanelHeight(h)])),
    );
    return grid.map((item) => {
      const { top, height } = positions.get(item.id);
      return { ...item, right: item.x + item.w, top, bottom: top + height };
    });
  };
  const split = (rects) => {
    if (rects.length === 1) return createDockPane(`widget-${rects[0].id}`, [rects[0].id]);
    const columns = bands(rects, 'x', 'right');
    const rows = bands(rects, 'top', 'bottom');
    const id = rects[0].id;
    if (columns.length > 1) {
      return createDockSplit(`horizontal-${id}`, 'row', columns.map((group) => split(group.items)),
        columns.map(({ start, end }) => end - start));
    }
    if (rows.length > 1) {
      return createDockSplit(`vertical-${id}`, 'col', rows.map((group) => split(group.items)),
        rows.map(({ start, end }) => end - start));
    }
    // Some interlocking masonry cells cannot be cut without crossing a card.
    // Keep the head row's side-by-side spans and repack the rest below it.
    const top = Math.min(...rects.map((rect) => rect.top));
    const first = rects.filter((rect) => rect.top === top);
    const rest = pack(rects.filter((rect) => rect.top !== top));
    return createDockSplit(`shelf-${id}`, 'col', [split(first), split(rest)], [
      Math.max(...first.map(({ bottom }) => bottom)) - top,
      Math.max(...rest.map(({ bottom }) => bottom)),
    ]);
  };
  return ordered.length ? split(pack(ordered)) : null;
}

// Grid heights are spacious first-paint estimates. Keep their proportions
// in Dock but budget for a compact body plus its tab strip.
const dockPanelHeight = (rows = GRID_DEFAULT_H) => Math.round(rowsToPx(rows) * 0.4) + DOCK_HEADER_PX;
const heightOf = (node, heights) => {
  if (node.type === 'pane') return Math.max(...node.tabs.map((id) => heights.get(id)));
  const sizes = node.children.map((child) => heightOf(child, heights));
  return node.direction === 'row' ? Math.max(...sizes) : sizes.reduce((sum, size) => sum + size, 0) + DOCK_GAP_PX * (sizes.length - 1);
};

export function buildDashboardDockLayout(items, availableHeight = 650) {
  if (!items.length) return null;
  // Snap to a modest size step so minor chrome changes don't move tabs.
  const height = Math.floor(availableHeight / 32) * 32;
  const ordered = [...items].sort((a, b) => a.order - b.order || a.x - b.x);
  const heights = new Map(ordered.map(({ id, h }) => [id, dockPanelHeight(h)]));
  const full = buildArrangedTree(ordered);
  if (heightOf(full, heights) <= height) return full;

  const overflowHeight = Math.min(256, Math.max(160, Math.round(height * 0.33)));
  for (let count = ordered.length - 1; count > 0; count -= 1) {
    const main = buildArrangedTree(ordered.slice(0, count));
    const mainHeight = heightOf(main, heights);
    if (mainHeight + DOCK_GAP_PX + overflowHeight <= height) {
      const tabs = createDockPane('more-widgets', ordered.slice(count).map(({ id }) => id));
      return createDockSplit('dashboard-overview', 'col', [main, tabs], [height - overflowHeight, overflowHeight]);
    }
  }
  return createDockPane('more-widgets', ordered.map(({ id }) => id));
}

export function buildDashboardTabColumns(ids, columns) {
  if (!ids.length) return null;
  const groups = Array.from({ length: Math.min(columns, ids.length) }, () => []);
  ids.forEach((id, index) => groups[index % groups.length].push(id));
  const panes = groups.map((group, index) => createDockPane(`deck-${index}`, group));
  return panes.length === 1 ? panes[0] : createDockSplit('decks', 'row', panes);
}
