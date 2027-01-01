import { stat } from 'node:fs/promises';
import { atomicWrite, readJSONFile } from '../lib/fileUtils.js';
import { createMutex } from '../lib/asyncMutex.js';
import { isPlainObject, POLLUTING_KEYS, bucketFor } from '../lib/objects.js';
import { isNonBlankStr } from '../lib/textUtils.js';
import { anchorLocalMidnightUtc, localDayRangeUtc, todayInTimezone } from '../lib/timezone.js';
import { getUserTimezone } from './userTimezone.js';

/**
 * A persisted `day -> model -> counts` history of one provider app's own usage
 * records (Claude Code transcripts, Codex rollouts, Grok sessions, …).
 *
 * The provider apps prune their session files, so each scan is folded into this
 * store and the store keeps what the app has since deleted. A day is only ever
 * re-scanned whole (every file written since the scan floor is read), and the
 * fold keeps the larger count per field, so a rescan after pruning never
 * shrinks a stored day.
 *
 * `coverageStart` is the first day the store is known to hold COMPLETELY: the
 * first full scan reads everything on disk, but the app may already have pruned
 * files older than its retention window, so days before
 * `firstScan - retentionDays` can be partial. The Usage report trusts the store
 * as the source of truth from `coverageStart` on (see `nativeUsageOverlay.js`).
 *
 * Days are calendar days in the user's configured timezone, the same days the
 * PortOS ledger uses. `dayZone` is the zone the stored keys are in (a file
 * without it predates the field and holds UTC days). When the setting no longer
 * matches it, the next refresh reads every file once and moves the days that are
 * wholly inside the app's retention window to the new zone. Older days keep their
 * keys: `earlierZones` lists which zone applies before which instant, so every
 * later scan files a record under the key that already holds it. Tokens whose
 * files are gone cannot be split again and stay on the day they were saved under.
 *
 * Scans read local files only; no provider calls.
 *
 * Storage: `file-primary` (`data/claude-code-transcript-usage.json`, `data/codex-native-usage.json`,
 * `data/grok-native-usage.json`, `data/agy-native-usage.json`) — machine-local, not synced; peers see it
 * only in the usage digest after `nativeUsageOverlay.js`. Derived from app records but the only copy once
 * an app prunes them; a missing file is a first full scan (no seed/migration).
 */

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
const MAX_DAYS = 800;
const MAX_MODELS_PER_DAY = 100;
const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
const MEMO_SLOT_MS = 15 * 60_000;

/** The zone that keys `ms`: the earlier zone still covering it, else the current one. */
const zoneAt = (ms, { dayZone, earlierZones }) => earlierZones.find(({ beforeMs }) => ms < beforeMs)?.zone ?? dayZone;

/**
 * `(ms) => 'YYYY-MM-DD'` under a store's saved zones; no saved zone means UTC.
 * Keys are remembered per quarter hour, since every zone offset is a multiple of one.
 */
export function usageDayKeyer({ dayZone = 'UTC', earlierZones = [] } = {}) {
  const keys = new Map();
  return (ms) => {
    const slot = Math.floor(ms / MEMO_SLOT_MS);
    if (!keys.has(slot)) keys.set(slot, todayInTimezone(zoneAt(ms, { dayZone, earlierZones }), new Date(ms)));
    return keys.get(slot);
  };
}

/** The first local midnight in `zone` at or after `ms`. */
const nextMidnight = (ms, zone) => localDayRangeUtc(todayInTimezone(zone, new Date(ms - 1)), zone).end.getTime();

/** Key days in `timezone` from the first saved day that starts at or after `floorMs`; earlier ones keep their zone. */
function switchZone(stored, timezone, floorMs) {
  const zone = zoneAt(floorMs, stored);
  const beforeMs = nextMidnight(floorMs, zone);
  return {
    dayZone: timezone,
    earlierZones: [...stored.earlierZones.filter((entry) => entry.beforeMs < beforeMs), { beforeMs, zone }],
  };
}

/** Strict: with a guessed zone the same tokens would be filed under two days. */
function readZones(raw) {
  const dayZone = raw?.dayZone ?? 'UTC';
  const earlierZones = raw?.earlierZones ?? [];
  if (!Array.isArray(earlierZones) || !earlierZones.every((entry) => Number.isFinite(entry?.beforeMs))
    || ![dayZone, ...earlierZones.map(({ zone }) => zone)].every(isNonBlankStr)) throw new Error('Damaged usage history day zones');
  // An unknown zone name throws here, before anything is keyed by it.
  for (const zone of [dayZone, ...earlierZones.map((entry) => entry.zone)]) todayInTimezone(zone);
  return { dayZone, earlierZones: earlierZones.map(({ beforeMs, zone }) => ({ beforeMs, zone })) };
}

/** Rebuild a day -> model -> counts map to `fields`, dropping anything else. */
function sanitizeNativeUsageDays(raw, fields) {
  const out = {};
  if (!isPlainObject(raw)) return out;
  const dayKeys = Object.keys(raw).filter((d) => DAY_RE.test(d)).sort().slice(-MAX_DAYS);
  for (const day of dayKeys) {
    if (!isPlainObject(raw[day])) continue;
    for (const [model, counts] of Object.entries(raw[day]).slice(0, MAX_MODELS_PER_DAY)) {
      if (!isNonBlankStr(model) || POLLUTING_KEYS.has(model)) continue;
      const trimmedModel = model.slice(0, 200);
      if (POLLUTING_KEYS.has(trimmedModel)) continue;
      const dayBucket = bucketFor(out, day, () => ({}));
      if (!dayBucket) continue;
      dayBucket[trimmedModel] = Object.fromEntries(fields.map((f) => [f, num(counts?.[f])]));
    }
  }
  return out;
}

// Per (day, model, field) the larger count wins: a rescan of a day whose oldest
// files were pruned must never shrink what an earlier scan saw.
function mergeDays(stored, scanned, fields) {
  const merged = { ...stored };
  for (const [day, models] of Object.entries(scanned || {})) {
    if (POLLUTING_KEYS.has(day) || !isPlainObject(models)) continue;
    const target = { ...(isPlainObject(merged[day]) ? merged[day] : {}) };
    for (const [model, row] of Object.entries(models)) {
      if (!isNonBlankStr(model) || POLLUTING_KEYS.has(model) || !isPlainObject(row)) continue;
      const prev = Object.hasOwn(target, model) && isPlainObject(target[model]) ? target[model] : {};
      target[model] = Object.fromEntries(fields.map((f) => [f, Math.max(num(prev[f]), num(row[f]))]));
    }
    merged[day] = target;
  }
  return sanitizeNativeUsageDays(merged, fields);
}

function addToDay(days, day, models, fields) {
  const bucket = bucketFor(days, day, () => ({}));
  if (!bucket) return;
  for (const [model, counts] of Object.entries(models)) {
    const row = bucketFor(bucket, model, () => ({}));
    if (row) for (const field of fields) row[field] = num(row[field]) + num(counts?.[field]);
  }
}

// A record's day under the saved zones, then under the new ones.
const CELL_SEPARATOR = '|';

/**
 * Move stored days to new keys. `cells` is one full scan keyed by both zones, so
 * every record found on disk is taken off its saved day and added to its new one.
 * What a saved day holds beyond the scan came from files that are gone, and stays.
 * The total per model is therefore the larger of the two counts for each saved day,
 * as in `mergeDays`, and no record is counted under two keys.
 */
function rekeyDays(stored, cells, fields) {
  const onDisk = {};
  const moved = {};
  for (const [cell, models] of Object.entries(cells || {})) {
    const [savedDay, day] = cell.split(CELL_SEPARATOR);
    addToDay(onDisk, savedDay, models, fields);
    addToDay(moved, day, models, fields);
  }
  for (const [day, models] of Object.entries(stored)) {
    for (const [model, row] of Object.entries(models)) {
      const found = onDisk[day]?.[model];
      const rest = Object.fromEntries(fields.map((f) => [f, Math.max(0, num(row[f]) - num(found?.[f]))]));
      if (fields.some((f) => rest[f])) addToDay(moved, day, { [model]: rest }, fields);
    }
  }
  return sanitizeNativeUsageDays(moved, fields);
}

const earliestDay = (days) => Object.keys(days).sort()[0] ?? null;

/**
 * @param {object} spec
 * @param {string} spec.family provider family id (`claude`, `codex`, `grok`, `agy`)
 * @param {string} spec.file persisted store path
 * @param {string[]} spec.fields per-model counters kept for this family
 * @param {(opts: { fromMs: number|null, dayOf: (ms: number) => string }) => Promise<{ days: object, filesScanned?: number, incomplete?: string }>} spec.scan
 *   reads the app's records dated at or after `fromMs` (null = everything) and files
 *   each under `dayOf(ms)`. A result with `incomplete` set is not folded in, so a
 *   partial read never advances coverage or the saved zone.
 * @param {number} [spec.retentionDays] how long the app keeps its files (unknown → 30)
 * @param {number} [spec.scanVersion] bump when `scan` starts finding counts it
 *   missed in days already stored: the next refresh rescans everything once. Only
 *   for a scan that finds MORE; the max-merge cannot undo a count that moved tiers.
 */
export function createNativeUsageStore({ family, file, fields, scan, retentionDays = 30, lookbackDays = 3, staleMs = 5 * 60_000, scanVersion = 1 }) {
  const withLock = createMutex();
  let memo = null;

  /** `{ days, updatedAt, coverageStart, dayZone, earlierZones }`. Throws when the file exists but is unreadable. */
  async function read() {
    const info = await stat(file).catch(() => null);
    const key = info ? `${info.mtimeMs}|${info.size}` : null;
    if (key && memo?.key === key) return memo.value;
    // Strict: a damaged store must stop the refresh, not read as empty and be
    // overwritten by a rescan of only the files the app has not yet pruned.
    const raw = await readJSONFile(file, null, { strict: true });
    const value = {
      family,
      days: sanitizeNativeUsageDays(raw?.days, fields),
      updatedAt: Number.isFinite(Date.parse(raw?.updatedAt)) ? raw.updatedAt : null,
      coverageStart: typeof raw?.coverageStart === 'string' && DAY_RE.test(raw.coverageStart) ? raw.coverageStart : null,
      scanVersion: Number.isSafeInteger(raw?.scanVersion) ? raw.scanVersion : 1,
      ...readZones(raw),
    };
    memo = key ? { key, value } : null;
    return value;
  }

  /**
   * Scan under `zones` and fold the result into `stored`. Reads the last few days
   * when `recentOnly`, else every file, which a move to other zones needs.
   */
  async function fold(stored, zones, { now, recentOnly, scanOptions }) {
    const dayOf = usageDayKeyer(zones);
    const savedDayOf = usageDayKeyer(stored);
    const rekey = zones.dayZone !== stored.dayZone && earliestDay(stored.days) !== null;
    const result = await scan({
      ...scanOptions,
      fromMs: recentOnly ? anchorLocalMidnightUtc(dayOf(now - lookbackDays * DAY_MS), zones.dayZone) : null,
      dayOf: rekey ? (ms) => `${savedDayOf(ms)}${CELL_SEPARATOR}${dayOf(ms)}` : dayOf,
    });
    if (result?.incomplete) return { incomplete: result.incomplete, filesScanned: result.filesScanned ?? 0 };
    const days = (rekey ? rekeyDays : mergeDays)(stored.days, result?.days, fields);
    let { coverageStart } = stored;
    if (!coverageStart) {
      const first = earliestDay(days);
      const retentionFloor = dayOf(now - retentionDays * DAY_MS);
      coverageStart = first && first > retentionFloor ? first : retentionFloor;
    } else if (rekey) {
      // Complete from that day's first instant, so from the next whole day in the new zone.
      const startMs = anchorLocalMidnightUtc(coverageStart, stored.dayZone);
      if (startMs >= zones.earlierZones.at(-1).beforeMs) coverageStart = dayOf(nextMidnight(startMs, zones.dayZone));
    }
    return { next: { days, updatedAt: new Date(now).toISOString(), coverageStart, scanVersion, ...zones }, filesScanned: result?.filesScanned ?? 0 };
  }

  /** Fold a fresh scan into the store. Skipped when the store is younger than `staleMs` unless `force`. */
  function refresh({ force = false, now = Date.now(), ...scanOptions } = {}) {
    return withLock(async () => {
      const stored = await read();
      const age = stored.updatedAt ? now - Date.parse(stored.updatedAt) : Infinity;
      if (!force && age < staleMs) return { ...stored, filesScanned: 0, refreshed: false };
      const established = Boolean(stored.coverageStart && stored.updatedAt && stored.scanVersion === scanVersion);
      const timezone = await getUserTimezone();
      const savedZones = { dayZone: stored.dayZone, earlierZones: stored.earlierZones };
      const moving = timezone !== stored.dayZone && earliestDay(stored.days) !== null;
      const pass = (zones, recentOnly) => fold(stored, zones, { now, recentOnly, scanOptions });
      let folded = moving
        ? await pass(switchZone(stored, timezone, now - retentionDays * DAY_MS), false)
        : await pass(timezone === stored.dayZone ? savedZones : { dayZone: timezone, earlierZones: [] }, established);
      const { incomplete } = folded;
      // The full read a zone change needs can fail on an old file that no longer
      // matters. Keep counting new days in the saved zone; the next refresh retries.
      if (incomplete && moving && established) folded = await pass(savedZones, true);
      const { next, filesScanned } = folded;
      if (!next) return { ...stored, filesScanned, refreshed: false, incomplete };
      await atomicWrite(file, next);
      return { family, ...next, filesScanned, refreshed: true, ...(incomplete && { incomplete }) };
    });
  }

  return { family, file, fields, read, refresh, sanitize: (raw) => sanitizeNativeUsageDays(raw, fields) };
}
