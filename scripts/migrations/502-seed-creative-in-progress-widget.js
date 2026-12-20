/**
 * Seed the Creative in Progress dashboard widget: append it to the built-in
 * Everything layout and add the built-in Studio layout. Both come from the
 * shipped catalog in `dashboardLayouts.js`, so fresh and migrated installs
 * cannot drift. Custom layouts stay untouched; the layout editor owns them.
 */

import { DEFAULT_LAYOUTS } from '../../server/services/dashboardLayouts.js';
import { readLayoutsDoc, writeLayoutsDoc } from './_lib.js';

const LABEL = 'migration 502';
const WIDGET_ID = 'creative-in-progress';
const STUDIO_ID = 'studio';

function seedEverything(layout) {
  if (layout?.id !== 'default' || !Array.isArray(layout.widgets)) return false;
  const shipped = DEFAULT_LAYOUTS.find((l) => l.id === 'default').grid.find((item) => item.id === WIDGET_ID);
  const grid = Array.isArray(layout.grid) ? layout.grid : [];
  const hasWidget = layout.widgets.includes(WIDGET_ID);
  const hasGridEntry = grid.some((item) => item?.id === WIDGET_ID);
  if (hasWidget && hasGridEntry) return false;
  if (!hasWidget) layout.widgets = [...layout.widgets, WIDGET_ID];
  if (!hasGridEntry) {
    const last = grid.reduce((max, item, index) => Math.max(max, Number.isFinite(item?.order) ? item.order : index), -1);
    layout.grid = [...grid, { ...shipped, order: last + 1 }];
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
      doc.layouts.push(structuredClone(DEFAULT_LAYOUTS.find((l) => l.id === STUDIO_ID)));
      updated += 1;
    }
    if (updated === 0) return { updated: 0, reason: 'already-applied' };
    await writeLayoutsDoc(path, doc);
    console.log(`📦 ${LABEL}: seeded the creative in progress widget in ${updated} built-in dashboard layout(s).`);
    return { updated };
  },
};
