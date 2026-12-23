/**
 * Retire the Daily Driver dashboard card (issue #25761). Its POST, goal and
 * action links now live on the Daily POST, Today's Actions and Goal Progress
 * cards, so saved layouts stop naming `daily-driver`.
 *
 * A layout already shows the daily actions when it holds `daily-actions` or the
 * combined `actions` card (ReviewHubCard, an unfiltered action queue that includes
 * the product recommendations). Such a layout drops the `daily-driver` entry and
 * its grid order is renumbered so no cell is left empty. Only a layout with
 * neither card gets `daily-driver` replaced in place by `daily-actions`, keeping
 * its position. Custom layouts get the same treatment, since the id no longer
 * resolves to a widget. Re-runs find no `daily-driver` and change nothing.
 */

import { readLayoutsDoc, writeLayoutsDoc } from './_lib.js';

const LABEL = 'migration 519';
const RETIRED_ID = 'daily-driver';
const REPLACEMENT_ID = 'daily-actions';
// The combined Actions card already lists the daily product recommendations.
const COVERING_IDS = ['daily-actions', 'actions'];

const hasId = (items, id) => items.some((item) => item?.id === id);

// Renumber `order` densely when every entry carries one; a legacy grid without
// orders is left alone, because the dashboard packs it by its own rules.
function closeGap(grid) {
  if (!grid.every((item) => Number.isFinite(item?.order))) return grid;
  const rank = new Map([...grid].sort((a, b) => a.order - b.order).map((item, index) => [item, index]));
  return grid.map((item) => ({ ...item, order: rank.get(item) }));
}

function retireInLayout(layout) {
  if (!layout || typeof layout !== 'object') return false;
  const widgets = Array.isArray(layout.widgets) ? layout.widgets : null;
  const grid = Array.isArray(layout.grid) ? layout.grid : null;
  const hasRetired = (widgets?.includes(RETIRED_ID) ?? false) || (grid !== null && hasId(grid, RETIRED_ID));
  if (!hasRetired) return false;

  const isCovered = COVERING_IDS.some((id) => (widgets?.includes(id) ?? false) || (grid !== null && hasId(grid, id)));
  if (!isCovered) {
    if (widgets) layout.widgets = widgets.map((id) => (id === RETIRED_ID ? REPLACEMENT_ID : id));
    if (grid) layout.grid = grid.map((item) => (item?.id === RETIRED_ID ? { ...item, id: REPLACEMENT_ID } : item));
    return true;
  }

  if (widgets) layout.widgets = widgets.filter((id) => id !== RETIRED_ID);
  if (grid) layout.grid = closeGap(grid.filter((item) => item?.id !== RETIRED_ID));
  return true;
}

export default {
  async up({ rootDir }) {
    const result = await readLayoutsDoc({ rootDir, label: LABEL });
    if (!result.ok) return { updated: 0, reason: result.reason };
    const { doc, path } = result;

    let updated = 0;
    for (const layout of doc.layouts) {
      if (retireInLayout(layout)) updated += 1;
    }
    if (updated === 0) return { updated: 0, reason: 'already-applied' };

    await writeLayoutsDoc(path, doc);
    console.log(`📦 ${LABEL}: retired the Daily Driver widget in ${updated} dashboard layout(s).`);
    return { updated };
  },
};
