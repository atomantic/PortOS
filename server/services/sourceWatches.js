/**
 * Schedule saved-source checks and persist each successful observation with its Review Hub alerts.
 *
 * Storage: file-primary machine-local operational state beside the saved Brain sources.
 * File backups include it. Watches, scheduling state and alerts do not federate.
 */

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { PATHS } from '../lib/paths.js';
import { createCachedStore } from '../lib/jsonIo.js';
import { MINUTE, sha256Text } from '../lib/fileCore.js';
import { ServerError } from '../lib/errorHandler.js';
import { sourceWatchEvents } from '../lib/sourceWatchEvents.js';
import { getFeedById } from './feeds.js';
import { findWatchMatches, observeSource, sourceHttpUrl } from './sourceWatchObservation.js';

const store = createCachedStore(join(PATHS.data, 'brain', 'source-watches.json'),
  { watches: {}, alerts: {} }, { context: 'source watches' });
export const withLiveRestore = store.withLiveRestore;

const MAX_SEEN = 4000;
const CHECK_BATCH_SIZE = 2;
const PREVIEW_LIMIT = 2;
const keyFor = ({ sourceType, sourceId }) => `${sourceType}:${sourceId}`;
const isoNow = () => new Date().toISOString();
const initialState = () => ({
  baselineSeededAt: null,
  lastCheckedAt: null,
  nextCheckAt: isoNow(),
  lastStatus: null,
  lastError: null,
  seenKeys: [],
  lastNormalizedSnapshot: [],
  lastEntryCount: 0,
});

async function getSource({ sourceType, sourceId }) {
  if (sourceType === 'feed') return getFeedById(sourceId);
  const { getLinkById } = await import('./brain/brainStorage.js');
  return getLinkById(sourceId);
}

function validateMode(identity, settings) {
  if (identity.sourceType === 'feed' && settings.mode !== 'feed_items') {
    throw new ServerError('Feed subscriptions must use feed item matching.', { status: 400 });
  }
}

async function requireSourceUrl(identity) {
  const source = await getSource(identity);
  if (!source) throw new ServerError('Saved source not found.', { status: 404 });
  const url = sourceHttpUrl(source.url);
  if (!url) throw new ServerError('Select a public HTTP or HTTPS source without credentials.', { status: 400 });
  return url;
}

function presentWatch(watch) {
  const { sourceType, sourceId, settings, baselineSeededAt, lastCheckedAt, nextCheckAt, lastStatus, lastError } = watch;
  return { sourceType, sourceId, settings, baselineSeededAt, lastCheckedAt, nextCheckAt, lastStatus, lastError };
}

export async function listSourceWatches(sourceType) {
  const { watches } = await store.load();
  return Object.values(watches).filter(watch => watch.sourceType === sourceType).map(presentWatch);
}

function emitChange(watch, alertsChanged = false) {
  const { sourceType, sourceId } = watch;
  sourceWatchEvents.emit('changed', { sourceType, sourceId, alertsChanged });
}

export async function saveSourceWatch(identity, settings) {
  validateMode(identity, settings);
  const key = keyFor(identity);
  const data = await store.mutate(async current => {
    const urlHash = sha256Text(await requireSourceUrl(identity));
    const prior = current.watches[key];
    const sameBasis = prior?.urlHash === urlHash && prior.settings.mode === settings.mode;
    const state = sameBasis ? prior : initialState();
    const scheduleChanged = !sameBasis || prior.settings.paused !== settings.paused
      || prior.settings.enabled !== settings.enabled || prior.settings.intervalMinutes !== settings.intervalMinutes;
    current.watches[key] = {
      ...state, ...identity, settings, urlHash,
      id: prior?.id ?? randomUUID(),
      revision: randomUUID(),
      nextCheckAt: scheduleChanged ? isoNow() : state.nextCheckAt,
    };
  });
  const watch = data.watches[key];
  emitChange(watch);
  return presentWatch(watch);
}

export async function removeSourceWatch(identity, expectedRevision) {
  let removed;
  let alertsChanged = false;
  const key = keyFor(identity);
  await store.mutate(data => {
    const watch = data.watches[key];
    if (!watch || (expectedRevision && watch.revision !== expectedRevision)) return;
    removed = watch;
    delete data.watches[key];
    for (const [id, alert] of Object.entries(data.alerts)) {
      if (alert.watchId !== watch.id) continue;
      alertsChanged ||= !alert.dismissed;
      delete data.alerts[id];
    }
  });
  if (removed) emitChange(removed, alertsChanged);
}

let activePreviews = 0;
export async function previewSourceWatch(identity, settings) {
  validateMode(identity, settings);
  if (activePreviews >= PREVIEW_LIMIT) {
    throw new ServerError('Other previews are still running. Try again shortly.', { status: 409 });
  }
  activePreviews++;
  try {
    const url = await requireSourceUrl(identity);
    const watch = (await store.load()).watches[keyFor(identity)];
    const sameBasis = watch?.urlHash === sha256Text(url) && watch.settings.mode === settings.mode;
    const baseline = sameBasis ? watch : initialState();
    const result = await observeSource(url, settings.mode);
    const matches = findWatchMatches(result.entries ?? [], settings);
    return {
      baselineSeededAt: baseline.baselineSeededAt,
      baseline: baseline.lastNormalizedSnapshot,
      error: result.error ?? null,
      matches: matches.slice(0, 10),
      matchCount: matches.length,
    };
  } finally {
    activePreviews--;
  }
}

async function checkWatch(watch) {
  const key = keyFor(watch);
  const source = await getSource(watch);
  if (!source) return removeSourceWatch(watch, watch.revision);
  const url = sourceHttpUrl(source.url);
  const result = url ? await observeSource(url, watch.settings.mode) : { error: 'The saved source must use public HTTP or HTTPS.' };
  let committed = false;
  let alertsChanged = false;
  await store.mutate(async data => {
    const live = data.watches[key];
    if (live?.revision !== watch.revision) return;
    if ((await getSource(watch))?.url !== source.url) return;

    live.lastCheckedAt = isoNow();
    live.nextCheckAt = new Date(Date.now() + live.settings.intervalMinutes * MINUTE).toISOString();
    live.lastError = result.error ?? null;
    live.lastStatus = result.error ? 'stale' : 'ok';
    committed = true;
    // A failed observation never advances or resets the baseline.
    if (result.error) return;

    const urlHash = sha256Text(url);
    if (live.urlHash !== urlHash) {
      live.urlHash = urlHash;
      live.baselineSeededAt = null;
      live.seenKeys = [];
      live.lastNormalizedSnapshot = [];
      live.lastEntryCount = 0;
    }
    const seen = new Set(live.seenKeys);
    const matches = findWatchMatches(result.entries, live.settings, seen);
    // A one-block page has an unambiguous predecessor. For multi-block pages
    // even a same-position block might be unrelated after reordering.
    const before = live.settings.mode === 'page_text' && live.lastEntryCount === 1 && result.entries.length === 1
      ? live.lastNormalizedSnapshot[0] ?? null
      : null;
    if (live.baselineSeededAt || live.settings.notifyOnBaseline) {
      for (const match of matches) {
        const id = sha256Text(`${live.id}:${urlHash}:${live.settings.mode}:${match.key}`);
        if (data.alerts[id]) continue;
        data.alerts[id] = {
          id,
          watchId: live.id,
          title: (!live.baselineSeededAt ? 'Source baseline match' :
            live.settings.mode === 'feed_items' ? 'New feed item' : 'New or changed page text'),
          before,
          text: match.text,
          url: match.url,
          rule: match.rule,
          timestamp: live.lastCheckedAt,
        };
        alertsChanged = true;
      }
    }
    // Current keys become most recent without making order changes count as additions.
    for (const { key: entryKey } of result.entries) {
      seen.delete(entryKey);
      seen.add(entryKey);
    }
    live.seenKeys = [...seen].slice(-MAX_SEEN);
    live.baselineSeededAt ??= live.lastCheckedAt;
    live.lastEntryCount = result.entries.length;
    live.lastNormalizedSnapshot = result.entries.slice(0, 3).map(entry => entry.text.slice(0, 240));
  });
  if (committed) emitChange(watch, alertsChanged);
}

let inactiveCursor = '';
async function pruneInactiveWatch(watches) {
  const inactive = Object.keys(watches)
    .filter(key => !watches[key].settings.enabled || watches[key].settings.paused).sort();
  const key = inactive.find(candidate => candidate > inactiveCursor) ?? inactive[0];
  inactiveCursor = key ?? '';
  if (!key) return;
  const watch = watches[key];
  if (!(await getSource(watch))) await removeSourceWatch(watch, watch.revision);
}

let checking = false;
export async function checkDueSourceWatches() {
  if (checking) return;
  checking = true;
  try {
    const { watches } = await store.load();
    // Retire watches for removed sources without making HTTP requests for paused watches.
    await pruneInactiveWatch(watches).catch(error => {
      console.error(`❌ Source watch cleanup failed: ${error.code ?? error.name}`);
    });
    const now = isoNow();
    const due = Object.values(watches)
      .filter(watch => watch.settings.enabled && !watch.settings.paused && watch.nextCheckAt <= now)
      .sort((a, b) => a.nextCheckAt.localeCompare(b.nextCheckAt))
      .slice(0, CHECK_BATCH_SIZE);
    await Promise.all(due.map(watch => checkWatch(watch).catch(error => {
      console.error(`❌ Source watch check failed: ${error.code ?? error.name}`);
    })));
  } finally {
    checking = false;
  }
}

export async function listSourceWatchAlerts(limit) {
  const { alerts } = await store.load();
  return Object.values(alerts).filter(alert => !alert.dismissed)
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp)).slice(0, limit);
}

export async function dismissSourceWatchAlert(id) {
  if (!/^[a-f0-9]{64}$/.test(id)) return null;
  let watch;
  await store.mutate(data => {
    const alert = data.alerts[id];
    if (!alert || alert.dismissed) return;
    watch = Object.values(data.watches).find(entry => entry.id === alert.watchId);
    // Retain only the identity so returning entries cannot replay a dismissed alert.
    data.alerts[id] = { watchId: alert.watchId, dismissed: true };
  });
  if (watch) emitChange(watch, true);
  return watch ? { dismissed: true } : null;
}
