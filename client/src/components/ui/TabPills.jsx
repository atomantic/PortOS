// Renders switchable tabs or filter pills with tabs, activeTab, onChange, and variant.
//
// Shared tab-nav primitive. Three visual families: `underline` (default — flat
// bottom border with port-accent marker; used across page-level tabs),
// `pills` (rounded card with internal pill rows; used by UniverseBuilder), and
// `filter` (pills' markup, toggle-button semantics). `filter` exists because a
// faceted count chip row (Settings > AI Assignments) narrows rows in place
// rather than swapping panels: a tab promises a panel it never shows, so those
// chips are a `role="group"` of `aria-pressed` buttons — the same semantics the
// app's other toggle filters use — while sharing this component's styling.
//
// `mobileCompact` defaults to `'auto'`: for `underline` and `pills` variants,
// phone compaction activates below `sm` automatically when a bar has at least
// `MOBILE_COMPACT_THRESHOLD` (4) tabs or overflows its container. `filter` and
// `dock` variants are excluded from automatic compaction, and callers may still
// pass explicit `mobileCompact={true}` or `mobileCompact={false}` overrides.
// Compaction collapses the bar to an icon row below `sm`, showing the active label
// unless the caller opts out to keep icons centered. The tablist and accessible
// names are unchanged, with trailing chevrons for the
// available scroll directions. The same controls show on a labelled underline or pills
// strip at every width: padding usually clips that row after a whole word, so
// the cut is not a cue that more tabs exist (#12593). `filter` chip rows wrap
// instead. Compact icons are a deliberate product preference over a `<select>`
// (#7283 swapped to one and it reads as a form control, not navigation): icons
// keep every destination one tap away and keep the bar looking like a nav.
// A tab list where any tab has no icon has nothing to render in that row and
// falls back to the labelled `<select>`. That is for the lists icons genuinely
// cannot serve — an unbounded, data-driven one, like FableLoomStory's episodes,
// where every entry would draw the same glyph. A FIXED set of sections is not
// that case: give it icons rather than letting it fall through here. The
// fallback's wrapper is `sm:hidden` unless `mobileSelectClassName` replaces it
// (a caller passes that to make the select a flex sibling sharing one row with
// other controls, `sm:hidden min-w-0 flex-1` in FableLoomStory's episode row,
// and the replacement must carry its own `sm:hidden` or the select shows on
// desktop). `mobileSelectId` pairs a real `<label htmlFor>` with that fallback.
//
// Other knobs cover the call-site quirks: `runningKind` swaps a per-tab icon
// for a spinner; `stretch` makes each tab `flex-1` (StoryboardPanel);
// `controlsIdPrefix` scopes tab IDs and gives the selected tab an
// `aria-controls` target that `TabPanel` (same prefix, active tab id) renders. Most callers mount only the active panel (#7420).
// Every tab retains an ID so that mounted hidden panels can reference their
// labels. `t.trailing` is an optional ReactNode rendered after the
// count (e.g. PipelineIssue's per-stage status dot).
import { useRef, useEffect, useLayoutEffect, useState, useCallback, useId } from 'react';
import { ChevronLeft, ChevronRight, Loader2 } from '../icons';
import SectionErrorBoundary from '../SectionErrorBoundary';
import usePrefersReducedMotion from '../../hooks/usePrefersReducedMotion';

const SIZE = {
  xs: { text: 'text-[11px]', icon: 11, padding: 'px-2 py-2', gap: 'gap-1' },
  sm: { text: 'text-sm', icon: 14, padding: 'px-3 py-1.5', gap: 'gap-1.5' },
  md: { text: 'text-sm', icon: 16, padding: 'px-3 sm:px-4 py-3', gap: 'gap-2' },
};

// Trailing slots keep the strip left-aligned and its width stable as the
// available scroll directions change. 44px is the phone touch target.
const ARROW_CLASS = 'shrink-0 flex min-w-[44px] min-h-[44px] items-center justify-center self-stretch px-1 text-gray-400 hover:text-white';

export const MOBILE_COMPACT_THRESHOLD = 4;

export const tabButtonId = (prefix, id) => `${prefix}-tab-${id}`;
export const tabPanelId = (prefix, id) => `${prefix}-${id}`;

// The panel half of a `controlsIdPrefix` pairing: the active tab's
// `aria-controls` target, labelled by that tab. A plain `div`, so a caller's
// existing content wrapper can become the panel by swapping its tag. A null
// `tabId` means the strip is not showing (a record kind with no tab bar), so
// the wrapper stays a plain `div` rather than a panel naming a missing tab.
export function TabPanel({
  prefix,
  tabId,
  children,
  errorLabel,
  isolate = true,
  resetKey,
  ref,
  id,
  'aria-labelledby': ariaLabelledBy,
  'aria-label': ariaLabel,
  ...rest
}) {
  if (tabId == null) return <div ref={ref} id={id} {...rest}>{children}</div>;
  const resolvedId = id ?? (prefix != null ? tabPanelId(prefix, tabId) : undefined);
  const resolvedLabelledBy = ariaLabelledBy !== undefined
    ? (ariaLabelledBy || undefined)
    : (ariaLabel !== undefined ? undefined : (prefix != null ? tabButtonId(prefix, tabId) : undefined));
  return (
    <div
      {...rest}
      ref={ref}
      role="tabpanel"
      id={resolvedId}
      aria-labelledby={resolvedLabelledBy}
      aria-label={ariaLabel}
    >
      {isolate ? (
        <SectionErrorBoundary variant="panel" label={errorLabel} resetKey={resetKey ?? tabId}>
          {children}
        </SectionErrorBoundary>
      ) : children}
    </div>
  );
}

export default function TabPills({
  tabs,
  activeTab,
  onChange,
  variant = 'underline',
  size = 'md',
  stretch = false,
  runningKind = null,
  mobileCompact = 'auto',
  showActiveMobileLabel = true,
  mobileSelectId,
  mobileSelectClassName = '',
  ariaLabel,
  controlsIdPrefix,
  onStripRef,
  className = '',
}) {
  const instanceId = useId();
  const tabIdPrefix = controlsIdPrefix ?? instanceId;
  const sz = SIZE[size] || SIZE.md;
  const reducedMotion = usePrefersReducedMotion();
  const scrollBehavior = reducedMotion ? 'instant' : 'smooth';
  const visibleTabs = tabs.filter(Boolean);
  const tabRefs = useRef([]);
  const stripRef = useRef(null);
  const dockStripRef = useCallback((node) => {
    stripRef.current = node;
    onStripRef?.(node);
  }, [onStripRef]);
  // Widest scrollLeft the strip can reach. Held in a ref because it only moves
  // on resize or a tab-count change — reading `scrollWidth` per scroll event
  // would force a layout flush on every frame of a momentum scroll.
  const maxScrollRef = useRef(0);
  const uncompressedWidthRef = useRef(0);
  const autoCompactOverflowRef = useRef(false);
  const [hasOverflow, setHasOverflow] = useState(false);
  const [autoCompactOverflow, setAutoCompactOverflow] = useState(false);
  const lastRevealOverflow = useRef(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);
  const enabledTabIndexes = visibleTabs
    .map((tab, index) => (tab.disabled ? null : index))
    .filter((index) => index !== null);

  const activeIndex = visibleTabs.findIndex((t) => t.id === activeTab);
  // Unmatched or disabled activeTab must still leave exactly one tab in the Tab order.
  const rovingIndex = activeIndex >= 0 && !visibleTabs[activeIndex]?.disabled
    ? activeIndex
    : (enabledTabIndexes[0] ?? -1);

  // Filter chips wrap; dock pane tabs sit inside a compact 34px header beside pane actions.
  const scrollCue = variant !== 'filter' && variant !== 'dock';
  const isAutoCompact = mobileCompact === 'auto';
  const effectiveMobileCompact = isAutoCompact
    ? (scrollCue && (visibleTabs.length >= MOBILE_COMPACT_THRESHOLD || autoCompactOverflow))
    : Boolean(mobileCompact);

  // Signature of inputs that affect the uncompressed strip width (excludes activeTab
  // so switching tabs in a compacted icon row does not reset compaction).
  const tabsMeasureKey = `${variant}|${size}|${stretch}|${isAutoCompact}|${visibleTabs.map((t) => `${t.id}\0${t.label ?? ''}\0${t.count ?? ''}\0${Boolean(t.icon)}`).join('\x1f')}`;
  const prevTabsMeasureKeyRef = useRef(tabsMeasureKey);

  // Icons ARE the row in compact mode, so one iconless tab disqualifies the
  // whole bar rather than rendering a gap the user can't aim at.
  const iconRow = effectiveMobileCompact && visibleTabs.every((t) => t.icon);
  const selectFallback = effectiveMobileCompact && !iconRow;
  const resolvedMobileSelectId = mobileSelectId || (isAutoCompact && selectFallback ? `${instanceId}-select` : undefined);

  // Scroll path: position only, against the cached extent.
  const syncPosition = useCallback(() => {
    const strip = stripRef.current;
    if (!strip) return;
    setCanScrollLeft(strip.scrollLeft > 1);
    setCanScrollRight(strip.scrollLeft < maxScrollRef.current - 1);
  }, []);

  // Extent path: re-measure whenever the strip's width or its tab count moves,
  // neither of which fires `scroll`.
  const measure = useCallback(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const { scrollWidth, clientWidth } = strip;
    // When the strip is hidden (e.g. `hidden sm:flex` during selectFallback below `sm`),
    // layout boxes report 0x0 — preserve the last measured overflow state rather than
    // clearing it and oscillating between select fallback and hidden strip.
    if (clientWidth === 0 && scrollWidth === 0) return;
    maxScrollRef.current = scrollWidth - clientWidth;
    // Measure against the whole bar so the chevron slots cannot cause overflow.
    const availableWidth = Math.max(clientWidth, strip.parentElement?.clientWidth ?? 0);
    setHasOverflow(scrollWidth > availableWidth);
    // Track uncompressed overflow separately from `hasOverflow`: compacting 2-3 icon
    // tabs hides inactive labels below `sm`, shrinking `scrollWidth`. Comparing against
    // the latched uncompressed width prevents compact -> fits -> uncompact oscillation.
    if (isAutoCompact && visibleTabs.length < MOBILE_COMPACT_THRESHOLD) {
      if (!autoCompactOverflowRef.current || scrollWidth > uncompressedWidthRef.current) {
        uncompressedWidthRef.current = scrollWidth;
      }
      const nextAutoCompact = uncompressedWidthRef.current > availableWidth;
      autoCompactOverflowRef.current = nextAutoCompact;
      setAutoCompactOverflow(nextAutoCompact);
    }
    syncPosition();
  }, [syncPosition, isAutoCompact, visibleTabs.length]);

  useLayoutEffect(() => {
    if (prevTabsMeasureKeyRef.current !== tabsMeasureKey) {
      prevTabsMeasureKeyRef.current = tabsMeasureKey;
      uncompressedWidthRef.current = 0;
      if (autoCompactOverflowRef.current) {
        autoCompactOverflowRef.current = false;
        setAutoCompactOverflow(false);
        return;
      }
    }
    if (scrollCue) measure();
  }, [scrollCue, measure, tabsMeasureKey, hasOverflow, autoCompactOverflow]);

  // Fit the selected tab after the chevron slots change the strip width,
  // before painting. User scrolling changes only chevron visibility.
  // scrollIntoView would also move ancestors, including the page itself.
  useLayoutEffect(() => {
    const tab = tabRefs.current[activeIndex];
    const strip = stripRef.current;
    if (variant === 'filter' || !tab || !strip?.clientWidth) return;
    const behavior = lastRevealOverflow.current === hasOverflow ? scrollBehavior : 'instant';
    lastRevealOverflow.current = hasOverflow;
    const tabBounds = tab.getBoundingClientRect();
    const left = strip.getBoundingClientRect().left + strip.clientLeft;
    const right = left + strip.clientWidth;
    const delta = tabBounds.left < left
      ? tabBounds.left - left
      : Math.max(0, tabBounds.right - right);
    if (delta) {
      strip.scrollBy({ left: delta, behavior });
      if (behavior === 'instant') syncPosition();
    }
  }, [activeTab, activeIndex, variant, scrollBehavior, hasOverflow, syncPosition]);

  useEffect(() => {
    const strip = stripRef.current;
    if (!scrollCue || !strip || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(strip);
    // The strip's own box stays put when a label or count badge widens a tab.
    // ResizeObserver only reports the elements it is given, so each tab has to
    // be one of them or maxScrollRef stays stale and the chevron never appears.
    for (const child of strip.children) observer.observe(child);
    return () => observer.disconnect();
  }, [scrollCue, measure, variant, visibleTabs.length]);

  const scrollStrip = (direction) => {
    const strip = stripRef.current;
    if (strip) strip.scrollBy({ left: direction * strip.clientWidth * 0.8, behavior: scrollBehavior });
  };

  const handleTabKeyDown = (event, index) => {
    if (!['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      return;
    }

    const currentPosition = enabledTabIndexes.indexOf(index);
    if (currentPosition === -1 || enabledTabIndexes.length === 0) {
      return;
    }

    let targetPosition;
    if (event.key === 'Home') {
      targetPosition = 0;
    } else if (event.key === 'End') {
      targetPosition = enabledTabIndexes.length - 1;
    } else {
      const direction = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : -1;
      targetPosition = (currentPosition + direction + enabledTabIndexes.length) % enabledTabIndexes.length;
    }

    const targetIndex = enabledTabIndexes[targetPosition];
    const targetTab = visibleTabs[targetIndex];
    event.preventDefault();
    onChange(targetTab.id);
    tabRefs.current[targetIndex]?.focus({ preventScroll: true });
  };

  // ONE label node either way. Compact mode reaches for `sr-only` (takes no
  // layout, still read aloud) rather than a `hidden` + `sr-only` pair: two
  // copies of the word would each land in the accessible name, renaming every
  // tab to "Agents Agents" for a screen reader and for `getByRole` alike. It is
  // scoped with `max-sm:` rather than undone with `sm:not-sr-only` because that
  // utility also resets `white-space` and `overflow`, which would unpick the
  // `whitespace-nowrap` and `truncate` the desktop row depends on.
  const renderLabel = (label, truncate = false, active = false) => label && (
    <span className={[iconRow && !(active && showActiveMobileLabel) && 'max-sm:sr-only', truncate && 'truncate'].filter(Boolean).join(' ')}>{label}</span>
  );

  // Mobile `<select>` collapse for bars that cannot render an icon row, shared
  // by both variants so `mobileCompact` works regardless of `variant`.
  const mobileSelect = selectFallback ? (
    <div className={mobileSelectClassName || 'sm:hidden'}>
      {resolvedMobileSelectId && <label htmlFor={resolvedMobileSelectId} className="sr-only">{ariaLabel || 'Section'}</label>}
      <select
        id={resolvedMobileSelectId}
        value={activeTab}
        onChange={(e) => {
          const next = visibleTabs.find((t) => String(t.id) === e.target.value);
          if (next?.disabled) return;
          onChange(e.target.value);
        }}
        aria-label={resolvedMobileSelectId ? undefined : (ariaLabel || 'Section')}
        className="w-full bg-port-card border border-port-border rounded px-3 py-2 text-port-text text-sm focus:outline-none focus:border-port-accent min-h-[44px]"
      >
        {visibleTabs.map((t) => (
          <option key={t.id} value={t.id} disabled={t.disabled}>
            {t.label}{t.count != null && t.count > 0 ? ` (${t.count})` : ''}
          </option>
        ))}
      </select>
    </div>
  ) : null;

  // The wrapper IS the bar. Callers size it (`mt-4 -mb-4`, `w-full min-w-0
  // shrink-0`, `pb-px`), so those classes and the underline live here; the
  // strip keeps only what makes it the scroller. A select fallback hides this
  // whole bar below `sm` — hiding only the strip would leave an empty flex row
  // beside the select.
  // The arrows are for the mouse and touch: the arrow keys already reach every tab, and an arrow that ran out would drop the keyboard's place.
  const withArrows = (strip) => (scrollCue ? (
    <div className={`${selectFallback ? 'hidden sm:flex' : 'flex'} min-w-0 items-stretch ${variant === 'underline' ? 'border-b border-port-border' : ''} ${className}`}>
      {strip}
      {hasOverflow && (
        <button type="button" tabIndex={-1} onClick={() => scrollStrip(-1)} aria-label="Scroll tabs left" aria-hidden={!canScrollLeft} disabled={!canScrollLeft} className={`${ARROW_CLASS} ${canScrollLeft ? '' : 'invisible'}`}>
          <ChevronLeft size={18} />
        </button>
      )}
      {hasOverflow && (
        <button type="button" tabIndex={-1} onClick={() => scrollStrip(1)} aria-label="Scroll tabs right" aria-hidden={!canScrollRight} disabled={!canScrollRight} className={`${ARROW_CLASS} ${canScrollRight ? '' : 'invisible'}`}>
          <ChevronRight size={18} />
        </button>
      )}
    </div>
  ) : strip);

  if (variant === 'dock') {
    return (
      <div
        ref={dockStripRef}
        role="tablist"
        aria-label={ariaLabel}
        className={`port-dock-tabs ${className}`.trim()}
      >
        {visibleTabs.map((t, index) => {
          const Icon = t.icon;
          const active = t.id === activeTab;
          return (
            <button
              key={t.id}
              ref={(node) => { tabRefs.current[index] = node; }}
              type="button"
              role="tab"
              id={tabButtonId(tabIdPrefix, t.id)}
              aria-selected={active}
              aria-controls={active && controlsIdPrefix ? tabPanelId(controlsIdPrefix, t.id) : undefined}
              tabIndex={index === rovingIndex ? 0 : -1}
              data-tab-id={t.id}
              data-dragging={t.dragging ? 'true' : undefined}
              title={t.title}
              className="port-dock-tab touch-none"
              onClick={() => onChange(t.id)}
              onPointerDown={t.onPointerDown}
              onKeyDown={(event) => handleTabKeyDown(event, index)}
            >
              {Icon && <Icon size={13} className="shrink-0 opacity-80" aria-hidden="true" />}
              <span>{t.label}</span>
              {t.count != null && t.count !== '' && (
                <span className="rounded bg-port-border/60 px-1 text-[10px] tabular-nums text-port-text-muted">
                  {t.count}
                </span>
              )}
            </button>
          );
        })}
      </div>
    );
  }

  if (variant === 'pills' || variant === 'filter') {
    const isFilter = variant === 'filter';
    return (
      <>
        {mobileSelect}
        {withArrows(
          <div
            ref={stripRef}
            onScroll={scrollCue ? syncPosition : undefined}
            className={`${selectFallback && isFilter ? 'hidden sm:flex' : 'flex'} ${isFilter ? `min-w-0 max-w-full flex-wrap ${className}` : 'min-w-0 flex-1 overflow-x-auto scrollbar-hide touch-pan-x'} items-center gap-1 bg-port-card border border-port-border rounded p-1`}
            role={isFilter ? 'group' : 'tablist'}
            aria-label={ariaLabel}
          >
            {visibleTabs.map((t, index) => {
              const Icon = t.icon;
              const active = t.id === activeTab;
              const running = runningKind && t.runningKind === runningKind;
              return (
                <button
                  key={t.id}
                  type="button"
                  role={isFilter ? undefined : 'tab'}
                  aria-selected={isFilter ? undefined : active}
                  aria-current={!isFilter && active && t.to ? 'page' : undefined}
                  aria-pressed={isFilter ? active : undefined}
                  aria-controls={!isFilter && active && controlsIdPrefix ? tabPanelId(controlsIdPrefix, t.id) : undefined}
                  id={!isFilter ? tabButtonId(tabIdPrefix, t.id) : undefined}
                  ref={!isFilter ? (node) => { tabRefs.current[index] = node; } : undefined}
                  tabIndex={!isFilter ? (index === rovingIndex ? 0 : -1) : undefined}
                  disabled={t.disabled}
                  onClick={() => onChange(t.id)}
                  onKeyDown={!isFilter ? (event) => handleTabKeyDown(event, index) : undefined}
                  className={`flex items-center ${stretch ? 'flex-1 min-w-0 justify-center' : 'shrink-0'} ${iconRow ? 'max-sm:justify-center max-sm:min-w-[44px] max-sm:min-h-[44px]' : ''} ${sz.gap} ${sz.padding} ${isFilter ? 'max-w-full pointer-coarse:min-h-11 whitespace-normal [overflow-wrap:anywhere]' : 'whitespace-nowrap'} rounded ${sz.text} transition-colors ${
                    active
                      ? 'bg-port-accent/20 text-port-accent border border-port-accent/40'
                      : 'text-gray-300 hover:bg-port-bg border border-transparent'
                  } ${t.disabled ? 'opacity-50 cursor-not-allowed' : ''}`}
                >
                  {running
                    ? <Loader2 size={sz.icon} className="animate-spin shrink-0" />
                    : (Icon && <Icon size={sz.icon} aria-hidden="true" className="shrink-0" />)}
                  {renderLabel(t.label, stretch, active)}
                  {t.count != null && t.count > 0 && (
                    <span className={`text-[10px] ${active ? 'text-port-accent/70' : 'text-gray-500'}`}>
                      {t.count}
                    </span>
                  )}
                  {t.trailing}
                </button>
              );
            })}
          </div>
        )}
      </>
    );
  }

  // underline variant
  return (
    <>
      {mobileSelect}
      {withArrows(
        <div
          ref={stripRef}
          onScroll={scrollCue ? syncPosition : undefined}
          className={`flex min-w-0 flex-1 ${stretch ? 'items-stretch bg-port-bg/40' : 'gap-1'} overflow-x-auto scrollbar-hide touch-pan-x`}
          role="tablist"
          aria-label={ariaLabel}
        >
          {visibleTabs.map((t, index) => {
            const Icon = t.icon;
            const active = t.id === activeTab;
            const running = runningKind && t.runningKind === runningKind;
            return (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={active}
                aria-current={active && t.to ? 'page' : undefined}
                aria-controls={active && controlsIdPrefix ? tabPanelId(controlsIdPrefix, t.id) : undefined}
                id={tabButtonId(tabIdPrefix, t.id)}
                ref={(node) => { tabRefs.current[index] = node; }}
                tabIndex={index === rovingIndex ? 0 : -1}
                disabled={t.disabled}
                onClick={() => onChange(t.id)}
                onKeyDown={(event) => handleTabKeyDown(event, index)}
                className={`flex items-center ${stretch ? 'flex-1 min-w-0 justify-center' : 'shrink-0 justify-center'} ${iconRow ? 'max-sm:min-w-[44px] max-sm:min-h-[44px]' : ''} ${sz.gap} ${sz.padding} ${sz.text} font-medium transition-colors whitespace-nowrap min-h-[44px] pointer-fine:sm:min-h-[40px] border-b-2 -mb-px ${
                  active
                    ? 'text-port-accent border-port-accent bg-port-accent/5'
                    : 'text-gray-400 border-transparent hover:text-white hover:bg-port-card'
                } ${t.disabled ? 'opacity-50 cursor-not-allowed' : ''}`}
              >
                {running
                  ? <Loader2 size={sz.icon} className="animate-spin shrink-0" />
                  : (Icon && <Icon size={sz.icon} aria-hidden="true" className="shrink-0" />)}
                {renderLabel(t.label, stretch, active)}
                {t.count != null && t.count > 0 && (
                  <span className={`text-[10px] ${active ? 'text-port-accent/70' : 'text-gray-500'}`}>
                    {t.count}
                  </span>
                )}
                {t.trailing}
              </button>
            );
          })}
        </div>
      )}
    </>
  );
}
