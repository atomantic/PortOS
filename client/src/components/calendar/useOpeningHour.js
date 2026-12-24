/**
 * `const gridRef = useOpeningHour({ rangeKey, days, events, ready, headerRef })` scrolls the hour grid once for each
 * opened range: to the morning, or on the current day so that the present time is in the upper third.
 *
 * `ready` turns true when the events of the range are loaded. `headerRef` is an optional sticky row that covers the top.
 */

import { useEffect, useLayoutEffect, useRef } from 'react';
import { useLocation, useNavigationType } from '../../lib/router/index.js';
import { PX_PER_HOUR, openingMinute } from './calendarTimeGrid';

const MARGIN_PX = 12;

// History entries this tab has shown. Back to one of them keeps the position that the router restores.
const shownEntries = new Set();

function scrollerOf(element) {
  let node = element?.parentElement;
  while (node && !(/auto|scroll/.test(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight)) node = node.parentElement;
  return node ?? null;
}

export function useOpeningHour({ rangeKey, days, events, ready, headerRef }) {
  const { key } = useLocation();
  const navigationType = useNavigationType();
  const gridRef = useRef(null);
  // `stale` until the rows of the previous range are gone: they are still `ready` in the render that changes the range.
  const range = useRef({ key: null, opened: false, stale: false });
  const kept = useRef(null);

  // Runs before the router starts a new entry at the top. An event or a day list opens over the same range.
  useLayoutEffect(() => {
    const scroller = navigationType !== 'POP' && range.current.key === rangeKey ? scrollerOf(gridRef.current) : null;
    kept.current = scroller && { scroller, top: scroller.scrollTop };
  }, [key, navigationType, rangeKey]);

  useEffect(() => {
    if (kept.current) kept.current.scroller.scrollTop = kept.current.top;
    if (range.current.key !== rangeKey) {
      range.current = { key: rangeKey, opened: navigationType === 'POP' && shownEntries.has(key), stale: range.current.key !== null };
    }
    shownEntries.add(key);
  }, [key, navigationType, rangeKey]);

  useEffect(() => {
    if (!ready) range.current.stale = false;
    if (!ready || range.current.stale || range.current.opened || !gridRef.current) return;
    range.current.opened = true;
    const scroller = scrollerOf(gridRef.current);
    // Someone who scrolled while the events were loading stays there.
    if (!scroller || scroller.scrollTop > 0) return;
    const header = headerRef?.current?.offsetHeight ?? 0;
    const now = new Date();
    const isCurrent = days.some(day => day.toDateString() === now.toDateString());
    const nowTop = ((now.getHours() * 60 + now.getMinutes()) / 60) * PX_PER_HOUR;
    const openingTop = (openingMinute(events, days) / 60) * PX_PER_HOUR - MARGIN_PX;
    const top = isCurrent ? Math.max(openingTop, nowTop - (scroller.clientHeight - header) / 4) : openingTop;
    const gridTop = gridRef.current.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    scroller.scrollTop = gridTop + top - header;
  }, [ready, rangeKey, days, events, headerRef]);

  return gridRef;
}
