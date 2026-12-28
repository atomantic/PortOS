/** Shared event-log workflow for MeatSpace substance records. */
import { join } from 'node:path';
import { meatspaceEvents } from './meatspaceEvents.js';
import { atomicWrite, PATHS, ensureDir, readJSONFile } from '../../lib/fileUtils.js';
import { loadMeatspaceDailyLog, mutateDailyLog, newDailyLogEvent, stampDailyLogEventEdit, tombstoneDailyLogEvent } from './meatspaceDailyLog.js';
import { ymdShift, ymdToUTC } from '../../lib/post/postStreak.js';
import { userLocalToday } from '../userTimezone.js';
import { createMutex } from '../../lib/asyncMutex.js';
import { isMortalLoomEnabled, mlPush, mlPatchById, mlRemoveById, mlIdAtDateIndex } from '../mortalLoomStore.js';

const round2 = (value) => Math.round(value * 100) / 100;

/**
 * Averages over calendar days, today included. `weeklyTotal` is the sum of the last
 * seven days, not seven times their rounded average. All-time runs from the first
 * logged amount: the shared daily log also holds days with other measurements only.
 */
export function substanceAverages(entries, today, amountOf) {
  const amounts = entries.map(entry => ({ date: entry.date, amount: amountOf(entry) || 0 }))
    .filter(({ date, amount }) => amount > 0 && date <= today);
  const totalSince = (from) => amounts.reduce((sum, { date, amount }) => sum + (date >= from ? amount : 0), 0);
  const average = (days) => round2(totalSince(ymdShift(today, 1 - days)) / days);
  const first = amounts.reduce((min, { date }) => (min === null || date < min ? date : min), null);
  const allDays = first === null ? 1 : (ymdToUTC(today) - ymdToUTC(first)) / 86400000 + 1;
  return {
    today: round2(totalSince(today)),
    avg7day: average(7),
    avg30day: average(30),
    allTimeAvg: average(allDays),
    weeklyTotal: round2(totalSince(ymdShift(today, -6))),
  };
}

export function createSubstanceLog({ key, itemsField, totalField, mlCollection, itemFields, computeTotal, computeLogAmount = computeTotal, describe, customButtons, computeAverages, summaryConfig }) {
  const label = key[0].toUpperCase() + key.slice(1);
  const loadDailyLog = (options) => loadMeatspaceDailyLog({ ...options, label });
  const itemName = key === 'alcohol' ? 'drink' : 'item';
  let averageCache = null;
  let cacheRevision = 0;
  const invalidate = () => { averageCache = null; cacheRevision += 1; };
  meatspaceEvents.on('changed', ({ resources }) => {
    if (resources.includes(key)) invalidate();
  });
  const recalc = (entry) => {
    entry[key][totalField] = Math.round(entry[key][itemsField].reduce((sum, item) => sum + computeTotal(item), 0) * 100) / 100;
  };
  const ensureSubstance = (entry) => {
    if (!entry[key]) entry[key] = { [itemsField]: [], [totalField]: 0 };
    return entry[key];
  };

  async function summary() {
    const now = new Date();
    const today = await userLocalToday(now);
    if (averageCache?.today === today && now - averageCache.at < 5 * 60 * 1000) return averageCache.result;
    const revision = cacheRevision;
    const [log, config] = await Promise.all([loadDailyLog(), summaryConfig?.()]);
    const entries = log.entries || [];
    const averages = computeAverages(entries, today, config);
    // Keep the existing inclusive recent-entry bounds: a week ago through today.
    const weekAgoStr = ymdShift(today, -7);
    const recentEntries = entries.filter(e => e.date >= weekAgoStr && e.date <= today && e[key]?.[itemsField]?.length > 0)
      .sort((a, b) => b.date.localeCompare(a.date));
    const result = { ...averages, recentEntries };
    if (revision === cacheRevision) {
      averageCache = { today, at: now, result };
    }
    return result;
  }

  async function daily(from, to, options) {
    const log = await loadDailyLog(options);
    let entries = (log.entries || []).filter(e => e[key]?.[itemsField]?.length > 0);
    if (from) entries = entries.filter(e => e.date >= from);
    if (to) entries = entries.filter(e => e.date <= to);
    return entries.sort((a, b) => b.date.localeCompare(a.date));
  }

  async function log(input) {
    const now = new Date();
    const targetDate = input.date || await userLocalToday(now);
    const item = Object.fromEntries(itemFields.filter(field => field !== 'date').map(field => [field, input[field]]));
    if (itemFields.includes('count')) item.count = input.count === undefined ? 1 : input.count;
    const nameField = itemFields[0];
    item[nameField] = item[nameField] || '';
    const amount = Math.round(computeLogAmount(item) * 100) / 100;
    const amountField = key === 'alcohol' ? 'standardDrinks' : 'totalMg';
    if (await isMortalLoomEnabled()) {
      await mlPush(mlCollection, { ...item, date: targetDate });
      invalidate();
      const dailyLog = await loadDailyLog();
      const entry = dailyLog.entries.find(e => e.date === targetDate);
      console.log(`${describe.icon} Logged ${describe.noun} (MortalLoom) on ${targetDate}`);
      return { [itemName]: item, [amountField]: amount, date: targetDate, dayTotal: entry?.[key]?.[totalField] || amount };
    }
    const result = await mutateDailyLog((dailyLog) => {
      let entry = dailyLog.entries.find(e => e.date === targetDate);
      if (!entry) { entry = { date: targetDate }; dailyLog.entries.push(entry); }
      const substance = ensureSubstance(entry);
      const event = newDailyLogEvent(item, now.toISOString());
      substance[itemsField].push(event);
      recalc(entry);
      return { [itemName]: event, [amountField]: amount, date: targetDate, dayTotal: substance[totalField] };
    }, { label });
    invalidate();
    console.log(`${describe.icon} Logged ${describe.noun} ${result[itemName].id} on ${targetDate}`);
    return result;
  }

  const findEvent = (dailyLog, date, index, expectedId) => {
    const entries = dailyLog.entries.filter(entry => entry.date === date);
    if (expectedId !== undefined) {
      for (const entry of entries) {
        const eventIndex = entry[key]?.[itemsField]?.findIndex(item => item.id === expectedId) ?? -1;
        if (eventIndex >= 0) return { entry, index: eventIndex };
      }
      return null;
    }
    const entry = entries[0];
    return entry?.[key]?.[itemsField]?.[index] ? { entry, index } : null;
  };

  async function update(date, index, updates) {
    if (await isMortalLoomEnabled()) {
      const id = updates.id ?? await mlIdAtDateIndex(mlCollection, date, index);
      if (!id) return null;
      const patch = {};
      for (const field of [...itemFields, 'date']) if (updates[field] !== undefined) patch[field] = updates[field];
      const updated = await mlPatchById(mlCollection, id, patch, { expectedDate: date });
      if (!updated) return null;
      invalidate();
      const effectiveDate = updated?.date || date;
      const dailyLog = await loadDailyLog();
      const entry = dailyLog.entries.find(e => e.date === effectiveDate);
      console.log(`📝 Updated ${describe.noun} (MortalLoom) ${date}[${index}] → ${effectiveDate}`);
      return { [itemName]: Object.fromEntries(itemFields.map(field => [field, updated[field]])), dayTotal: entry?.[key]?.[totalField] || 0, date: effectiveDate };
    }
    const result = await mutateDailyLog((dailyLog) => {
      const target = findEvent(dailyLog, date, index, updates.id);
      if (!target) return null;
      const { entry, index: eventIndex } = target;
      const item = stampDailyLogEventEdit(entry[key][itemsField][eventIndex]);
      for (const field of itemFields) if (updates[field] !== undefined) item[field] = updates[field];
      const newDate = updates.date;
      if (newDate && newDate !== date) {
        entry[key][itemsField].splice(eventIndex, 1);
        if (entry[key][itemsField].length === 0) {
          delete entry[key];
          if (Object.keys(entry).length <= 1) dailyLog.entries = dailyLog.entries.filter(e => e !== entry);
        } else recalc(entry);
        let targetEntry = dailyLog.entries.find(e => e.date === newDate);
        if (!targetEntry) { targetEntry = { date: newDate }; dailyLog.entries.push(targetEntry); }
        ensureSubstance(targetEntry)[itemsField].push(item);
        recalc(targetEntry);
        dailyLog.entries.sort((a, b) => a.date.localeCompare(b.date));
        dailyLog.lastEntryDate = dailyLog.entries[dailyLog.entries.length - 1].date;
        return { [itemName]: item, dayTotal: targetEntry[key][totalField], date: newDate };
      }
      recalc(entry);
      return { [itemName]: item, dayTotal: entry[key][totalField] };
    }, { label });
    if (!result) return null;
    invalidate();
    const moved = result.date && result.date !== date;
    console.log(`📝 ${moved ? 'Moved' : 'Updated'} ${describe.noun} ${result[itemName].id} ${moved ? `from ${date}[${index}] to ${result.date}` : `on ${date}[${index}]`}`);
    return result;
  }

  async function remove(date, index, expectedId) {
    if (await isMortalLoomEnabled()) {
      const id = expectedId ?? await mlIdAtDateIndex(mlCollection, date, index);
      if (!id) return null;
      const removed = await mlRemoveById(mlCollection, id, { expectedDate: date });
      invalidate();
      if (removed) {
        const { clearInsightsNarrativeAfterDelete } = await import('../insightsNarrativeCache.js');
        await clearInsightsNarrativeAfterDelete(`${key} log`);
      }
      return removed;
    }
    const result = await mutateDailyLog((dailyLog) => {
      const target = findEvent(dailyLog, date, index, expectedId);
      if (!target) return null;
      const { entry, index: eventIndex } = target;
      const removed = entry[key][itemsField].splice(eventIndex, 1)[0];
      tombstoneDailyLogEvent(dailyLog, key, entry.date, removed);
      if (entry[key][itemsField].length === 0) delete entry[key];
      else recalc(entry);
      return removed;
    }, { label });
    if (!result) return null;
    invalidate();
    const { clearInsightsNarrativeAfterDelete } = await import('../insightsNarrativeCache.js');
    await clearInsightsNarrativeAfterDelete(`${key} log`);
    console.log(`🗑️ Removed ${describe.noun} ${result.id} from ${date}[${index}]`);
    return result;
  }

  // Serializes button read-modify-write so overlapping requests cannot drop each other's edit.
  const withButtonsLock = createMutex();
  const buttonsFile = join(PATHS.meatspace, customButtons.file);
  async function loadButtons() {
    const data = await readJSONFile(buttonsFile, null, { allowArray: false, strict: true });
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { [customButtons.field]: customButtons.defaults.map(item => ({ ...item })) };
    }
    if (!Array.isArray(data[customButtons.field])) data[customButtons.field] = [];
    return data;
  }
  async function saveButtons(data) {
    await ensureDir(PATHS.meatspace, { mode: 0o700 });
    await atomicWrite(buttonsFile, data, { mode: 0o600, dirMode: 0o700 });
  }
  async function getButtons() { return (await loadButtons())[customButtons.field] || []; }
  const addButton = (input) => withButtonsLock(async () => {
    const data = await loadButtons();
    const item = Object.fromEntries(customButtons.fields.map(field => [field, input[field]]));
    data[customButtons.field].push(item);
    await saveButtons(data);
    console.log(`${describe.icon} Added custom ${describe.noun} button`);
    return item;
  });
  const updateButton = (index, updates) => withButtonsLock(async () => {
    if (!Number.isInteger(index)) return null;
    const data = await loadButtons();
    if (index < 0 || index >= data[customButtons.field].length) return null;
    const item = data[customButtons.field][index];
    for (const field of customButtons.fields) if (updates[field] !== undefined) item[field] = updates[field];
    await saveButtons(data);
    console.log(`📝 Updated custom ${describe.noun} button [${index}]`);
    return item;
  });
  const removeButton = (index) => withButtonsLock(async () => {
    if (!Number.isInteger(index)) return null;
    const data = await loadButtons();
    if (index < 0 || index >= data[customButtons.field].length) return null;
    const removed = data[customButtons.field].splice(index, 1)[0];
    await saveButtons(data);
    console.log(`🗑️ Removed custom ${describe.noun} button [${index}]`);
    return removed;
  });
  return { summary, daily, log, update, remove, getButtons, addButton, updateButton, removeButton };
}
