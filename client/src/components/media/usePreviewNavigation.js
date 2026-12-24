/**
 * Previous and next for a media viewer over a list that may still have unloaded pages.
 *
 * Use when: `MediaPreview` steps through a gallery; hosts with a complete list pass no `paging`.
 */

import { useEffect, useRef, useState } from 'react';

const PRELOAD_WITHIN = 5;
const COMPLETE_LIST = {};

const indexOfKey = (list, key) => (key ? list.findIndex((item) => item?.key === key) : -1);

/**
 * The rows before and after the open item. An item that left the list while it was open (deleted, hidden,
 * unstarred in a filtered list) keeps its place: `lastPlace` holds where it was last seen.
 */
function locate(list, key, lastPlace) {
  const index = indexOfKey(list, key);
  if (index !== -1) {
    lastPlace.current = { key, list, index };
    return { listed: true, before: index - 1, after: index + 1 };
  }
  const place = lastPlace.current;
  if (!key || place?.key !== key) return null;
  let before = -1;
  for (let i = place.index - 1; i >= 0 && before === -1; i--) before = indexOfKey(list, place.list[i]?.key);
  return { listed: false, before, after: before + 1 };
}

/**
 * @param {object} options
 * @param {object[]} options.items - the host's list, in grid order
 * @param {object|null} options.preview - the open item
 * @param {(item: object|null) => void} options.setPreview
 * @param {object} [options.paging] - `{ hasMore, loading, error, loadMore, retry, lastPagedKey }`. `lastPagedKey` is the
 *   last row that came from a page: rows after it (held on another machine) follow the unloaded ones.
 */
export default function usePreviewNavigation({ items, preview, setPreview, paging = COMPLETE_LIST }) {
  const { hasMore = false, loading = false, error = null, loadMore, retry, lastPagedKey } = paging;
  const list = Array.isArray(items) ? items : [];
  const key = preview?.key;
  const lastPlace = useRef(null);
  const place = locate(list, key, lastPlace);
  // Loaded rows between the open item and the first unloaded one.
  const loadedAhead = place && hasMore ? indexOfKey(list, lastPagedKey) + 1 - place.after : -1;
  const atPageEnd = loadedAhead === 0;
  const previous = place ? list[place.before] ?? null : null;
  const next = place && !atPageEnd ? list[place.after] ?? null : null;

  const nearPageEnd = loadedAhead >= 0 && loadedAhead <= PRELOAD_WITHIN;
  useEffect(() => {
    // A new `loadMore` means the list may accept the request it ignored while it was paused.
    if (nearPageEnd && !loading && !error) loadMore();
  }, [nearPageEnd, loading, error, loadMore]);

  // The step that waits for the next page: `{ key, retrying, leaving }`. `leaving` marks an item that was removed.
  const [waiting, setWaiting] = useState(null);
  useEffect(() => {
    if (!waiting) return;
    if (waiting.key !== key) setWaiting(null);
    else if (!atPageEnd) {
      setWaiting(null);
      if (next || waiting.leaving) setPreview(next ?? previous);
    } else if (waiting.retrying && !error) setWaiting({ ...waiting, retrying: false });
    else if (!waiting.retrying && error) setWaiting(null);
  }, [waiting, key, atPageEnd, next, previous, error, setPreview]);

  const isWaiting = !!waiting && waiting.key === key;
  return {
    previous,
    next,
    listed: !!place?.listed,
    /** Leave an item that was removed: open the one that took its place, the one before it, or close. */
    leave: () => {
      if (atPageEnd) setWaiting({ key, retrying: false, leaving: true });
      else setPreview(next ?? previous);
    },
    navProps: {
      onPrevious: () => previous && setPreview(previous),
      onNext: () => {
        if (!atPageEnd) { if (next) setPreview(next); return; }
        if (isWaiting) return;
        setWaiting({ key, retrying: !!error, leaving: !place.listed });
        if (error) retry(); else loadMore();
      },
      hasPrevious: !!previous,
      hasNext: atPageEnd || !!next,
      nextLoading: isWaiting,
      nextFailed: atPageEnd && !isWaiting && !!error,
    },
  };
}
