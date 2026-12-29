import { v4 as uuidv4 } from '../lib/uuid.js';
import crypto from 'node:crypto';
import { fetchWithTimeout } from '../lib/fetchWithTimeout.js';
import { readResponseJson } from '../lib/readResponseJson.js';
import { matchesHttpsOriginHost } from '../lib/cdpOriginMatch.js';
import { getToken, clearTokenCache } from './messageTokenExtractor.js';

const GRAPH_API_TIMEOUT_MS = 30000;
const OUTLOOK_API_HOST = 'outlook.office.com';

function makeExternalId(id) {
  const hash = crypto.createHash('md5').update(id).digest('hex').slice(0, 12);
  return `api-cal-${hash}`;
}

function mapResponseStatus(status) {
  const map = {
    None: 'none',
    Organizer: 'organizer',
    TentativelyAccepted: 'tentative',
    Accepted: 'accepted',
    Declined: 'declined',
    NotResponded: 'notResponded'
  };
  return map[status?.Response] || 'unknown';
}

/**
 * Normalize an Outlook DateTime value to ISO string.
 * Outlook Graph API returns bare datetimes (no offset/Z) in UTC with a separate
 * TimeZone field. We always treat bare values as UTC and store the timeZone
 * separately on the event object for display purposes.
 */
function normalizeDateTime(dateTimeStr) {
  // Already has timezone offset or Z suffix — parse as-is
  if (/[Zz]$/.test(dateTimeStr) || /[+-]\d{2}:\d{2}$/.test(dateTimeStr)) {
    return new Date(dateTimeStr).toISOString();
  }
  // Bare datetime — treat as UTC
  return new Date(dateTimeStr + 'Z').toISOString();
}

function mapAttendeeStatus(status) {
  const map = {
    None: 'none',
    Accepted: 'accepted',
    Declined: 'declined',
    TentativelyAccepted: 'tentative'
  };
  return map[status?.Response] || 'unknown';
}

export async function syncOutlookCalendarApi(account, _cache, io, options = {}) {
  const tokenResult = await getToken('outlook');

  if (tokenResult.error) {
    console.log(`📅 Calendar API sync unavailable for account ${account.id}: ${tokenResult.message}`);
    return null;
  }

  const token = tokenResult.token;
  const now = new Date();
  const pastDays = options.pastDays ?? 7;
  const futureDays = options.futureDays ?? 90;
  const startRange = new Date(now.getTime() - pastDays * 24 * 60 * 60 * 1000);
  const endRange = new Date(now.getTime() + futureDays * 24 * 60 * 60 * 1000);
  const startDateTime = startRange.toISOString();
  const endDateTime = endRange.toISOString();

  console.log(`📅 Calendar API sync for account ${account.id} (${startDateTime} to ${endDateTime})`);

  const select = '$select=Subject,Start,End,Location,Organizer,Attendees,IsAllDay,Importance,Categories,IsCancelled,Recurrence,ResponseStatus,Body,ShowAs';
  const orderBy = '$orderby=Start/DateTime asc';
  const baseUrl = `https://${OUTLOOK_API_HOST}/api/v2.0/me/calendarview?startDateTime=${encodeURIComponent(startDateTime)}&endDateTime=${encodeURIComponent(endDateTime)}&${select}&${orderBy}&$top=200`;

  const events = [];
  const syncedAt = new Date().toISOString();
  let url = baseUrl;
  let page = 0;

  while (url) {
    page++;
    const response = await fetchWithTimeout(url, {
      headers: { Authorization: `Bearer ${token}`, Prefer: 'outlook.body-content-type="Text"' },
      redirect: 'error'
    }, GRAPH_API_TIMEOUT_MS);

    if (!response.ok) {
      console.log(`📅 Calendar API sync failed for account ${account.id} (status=${response.status})`);
      if (response.status === 401) {
        clearTokenCache('outlook');
        return null;
      }
      return { events: [], status: 'api-error' };
    }

    // Sentinel fallback: a non-JSON/blank 200 body must NOT masquerade as a
    // successful empty page. `success` here drives a destructive reconcile in
    // calendarSync.js (it prunes every cached event absent from this fetch), so
    // a malformed body has to surface as an api-error instead of silently
    // wiping the cache (or, mid-pagination, dropping later pages' events).
    const data = await readResponseJson(response, { fallback: null, emptyValue: null });
    if (!data || !Array.isArray(data.value)) {
      console.log(`📅 Calendar API sync: non-JSON or malformed body on page ${page} — treating as api-error`);
      return { events: [], status: 'api-error' };
    }
    const items = data.value;

    for (const item of items) {
      const extId = makeExternalId(item.Id);
      const event = {
        id: uuidv4(),
        externalId: extId,
        apiId: item.Id,
        accountId: account.id,
        title: item.Subject || '',
        description: item.Body?.Content || '',
        location: item.Location?.DisplayName || '',
        startTime: item.Start?.DateTime ? normalizeDateTime(item.Start.DateTime) : null,
        endTime: item.End?.DateTime ? normalizeDateTime(item.End.DateTime) : null,
        isAllDay: item.IsAllDay || false,
        timeZone: item.Start?.TimeZone || 'UTC',
        organizer: {
          name: item.Organizer?.EmailAddress?.Name || '',
          email: item.Organizer?.EmailAddress?.Address || ''
        },
        attendees: (item.Attendees || []).map(a => ({
          name: a.EmailAddress?.Name || '',
          email: a.EmailAddress?.Address || '',
          status: mapAttendeeStatus(a.Status)
        })),
        myStatus: mapResponseStatus(item.ResponseStatus),
        recurrence: item.Recurrence || null,
        isRecurring: !!item.Recurrence,
        isCancelled: item.IsCancelled || false,
        categories: item.Categories || [],
        importance: item.Importance || 'Normal',
        source: 'outlook-calendar',
        syncMethod: 'api',
        syncedAt
      };
      events.push(event);
    }

    // The next request carries the bearer token, so the link must stay on Outlook.
    // An incomplete list must not report success, which prunes the cache.
    const nextLink = data['@odata.nextLink'] ?? null;
    if (nextLink !== null && !matchesHttpsOriginHost(nextLink, OUTLOOK_API_HOST)) {
      console.log(`📅 Calendar API sync refused invalid @odata.nextLink on page ${page} for account ${account.id}`);
      return { events: [], status: 'api-error' };
    }
    url = nextLink;
  }

  // Declined/cancelled filtering handled universally by calendarSync.filterDeclinedAndCancelled at read time
  console.log(`📅 Calendar API sync complete: ${events.length} events in ${page} page(s)`);
  return { events, status: 'success', syncMethod: 'api', dateRange: { pastDate: startRange, futureDate: endRange } };
}
