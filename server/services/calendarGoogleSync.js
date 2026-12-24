import { emitToOperatorsOn } from './socketIo.js';
import { v4 as uuidv4 } from '../lib/uuid.js';
import { createHash } from 'node:crypto';
import { getAccount } from './calendarAccounts.js';
import { mutateCache } from './calendarSync.js';
import { selectMeetingUrl } from '../lib/meetingUrl.js';
import { overlapsSyncWindow } from '../lib/calendarSyncWindow.js';
import { ServerError } from '../lib/errorHandler.js';

function md5(str) {
  return createHash('md5').update(str).digest('hex').slice(0, 12);
}

export function hasGoogleEventId(event) {
  return typeof event?.id === 'string' && event.id.trim() !== '';
}

function normalizeGoogleEvent(event, subcalendarId, subcalendarName) {
  const startDateTime = event.start?.dateTime;
  const startDate = event.start?.date;
  const endDateTime = event.end?.dateTime;
  const endDate = event.end?.date;
  const isAllDay = !startDateTime && !!startDate;

  // Normalize organizer/attendees to the shared { name, email } shape used by
  // the Outlook path so Tribe touchpoint matching (#2033) works uniformly. The
  // "self" attendee's responseStatus is surfaced as myStatus for the
  // declined-event filter.
  const attendees = (event.attendees || []).map((a) => ({
    name: a.displayName || '',
    email: a.email || '',
    status: a.responseStatus || '',
  }));
  const self = (event.attendees || []).find((a) => a.self);
  const myStatus = self?.responseStatus === 'declined' ? 'declined' : undefined;

  return {
    id: uuidv4(),
    externalId: `gcal-${md5(event.id)}`,
    apiId: event.id,
    title: event.summary || '(No title)',
    description: event.description || '',
    location: event.location || '',
    startTime: startDateTime || (startDate ? `${startDate}T00:00:00` : null),
    endTime: endDateTime || (endDate ? `${endDate}T00:00:00` : null),
    isAllDay,
    isCancelled: event.status === 'cancelled',
    // Three-state (see `lib/meetingUrl.js`): a string to cache, `null` to
    // clear, or `undefined` when this producer never described conferencing at
    // all. Only the chosen URL is ever retained — never the surrounding
    // conference object, its passwords, or its dial-in codes (#6289).
    meetingUrl: selectMeetingUrl(event),
    organizer: event.organizer === undefined ? undefined : event.organizer
      ? { name: event.organizer.displayName || '', email: event.organizer.email || '' }
      : null,
    attendees: event.attendees === undefined ? undefined : attendees,
    myStatus,
    subcalendarId,
    subcalendarName,
    source: 'google-calendar',
    syncMethod: 'push',
    syncedAt: new Date().toISOString()
  };
}

export function getSyncDateRange(pastDays = 7, futureDays = 30) {
  const now = new Date();
  const pastDate = new Date(now);
  pastDate.setDate(pastDate.getDate() - pastDays);
  const futureDate = new Date(now);
  futureDate.setDate(futureDate.getDate() + futureDays);
  return { pastDate, futureDate };
}

/**
 * Upsert a subcalendar's events into the local cache.
 *
 * `options.prune` (default true) removes cached events for this subcalendar
 * that the incoming batch didn't mention — correct only when `rawEvents` is the
 * COMPLETE set for the range. A caller working from a possibly-truncated payload
 * (a CLI that exited non-zero mid-stream, or a source that still had event
 * pages left) must pass `prune: false`, or the
 * missing tail reads as "these events were deleted upstream" and destroys real
 * calendar data. `options.status` labels the resulting sync for the UI. Events
 * without provider IDs are skipped and make the batch partial regardless of
 * these options.
 *
 * `options.dateRange` ({ pastDate, futureDate }) declares that `rawEvents` only
 * covers that window: pruning is then limited to cached events overlapping it,
 * so history older than the window and events beyond it are never mistaken for
 * upstream deletions.
 */
export async function pushSyncEvents(accountId, calendarId, calendarName, rawEvents, io, options = {}) {
  const { prune = true, status: requestedStatus = 'success', dateRange = null } = options;
  if (!await getAccount(accountId)) throw new ServerError('Account not found', { status: 404 });

  const identifiedEvents = rawEvents.filter(hasGoogleEventId);
  const hasInvalidIds = identifiedEvents.length !== rawEvents.length;
  const reason = hasInvalidIds ? 'the event list contained invalid provider event IDs' : undefined;
  const status = hasInvalidIds ? 'partial' : requestedStatus;
  const shouldPrune = prune && !hasInvalidIds;
  const normalized = identifiedEvents.map(event => normalizeGoogleEvent(event, calendarId, calendarName));

  const { newCount, updatedCount, pruned, total } = await mutateCache(accountId, (cache, currentAccount) => {
    const subcalendar = currentAccount.subcalendars?.find(sc => sc.calendarId === calendarId);
    if (subcalendar && (!subcalendar.enabled || subcalendar.dormant)) {
      throw new ServerError('Subcalendar is disabled', { status: 409 });
    }
    // Heal legacy duplicates in this subcalendar, retaining the first local id.
    const existingMap = new Map();
    cache.events = cache.events.filter(event => {
      if (!event.externalId || event.subcalendarId !== calendarId) return true;
      if (existingMap.has(event.externalId)) return false;
      existingMap.set(event.externalId, event);
      return true;
    });

    let newCount = 0;
    let updatedCount = 0;
    const incomingIds = new Set();

    for (const event of normalized) {
      incomingIds.add(event.externalId);
      if (existingMap.has(event.externalId)) {
        // Update mutable fields
        const existing = existingMap.get(event.externalId);
        existing.title = event.title;
        existing.description = event.description;
        existing.location = event.location;
        existing.startTime = event.startTime;
        existing.endTime = event.endTime;
        existing.isAllDay = event.isAllDay;
        existing.isCancelled = event.isCancelled;
        // Refresh the identity fields too so an event already in cache gains
        // organizer/attendees for Tribe touchpoint matching and an up-to-date
        // declined status (#2033) — not just newly-added events.
        if (event.organizer !== undefined) existing.organizer = event.organizer;
        if (event.attendees !== undefined) {
          existing.attendees = event.attendees;
          existing.myStatus = event.myStatus;
        }
        // `undefined` means this producer never described the event's
        // conferencing — an older push client may predate the field —
        // so the cached link stands. Anything else is the current snapshot:
        // replace it, or clear it to null when the meeting no longer has one.
        // Without this gate an older client silently drops a working Join action.
        if (event.meetingUrl !== undefined) existing.meetingUrl = event.meetingUrl;
        existing.syncedAt = event.syncedAt;
        updatedCount++;
      } else {
        // A newly cached event always carries the key, so `meetingUrl` is absent
        // from the cache only for records written before this shipped.
        const retained = { ...event, organizer: event.organizer ?? null, attendees: event.attendees ?? [], meetingUrl: event.meetingUrl ?? null };
        cache.events.push(retained);
        existingMap.set(event.externalId, retained);
        newCount++;
      }
    }

    // Prune events for this subcalendar that are no longer present. Skipped when
    // the caller can't vouch that `rawEvents` is complete (see options.prune).
    let pruned = 0;
    if (shouldPrune) {
      const before = cache.events.length;
      cache.events = cache.events.filter(e =>
        e.subcalendarId !== calendarId || incomingIds.has(e.externalId) || !overlapsSyncWindow(e, dateRange)
      );
      pruned = before - cache.events.length;
    }

    return { newCount, updatedCount, pruned, total: cache.events.length };
  }, { status, events: normalized });

  emitToOperatorsOn(io, 'calendar:sync:completed', {
    accountId,
    calendarId,
    calendarName,
    newEvents: newCount,
    updated: updatedCount,
    pruned,
    status,
    ...(reason ? { reason } : {}),
  });

  console.log(`📅 Google push sync for account ${accountId}: ${newCount} new, ${updatedCount} updated, ${pruned} pruned${shouldPrune ? '' : ' (prune skipped — partial payload)'}`);
  return { newEvents: newCount, updated: updatedCount, pruned, total, status, ...(reason ? { reason } : {}) };
}
