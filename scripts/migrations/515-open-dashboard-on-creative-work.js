/**
 * Open the built-in Everything and Studio layouts on creative work: the widget
 * goes full width at the top, under the full-width `daily-actions` row when that
 * row leads. A layout is touched only while the widget sits where migration 502
 * put it. A widget the user moved, resized or removed stays as it is, and so do
 * custom layouts.
 */

import { readLayoutsDoc, writeLayoutsDoc } from './_lib.js';

const LABEL = 'migration 515';
const WIDGET_ID = 'creative-in-progress';
const FULL_WIDTH = Object.freeze({ id: WIDGET_ID, x: 0, w: 12, h: 9 });
// The Studio arrangement migration 502 shipped, and the one `dashboardLayouts.js` ships now.
const STUDIO_BEFORE = [['actions', 0, 12], [WIDGET_ID, 0, 6], ['open-threads', 6, 6]];
const STUDIO_AFTER = [{ ...FULL_WIDTH }, { id: 'open-threads', x: 0, w: 6, h: 4 }, { id: 'actions', x: 6, w: 6, h: 4 }];

const withOrder = (grid) => grid.map((item, order) => ({ ...item, order }));

function readingOrder(grid) {
  const rank = (item, index) => (Number.isFinite(item?.order) ? item.order : index);
  return grid.map((item, index) => [rank(item, index), item]).sort((a, b) => a[0] - b[0]).map(([, item]) => item);
}

const placedAt = (item, [id, x, w]) => item?.id === id && item.x === x && item.w === w && item.fixedH !== true;

function moveInEverything(layout) {
  const grid = readingOrder(layout.grid);
  if (!placedAt(grid.at(-1), [WIDGET_ID, 0, 6]) || !layout.widgets.includes(WIDGET_ID)) return false;
  const others = grid.slice(0, -1);
  const lead = placedAt(others[0], ['daily-actions', 0, 12]) ? 1 : 0;
  layout.grid = withOrder([...others.slice(0, lead), { ...FULL_WIDTH }, ...others.slice(lead)]);
  const widgets = layout.widgets.filter((id) => id !== WIDGET_ID);
  layout.widgets = lead ? ['daily-actions', WIDGET_ID, ...widgets.filter((id) => id !== 'daily-actions')] : [WIDGET_ID, ...widgets];
  return true;
}

function arrangeStudio(layout) {
  const grid = readingOrder(layout.grid);
  const untouched = layout.widgets.length === STUDIO_BEFORE.length && grid.length === STUDIO_BEFORE.length
    && STUDIO_BEFORE.every((place, index) => placedAt(grid[index], place));
  if (!untouched) return false;
  layout.grid = withOrder(STUDIO_AFTER);
  layout.widgets = STUDIO_AFTER.map(({ id }) => id);
  return true;
}

export default {
  async up({ rootDir }) {
    const result = await readLayoutsDoc({ rootDir, label: LABEL });
    if (!result.ok) return { updated: 0, reason: result.reason };
    const { doc, path } = result;
    let updated = 0;
    for (const layout of doc.layouts) {
      if (!Array.isArray(layout?.widgets) || !Array.isArray(layout.grid)) continue;
      if (layout.id === 'default' && moveInEverything(layout)) updated += 1;
      if (layout.id === 'studio' && arrangeStudio(layout)) updated += 1;
    }
    if (updated === 0) return { updated: 0, reason: 'not-in-shipped-place' };
    await writeLayoutsDoc(path, doc);
    console.log(`📦 ${LABEL}: moved creative work to the top of ${updated} built-in dashboard layout(s).`);
    return { updated };
  },
};
