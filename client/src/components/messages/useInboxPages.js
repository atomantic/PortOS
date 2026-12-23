/**
 * The inbox list as a growing window of server pages. Filters apply on the
 * server, so `total` and `counts` cover the whole mailbox, not the loaded rows.
 */
import { useCallback, useRef, useState } from 'react';
import { getMessageInbox } from '../../services/apiMessages.js';
import { useSocketResource } from '../../hooks/useSocketResource';
import { useSingleFlight } from '../../hooks/useSingleFlight';

export const INBOX_PAGE_SIZE = 50;
const SERVER_MAX_LIMIT = 100;
const EMPTY_MESSAGES = [];

const rowKey = message => `${message.accountId}:${message.id}`;
const appendRows = (rows, more) => [...new Map([...rows, ...more].map(row => [rowKey(row), row])).values()];
const toPage = (result, messages) => ({
  messages,
  total: result.total ?? messages.length,
  counts: result.counts ?? null,
});

export default function useInboxPages({ accountId, search, triage, events, matchesEvent }) {
  const resourceKey = JSON.stringify([accountId, search, triage]);
  // How many rows the user has paged in; every read covers all of them.
  const windowRef = useRef({ key: resourceKey, size: INBOX_PAGE_SIZE });
  const [loadingKey, setLoadingKey] = useState(null);

  const queryParams = useCallback(() => {
    const params = { summary: true };
    if (accountId) params.accountId = accountId;
    if (search) params.search = search;
    if (triage) params.triage = triage;
    return params;
  }, [accountId, search, triage]);

  const readWindow = useCallback(async ({ signal }) => {
    const size = windowRef.current.key === resourceKey ? windowRef.current.size : INBOX_PAGE_SIZE;
    const options = { silent: true, signal };
    if (size <= INBOX_PAGE_SIZE) {
      const result = await getMessageInbox(queryParams(), options);
      return toPage(result, result.messages || []);
    }
    let rows = [];
    let result;
    for (let offset = 0; offset < size; offset += SERVER_MAX_LIMIT) {
      result = await getMessageInbox({ ...queryParams(), limit: Math.min(SERVER_MAX_LIMIT, size - offset), offset }, options);
      rows = appendRows(rows, result.messages || []);
      if (offset + SERVER_MAX_LIMIT >= (result.total ?? 0)) break;
    }
    return toPage(result, rows);
  }, [resourceKey, queryParams]);

  const { data, loading, error, refetch, updateData } = useSocketResource(readWindow, { events, resourceKey, matchesEvent });
  const messages = data?.messages || EMPTY_MESSAGES;
  const total = data?.total ?? null;

  // Counts ignore the triage tab, so keep them while another tab's page loads.
  const countsScope = JSON.stringify([accountId, search]);
  const countsRef = useRef({ scope: countsScope, counts: null });
  if (data) countsRef.current = { scope: countsScope, counts: data.counts };
  const counts = countsRef.current.scope === countsScope ? countsRef.current.counts : null;

  const updatePage = useCallback(
    updater => updateData(previous => previous && updater(previous), { reconcilePending: true }),
    [updateData],
  );

  const hasMore = total !== null && messages.length < total;

  // Widen the window and re-read it through the same single-flight resource. A
  // separately appended offset page would skip or repeat rows when mail moved,
  // and could land on a view that had since been reloaded.
  const loadMore = useSingleFlight(async () => {
    windowRef.current = { key: resourceKey, size: messages.length + INBOX_PAGE_SIZE };
    setLoadingKey(resourceKey);
    await refetch();
    setLoadingKey(previous => (previous === resourceKey ? null : previous));
  }, () => resourceKey);

  // A failed read that leaves the requested rows missing, as opposed to the end of the list.
  const shortOfWindow = windowRef.current.key === resourceKey && windowRef.current.size > messages.length;

  return {
    messages,
    total,
    counts,
    loading,
    error,
    refetch,
    updatePage,
    hasMore,
    loadMore,
    loadingMore: loadingKey === resourceKey,
    moreError: hasMore && shortOfWindow ? error : null,
  };
}
