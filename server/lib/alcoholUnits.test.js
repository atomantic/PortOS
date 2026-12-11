import { describe, expect, it } from 'vitest';
import {
  GRAMS_PER_STD_DRINK, GRAM_THRESHOLDS, ML_PER_OZ, computeStandardDrinks, drinkThresholds, drinksToGrams, pureAlcoholOz
} from './alcoholUnits.js';

describe('alcoholUnits', () => {
  it('computes standard drinks from volume and ABV, rounded to 2 places', () => {
    expect(computeStandardDrinks(12, 5)).toBe(1);
    expect(computeStandardDrinks(14.9, 4.2)).toBe(1.04);
    expect(computeStandardDrinks(16, 8)).toBe(2.13);
    expect(computeStandardDrinks(12, 0)).toBe(0);
  });

  it('converts drinks to grams with the 14 g constant and 2-place rounding', () => {
    expect(GRAMS_PER_STD_DRINK).toBe(14);
    expect(drinksToGrams(1)).toBe(14);
    expect(drinksToGrams(1.04)).toBe(14.56);
    expect(drinksToGrams(0)).toBe(0);
  });

  it('exposes pure alcohol volume and the oz to mL factor', () => {
    expect(pureAlcoholOz(12, 5)).toBeCloseTo(0.6, 10);
    expect(Math.round(0.6 * ML_PER_OZ * 100) / 100).toBe(17.74);
  });

  it('picks NIAAA limits by sex and treats anything but female as male', () => {
    expect(drinkThresholds('female')).toEqual({ dailyMax: 1, weeklyMax: 7 });
    expect(drinkThresholds('male')).toEqual({ dailyMax: 2, weeklyMax: 14 });
    expect(drinkThresholds(undefined)).toEqual({ dailyMax: 2, weeklyMax: 14 });
  });

  it('keeps the daily gram lines at 10 g target and 40 g danger', () => {
    expect(GRAM_THRESHOLDS).toEqual({ dailyTarget: 10, dailyDanger: 40 });
    expect(Object.isFrozen(GRAM_THRESHOLDS)).toBe(true);
  });
});
