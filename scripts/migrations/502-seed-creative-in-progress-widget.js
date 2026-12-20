/**
 * Seed the Creative in Progress dashboard widget: append it to the built-in
 * Everything layout and add the built-in Studio layout. The entries are frozen
 * copies of what `dashboardLayouts.js` ships to fresh installs (its test
 * compares them). Custom layouts stay untouched; the layout editor owns them.
 */

import { readLayoutsDoc, writeLayoutsDoc } from './_lib.js';

const LABEL = 'migration 502';
const WIDGET_ID = 'creative-in-progress';
const STUDIO_ID = 'studio';
const EVERYTHING_ENTRY = Object.freeze({ id: WIDGET_ID, x: 0, w: 6, h: 5 });
const STUDIO_LAYOUT = Object.freeze({
  id: STUDIO_ID,
  name: 'Studio',
  builtIn: true,
  widgets: ['actions', WIDGET_ID, 'open-threads'],
  grid: [
    { id: 'actions', x: 0, w: 12, order: 0, h: 4 },
    { id: WIDGET_ID, x: 0, w: 6, order: 1, h: 6 },
    { id: 'open-threads', x: 6, w: 6, order: 2, h: 4 },
  ],
});

function seedEverything(layout) {
  if (layout?.id !== 'default' || !Array.isArray(layout.widgets)) return false;
  const grid = Array.isArray(layout.grid) ? layout.grid : [];
  const hasWidget = layout.widgets.includes(WIDGET_ID);
  const hasGridEntry = grid.some((item) => item?.id === WIDGET_ID);
  if (hasWidget && hasGridEntry) return false;
  if (!hasWidget) layout.widgets = [...layout.widgets, WIDGET_ID];
  if (!hasGridEntry) {
    const last = grid.reduce((max, item, index) => Math.max(max, Number.isFinite(item?.order) ? item.order : index), -1);
    layout.grid = [...grid, { ...EVERYTHING_ENTRY, order: last + 1 }];
  }
  return true;
}

export default {
  async up({ rootDir }) {
    const result = await readLayoutsDoc({ rootDir, label: LABEL });
    if (!result.ok) return { updated: 0, reason: result.reason };
    const { doc, path } = result;
    let updated = 0;
    for (const layout of doc.layouts) {
      if (seedEverything(layout)) updated += 1;
    }
    if (!doc.layouts.some((layout) => layout?.id === STUDIO_ID)) {
      doc.layouts.push(structuredClone(STUDIO_LAYOUT));
      updated += 1;
    }
    if (updated === 0) return { updated: 0, reason: 'already-applied' };
    await writeLayoutsDoc(path, doc);
    console.log(`📦 ${LABEL}: seeded the creative in progress widget in ${updated} built-in dashboard layout(s).`);
    return { updated };
  },
};
