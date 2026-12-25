/**
 * Seed the optional `daily-post` widget into the primary built-in dashboard
 * layouts (`daily-focus`, `morning-review`, and `default`) so existing installs
 * match fresh installs and activate the `daily-post` dock preset slots.
 *
 * Only those three built-in layout ids are touched; custom layouts and other
 * built-ins remain untouched. Re-runs find `daily-post` already present and
 * make no changes.
 */

import { readLayoutsDoc, writeLayoutsDoc } from './_lib.js';

const LABEL = 'migration 536';
const WIDGET_ID = 'daily-post';

// Preferred above-the-fold cells mirroring `server/services/dashboardLayouts.js`.
const TARGET_SLOTS = Object.freeze({
  'daily-focus': Object.freeze({ id: WIDGET_ID, x: 0, w: 6, h: 3 }),
  'morning-review': Object.freeze({ id: WIDGET_ID, x: 0, w: 4, h: 3 }),
  default: Object.freeze({ id: WIDGET_ID, x: 0, w: 3, h: 3 }),
});

// Leading full-width cards that stay above `daily-post` when present.
const LEAD_IDS = new Set(['creative-in-progress', 'actions', 'daily-actions']);

const hasId = (items, id) => items.some((item) => item?.id === id);

function insertWidget(widgets) {
  let insertAt = 0;
  while (insertAt < widgets.length && LEAD_IDS.has(widgets[insertAt])) {
    insertAt += 1;
  }
  return [...widgets.slice(0, insertAt), WIDGET_ID, ...widgets.slice(insertAt)];
}

function insertGridEntry(grid, slot) {
  if (grid.length === 0) return [{ ...slot, order: 0 }];
  if (!grid.every((item) => Number.isFinite(item?.order))) {
    const bottom = grid.reduce((max, item) => Math.max(max, (item?.y ?? 0) + (item?.h ?? 0)), 0);
    return [...grid, { ...slot, y: bottom }];
  }
  const ordered = [...grid].sort((a, b) => a.order - b.order);
  let insertAt = 0;
  while (insertAt < ordered.length && LEAD_IDS.has(ordered[insertAt]?.id)) {
    insertAt += 1;
  }
  const next = [...ordered.slice(0, insertAt), { ...slot }, ...ordered.slice(insertAt)];
  return next.map((item, order) => ({ ...item, order }));
}

function seedInLayout(layout) {
  if (!layout || typeof layout !== 'object') return false;
  const slot = TARGET_SLOTS[layout.id];
  if (!slot || !Array.isArray(layout.widgets)) return false;

  const hasWidget = layout.widgets.includes(WIDGET_ID);
  const grid = Array.isArray(layout.grid) ? layout.grid : null;
  const hasGridEntry = grid === null || hasId(grid, WIDGET_ID);
  if (hasWidget && hasGridEntry) return false;

  if (!hasWidget) layout.widgets = insertWidget(layout.widgets);
  if (grid !== null && !hasGridEntry) layout.grid = insertGridEntry(grid, slot);
  return true;
}

export default {
  async up({ rootDir }) {
    const result = await readLayoutsDoc({ rootDir, label: LABEL });
    if (!result.ok) return { updated: 0, reason: result.reason };
    const { doc, path } = result;

    let updated = 0;
    for (const layout of doc.layouts) {
      if (seedInLayout(layout)) updated += 1;
    }
    if (updated === 0) return { updated: 0, reason: 'already-applied' };

    await writeLayoutsDoc(path, doc);
    console.log(`📦 ${LABEL}: seeded daily-post into ${updated} primary built-in dashboard layout(s).`);
    return { updated };
  },
};
