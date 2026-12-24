/**
 * MeatSpace Nicotine Service
 *
 * Nicotine consumption logging, daily totals, and rolling averages.
 * Stores data in the shared daily-log.json under the `nicotine` key per entry.
 */

import { createSubstanceLog, substanceAverages } from './meatspaceSubstanceLog.js';

const DEFAULT_PRODUCTS = [
  { name: 'Stokes Pick (5mg)', mgPerUnit: 5 },
];

// === Pure Functions ===

/**
 * Compute rolling averages from daily entries for nicotine consumption.
 */
export function computeRollingAverages(entries, today) {
  const items = entries.find(e => e.date === today)?.nicotine?.items ?? [];
  return {
    ...substanceAverages(entries, today, entry => entry.nicotine?.totalMg),
    // Units consumed, not rows: each log is a separate event row (#8143).
    todayCount: items.reduce((sum, i) => sum + (i?.count ?? 1), 0),
    nicotineDays: entries.filter(e => e.nicotine?.totalMg > 0).length,
    totalEntries: entries.length
  };
}

const substanceLog = createSubstanceLog({
  key: 'nicotine', itemsField: 'items', totalField: 'totalMg', mlCollection: 'nicotineEntries',
  itemFields: ['product', 'mgPerUnit', 'count'],
  computeTotal: item => (item.mgPerUnit ?? 0) * (item.count ?? 1),
  computeLogAmount: item => item.mgPerUnit * item.count,
  computeAverages: computeRollingAverages,
  describe: {
    icon: '🚬', noun: 'nicotine'
  },
  customButtons: { file: 'custom-nicotine-products.json', field: 'products', defaults: DEFAULT_PRODUCTS, fields: ['name', 'mgPerUnit'] }
});

export const getNicotineSummary = substanceLog.summary;
export const getDailyNicotine = substanceLog.daily;
export const logNicotine = substanceLog.log;
export const updateNicotine = substanceLog.update;
export const removeNicotine = substanceLog.remove;
export const getCustomProducts = substanceLog.getButtons;
export const addCustomProduct = substanceLog.addButton;
export const updateCustomProduct = substanceLog.updateButton;
export const removeCustomProduct = substanceLog.removeButton;
