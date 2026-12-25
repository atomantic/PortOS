/**
 * `useCalendarWindowEvents(startDate, endDate)` — sequential 200-event offset pages for a complete
 * calendar window, account/event deduplication, retry and date/sync supersession.
 *
 * An update keeps the last complete rows of the same window until the new ones are all there.
 *
 * Use when: Day/Week/Month grids; pair with CalendarWindowStatus to disclose incomplete availability.
 */

import { subscribeSocketEvent, subscribeSocketReconcile } from './useSocketEvent';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { getCalendarEvents } from '../services/apiCalendar.js';
import { usePagedCollection } from './usePagedCollection';

const PAGE_SIZE = 200;

// Offset counts server rows, including duplicates; collection identity includes
// the account because distinct calendars may use the same provider event id.
export function useCalendarWindowEvents(startDate, endDate) {
  const fetchPage = useCallback(async ({ cursor, signal }) => {
    const offset = cursor ?? 0;
    const data = await getCalendarEvents({ startDate, endDate, limit: PAGE_SIZE, offset }, { signal, silent: true });
    if (!Array.isArray(data?.events) || !Number.isSafeInteger(data.total) || data.total < 0
      || data.events.length > PAGE_SIZE || (data.events.length === 0 && offset < data.total)) {
      throw new Error('Calendar returned an incomplete event page');
    }
    const nextOffset = offset + data.events.length;
    return {
      items: data.events.map(event => ({ id: JSON.stringify([event.accountId, event.id]), event })),
      total: data.total,
      meta: startDate,
      nextCursor: nextOffset < data.total ? nextOffset : null,
    };
  }, [startDate, endDate]);
  const { items, meta, loaded, loading, error, hasMore, loadMore, reload } = usePagedCollection(fetchPage);

  // A grid needs its whole date window before empty cells imply availability.
  // Stop on failure; loadMore retries the same cursor without losing prior rows.
  useEffect(() => {
    if (loaded && hasMore && !loading && !error) loadMore();
  }, [loaded, hasMore, loading, error, loadMore]);

  useEffect(() => {
    const events = ['calendar:sync:completed', 'calendar:changed'];
    const unsubscribe = events.map(event => subscribeSocketEvent(event, reload));
    unsubscribe.push(subscribeSocketReconcile(reload));
    return () => { unsubscribe.forEach(stop => stop()); };
  }, [reload]);

  const complete = loaded && !hasMore && !error;
  const events = useMemo(() => items.map(item => item.event), [items]);
  const lastComplete = useRef(null);
  useEffect(() => {
    if (complete) lastComplete.current = { startDate: meta, events };
  });
  if (!complete && lastComplete.current?.startDate === startDate) {
    return { events: lastComplete.current.events, loading: false, error, complete: !error, retry: loadMore };
  }

  return { events, loading: loading || (!loaded && !error), error, complete, retry: loadMore };
}
