// Renders switchable tabs or filter pills with tabs, activeTab, onChange, and variant.
//
// Shared tab-nav primitive. Three visual families: `underline` (default — flat
// bottom border with port-accent marker; used across page-level tabs),
// `pills` (rounded card with internal pill rows; used by UniverseBuilder and
// mobile DockWorkspace), and `filter` (pills' markup, toggle-button semantics).
// `filter` exists because a faceted count chip row (Settings > AI Assignments)
// narrows rows in place rather than swapping panels: a tab promises a panel it
// never shows, so those chips are a `role="group"` of `aria-pressed` buttons —
// the same semantics the app's other toggle filters use — while sharing this
// component's styling.
//
// Every `underline` and `pills` tab bar uses one consistent scrollable labeled
// strip at every viewport width — active and inactive tabs both keep visible
// text labels so mobile users never have to guess bare icons. When a strip
// overflows, only the active scroll direction(s) render a 44px chevron and a
// 24px edge fade so scrolled edges never waste width on invisible placeholders.
// `filter` chip rows wrap instead, and desktop `dock` pane tabs stay compact.
//
// Callers with an unbounded, data-driven list (e.g. FableLoomStory's episodes)
// may opt into a mobile `<select>` via `mobileSelect` (paired with
// `mobileSelectId` and optional `mobileSelectClassName`). Fixed section bars
// should not use `mobileSelect`.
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
import { SurfaceVisibilityContext, useSurfaceVisible } from '../../hooks/useSurfaceVisibility.js';

const SIZE = {
  xs: { text: 'text-[11px]', icon: 11, padding: 'px-2 py-2', gap: 'gap-1' },
  sm: { text: 'text-sm', icon: 14, padding: 'px-3 py-1.5', gap: 'gap-1.5' },
  md: { text: 'text-sm', icon: 16, padding: 'px-3 sm:px-4 py-3', gap: 'gap-2' },
};

// 44px minimum touch target for conditional scroll chevrons overlaid on active fade edges
// so mounting/unmounting a chevron never shifts strip width or cuts smooth scroll short.
const ARROW_CLASS = 'absolute inset-y-0 z-10 flex min-w-[44px] min-h-[44px] items-center justify-center rounded px-1 text-port-text-muted transition-colors hover:bg-port-border/40 hover:text-port-text';

// Clears the 44px edge chevron + 24px fade ramp in index.css so active-tab reveal keeps
// the selected label unobscured on leading and trailing edges.
export const CHEVRON_WIDTH = 44;
export const FADE_RAMP_WIDTH = 24;
export const EDGE_FADE_CLEARANCE = CHEVRON_WIDTH + FADE_RAMP_WIDTH;

// Computes mask stop positions and chevron overlay eligibility from the strip's
// available width, the selected tab's width, and active scroll edges. Guarantees:
// 1. Overlaid 44px chevrons only render when they fit alongside the selected tab.
// 2. The fade ramp never encroaches on the selected tab's opaque region.
// 3. Left and right ramps never cross, even when clientWidth < 2 * EDGE_FADE_CLEARANCE.
export function computeEdgeFadeGeometry({
  clientWidth,
  activeTabWidth = 0,
  hasOverflow = false,
  showLeft = false,
  showRight = false,
}) {
  const activeEdges = (showLeft ? 1 : 0) + (showRight ? 1 : 0);
  if (!hasOverflow || activeEdges === 0 || clientWidth <= 0) {
    return {
      canOverlayChevrons: false,
      transparentStop: 0,
      opaqueStop: 0,
      clearance: 0,
    };
  }

  const safeTabWidth = Math.max(0, activeTabWidth);
  const perEdgeBudget = Math.max(0, Math.floor((clientWidth - safeTabWidth) / activeEdges));
  const halfWidthCap = Math.floor(clientWidth / 2);
  const maxOpaqueStop = activeEdges === 2
    ? Math.min(perEdgeBudget, halfWidthCap)
    : Math.min(perEdgeBudget, clientWidth);

  if (maxOpaqueStop >= CHEVRON_WIDTH) {
    const opaqueStop = Math.min(EDGE_FADE_CLEARANCE, maxOpaqueStop);
    return {
      canOverlayChevrons: true,
      transparentStop: CHEVRON_WIDTH,
      opaqueStop,
      clearance: opaqueStop,
    };
  }

  const opaqueStop = Math.min(FADE_RAMP_WIDTH, maxOpaqueStop);
  return {
    canOverlayChevrons: false,
    transparentStop: 0,
    opaqueStop,
    clearance: opaqueStop,
  };
}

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
  hidden,
  'aria-labelledby': ariaLabelledBy,
  'aria-label': ariaLabel,
  ...rest
}) {
  const parentVisible = useSurfaceVisible();
  const content = (
    <SurfaceVisibilityContext value={parentVisible && !hidden}>
      {children}
    </SurfaceVisibilityContext>
  );
  if (tabId == null) return <div ref={ref} id={id} hidden={hidden} {...rest}>{content}</div>;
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
      hidden={hidden}
      aria-labelledby={resolvedLabelledBy}
      aria-label={ariaLabel}
    >
      {isolate ? (
        <SectionErrorBoundary variant="panel" label={errorLabel} resetKey={resetKey ?? tabId}>
          {content}
        </SectionErrorBoundary>
      ) : content}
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
  mobileSelect = false,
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
  const [hasOverflow, setHasOverflow] = useState(false);
  const lastRevealOverflow = useRef(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);
  const [stripClientWidth, setStripClientWidth] = useState(0);
  const [activeTabWidth, setActiveTabWidth] = useState(0);
  const enabledTabIndexes = visibleTabs
    .map((tab, index) => (tab.disabled ? null : index))
    .filter((index) => index !== null);

  const activeIndex = visibleTabs.findIndex((t) => t.id === activeTab);
  const activeIndexRef = useRef(activeIndex);
  activeIndexRef.current = activeIndex;
  // Unmatched or disabled activeTab must still leave exactly one tab in the Tab order.
  const rovingIndex = activeIndex >= 0 && !visibleTabs[activeIndex]?.disabled
    ? activeIndex
    : (enabledTabIndexes[0] ?? -1);

  // Filter chips wrap; dock pane tabs sit inside a compact 34px header beside pane actions.
  const scrollCue = variant !== 'filter' && variant !== 'dock';
  const selectFallback = scrollCue && Boolean(mobileSelect);
  const resolvedMobileSelectId = mobileSelectId || undefined;

  // Signature of inputs that affect the strip width (excludes activeTab).
  const tabsMeasureKey = `${variant}|${size}|${stretch}|${visibleTabs.map((t) => `${t.id}\0${t.label ?? ''}\0${t.count ?? ''}\0${Boolean(t.icon)}`).join('\x1f')}`;

  // Scroll path: position only, against the cached extent.
  const syncPosition = useCallback(() => {
    const strip = stripRef.current;
    if (!strip) return;
    if (maxScrollRef.current <= 1) {
      setCanScrollLeft(false);
      setCanScrollRight(false);
      return;
    }
    setCanScrollLeft(strip.scrollLeft > 1);
    setCanScrollRight(strip.scrollLeft < maxScrollRef.current - 1);
  }, []);

  // Extent path: re-measure whenever the strip's width or its tab count moves,
  // neither of which fires `scroll`.
  const measure = useCallback(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const { scrollWidth, clientWidth } = strip;
    // When the strip is hidden (e.g. `hidden sm:flex` during opt-in mobileSelect below `sm`),
    // layout boxes report 0x0 — preserve the last measured overflow state.
    if (clientWidth === 0 && scrollWidth === 0) return;
    setStripClientWidth(clientWidth);
    const activeTabEl = tabRefs.current[activeIndexRef.current];
    if (activeTabEl) {
      const rect = activeTabEl.getBoundingClientRect();
      setActiveTabWidth(Math.max(0, Math.ceil(rect.right - rect.left)));
    } else {
      setActiveTabWidth(0);
    }
    // Measure against the whole bar so the chevron slots cannot cause overflow.
    const availableWidth = Math.max(clientWidth, strip.parentElement?.clientWidth ?? 0);
    const overflows = scrollWidth > availableWidth;
    setHasOverflow(overflows);
    if (!overflows) {
      maxScrollRef.current = 0;
      setCanScrollLeft(false);
      setCanScrollRight(false);
      return;
    }
    maxScrollRef.current = scrollWidth - clientWidth;
    syncPosition();
  }, [syncPosition]);

  useLayoutEffect(() => {
    if (scrollCue) measure();
  }, [scrollCue, measure, tabsMeasureKey, hasOverflow]);

  // Fit the selected tab after the chevron slots change the strip width,
  // before painting, keeping it clear of active horizontal edge fades.
  // User scrolling changes only chevron visibility and fades.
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
    const tabWidth = Math.max(0, Math.ceil(tabBounds.right - tabBounds.left));
    setStripClientWidth(strip.clientWidth);
    setActiveTabWidth(tabWidth);
    const needsLeftClearance = activeIndex > 0;
    const needsRightClearance = activeIndex < visibleTabs.length - 1;
    const { clearance } = computeEdgeFadeGeometry({
      clientWidth: strip.clientWidth,
      activeTabWidth: tabWidth,
      hasOverflow,
      showLeft: needsLeftClearance,
      showRight: needsRightClearance,
    });
    const safeLeft = left + (needsLeftClearance ? clearance : 0);
    const safeRight = right - (needsRightClearance ? clearance : 0);
    let delta = 0;
    if (tabBounds.left < safeLeft) {
      delta = tabBounds.left - safeLeft;
      if (tabBounds.left >= left && strip.scrollLeft <= 0) delta = 0;
    } else if (tabBounds.right > safeRight) {
      delta = tabBounds.right - safeRight;
    }
    if (delta) {
      strip.scrollBy({ left: delta, behavior });
      if (behavior === 'instant') syncPosition();
    }
  }, [activeTab, activeIndex, visibleTabs.length, variant, scrollBehavior, hasOverflow, syncPosition]);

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

  const renderLabel = (label, truncate = false) => label && (
    <span className={truncate ? 'truncate' : undefined}>{label}</span>
  );

  // Explicit opt-in mobile `<select>` for unbounded data-driven lists (e.g.
  // FableLoomStory episodes). Fixed section bars use the scrollable strip.
  const mobileSelectEl = selectFallback ? (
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
        className="w-full bg-port-card border border-port-border rounded px-3 py-2 text-port-text text-sm focus:outline-hidden focus:border-port-accent min-h-[44px]"
      >
        {visibleTabs.map((t) => (
          <option key={t.id} value={t.id} disabled={t.disabled}>
            {t.label}{t.count != null && t.count > 0 ? ` (${t.count})` : ''}
          </option>
        ))}
      </select>
    </div>
  ) : null;

  const hasLeftEdge = hasOverflow && canScrollLeft;
  const hasRightEdge = hasOverflow && canScrollRight;
  const edgeGeometry = computeEdgeFadeGeometry({
    clientWidth: stripClientWidth,
    activeTabWidth,
    hasOverflow,
    showLeft: hasLeftEdge,
    showRight: hasRightEdge,
  });
  const showLeftChevron = hasLeftEdge && edgeGeometry.canOverlayChevrons;
  const showRightChevron = hasRightEdge && edgeGeometry.canOverlayChevrons;
  const scrollFade = edgeGeometry.opaqueStop > 0
    ? (hasLeftEdge && hasRightEdge ? 'both' : (hasLeftEdge ? 'left' : (hasRightEdge ? 'right' : 'none')))
    : 'none';
  const fadeClass = scrollFade === 'none' ? '' : `tab-strip-fade-${scrollFade}`;
  const fadeStyle = scrollFade === 'none'
    ? undefined
    : {
      '--tab-fade-transparent': `${edgeGeometry.transparentStop}px`,
      '--tab-fade-opaque': `${edgeGeometry.opaqueStop}px`,
    };

  // The wrapper IS the bar. Callers size it (`mt-4 -mb-4`, `w-full min-w-0
  // shrink-0`, `pb-px`), so those classes and the underline live here; the
  // strip keeps only what makes it the scroller. Each chevron renders only when
  // its scroll direction is active so scrolled edges never reserve dead space.
  // The arrows are for the mouse and touch: the arrow keys already reach every tab, and an arrow that ran out would drop the keyboard's place.
  const withArrows = (strip) => (scrollCue ? (
    <div className={`relative ${selectFallback ? 'hidden sm:flex' : 'flex'} min-w-0 items-stretch ${variant === 'underline' ? 'border-b border-port-border' : ''} ${className}`}>
      {showLeftChevron && (
        <button type="button" tabIndex={-1} onClick={() => scrollStrip(-1)} aria-label="Scroll tabs left" className={`${ARROW_CLASS} left-0`}>
          <ChevronLeft size={18} />
        </button>
      )}
      {strip}
      {showRightChevron && (
        <button type="button" tabIndex={-1} onClick={() => scrollStrip(1)} aria-label="Scroll tabs right" className={`${ARROW_CLASS} right-0`}>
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
        {mobileSelectEl}
        {withArrows(
          <div
            ref={stripRef}
            onScroll={scrollCue ? syncPosition : undefined}
            data-scroll-fade={scrollCue ? scrollFade : undefined}
            style={scrollCue ? fadeStyle : undefined}
            className={`flex ${isFilter ? `min-w-0 max-w-full flex-wrap ${className}` : `min-w-0 flex-1 overflow-x-auto scrollbar-hide touch-pan-x ${fadeClass}`} items-center gap-1 bg-port-card border border-port-border rounded p-1`}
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
                  className={`flex items-center ${stretch ? 'flex-1 min-w-0 justify-center' : 'shrink-0'} ${sz.gap} ${sz.padding} ${isFilter ? 'max-w-full pointer-coarse:min-h-11 whitespace-normal [overflow-wrap:anywhere]' : 'whitespace-nowrap max-sm:min-w-[44px] max-sm:min-h-[44px] pointer-coarse:min-h-[44px] max-sm:justify-center'} rounded ${sz.text} transition-colors ${
                    active
                      ? 'bg-port-accent/20 text-port-accent border border-port-accent/40'
                      : 'text-gray-300 hover:bg-port-bg border border-transparent'
                  } ${t.disabled ? 'opacity-50 cursor-not-allowed' : ''}`}
                >
                  {running
                    ? <Loader2 size={sz.icon} className="animate-spin shrink-0" />
                    : (Icon && <Icon size={sz.icon} aria-hidden="true" className="shrink-0" />)}
                  {renderLabel(t.label, stretch)}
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
      {mobileSelectEl}
      {withArrows(
        <div
          ref={stripRef}
          onScroll={scrollCue ? syncPosition : undefined}
          data-scroll-fade={scrollFade}
          style={fadeStyle}
          className={`flex min-w-0 flex-1 ${stretch ? 'items-stretch bg-port-bg/40' : 'gap-1'} overflow-x-auto scrollbar-hide touch-pan-x ${fadeClass}`}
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
                className={`flex items-center ${stretch ? 'flex-1 min-w-0 justify-center' : 'shrink-0 justify-center'} max-sm:min-w-[44px] max-sm:min-h-[44px] ${sz.gap} ${sz.padding} ${sz.text} font-medium transition-colors whitespace-nowrap min-h-[44px] pointer-fine:sm:min-h-[40px] border-b-2 -mb-px ${
                  active
                    ? 'text-port-accent border-port-accent bg-port-accent/5'
                    : 'text-gray-400 border-transparent hover:text-white hover:bg-port-card'
                } ${t.disabled ? 'opacity-50 cursor-not-allowed' : ''}`}
              >
                {running
                  ? <Loader2 size={sz.icon} className="animate-spin shrink-0" />
                  : (Icon && <Icon size={sz.icon} aria-hidden="true" className="shrink-0" />)}
                {renderLabel(t.label, stretch)}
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
