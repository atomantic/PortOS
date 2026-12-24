/**
 * MeatSpace Alcohol Service
 *
 * Drink logging, standard drink calculation, and rolling averages.
 * Reads/writes daily-log.json entries for alcohol data.
 */

import { join } from 'node:path';
import { PATHS, readJSONFile } from '../../lib/fileUtils.js';
import { GRAMS_PER_STD_DRINK, GRAM_THRESHOLDS, computeStandardDrinks, drinkThresholds, drinksToGrams } from '../../lib/alcoholUnits.js';
import { createSubstanceLog, substanceAverages } from './meatspaceSubstanceLog.js';
import { mlGetProfileIfEnabled } from '../mortalLoomStore.js';
import { overlayMortalLoomProfile } from './effectiveProfile.js';
const MEATSPACE_DIR = PATHS.meatspace;
const CONFIG_FILE = join(MEATSPACE_DIR, 'config.json');

const DEFAULT_DRINK_BUTTONS = [
  { name: 'Modelo Especial (12oz)', oz: 12, abv: 4.4 },
  { name: 'Nitro Guinness (14.9oz)', oz: 14.9, abv: 4.2 },
  { name: 'Old Fashioned (2oz)', oz: 2, abv: 40 },
  { name: 'Guinness 0 (14.9oz)', oz: 14.9, abv: 0.4 },
  { name: 'N/A Beer (12oz)', oz: 12, abv: 0.4 }
];

// === Pure Functions ===

// The unit math lives in lib/alcoholUnits.js (shared with the client); re-exported for existing importers.
export { GRAMS_PER_STD_DRINK, computeStandardDrinks, drinksToGrams };

/**
 * Compute rolling averages from daily entries.
 */
export function computeRollingAverages(entries, today, sex = 'male') {
  const { today: todayDrinks, avg7day, avg30day, allTimeAvg, weeklyTotal } = substanceAverages(entries, today, entry => entry.alcohol?.standardDrinks);

  // NIAAA thresholds (drinks) + longevity thresholds (grams)
  const thresholds = drinkThresholds(sex);
  const gramThresholds = { ...GRAM_THRESHOLDS, weeklyMax: drinksToGrams(thresholds.weeklyMax) };

  return {
    today: todayDrinks,
    avg7day,
    avg30day,
    allTimeAvg,
    weeklyTotal,
    thresholds,
    gramThresholds,
    grams: {
      today: drinksToGrams(todayDrinks),
      avg7day: drinksToGrams(avg7day),
      avg30day: drinksToGrams(avg30day),
      allTimeAvg: drinksToGrams(allTimeAvg),
      weeklyTotal: drinksToGrams(weeklyTotal)
    },
    riskLevel: weeklyTotal > thresholds.weeklyMax ? 'high'
      : weeklyTotal > thresholds.weeklyMax * 0.7 ? 'moderate'
      : 'low',
    drinkingDays: entries.filter(e => e.alcohol?.standardDrinks > 0).length,
    totalEntries: entries.length
  };
}

const substanceLog = createSubstanceLog({
  key: 'alcohol', itemsField: 'drinks', totalField: 'standardDrinks', mlCollection: 'alcoholDrinks',
  itemFields: ['name', 'abv', 'oz', 'count'],
  computeTotal: item => computeStandardDrinks((item.oz || 0) * (item.count || 1), item.abv || 0),
  computeLogAmount: item => computeStandardDrinks(item.oz * item.count, item.abv),
  computeAverages: (entries, today, config) => computeRollingAverages(entries, today, config?.sex || 'male'),
  summaryConfig: async () => overlayMortalLoomProfile(
    await readJSONFile(CONFIG_FILE, { sex: 'male' }), await mlGetProfileIfEnabled()),
  describe: {
    icon: '🍺', noun: 'drink'
  },
  customButtons: { file: 'custom-drinks.json', field: 'drinks', defaults: DEFAULT_DRINK_BUTTONS, fields: ['name', 'oz', 'abv'] }
});

export const getAlcoholSummary = substanceLog.summary;
export const getDailyAlcohol = substanceLog.daily;
export const logDrink = substanceLog.log;
export const updateDrink = substanceLog.update;
export const removeDrink = substanceLog.remove;
export const getCustomDrinks = substanceLog.getButtons;
export const addCustomDrink = substanceLog.addButton;
export const updateCustomDrink = substanceLog.updateButton;
export const removeCustomDrink = substanceLog.removeButton;
