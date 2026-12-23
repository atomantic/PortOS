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
  const keyRef = useRef(resourceKey);
  keyRef.current = resourceKey;
  // How many rows the user has paged in; a reconciling read re-reads all of them.
  const windowRef = useRef({ key: resourceKey, size: INBOX_PAGE_SIZE });
  const [more, setMore] = useState({ key: resourceKey, loading: false, error: null });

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

  const current = more.key === resourceKey ? more : { loading: false, error: null };

  const loadMore = useSingleFlight(async () => {
    const offset = messages.length;
    setMore({ key: resourceKey, loading: true, error: null });
    // Settle even after the filters changed, or returning to them shows a spinner
    // forever. A newer filter's own request owns the state and is left alone.
    const settle = error => setMore(previous => (previous.key === resourceKey
      ? { key: resourceKey, loading: false, error } : previous));
    const result = await getMessageInbox({ ...queryParams(), limit: INBOX_PAGE_SIZE, offset }, { silent: true })
      .catch((error) => { settle(error); return null; });
    if (!result) return;
    settle(null);
    if (keyRef.current !== resourceKey) return;
    const rows = appendRows(messages, result.messages || []);
    windowRef.current = { key: resourceKey, size: rows.length };
    updatePage(previous => toPage(result, appendRows(previous.messages, result.messages || [])));
  }, () => resourceKey);

  return {
    messages,
    total,
    counts,
    loading,
    error,
    refetch,
    updatePage,
    hasMore: total !== null && messages.length < total,
    loadMore,
    loadingMore: current.loading,
    moreError: current.error,
  };
}
