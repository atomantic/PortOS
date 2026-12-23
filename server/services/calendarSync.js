import { emitToOperatorsOn } from './socketIo.js';
import { readdir, unlink } from 'fs/promises';
import { join } from 'path';
import { atomicWrite, ensureDir, filterBySearch as genericFilterBySearch, PATHS, readJSONFile, UUID_RE } from '../lib/fileUtils.js';
import { createFileWorkFence, createKeyedFileWriteQueue } from '../lib/fileWriteQueue.js';
import { ServerError } from '../lib/errorHandler.js';
import { overlapsSyncWindow } from '../lib/calendarSyncWindow.js';
import { calendarTouchpointDedupeKey } from '../lib/tribeMatch.js';
import { resolveCalendarInstant, resolveEventInstant } from '../lib/timezone.js';
import { getUserTimezone } from './userTimezone.js';
import { askSourceId } from '../lib/askConversationIds.js';
import { getAccount, updateSyncStatus, listAccounts } from './calendarAccounts.js';

export const CACHE_DIR = join(PATHS.calendar, 'cache');
const syncLocks = new Map();
const queueAccountCacheWrite = createKeyedFileWriteQueue();
// Live restore drains admitted cache writers before replacing `calendar/cache`
// and holds new ones out until it finishes.
const cacheFence = createFileWorkFence();
const queueCacheWrite = (accountId, work) => cacheFence.run(() => queueAccountCacheWrite(accountId, work));

export const withLiveRestore = restore => cacheFence.exclusive(restore);

const CALENDAR_SEARCH_FIELDS = ['title', 'description', 'location', 'organizer.name'];
function filterBySearch(events, search) {
  return genericFilterBySearch(events, search, CALENDAR_SEARCH_FIELDS);
}

// Epoch ms of a query bound or event field. Offset-less bounds (the daily
// review's `YYYY-MM-DDT00:00:00`) are the user's wall clock; bounds that
// already carry an offset (agenda's localDayWindowUtc) stay absolute.
function boundMs(value, timezone) {
  const at = resolveEventInstant(value, timezone);
  return at ? at.getTime() : null;
}

function eventMs(event, field, timezone) {
  const at = resolveCalendarInstant(event?.[field], timezone, event?.isAllDay === true);
  return at ? at.getTime() : null;
}

// Half-open on the event end: an all-day event stored through the next
// midnight must not also occupy the day that starts at that midnight.
// A point event (no later end) still counts when its start is inside the
// window. The window end stays inclusive — callers pass either the last
// millisecond of the local day or a zoneless `T23:59:59`.
// Precomputes each event's numeric start timestamp once so sorting is O(N) in
// timezone resolution instead of O(N log N).
function filterAndSortByDateRange(events, startDate, endDate, timezone) {
  const hasDateFilter = Boolean(startDate || endDate);
  let rangeStart = null;
  let rangeEnd = null;
  if (hasDateFilter) {
    rangeStart = startDate ? boundMs(startDate, timezone) : null;
    rangeEnd = endDate ? boundMs(endDate, timezone) : null;
    // A bound the caller asked for but we cannot read must not widen into
    // "no bound" and return the whole calendar.
    if ((startDate && rangeStart == null) || (endDate && rangeEnd == null)) return [];
  }

  const entries = [];
  for (const event of events) {
    const startTimeMs = eventMs(event, 'startTime', timezone);
    if (hasDateFilter) {
      let endTimeMs;
      let hasEndTime = false;
      const getEndTimeMs = () => {
        if (!hasEndTime) {
          endTimeMs = eventMs(event, 'endTime', timezone);
          hasEndTime = true;
        }
        return endTimeMs;
      };
      const start = startTimeMs ?? getEndTimeMs();
      if (start == null) continue;
      if (rangeEnd != null && start > rangeEnd) continue;
      if (rangeStart != null) {
        const end = getEndTimeMs() ?? start;
        if (!(end > start ? end > rangeStart : start >= rangeStart)) continue;
      }
    }
    entries.push({ event, startMs: startTimeMs ?? 0 });
  }

  entries.sort((a, b) => a.startMs - b.startMs);
  return entries;
}

const DEFAULT_CACHE = { syncCursor: null, events: [] };

export async function loadCache(accountId, { strict = false } = {}) {
  if (!UUID_RE.test(accountId)) throw new Error(`Invalid accountId: ${accountId}`);
  await ensureDir(CACHE_DIR);
  const parsed = await readJSONFile(join(CACHE_DIR, `${accountId}.json`), { ...DEFAULT_CACHE, events: [] }, { strict });
  if (!parsed || !Array.isArray(parsed.events)) {
    if (strict) throw new ServerError('Invalid calendar cache', { code: 'UNREADABLE_STORE' });
    return { ...DEFAULT_CACHE, events: [] };
  }
  return parsed;
}

async function saveCache(accountId, cache) {
  await ensureDir(CACHE_DIR);
  const filePath = join(CACHE_DIR, `${accountId}.json`);
  await atomicWrite(filePath, cache, { mode: 0o600, dirMode: 0o700 });
}

// Account deletion removes metadata before queueing deleteCache. Keep sync's
// derived writes in this turn so they drain before deletion of the cache and
// derived rows. Provider fetches stay outside the queue.
export function withCalendarAccountWrite(accountId, write) {
  return queueCacheWrite(accountId, async () => {
    const account = await getAccount(accountId);
    if (!account) throw new ServerError('Account not found', { status: 404 });
    return write(account);
  });
}

export function mutateCache(accountId, mutate, sync) {
  return withCalendarAccountWrite(accountId, async account => {
    // Strict: an unreadable cache must abort, not be rewritten as empty.
    const cache = await loadCache(accountId, { strict: true });
    const result = await mutate(cache, account);
    await saveCache(accountId, cache);
    if (sync) {
      await updateSyncStatus(accountId, sync.status);
      // Each idempotent side effect is best-effort and runs independently.
      await logCalendarTouchpoints(accountId, sync.events).catch((err) =>
        console.error(`🤝 Tribe auto-log failed for account ${accountId}: ${err.message}`));
      await recordCalendarActivity(account, sync.events).catch((err) =>
        console.error(`🗓️  Activity ingest failed for account ${accountId}: ${err.message}`));
    }
    return result;
  });
}

function filterDeclinedAndCancelled(events) {
  return events.filter(e =>
    e.myStatus !== 'declined' &&
    !e.isCancelled &&
    !e.title?.startsWith('Declined: ') &&
    !e.title?.startsWith('Canceled: ')
  );
}

function filterByEnabledSubcalendars(events, account) {
  if (!account?.subcalendars?.length) return events;
  const enabledIds = new Set(
    account.subcalendars.filter(sc => sc.enabled && !sc.dormant).map(sc => sc.calendarId)
  );
  // Only filter events that have a subcalendarId (google-calendar events)
  return events.filter(e => !e.subcalendarId || enabledIds.has(e.subcalendarId));
}

export async function getEvents(options = {}) {
  const { accountId, search, startDate, endDate, forModel = false, limit = 50, offset = 0 } = options;

  if (accountId) {
    const account = await getAccount(accountId);
    if (!account) return { events: [], total: 0 };
    if (forModel && account.type !== 'outlook-calendar') return { events: [], total: 0, googleAccountsExcluded: account.type === 'google-calendar' };
    const cache = await loadCache(accountId);
    let events = cache.events.map(e => ({ ...e, accountId: e.accountId || accountId }));
    events = filterDeclinedAndCancelled(events);
    events = filterByEnabledSubcalendars(events, account);
    events = filterBySearch(events, search);
    const timezone = await getUserTimezone();
    const entries = filterAndSortByDateRange(events, startDate, endDate, timezone);
    return {
      events: entries.slice(offset, offset + limit).map(entry => entry.event),
      total: entries.length
    };
  }

  // Aggregate across all account caches
  await ensureDir(CACHE_DIR);
  const files = await readdir(CACHE_DIR).catch(() => []);
  const accounts = await listAccounts();
  const accountMap = new Map(accounts.map(a => [a.id, a]));

  const accountIds = files
    .filter(file => file.endsWith('.json'))
    .map(file => file.replace('.json', ''))
    .filter(id => UUID_RE.test(id) && accountMap.has(id) && (!forModel || accountMap.get(id).type === 'outlook-calendar'));
  // Load each account's cache in parallel rather than serializing one disk read
  // per account before aggregating the combined calendar view.
  const caches = await Promise.all(
    accountIds.map(async id => ({ id, cache: await loadCache(id) }))
  );
  let allEvents = [];
  for (const { id, cache } of caches) {
    let events = cache.events.map(e => ({ ...e, accountId: e.accountId || id }));
    events = filterDeclinedAndCancelled(events);
    events = filterByEnabledSubcalendars(events, accountMap.get(id));
    allEvents.push(...events);
  }
  allEvents = filterBySearch(allEvents, search);
  const timezone = await getUserTimezone();
  const entries = filterAndSortByDateRange(allEvents, startDate, endDate, timezone);
  return {
    events: entries.slice(offset, offset + limit).map(entry => entry.event),
    total: entries.length,
    ...(forModel && accounts.some(account => account.type === 'google-calendar' && account.enabled !== false) ? { googleAccountsExcluded: true } : {})
  };
}

export async function purgeDisabledSubcalendars(accountId) {
  return mutateCache(accountId, async (cache, account) => {
    if (!account?.subcalendars?.length) return { purged: 0 };

    const enabledIds = new Set(
      account.subcalendars.filter(sc => sc.enabled && !sc.dormant).map(sc => sc.calendarId)
    );
    const disabledIds = new Set(
      account.subcalendars.filter(sc => !sc.enabled || sc.dormant).map(sc => sc.calendarId)
    );
    const kept = [];
    const removed = [];
    for (const event of cache.events) {
      if (!event.subcalendarId || enabledIds.has(event.subcalendarId)) {
        kept.push(event);
      } else {
        removed.push(event);
        disabledIds.add(event.subcalendarId);
      }
    }
    const disabledSubcalendarIds = [...disabledIds].filter(Boolean);
    const keptKeys = new Set(kept.map(e => e.externalId || e.id).filter(Boolean));
    const removedEventKeys = [...new Set(
      removed.map(e => e.externalId || e.id).filter(key => key && !keptKeys.has(key))
    )];

    if (disabledSubcalendarIds.length > 0 || removedEventKeys.length > 0) {
      // Derived copies (titles, descriptions, attendees) live in Timeline and Tribe (#18229).
      // Run inside the cache queue after subcalendars are updated and before pruning cache.events
      // so a failed DB erase retains legacy removedEventKeys on retry.
      const [humanActivity, { deleteAutoTouchpoints }] = await Promise.all([
        import('./humanActivity.js'),
        import('./tribe.js'),
      ]);
      const scope = {
        accountId,
        ...(disabledSubcalendarIds.length > 0 ? { subcalendarIds: disabledSubcalendarIds } : {}),
        ...(removedEventKeys.length > 0 ? { calendarEventIds: removedEventKeys } : {}),
      };
      await humanActivity.deleteEvents({ ...scope, source: 'calendar' });
      await deleteAutoTouchpoints(scope);
    }
    if (removed.length > 0) {
      const { eraseSources } = await import('./askConversations.js');
      const askIds = new Set(removed.map(e => askSourceId('calendar', e.id)));
      await eraseSources((source) => askIds.has(source.id));
    }

    cache.events = kept;
    const purged = removed.length;
    if (purged > 0) {
      console.log(`🧹 Purged ${purged} events from disabled subcalendars for account ${accountId}`);
    }
    return { purged, remaining: cache.events.length };
  });
}

export async function getEvent(accountId, eventId) {
  const cache = await loadCache(accountId);
  if (!await getAccount(accountId)) return null;
  const event = cache.events.find(e => e.id === eventId);
  if (!event) return null;
  return { ...event, accountId: event.accountId || accountId };
}

export async function deleteCache(accountId, { beforeDelete } = {}) {
  if (!UUID_RE.test(accountId)) return;
  return queueCacheWrite(accountId, async () => {
    // Already-admitted syncs have drained. Retain legacy review ownership
    // evidence until its cleanup succeeds so a failed deletion can retry.
    if (beforeDelete) await beforeDelete(await loadCache(accountId, { strict: true }));
    const filePath = join(CACHE_DIR, `${accountId}.json`);
    try {
      await unlink(filePath);
      console.log(`🗑️ Calendar cache deleted for account ${accountId}`);
    } catch (err) {
      if (err.code === 'ENOENT') {
        console.log(`🗑️ No calendar cache to delete for account ${accountId}`);
      } else {
        console.error(`❌ Failed to delete calendar cache for account ${accountId}: ${err.message}`);
        throw err;
      }
    }
  });
}

export async function syncAccount(accountId, io, options = {}) {
  if (syncLocks.has(accountId)) throw new ServerError('Sync already in progress', { status: 409 });

  syncLocks.set(accountId, true);
  try {
    return await runAccountSync(accountId, io, options);
  } finally {
    syncLocks.delete(accountId);
  }
}

async function runAccountSync(accountId, io, options) {
  const account = await getAccount(accountId);
  if (!account) throw new ServerError('Account not found', { status: 404 });
  if (!account.enabled) throw new ServerError('Account is disabled', { status: 400 });

  emitToOperatorsOn(io, 'calendar:sync:started', { accountId });
  console.log(`📅 Starting calendar sync for account ${accountId} (${account.type})`);

  const providerSync = async () => {
    // Strict: the provider sync derives its cursor from this cache, and its
    // result is written back, so an unreadable cache must abort the sync.
    const cache = await loadCache(accountId, { strict: true });
    // Every started event needs a terminal event: clients flip to 'syncing' on
    // calendar:sync:started and only leave it on completed/failed.
    const noOpSync = status => {
      emitToOperatorsOn(io, 'calendar:sync:completed', { accountId, newEvents: 0, pruned: 0, status });
      return { newEvents: 0, pruned: 0, total: cache.events.length, status };
    };
    let providerResult;
    if (account.type === 'outlook-calendar') {
      const { syncOutlookCalendarApi } = await import('./calendarApiSync.js');
      providerResult = await syncOutlookCalendarApi(account, cache, io, options);
    } else if (account.type === 'google-calendar') {
      // Google Calendar uses push sync — syncAccount is a no-op
      return noOpSync('push-only');
    } else {
      throw new Error(`Unsupported calendar account type: ${account.type}`);
    }

    // syncOutlookCalendarApi returns null when token is unavailable — treat as no-op
    if (providerResult === null) return noOpSync('skipped');
    const newEvents = Array.isArray(providerResult) ? providerResult : providerResult?.events ?? [];
    const providerStatus = Array.isArray(providerResult) ? 'success' : providerResult?.status ?? 'success';

    const { newCount, pruned, total } = await mutateCache(accountId, cache => {
      // Deduplicate by externalId; update fields on existing events
      const existingMap = new Map();
      cache.events = cache.events.filter(event => {
        if (!event.externalId) return true;
        if (existingMap.has(event.externalId)) return false;
        existingMap.set(event.externalId, event);
        return true;
      });
      const uniqueNew = [];
      for (const event of newEvents) {
        if (!event.externalId || !existingMap.has(event.externalId)) {
          uniqueNew.push(event);
          if (event.externalId) existingMap.set(event.externalId, event);
        } else {
          const existing = existingMap.get(event.externalId);
          // Update mutable fields
          if (event.title !== undefined) existing.title = event.title;
          if (event.description !== undefined) existing.description = event.description;
          if (event.location !== undefined) existing.location = event.location;
          if (event.startTime !== undefined) existing.startTime = event.startTime;
          if (event.endTime !== undefined) existing.endTime = event.endTime;
          if (event.isAllDay !== undefined) existing.isAllDay = event.isAllDay;
          if (event.isCancelled !== undefined) existing.isCancelled = event.isCancelled;
          if (event.organizer !== undefined) existing.organizer = event.organizer;
          if (event.attendees !== undefined) existing.attendees = event.attendees;
          if (event.myStatus !== undefined) existing.myStatus = event.myStatus;
          if (event.categories !== undefined) existing.categories = event.categories;
          if (event.importance !== undefined) existing.importance = event.importance;
        }
      }
      cache.events.push(...uniqueNew);

      // Reconcile: remove cached events no longer present
      let pruned = 0;
      if (providerStatus === 'success') {
        const fetchedIds = new Set(newEvents.filter(e => e.externalId).map(e => e.externalId));
        const before = cache.events.length;
        // A windowed fetch only vouches for events overlapping its window.
        cache.events = cache.events.filter(e => !e.externalId || fetchedIds.has(e.externalId) || !overlapsSyncWindow(e, providerResult?.dateRange));
        pruned = before - cache.events.length;
        if (pruned > 0) console.log(`🧹 Pruned ${pruned} stale calendar events for account ${accountId}`);
      }

      return { newCount: uniqueNew.length, pruned, total: cache.events.length };
    }, { status: providerStatus, events: newEvents });

    emitToOperatorsOn(io, 'calendar:sync:completed', { accountId, newEvents: newCount, pruned, status: providerStatus });
    console.log(`📅 Sync complete for account ${accountId}: ${newCount} new, ${pruned} pruned, status=${providerStatus}`);

    return { newEvents: newCount, pruned, total, status: providerStatus };
  };

  const result = await providerSync().catch(async (error) => {
    console.error(`📅 Sync failed for account ${accountId} (${account.type}) status=${error.status ?? 502}${error.code ? ` code=${error.code}` : ''}`);
    await updateSyncStatus(accountId, 'error').catch(() => {});
    emitToOperatorsOn(io, 'calendar:sync:failed', { accountId, error: error.message });
    throw error instanceof ServerError ? error : new ServerError(error.message, { status: 502 });
  });

  return result;
}

// Auto-log Tribe touchpoints for synced calendar events (#2033). Deterministic:
// an event's organizer/attendees are matched to tracked people by email/handle
// (or unique exact name) and one touchpoint per person is logged, idempotent on
// the event id so re-syncs never double-log. Only events that have already
// happened (start/end <= now) and weren't declined/cancelled count as contact.
// Both providers use this hook. Load Tribe only when a batch has candidates.
export async function logCalendarTouchpoints(accountId, events = []) {
  const now = Date.now();
  const timezone = await getUserTimezone();
  const candidates = [];
  for (const event of events) {
    if (event.isCancelled || event.myStatus === 'declined') continue;
    const at = (field) => resolveCalendarInstant(event[field], timezone, event.isAllDay === true);
    const startedAt = at('startTime') || at('endTime');
    if (!startedAt) continue;
    // Gate on the event's END (completion), not its start: an in-progress or
    // all-day event isn't a finished contact until it ends. All-day midnights
    // are the user's calendar dates, so a July 4 all-day is not over at UTC
    // midnight while it is still July 4 locally.
    const completedAt = at('endTime') || startedAt;
    if (completedAt.getTime() > now) continue; // not finished yet
    const identities = [event.organizer, ...(event.attendees || [])].filter(Boolean);
    if (identities.length === 0) continue;
    const eventKey = event.externalId || event.id;
    if (!eventKey) continue;
    candidates.push({
      identities,
      source: 'calendar',
      // The resolved instant, not the raw producer string. An all-day midnight
      // stored as `...T00:00:00Z` is UTC midnight; Tribe turns that into the
      // user's local day and would record July 3 for a July 4 event west of UTC.
      happenedAt: startedAt.toISOString(),
      channel: event.location || 'Calendar',
      summary: event.title || 'Calendar touchpoint',
      dedupeKey: calendarTouchpointDedupeKey(accountId, event),
      calendarAccountId: accountId,
      calendarEventId: eventKey,
      metadata: {
        title: event.title,
        location: event.location,
        startTime: event.startTime,
        endTime: event.endTime,
        subcalendarId: event.subcalendarId || null,
      },
    });
  }
  if (candidates.length === 0) return { created: 0, matched: 0 };
  const tribe = await import('./tribe.js');
  const result = await tribe.autoLogTouchpoints(candidates);
  if (result.created > 0) {
    console.log(`🤝 Auto-logged ${result.created} calendar touchpoint(s) for account ${accountId}`);
  }
  return result;
}

// Record synced calendar events into the machine-local human-activity timeline
// (#2150). Only finished, non-declined/cancelled events count as activity.
// Idempotent (dedupe on source + event id). humanActivity is imported
// dynamically to keep this hook lazy (mirrors the tribe auto-log path).
async function recordCalendarActivity(account, events) {
  const { calendarActivityCandidates, recordEvents } = await import('./humanActivity.js');
  // The user's configured timezone anchors offset-less values (Google all-day
  // events normalize to "YYYY-MM-DDT00:00:00") so they land on the right local day.
  const timezone = await getUserTimezone();
  const candidates = calendarActivityCandidates(account, events, Date.now(), timezone);
  if (candidates.length === 0) return { recorded: 0, skipped: 0 };
  return recordEvents(candidates, { fromSync: true });
}
