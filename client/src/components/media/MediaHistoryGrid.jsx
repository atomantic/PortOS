import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

const OVERSCAN_ROWS = 2;
const GAP = 12;
const CONTROLS = 'button, a, input, select, textarea';

// Measured card heights by layout, kept while the grid is unmounted: browser Back restores a pixel offset, which is the
// same row only if every row above it has the height it had.
const MAX_LAYOUTS = 4;
const MAX_HEIGHTS = 5000;
const heightsByLayout = new Map();
const keepNewest = (map, key, value, max) => {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) map.delete(map.keys().next().value);
};
const heightsFor = (layoutKey) => {
  const heights = heightsByLayout.get(layoutKey) ?? new Map();
  keepNewest(heightsByLayout, layoutKey, heights, MAX_LAYOUTS);
  return heights;
};

/**
 * A measured row window: loaded records stay in the page, cards stay near the viewport.
 * Each new `reveal` object (`{ key }`) scrolls that card into view and focuses it.
 */
export default function MediaHistoryGrid({
  items,
  children,
  gridClassName = 'grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5',
  gap = GAP,
  estimateExtra = 270,
  reveal = null,
}) {
  const rootRef = useRef(null);
  const observerRef = useRef(null);
  const measureRef = useRef(null);
  const cards = useRef(new Map());
  const heights = useRef(new Map());
  const previousGeometry = useRef(null);
  const restoreFocus = useRef(null);
  const scrollerRef = useRef(null);
  const [layout, setLayout] = useState({ columns: 2, width: 0, top: 0, height: 800, revision: 0 });
  const [focusedKey, setFocusedKey] = useState(null);
  const rows = Math.ceil(items.length / layout.columns);
  const rowKeys = useMemo(() => Array.from({ length: rows }, (_, row) => items.slice(row * layout.columns, (row + 1) * layout.columns).map(item => item.key)), [items, rows, layout.columns]);
  const offsets = useMemo(() => {
    const known = heights.current.size;
    // A card never drawn is as high as the others on average.
    const estimate = known ? [...heights.current.values()].reduce((sum, height) => sum + height, 0) / known
      : layout.width ? (layout.width - gap * (layout.columns - 1)) / layout.columns + estimateExtra : 460;
    const values = [0];
    for (let row = 0; row < rows; row++) values.push(values[row] + Math.max(...rowKeys[row].map(key => heights.current.get(key) ?? estimate)) + gap);
    return values;
  }, [rows, rowKeys, gap, estimateExtra, layout.columns, layout.width, layout.revision]);

  const layoutProps = useRef();
  layoutProps.current = [gridClassName, gap, estimateExtra];

  const observeCard = useCallback(element => {
    if (!element) return;
    const key = element.dataset.mediaKey;
    const mountedCards = cards.current;
    mountedCards.set(key, element);
    observerRef.current?.observe(element, { box: 'border-box' });
    return () => {
      observerRef.current?.unobserve(element);
      mountedCards.delete(key);
    };
  }, []);

  useLayoutEffect(() => {
    const root = rootRef.current;
    let scroller = root.parentElement;
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    scrollerRef.current = scroller;
    const scrollTarget = scroller || window;
    const mountedCards = cards.current;
    let frame;
    let previousLayout;
    const measure = () => {
      const rect = root.getBoundingClientRect();
      const view = scroller?.getBoundingClientRect();
      const columns = getComputedStyle(root).gridTemplateColumns.split(' ').filter(Boolean).length || 2;
      const width = rect.width;
      const layoutKey = JSON.stringify([columns, width, ...layoutProps.current]);
      const changed = layoutKey !== previousLayout;
      if (changed) {
        heights.current = heightsFor(layoutKey);
        // A new layout needs fresh measurements even for cards that keep their size.
        if (previousLayout) for (const card of mountedCards.values()) {
          observer.unobserve(card);
          observer.observe(card, { box: 'border-box' });
        }
        previousLayout = layoutKey;
      }
      setLayout(previous => {
        const next = { columns, width, top: (view?.top || 0) - rect.top, height: scroller?.clientHeight || window.innerHeight,
          revision: previous.revision + (changed ? 1 : 0) };
        return Object.keys(next).every(key => next[key] === previous[key]) ? previous : next;
      });
    };
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => measure());
    };
    const observer = new ResizeObserver(entries => {
      let changed = false;
      for (const { target, borderBoxSize, contentRect } of entries) {
        if (target === root || target === scroller) {
          schedule();
          continue;
        }
        const key = target.dataset.mediaKey;
        if (mountedCards.get(key) !== target) continue;
        const height = borderBoxSize?.[0]?.blockSize ?? contentRect.height;
        if (height > 0 && heights.current.get(key) !== height) {
          keepNewest(heights.current, key, height, MAX_HEIGHTS);
          changed = true;
        }
      }
      if (changed) setLayout(previous => ({ ...previous, revision: previous.revision + 1 }));
    });
    observerRef.current = observer;
    measureRef.current = measure;
    observer.observe(root);
    if (scroller) observer.observe(scroller);
    for (const card of mountedCards.values()) observer.observe(card, { box: 'border-box' });
    scrollTarget.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    return () => {
      observerRef.current = null;
      measureRef.current = null;
      observer.disconnect();
      cancelAnimationFrame(frame);
      scrollTarget.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
    };
  }, []);

  useLayoutEffect(() => {
    measureRef.current();
  }, [gridClassName, gap, estimateExtra]);

  useLayoutEffect(() => {
    const previous = previousGeometry.current;
    // The browser rounds scrollTop. Preserve the same card within a regrouped row as estimates
    // settle, until the user actually scrolls. Resizing can also wrap the toolbar above the grid.
    let anchor = null;
    let top = layout.top;
    if (previous?.top > 0 && (Math.abs(previous.top - top) < 1 || previous.columns !== layout.columns)) {
      let row = 0;
      while (row < previous.offsets.length - 2 && previous.offsets[row + 1] < Math.max(0, previous.top)) row++;
      const key = previous.anchor?.key ?? previous.items[row * previous.columns]?.key;
      const index = items.findIndex(item => item.key === key);
      if (index !== -1) {
        const fraction = previous.anchor?.fraction ?? (previous.top - previous.offsets[row]) / (previous.offsets[row + 1] - previous.offsets[row]);
        anchor = { key, fraction };
        const nextRow = Math.floor(index / layout.columns);
        const delta = offsets[nextRow] + fraction * (offsets[nextRow + 1] - offsets[nextRow]) - top;
        if (Math.abs(delta) >= 1) {
          top += delta;
          if (scrollerRef.current) scrollerRef.current.scrollTop += delta;
          else window.scrollBy(0, delta);
          setLayout(value => ({ ...value, top: value.top + delta }));
        }
      }
    }
    previousGeometry.current = { items, offsets, top, anchor, columns: layout.columns };
    const focus = restoreFocus.current;
    if (focus && !focus.element.isConnected && [document.body, rootRef.current].includes(document.activeElement)) {
      const card = [...rootRef.current.querySelectorAll('[data-media-key]')].find(element => element.dataset.mediaKey === focus.key);
      const control = card?.querySelectorAll(CONTROLS)[focus.control];
      restoreFocus.current = null;
      (control || rootRef.current).focus({ preventScroll: true });
    }
  }, [items, offsets, layout.top, layout.columns]);

  const revealed = useRef(reveal);
  const focusKey = useRef(null);
  useEffect(() => {
    if (revealed.current === reveal) return;
    revealed.current = reveal;
    const index = items.findIndex(item => item.key === reveal?.key);
    if (index === -1) return;
    const row = Math.floor(index / layout.columns);
    const scroller = scrollerRef.current;
    const top = rootRef.current.getBoundingClientRect().top - (scroller?.getBoundingClientRect().top || 0) + offsets[row];
    const height = offsets[row + 1] - offsets[row];
    if (top < 0 || top + height > layout.height) (scroller || window).scrollBy(0, top - Math.max(0, (layout.height - height) / 2));
    focusKey.current = reveal.key;
    setFocusedKey(reveal.key);
  }, [reveal, items, offsets, layout.columns, layout.height]);
  // The card mounts in the render after the one above.
  useEffect(() => {
    const card = cards.current.get(focusKey.current);
    if (!card) return;
    focusKey.current = null;
    card.querySelector(CONTROLS)?.focus({ preventScroll: true });
  });

  let first = 0;
  while (first < rows - 1 && offsets[first + 1] < layout.top) first++;
  let last = first;
  while (last < rows - 1 && offsets[last] < layout.top + layout.height) last++;
  const mounted = new Set();
  for (let row = Math.max(0, first - OVERSCAN_ROWS); row <= Math.min(rows - 1, last + OVERSCAN_ROWS); row++) mounted.add(row);
  const focusedIndex = items.findIndex(item => item.key === focusedKey);
  if (focusedIndex !== -1) {
    const focusedRow = Math.floor(focusedIndex / layout.columns);
    // Neighbors let native Tab / Shift+Tab enter the next row even after scrolling away.
    for (let row = Math.max(0, focusedRow - 1); row <= Math.min(rows - 1, focusedRow + 1); row++) mounted.add(row);
  }
  const cardWidth = Math.max(0, (layout.width - gap * (layout.columns - 1)) / layout.columns);
  return <div ref={rootRef} tabIndex={-1} data-media-history-grid data-loaded-items={items.length} data-window-start={first} data-columns={layout.columns} data-overscan-rows={OVERSCAN_ROWS}
    className={`relative grid ${gridClassName}`}
    style={{ columnGap: gap, height: Math.max(0, offsets[rows] - gap), overflowAnchor: 'none' }}
    onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget)) { setFocusedKey(null); restoreFocus.current = null; } }}>
    {items.flatMap((item, index) => {
      const row = Math.floor(index / layout.columns);
      if (!mounted.has(row)) return [];
      return <div key={item.key} ref={observeCard} data-media-key={item.key} data-media-row={row} className="absolute min-w-0"
        style={{ top: offsets[row], left: (index % layout.columns) * (cardWidth + gap), width: cardWidth || '100%' }}
        onFocusCapture={event => {
          setFocusedKey(item.key);
          restoreFocus.current = { element: event.target, key: item.key, control: [...event.currentTarget.querySelectorAll(CONTROLS)].indexOf(event.target) };
        }}>{children(item)}</div>;
    })}
  </div>;
}
