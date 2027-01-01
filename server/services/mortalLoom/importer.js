/**
 * MortalLoom Settings status probe and non-destructive PortOS importer.
 */

import { stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { invalidateMeatspace } from '../meatspace/meatspaceEvents.js';
import { atomicWrite, readJSONFile, dataPath } from '../../lib/fileUtils.js';
import { isEvictedStats, readIfMaterialized, requestMaterialization } from '../../lib/icloudFile.js';
import { canonicalStringify, isPlainObject } from '../../lib/objects.js';
import { rowIdentityKeys, ROW_TOMBSTONES_KEY } from '../../lib/meatspaceRowIdentity.js';
import { createTombstoneIndex, normalizeTombstones } from '../../lib/tombstones.js';
import { queueHealthWrite } from '../meatspace/meatspaceWriteQueues.js';
import { getSettings } from '../settings.js';
import { inspectMortalLoomTarget, listMortalLoomSnapshots, MORTALLOOM_MAX_BYTES, mortalLoomRevision } from '../mortalLoomCommit.js';
import {
  DEFAULT_ICLOUD_PATH,
  normalizePath,
  withTransientRetry,
  warnEvictedOnce,
  readStoreAtPathResult,
  resolvePath,
} from './icloudWatcher.js';

const APP_STORE_ID = '6760883701';
export const MORTALLOOM_APP_STORE_URL = `https://apps.apple.com/app/id${APP_STORE_ID}`;

/**
 * Create the Settings status probe bound to the store's schema verification
 * and recovery-contraction checks.
 */
export function createGetStatus({ parseWritableStore, contractionComparedWithRecovery }) {
  return async function getStatus() {
    const s = await getSettings();
    const path = normalizePath(s?.mortalloom?.path);
    const enabled = Boolean(s?.mortalloom?.enabled);
    const backupRows = await listMortalLoomSnapshots(path).catch(() => []);
    const recoverySnapshots = backupRows.map(({ id, savedAt }) => ({ id, savedAt }));
    const missingResponse = {
      enabled, path, usingDefault: path === DEFAULT_ICLOUD_PATH, defaultPath: DEFAULT_ICLOUD_PATH,
      exists: false, size: 0, mtime: null, summary: null, state: 'missing', revision: null,
      recoverySnapshots, appStoreUrl: MORTALLOOM_APP_STORE_URL,
    };
    if (!path || !existsSync(path)) return missingResponse;
    let statTransient = false;
    const st = await withTransientRetry(() => stat(path)).catch((err) => {
      if (err.code === 'ENOENT') return null;
      statTransient = true;
      console.warn(`⚠️ MortalLoom status stat unavailable (${err.code || err.errno || 'unknown'})`);
      return null;
    });
    if (!st && !statTransient) return missingResponse;
    let readEnoent = false;
    // Screen evicted (dataless) files via `isEvictedStats` before reading so we
    // never strand a libuv threadpool slot, and kick background materialization.
    const evicted = isEvictedStats(path, st);
    if (evicted) {
      warnEvictedOnce('status summary unavailable');
      requestMaterialization(path, { label: 'MortalLoom store' });
    }
    const oversized = (st?.size ?? 0) > MORTALLOOM_MAX_BYTES;
    const raw = st && !evicted && !oversized ? await withTransientRetry(() => readIfMaterialized(path, { encoding: null, label: 'MortalLoom store' })).catch((err) => {
      if (err.code === 'ENOENT') { readEnoent = true; return null; }
      console.warn(`⚠️ MortalLoom status read unavailable (${err.code || err.errno || 'unknown'})`);
      return null;
    }) : null;
    if (readEnoent) return missingResponse;
    const revision = raw === null ? null : mortalLoomRevision(raw);
    let state = evicted ? 'notCurrent' : oversized ? 'oversized' : raw === null ? 'unavailable' : 'ready';
    let writeReady = false;
    let data = null;
    if (state === 'ready') {
      try {
        data = parseWritableStore(raw);
        if (await contractionComparedWithRecovery(path, data, revision, backupRows)) state = 'reduced';
      } catch {
        state = 'invalid';
      }
    }
    if (enabled && raw !== null) {
      try {
        await inspectMortalLoomTarget(path);
        writeReady = true;
      } catch (error) {
        state = {
          MORTALLOOM_NOT_CURRENT: 'notCurrent',
          MORTALLOOM_CONFLICT: 'conflicted',
          MORTALLOOM_HELPER_UNAVAILABLE: 'helperUnavailable',
          MORTALLOOM_UNSUPPORTED: 'unsupported',
        }[error.code] ?? 'unavailable';
        if (state === 'notCurrent') requestMaterialization(path, { label: 'MortalLoom store' });
      }
    }

    const count = k => Array.isArray(data?.[k]) ? data[k].length : 0;
    return {
      enabled, path, usingDefault: path === DEFAULT_ICLOUD_PATH, defaultPath: DEFAULT_ICLOUD_PATH,
      exists: true, size: st?.size ?? 0, mtime: st?.mtime?.toISOString() ?? null,
      state, recoverySnapshots, revision: writeReady ? revision : null,
      summary: data ? {
        goals: count('goals'),
        alcoholDrinks: count('alcoholDrinks'),
        nicotineEntries: count('nicotineEntries'),
        bloodTests: count('bloodTests'),
        bodyEntries: count('bodyEntries'),
        epigeneticTests: count('epigeneticTests'),
        eyeExams: count('eyeExams'),
        saunaSessions: count('saunaSessions'),
        hasProfile: Boolean(data.profile),
        hasGenome: Boolean(data.genomeScanRecord)
      } : null,
      appStoreUrl: MORTALLOOM_APP_STORE_URL
    };
  };
}

// Native MortalLoom substance arrays → the `daily-log.json` tenants the local
// alcohol/nicotine readers consume. Mirrors buildDailyLogFromMortalLoom.
const IMPORT_SUBSTANCES = [
  {
    mlKey: 'alcoholDrinks', key: 'alcohol', itemsField: 'drinks', totalField: 'standardDrinks',
    toItem: ({ name, oz, abv, count }) => ({ name: name || '', oz: Number(oz) || 0, abv: Number(abv) || 0, count: Number(count) || 1 }),
  },
  {
    mlKey: 'nicotineEntries', key: 'nicotine', itemsField: 'items', totalField: 'totalMg',
    toItem: ({ product, mgPerUnit, count }) => ({ product: product || '', mgPerUnit: Number(mgPerUnit) || 0, count: Number(count) || 1 }),
  },
];

/**
 * Pure merge of native alcohol/nicotine/body rows into a local daily log in place.
 * Tombstones match event ids or the full content of legacy rows. Untombstoned
 * id-less rows match local items by normalized content as a multiset; body fields are fill-only.
 */
function mergeNativeDailyRecords(log, store, { tombstones, legacyEventKey, computeTotals }) {
  const deletedIds = new Set(normalizeTombstones(tombstones, 'id').map(({ id }) => id));
  const report = { added: {}, skipped: {} };
  const entryFor = (date) => {
    let entry = log.entries.find(e => e.date === date);
    if (!entry) { entry = { date }; log.entries.push(entry); }
    return entry;
  };
  const touched = new Set();
  for (const { mlKey, key, itemsField, toItem } of IMPORT_SUBSTANCES) {
    const rows = store[mlKey] || [];
    let added = 0, skipped = 0;
    const localItems = log.entries.flatMap(e => (Array.isArray(e[key]?.[itemsField]) ? e[key][itemsField] : []).map(item => [e.date, item]));
    const seenIds = new Set(localItems.map(([, item]) => item?.id).filter(id => typeof id === 'string' && id));
    const unmatchedContent = new Map();
    for (const [date, item] of localItems) {
      if (item?.id) continue;
      const contentKey = `${date}\u0000${canonicalStringify(toItem(item || {}))}`;
      unmatchedContent.set(contentKey, (unmatchedContent.get(contentKey) || 0) + 1);
    }
    for (const row of rows) {
      if (!row.date) { skipped++; continue; }
      const { id, date, ...fields } = row;
      const item = toItem(fields);
      // Keep native fields the local shape does not name (stamps, app-only metadata).
      const record = { ...fields, ...item };
      if (id) {
        if (seenIds.has(id) || deletedIds.has(id)) { skipped++; continue; }
        seenIds.add(id);
      } else {
        if (deletedIds.size > 0 && deletedIds.has(legacyEventKey(key, date, record))) { skipped++; continue; }
        const contentKey = `${date}\u0000${canonicalStringify(item)}`;
        const available = unmatchedContent.get(contentKey) || 0;
        if (available > 0) { unmatchedContent.set(contentKey, available - 1); skipped++; continue; }
      }
      const entry = entryFor(date);
      if (!isPlainObject(entry[key]) || !Array.isArray(entry[key][itemsField])) entry[key] = { ...(isPlainObject(entry[key]) ? entry[key] : {}), [itemsField]: [] };
      entry[key][itemsField].push(id ? { ...record, id } : record);
      touched.add(entry);
      added++;
    }
    report.added[mlKey] = added; report.skipped[mlKey] = skipped;
  }
  for (const entry of touched) computeTotals(entry);

  let bodyAdded = 0, bodySkipped = 0;
  for (const row of store.bodyEntries || []) {
    const { id: _id, date, ...fields } = row;
    if (!date) { bodySkipped++; continue; }
    const existing = log.entries.find(e => e.date === date);
    const body = isPlainObject(existing?.body) ? existing.body : {};
    const fill = Object.entries(fields).filter(([field, value]) => value != null && body[field] === undefined);
    if (fill.length === 0) { bodySkipped++; continue; }
    const entry = existing || entryFor(date);
    entry.body = { ...body, ...Object.fromEntries(fill) };
    bodyAdded++;
  }
  report.added.bodyEntries = bodyAdded; report.skipped.bodyEntries = bodySkipped;
  return report;
}

/**
 * Non-destructive import: add MortalLoom records missing from the local stores
 * the normal MeatSpace readers consume.
 */
export async function importToPortOS() {
  // Use {present, ok} so an evicted/unreadable store is never reported as "not found".
  const { present, ok, store } = await readStoreAtPathResult(await resolvePath());
  if (present && !ok) return { ok: false, reason: 'mortalloom-file-unreadable' };
  if (!store) return { ok: false, reason: 'mortalloom-file-not-found' };

  const report = { added: {}, skipped: {} };
  const dailyKeys = ['alcoholDrinks', 'nicotineEntries', 'bodyEntries'];
  const collectionFiles = [
    ['bloodTests', 'blood-tests.json', 'tests'],
    ['epigeneticTests', 'epigenetic-tests.json', 'tests'],
    ['eyeExams', 'eyes.json', 'exams'],
    ['saunaSessions', 'sauna-sessions.json'],
    ['habits', 'habits.json'],
    ['healthMetrics', 'health-metrics.json', 'entries']
  ];
  const assertRows = (rows, label) => {
    if (!Array.isArray(rows) || rows.some(row => !isPlainObject(row)
      || (row.date != null && typeof row.date !== 'string')
      || (row.id != null && typeof row.id !== 'string'))) {
      throw new Error(`MortalLoom import ${label} malformed`);
    }
  };
  // Validate the whole input before any destination is mutated.
  for (const key of ['goals', ...dailyKeys, ...collectionFiles.map(([key]) => key)]) {
    if (store[key] !== undefined) assertRows(store[key], key);
  }
  for (const row of store.bloodTests || []) {
    const reserved = ['id', 'date', 'createdAt', 'updatedAt', 'aliasIds', 'markers'];
    if (row.markers != null && (!isPlainObject(row.markers)
      || reserved.some(key => Object.hasOwn(row.markers, key)))) {
      throw new Error('MortalLoom import blood markers malformed');
    }
  }
  if ((store.healthMetrics || []).some(row => !row.date)) {
    throw new Error('MortalLoom import health metric date malformed');
  }
  const profile = isPlainObject(store.profile) ? store.profile : null;
  const hasDaily = dailyKeys.some(key => store[key]?.length);
  const [dailyLog, meatspaceConfig] = await Promise.all([
    import('../meatspace/meatspaceDailyLog.js'),
    import('../meatspace/meatspace.js'),
  ]);
  const readDestination = async ({ localPath, fileName, arrayKey }) => {
    const document = await readJSONFile(localPath, arrayKey ? { [arrayKey]: [] } : [], { strict: true });
    if (arrayKey && !isPlainObject(document)) {
      throw new Error(`MortalLoom import ${fileName} malformed`);
    }
    const rows = arrayKey ? document[arrayKey] : document;
    assertRows(rows, fileName);
    return { document, rows };
  };
  // Preflight all destinations before the first write.
  const collections = await Promise.all(collectionFiles.map(async ([mlKey, fileName, arrayKey]) => {
    const mlArr = store[mlKey] || [];
    const collection = { mlKey, mlArr, fileName, arrayKey, localPath: dataPath('meatspace', fileName) };
    if (mlArr.length) await readDestination(collection);
    return collection;
  }));
  if (hasDaily) await dailyLog.readLocalDailyLog({ strict: true, label: 'MortalLoom import' });
  if (profile) await meatspaceConfig.readStoredConfig();
  const mergeById = async (collection) => queueHealthWrite(async () => {
    const { mlKey, mlArr, localPath, arrayKey } = collection;
    const { document, rows } = await readDestination(collection);
    const keysFor = row => arrayKey
      ? (mlKey === 'healthMetrics' ? [row.date] : rowIdentityKeys(row))
      : [row.id || canonicalStringify(row)];
    const seen = new Set(rows.flatMap(keysFor));
    const tombstoneIndex = createTombstoneIndex(document[ROW_TOMBSTONES_KEY], 'id');
    let added = 0, skipped = 0;
    for (const item of mlArr) {
      // MortalLoom nests blood markers; the local reader consumes flat fields.
      const { markers, ...rest } = item;
      const row = mlKey === 'bloodTests' ? { ...(markers || {}), ...rest } : item;
      const keys = keysFor(row);
      if (keys.some(key => seen.has(key) || tombstoneIndex.isTombstoned(key, undefined))) {
        skipped++;
        continue;
      }
      rows.push(row);
      keys.forEach(key => seen.add(key));
      added++;
    }
    if (added > 0) {
      rows.sort((a, b) => (a.date || '').localeCompare(b.date || ''));
      await atomicWrite(localPath, arrayKey ? { ...document, [arrayKey]: rows } : rows, { mode: 0o600, dirMode: 0o700 });
    }
    return { added, skipped };
  });

  // Goals live in a wrapper object, not a bare array
  const { editGoals } = await import('../identity/store.js');
  await editGoals(localGoals => {
    const seenGoalIds = new Set((localGoals.goals || []).map(g => g.id));
    let added = 0, skipped = 0;
    for (const goal of (store.goals || [])) {
      if (seenGoalIds.has(goal.id)) { skipped++; continue; }
      localGoals.goals.push(goal);
      seenGoalIds.add(goal.id);
      added++;
    }
    if (added > 0) localGoals.updatedAt = new Date().toISOString();
    report.added.goals = added;
    report.skipped.goals = skipped;
  }, { localOnly: true });

  for (const collection of collections) {
    const { mlKey, mlArr } = collection;
    if (mlArr.length === 0) { report.added[mlKey] = 0; report.skipped[mlKey] = 0; continue; }
    const { added, skipped } = await mergeById(collection);
    report.added[mlKey] = added; report.skipped[mlKey] = skipped;
  }

  if (hasDaily) {
    const { computeStandardDrinks } = await import('../meatspace/meatspaceAlcohol.js');
    const itemTotals = {
      alcohol: item => computeStandardDrinks((item.oz || 0) * (item.count || 1), item.abv || 0),
      nicotine: item => (item.mgPerUnit ?? 0) * (item.count ?? 1),
    };
    const computeTotals = (entry) => {
      for (const { key, itemsField, totalField } of IMPORT_SUBSTANCES) {
        const items = entry[key]?.[itemsField];
        if (Array.isArray(items)) entry[key][totalField] = Math.round(items.reduce((sum, item) => sum + itemTotals[key](item), 0) * 100) / 100;
      }
    };
    let merged;
    await dailyLog.mutateDailyLog((log) => {
      merged = mergeNativeDailyRecords(log, store, {
        tombstones: log[dailyLog.DAILY_LOG_TOMBSTONES_KEY], legacyEventKey: dailyLog.legacyDailyLogEventKey, computeTotals,
      });
      return Object.values(merged.added).some(n => n > 0) ? merged : null;
    }, { label: 'MortalLoom import' });
    Object.assign(report.added, merged.added);
    Object.assign(report.skipped, merged.skipped);
  } else {
    for (const key of dailyKeys) { report.added[key] = 0; report.skipped[key] = 0; }
  }

  invalidateMeatspace(['overview', 'blood', 'epigenetic', 'eyes', 'body', 'alcohol', 'nicotine', 'bloodPressure']);

  if (profile) {
    const { filled } = await meatspaceConfig.fillConfigFromMortalLoomProfile(profile);
    report.added.profile = filled.length > 0 ? 1 : 0;
    report.skipped.profile = filled.length > 0 ? 0 : 1;
  }

  report.ok = true;
  report.importedAt = new Date().toISOString();
  return report;
}
