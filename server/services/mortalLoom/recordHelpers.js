/**
 * Domain record mutators, read-side array/profile accessors, and pure
 * daily-log composition for the MortalLoom iCloud store.
 */

import { randomUUID } from 'node:crypto';
import { isPlainObject } from '../../lib/objects.js';
import { isMortalLoomEnabled, readEnabledStore } from './icloudWatcher.js';

/** Uppercase UUID v4 — matches MortalLoom's iOS/macOS id format. */
export const newMortalLoomId = () => randomUUID().toUpperCase();

// === Read-side accessors ===

/**
 * Returns `store.profile` when MortalLoom sync is enabled, else null. Under
 * `strict: true`, throws when sync is enabled and the store is unreadable or
 * `store.profile` is present but not an object.
 */
export async function mlGetProfileIfEnabled({ strict = false } = {}) {
  const { ok, store } = await readEnabledStore({ strict });
  if (strict && (!ok || (store?.profile !== undefined && !isPlainObject(store.profile)))) {
    throw new Error('MortalLoom profile unreadable');
  }
  return (store && typeof store.profile === 'object') ? store.profile : null;
}

/**
 * Alcohol/nicotine use (date, positional-index) addressing in the PortOS daily-log.
 * Return the id of the N-th record in store[key] with the given date (in stored order).
 */
export async function mlIdAtDateIndex(key, date, index) {
  const { store } = await readEnabledStore();
  if (!store || !Array.isArray(store[key])) return null;
  const sameDate = store[key].filter(r => r.date === date);
  return sameDate[index]?.id ?? null;
}

/**
 * Returns an array for `key` from the store when enabled, else null (fall
 * through to local). Under `strict: true`, throws when sync is enabled and the
 * store is unreadable or `store[key]` is present-but-not-an-array (#2742).
 */
export async function mlArrayIfEnabled(key, { strict = false } = {}) {
  const { enabled, ok, store } = await readEnabledStore({ strict });
  if (strict && enabled && !ok) {
    throw new Error(`MortalLoom store unreadable for key: ${key}`);
  }
  if (!store) return null;
  const value = store[key];
  if (Array.isArray(value)) return value;
  if (strict && enabled && value !== undefined) {
    throw new Error(`MortalLoom key ${key} is present but not an array`);
  }
  return null;
}

// === Pure daily-log composition (alcohol + nicotine records → day-keyed log) ===

export function buildDailyLogFromMortalLoom(store) {
  const empty = { entries: [], lastEntryDate: null };
  if (!store || typeof store !== 'object') return empty;

  const byDate = new Map();
  const entryFor = d => (byDate.get(d) ?? byDate.set(d, { date: d }).get(d));

  for (const d of (store.alcoholDrinks || [])) {
    if (!d?.date) continue;
    const e = entryFor(d.date);
    if (!e.alcohol) e.alcohol = { drinks: [], standardDrinks: 0 };
    const oz = Number(d.oz) || 0, abv = Number(d.abv) || 0, count = Number(d.count) || 1;
    e.alcohol.drinks.push({ name: d.name || '', oz, abv, count });
    e.alcohol.standardDrinks = Math.round((e.alcohol.standardDrinks + (oz * count * (abv / 100)) / 0.6) * 100) / 100;
  }

  for (const n of (store.nicotineEntries || [])) {
    if (!n?.date) continue;
    const e = entryFor(n.date);
    if (!e.nicotine) e.nicotine = { items: [], totalMg: 0 };
    const mgPerUnit = Number(n.mgPerUnit) || 0, count = Number(n.count) || 1;
    e.nicotine.items.push({ product: n.product || '', mgPerUnit, count });
    e.nicotine.totalMg = Math.round((e.nicotine.totalMg + mgPerUnit * count) * 100) / 100;
  }

  const entries = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  return { entries, lastEntryDate: entries.at(-1)?.date || null };
}

/**
 * Compose the daily log from the iCloud store when enabled. Under `strict: true`,
 * throws when sync is enabled and the store is unreadable or either source key
 * is present-but-not-an-array (#2742).
 */
export async function readDailyLogIfEnabled({ strict = false } = {}) {
  const { enabled, ok, store } = await readEnabledStore({ strict });
  if (strict && enabled && !ok) {
    throw new Error('MortalLoom store unreadable for daily log');
  }
  if (!store) return null;
  if (strict && enabled) {
    for (const key of ['alcoholDrinks', 'nicotineEntries']) {
      if (store[key] !== undefined && !Array.isArray(store[key])) {
        throw new Error(`MortalLoom ${key} is present but not an array`);
      }
    }
  }
  return buildDailyLogFromMortalLoom(store);
}

// === Domain record mutators bound to `updateStore` ===

export function createRecordMutators({ updateStore }) {
  /** Push a new record (minted id if absent) onto an array key. Returns the stored record. */
  async function mlPush(key, record) {
    const stored = { id: newMortalLoomId(), ...record };
    await updateStore(store => { store[key].push(stored); });
    return stored;
  }

  async function mlPatchById(key, id, updates, { expectedDate } = {}) {
    return updateStore(store => {
      const item = store[key].find(r => r.id === id);
      if (!item || (expectedDate !== undefined && item.date !== expectedDate)) return null;
      Object.assign(item, updates);
      return item;
    });
  }

  async function mlRemoveById(key, id, { expectedDate } = {}) {
    return updateStore(store => {
      const i = store[key].findIndex(r => r.id === id && (expectedDate === undefined || r.date === expectedDate));
      if (i < 0) return null;
      return store[key].splice(i, 1)[0];
    });
  }

  /** Remove every record in `key` for which `predicate` is true. Returns the removed rows. */
  async function mlRemoveWhere(key, predicate) {
    return updateStore(store => {
      if (!Array.isArray(store[key])) return [];
      const removed = [];
      store[key] = store[key].filter(row => {
        if (!predicate(row)) return true;
        removed.push(row);
        return false;
      });
      return removed;
    });
  }

  /**
   * Deep-merge `patch` onto `store.profile` when sync is enabled; no-op otherwise.
   * Nested objects (`lifestyle`, `locationProfile`, `socioeconomic`) merge field-wise.
   */
  async function mlPatchProfileIfEnabled(patch) {
    if (!(await isMortalLoomEnabled())) return null;
    return updateStore(store => {
      const current = (store.profile && typeof store.profile === 'object') ? store.profile : {};
      const next = { ...current };
      for (const [k, v] of Object.entries(patch)) {
        if (isPlainObject(v) && current[k] && typeof current[k] === 'object') {
          next[k] = { ...current[k], ...v };
        } else {
          next[k] = v;
        }
      }
      store.profile = next;
      return next;
    });
  }

  /**
   * Upsert a HealthMetricEntry by date — merges non-null fields into the
   * existing entry for that date, or appends a new one.
   */
  async function mlUpsertHealthMetricByDate(date, patch) {
    return updateStore(store => {
      const existing = store.healthMetrics.find(m => m.date === date);
      if (existing) {
        for (const [k, v] of Object.entries(patch)) {
          if (v !== undefined && v !== null) existing[k] = v;
        }
        return existing;
      }
      const created = { id: newMortalLoomId(), date, ...patch };
      store.healthMetrics.push(created);
      return created;
    });
  }

  /**
   * Delete health-metric fields outright. An entry left with nothing but `id`
   * and `date` is dropped.
   */
  async function mlClearHealthMetricFields(date, keys) {
    return updateStore(store => {
      const existing = store.healthMetrics.find(row => row.date === date);
      if (!existing) return null;
      const removed = {};
      for (const key of keys) {
        if (existing[key] !== undefined && existing[key] !== null) {
          removed[key] = existing[key];
          delete existing[key];
        }
      }
      if (Object.keys(removed).length === 0) return null;
      const leftover = Object.keys(existing).filter(key => key !== 'id' && key !== 'date');
      if (leftover.length === 0) {
        store.healthMetrics.splice(store.healthMetrics.indexOf(existing), 1);
      }
      return { date, ...removed };
    });
  }

  /**
   * Fold FHIR lab rows into `bloodTests` by date. Existing marker keys are kept.
   * A new date is minted with an id and `createdAt`.
   */
  async function mlMergeClinicalBloodTests(fhirTests) {
    return updateStore(store => {
      let newDates = 0;
      for (const fhirTest of Array.isArray(fhirTests) ? fhirTests : []) {
        if (!isPlainObject(fhirTest) || typeof fhirTest.date !== 'string') continue;
        const { date, id: _id, createdAt: _createdAt, updatedAt: _updatedAt, aliasIds: _aliasIds, markers: _markers, ...values } = fhirTest;
        const existing = store.bloodTests.find(row => row.date === date);
        if (existing) {
          const markers = isPlainObject(existing.markers) ? existing.markers : {};
          for (const [key, value] of Object.entries(values)) {
            if (markers[key] === undefined && existing[key] === undefined) markers[key] = value;
          }
          existing.markers = markers;
        } else {
          store.bloodTests.push({
            id: newMortalLoomId(),
            date,
            createdAt: new Date().toISOString(),
            markers: values,
          });
          newDates += 1;
        }
      }
      const tests = store.bloodTests.map(({ id, markers, ...rest }) => ({
        ...rest,
        ...(isPlainObject(markers) ? markers : {}),
        ...(id ? { id } : {}),
      }));
      return { newDates, tests };
    });
  }

  return {
    mlPush,
    mlPatchById,
    mlRemoveById,
    mlRemoveWhere,
    mlPatchProfileIfEnabled,
    mlUpsertHealthMetricByDate,
    mlClearHealthMetricFields,
    mlMergeClinicalBloodTests,
  };
}
