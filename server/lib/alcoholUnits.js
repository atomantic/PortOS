/**
 * Pure alcohol unit math (standard drinks, grams, volume and daily/weekly thresholds) shared by the MeatSpace server service and its client views.
 *
 * Keep this file import-free: the client bundles it straight from `server/lib`, so a server-only import here would leak into the browser build. Rounding is always 2 decimals.
 */

/** 1 US standard drink = 0.6 oz of pure alcohol. */
export const PURE_OZ_PER_STD_DRINK = 0.6;

/** 1 standard drink is ~14 g of pure alcohol. */
export const GRAMS_PER_STD_DRINK = 14;

export const ML_PER_OZ = 29.5735;

/** Longevity-oriented daily gram lines (target, danger); the weekly gram cap derives from the NIAAA drink threshold. */
export const GRAM_THRESHOLDS = Object.freeze({ dailyTarget: 10, dailyDanger: 40 });

const round2 = (value) => Math.round(value * 100) / 100;

/** Pure alcohol in oz for a volume (oz) at an ABV percentage, unrounded. */
export function pureAlcoholOz(oz, abv) {
  return oz * (abv / 100);
}

/** Standard drinks for a volume in oz at an ABV percentage, rounded to 2 decimals. */
export function computeStandardDrinks(oz, abv) {
  return round2(pureAlcoholOz(oz, abv) / PURE_OZ_PER_STD_DRINK);
}

/** Grams of pure alcohol for a standard-drink count, rounded to 2 decimals. */
export function drinksToGrams(standardDrinks) {
  return round2(standardDrinks * GRAMS_PER_STD_DRINK);
}

/** NIAAA low-risk limits in standard drinks (`dailyMax`, `weeklyMax`) for the given sex; anything but `female` uses the male limits. */
export function drinkThresholds(sex) {
  return sex === 'female'
    ? { dailyMax: 1, weeklyMax: 7 }
    : { dailyMax: 2, weeklyMax: 14 };
}
