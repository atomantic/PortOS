import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, within, fireEvent, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Users, MapPin, Package } from '../icons';

import TabPills, {
  CHEVRON_WIDTH,
  EDGE_FADE_CLEARANCE,
  FADE_RAMP_WIDTH,
  TabPanel,
  computeEdgeFadeGeometry,
} from './TabPills';

const sampleTabs = [
  { id: 'cast', label: 'Cast', icon: Users, count: 3 },
  { id: 'places', label: 'Places', icon: MapPin, count: 0 },
  { id: 'objects', label: 'Objects', icon: Package },
];

afterEach(() => vi.restoreAllMocks());

function setMotionPreference(initial) {
  const media = new EventTarget();
  media.matches = initial;
  vi.spyOn(window, 'matchMedia').mockReturnValue(media);
  return (reduced) => act(() => {
    media.matches = reduced;
    media.dispatchEvent(new Event('change'));
  });
}

describe('TabPills — underline variant (default)', () => {
  it('renders one button per tab with role="tab" and aria-selected on the active one', () => {
    render(<TabPills tabs={sampleTabs} activeTab="places" onChange={() => {}} />);
    const tabs = screen.getAllByRole('tab');
    expect(tabs).toHaveLength(3);
    expect(tabs.find((t) => t.textContent.includes('Cast'))).toHaveAttribute('aria-selected', 'false');
    expect(tabs.find((t) => t.textContent.includes('Places'))).toHaveAttribute('aria-selected', 'true');
  });

  it('fires onChange with the tab id when a tab is clicked', async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<TabPills tabs={sampleTabs} activeTab="cast" onChange={onChange} />);
    await user.click(screen.getByRole('tab', { name: /Places/i }));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('places');
  });

  it.each(['underline', 'pills'])('uses a roving tabindex for the %s variant', (variant) => {
    render(<TabPills variant={variant} tabs={sampleTabs} activeTab="places" onChange={() => {}} />);
    expect(screen.getByRole('tab', { name: /Cast/i })).toHaveAttribute('tabindex', '-1');
    expect(screen.getByRole('tab', { name: /Places/i })).toHaveAttribute('tabindex', '0');
    expect(screen.getByRole('tab', { name: /Objects/i })).toHaveAttribute('tabindex', '-1');
  });

  it.each(['underline', 'pills'])('navigates tabs with arrow keys and wraps for the %s variant', async (variant) => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<TabPills variant={variant} tabs={sampleTabs} activeTab="cast" onChange={onChange} />);

    const castTab = screen.getByRole('tab', { name: /Cast/i });
    const placesTab = screen.getByRole('tab', { name: /Places/i });
    const objectsTab = screen.getByRole('tab', { name: /Objects/i });

    castTab.focus();
    await user.keyboard('{ArrowRight}');
    expect(onChange).toHaveBeenLastCalledWith('places');
    expect(document.activeElement).toBe(placesTab);

    await user.keyboard('{ArrowDown}');
    expect(onChange).toHaveBeenLastCalledWith('objects');
    expect(document.activeElement).toBe(objectsTab);

    await user.keyboard('{ArrowLeft}');
    expect(onChange).toHaveBeenLastCalledWith('places');
    expect(document.activeElement).toBe(placesTab);

    await user.keyboard('{ArrowUp}');
    expect(onChange).toHaveBeenLastCalledWith('cast');
    expect(document.activeElement).toBe(castTab);

    objectsTab.focus();
    await user.keyboard('{ArrowRight}');
    expect(onChange).toHaveBeenLastCalledWith('cast');
    expect(document.activeElement).toBe(castTab);
  });

  it('uses Home and End to move to the first and last enabled tabs', async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<TabPills tabs={sampleTabs} activeTab="places" onChange={onChange} />);

    const castTab = screen.getByRole('tab', { name: /Cast/i });
    const placesTab = screen.getByRole('tab', { name: /Places/i });
    const objectsTab = screen.getByRole('tab', { name: /Objects/i });

    placesTab.focus();
    await user.keyboard('{Home}');
    expect(onChange).toHaveBeenLastCalledWith('cast');
    expect(document.activeElement).toBe(castTab);

    await user.keyboard('{End}');
    expect(onChange).toHaveBeenLastCalledWith('objects');
    expect(document.activeElement).toBe(objectsTab);
  });

  it('skips disabled tabs during keyboard navigation', async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    const tabs = [
      { id: 'a', label: 'A' },
      { id: 'b', label: 'B', disabled: true },
      { id: 'c', label: 'C' },
    ];
    render(<TabPills tabs={tabs} activeTab="a" onChange={onChange} />);

    const aTab = screen.getByRole('tab', { name: 'A' });
    const cTab = screen.getByRole('tab', { name: 'C' });
    aTab.focus();
    await user.keyboard('{ArrowRight}');
    expect(onChange).toHaveBeenCalledWith('c');
    expect(document.activeElement).toBe(cTab);
  });

  it('shows the count next to the label when count > 0, hides it at 0 or undefined', () => {
    render(<TabPills tabs={sampleTabs} activeTab="cast" onChange={() => {}} />);
    const castBtn = screen.getByRole('tab', { name: /Cast/i });
    expect(within(castBtn).getByText('3')).toBeInTheDocument();
    const placesBtn = screen.getByRole('tab', { name: /Places/i });
    expect(within(placesBtn).queryByText('0')).not.toBeInTheDocument();
  });

  it('filters out falsy tab entries (so callers can use `cond && {...}`)', () => {
    const tabs = [
      { id: 'a', label: 'A' },
      false,
      null,
      { id: 'b', label: 'B' },
    ];
    render(<TabPills tabs={tabs} activeTab="a" onChange={() => {}} />);
    expect(screen.getAllByRole('tab')).toHaveLength(2);
  });

  it('wires aria-controls + button id when controlsIdPrefix is provided', () => {
    render(<TabPills tabs={sampleTabs} activeTab="cast" onChange={() => {}} controlsIdPrefix="tabpanel" />);
    const castBtn = screen.getByRole('tab', { name: /Cast/i });
    expect(castBtn).toHaveAttribute('id', 'tabpanel-tab-cast');
    expect(castBtn).toHaveAttribute('aria-controls', 'tabpanel-cast');
  });

  // #7420: a bar that mounts one panel at a time only ever has ONE panel in the
  // document, so every OTHER tab's `aria-controls` pointed at an id that did
  // not exist. Only the active tab may claim to control something real.
  it('omits aria-controls from every inactive tab (nothing to control in a one-panel-at-a-time bar)', () => {
    render(<TabPills tabs={sampleTabs} activeTab="cast" onChange={() => {}} controlsIdPrefix="tabpanel" />);
    for (const name of [/Places/i, /Objects/i]) {
      expect(screen.getByRole('tab', { name })).not.toHaveAttribute('aria-controls');
    }
    // `id` stays on every tab: a caller that keeps every panel mounted and
    // toggles `hidden` (rather than conditionally rendering) gives each panel
    // a static `aria-labelledby="<prefix>-tab-<id>"`, which would dangle without it.
    expect(screen.getByRole('tab', { name: /Places/i })).toHaveAttribute('id', 'tabpanel-tab-places');
  });

  it('generates distinct fallback IDs for tab bars with overlapping tab IDs', () => {
    render(
      <>
        <TabPills tabs={sampleTabs} activeTab="cast" onChange={() => {}} />
        <TabPills variant="pills" tabs={sampleTabs} activeTab="cast" onChange={() => {}} />
      </>,
    );
    const [underline, pills] = screen.getAllByRole('tab', { name: 'Cast 3' });
    expect(underline.id).toBeTruthy();
    expect(pills.id).toBeTruthy();
    expect(underline.id).not.toBe(pills.id);
    expect(underline).not.toHaveAttribute('aria-controls');
    expect(pills).not.toHaveAttribute('aria-controls');
  });

  it('same contract in the pills variant', () => {
    render(<TabPills variant="pills" tabs={sampleTabs} activeTab="cast" onChange={() => {}} controlsIdPrefix="tabpanel" />);
    const castBtn = screen.getByRole('tab', { name: /Cast/i });
    expect(castBtn).toHaveAttribute('id', 'tabpanel-tab-cast');
    expect(castBtn).toHaveAttribute('aria-controls', 'tabpanel-cast');
    const placesBtn = screen.getByRole('tab', { name: /Places/i });
    expect(placesBtn).not.toHaveAttribute('aria-controls');
    expect(placesBtn).toHaveAttribute('id', 'tabpanel-tab-places');
  });
});

// Unified scrollable labeled mobile strip: active and inactive tabs keep full
// visible labels across both `underline` and `pills` variants (no bare-icon
// `max-sm:sr-only` hiding and no automatic `<select>` fallback for iconless tabs).
describe('TabPills — mobile labeled strip & opt-in mobileSelect', () => {
  it.each(['underline', 'pills'])('gives mobile %s tabs a 44px touch target and visible labels on active and inactive tabs', (variant) => {
    render(<TabPills variant={variant} tabs={sampleTabs} activeTab="cast" onChange={() => {}} />);
    expect(screen.queryByRole('combobox')).toBeNull();
    const tabs = screen.getAllByRole('tab');
    expect(tabs).toHaveLength(3);
    for (const tab of tabs) {
      expect(tab).toHaveClass('max-sm:min-w-[44px]', 'max-sm:min-h-[44px]');
      expect(tab.querySelector('.max-sm\\:sr-only')).toBeNull();
    }
    const castBtn = screen.getByRole('tab', { name: /Cast/ });
    expect(castBtn).toHaveAccessibleName('Cast 3');
    expect(within(castBtn).getByText('Cast')).not.toHaveClass('max-sm:sr-only');
    expect(castBtn.querySelector('svg')).toBeTruthy();
    const placesBtn = screen.getByRole('tab', { name: /Places/ });
    expect(within(placesBtn).getByText('Places')).not.toHaveClass('max-sm:sr-only');
  });

  it('keeps iconless and icon-equipped bars on the same labeled strip without automatic <select> fallback', () => {
    const iconlessTabs = [
      { id: 'a', label: 'Alpha' },
      { id: 'b', label: 'Beta' },
      { id: 'c', label: 'Gamma' },
      { id: 'd', label: 'Delta' },
    ];
    render(<TabPills variant="pills" ariaLabel="Stages" tabs={iconlessTabs} activeTab="a" onChange={() => {}} />);
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getAllByRole('tab')).toHaveLength(4);
    for (const label of ['Alpha', 'Beta', 'Gamma', 'Delta']) {
      const tab = screen.getByRole('tab', { name: label });
      expect(within(tab).getByText(label)).not.toHaveClass('max-sm:sr-only');
      expect(tab).toHaveClass('max-sm:min-w-[44px]', 'max-sm:min-h-[44px]');
    }
  });

  it.each([['underline', false], ['pills', true]])('renders conditional chevrons and edge fades in %s with reduced motion=%s and live changes', async (variant, reduced) => {
    const changePreference = setMotionPreference(reduced);
    const behavior = reduced ? 'instant' : 'smooth';
    // happy-dom reports every box as 0x0 and ships no ResizeObserver, so both
    // the overflow and the re-measure that publishes it have to be stated.
    const resize = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb) { resize.push(cb); }
      observe() {}
      disconnect() {}
    });
    const user = userEvent.setup();
    const { container } = render(
      <TabPills variant={variant} tabs={sampleTabs} activeTab="cast" onChange={() => {}} />
    );
    const strip = container.querySelector('[role="tablist"]');
    const bar = strip.parentElement;
    Object.defineProperty(strip, 'scrollWidth', { configurable: true, value: 800 });
    Object.defineProperty(strip, 'clientWidth', { configurable: true, value: 300 });
    const scrollBy = vi.spyOn(strip, 'scrollBy').mockImplementation(() => {});

    expect(strip).toHaveAttribute('data-scroll-fade', 'none');
    expect(screen.queryByRole('button', { name: 'Scroll tabs right' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Scroll tabs left' })).toBeNull();

    // At scrollLeft = 0 with overflow: only the right chevron is rendered (no invisible left button or gap).
    act(() => { for (const cb of resize) cb(); });
    expect(screen.queryByRole('button', { name: 'Scroll tabs left' })).toBeNull();
    expect(bar.querySelectorAll('button[aria-label^="Scroll tabs"]')).toHaveLength(1);
    expect(bar.firstElementChild).toBe(strip);
    expect(strip).toHaveAttribute('data-scroll-fade', 'right');
    expect(strip).toHaveClass('tab-strip-fade-right');

    const rightArrow = screen.getByRole('button', { name: 'Scroll tabs right' });
    expect(rightArrow).toHaveClass('min-w-[44px]', 'min-h-[44px]', 'hover:bg-port-border/40');
    expect(rightArrow.className).not.toMatch(/(?:^|\s)bg-/);
    expect(rightArrow).not.toHaveClass('sm:hidden');
    expect(rightArrow).not.toHaveClass('invisible');
    expect(rightArrow).toHaveAttribute('tabindex', '-1');
    await user.click(rightArrow);
    expect(scrollBy).toHaveBeenCalledWith({ left: 240, behavior });

    // Scrolled into the middle: both chevrons and both edge fades appear, with left chevron before strip.
    strip.scrollLeft = 200;
    fireEvent.scroll(strip);
    const leftArrow = screen.getByRole('button', { name: 'Scroll tabs left' });
    expect(leftArrow).toHaveClass('min-w-[44px]', 'min-h-[44px]');
    expect(bar.firstElementChild).toBe(leftArrow);
    expect(bar.lastElementChild).toBe(screen.getByRole('button', { name: 'Scroll tabs right' }));
    expect(strip).toHaveAttribute('data-scroll-fade', 'both');
    expect(strip).toHaveClass('tab-strip-fade-both');

    await user.click(leftArrow);
    expect(scrollBy).toHaveBeenLastCalledWith({ left: -240, behavior });
    changePreference(!reduced);
    await user.click(screen.getByRole('button', { name: 'Scroll tabs right' }));
    expect(scrollBy).toHaveBeenLastCalledWith({ left: 240, behavior: reduced ? 'smooth' : 'instant' });
    await user.click(screen.getByRole('button', { name: 'Scroll tabs left' }));
    expect(scrollBy).toHaveBeenLastCalledWith({ left: -240, behavior: reduced ? 'smooth' : 'instant' });

    // Scrolled to the trailing edge: left chevron + left fade stay, right chevron unmounts.
    strip.scrollLeft = 500;
    fireEvent.scroll(strip);
    expect(screen.getByRole('button', { name: 'Scroll tabs left' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Scroll tabs right' })).toBeNull();
    expect(bar.querySelectorAll('button[aria-label^="Scroll tabs"]')).toHaveLength(1);
    expect(strip).toHaveAttribute('data-scroll-fade', 'left');
    expect(strip).toHaveClass('tab-strip-fade-left');

    // Widening so everything fits clears both chevrons and edge fades.
    Object.defineProperty(strip, 'clientWidth', { configurable: true, value: 800 });
    act(() => { for (const cb of resize) cb(); });
    expect(screen.queryByRole('button', { name: 'Scroll tabs left' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Scroll tabs right' })).toBeNull();
    expect(strip).toHaveAttribute('data-scroll-fade', 'none');
    expect(strip).not.toHaveClass('tab-strip-fade-left', 'tab-strip-fade-right', 'tab-strip-fade-both');
    vi.unstubAllGlobals();
  });

  it('renders the labelled <select> only when callers explicitly opt into mobileSelect', () => {
    const tabs = [
      { id: 'plan', label: 'Series plan', count: 3 },
      { id: 'ep1', label: '1. Pilot' },
      { id: 'ep2', label: '2. Locked', disabled: true },
    ];
    const onChange = vi.fn();
    render(
      <TabPills
        variant="pills"
        mobileSelect
        mobileSelectId="ub-tab-select"
        ariaLabel="Series and episodes"
        tabs={tabs}
        activeTab="plan"
        onChange={onChange}
      />
    );
    const select = screen.getByRole('combobox', { name: 'Series and episodes' });
    expect(select).toHaveAttribute('id', 'ub-tab-select');
    expect(select.value).toBe('plan');
    expect(select).toHaveClass('min-h-[44px]');
    expect(screen.queryByRole('button', { name: 'Scroll tabs right' })).toBeNull();
    expect(within(select).getByRole('option', { name: /Series plan \(3\)/i })).toBeInTheDocument();
    expect(within(select).getByRole('option', { name: '1. Pilot' })).toBeInTheDocument();
    expect(within(select).getByRole('option', { name: '2. Locked' })).toBeDisabled();

    fireEvent.change(select, { target: { value: 'ep2' } });
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.change(select, { target: { value: 'ep1' } });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('ep1');
  });

  it('mobile <select> falls back to aria-label when mobileSelectId is omitted', () => {
    render(
      <TabPills
        variant="pills"
        mobileSelect
        ariaLabel="Universe sections"
        tabs={[{ id: 'cast', label: 'Cast' }, { id: 'places', label: 'Places' }]}
        activeTab="cast"
        onChange={() => {}}
      />
    );
    // No <label> renders without an id, so the accessible name must come from aria-label
    const select = screen.getByRole('combobox', { name: 'Universe sections' });
    expect(select).toHaveAttribute('aria-label', 'Universe sections');
    expect(select).not.toHaveAttribute('id');
  });
});

// A labelled strip overflows horizontally when tabs exceed the available width.
// happy-dom is 0×0 and has no ResizeObserver, so the test states both.
describe('TabPills — desktop overflow chevrons', () => {
  function installResizeObserver() {
    const resize = [];
    const observed = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb) { resize.push(cb); }
      observe(node) { observed.push(node); }
      disconnect() {}
    });
    resize.observed = observed;
    return resize;
  }

  function publishOverflow(strip, { scrollWidth, clientWidth }) {
    Object.defineProperty(strip, 'scrollWidth', { configurable: true, value: scrollWidth });
    Object.defineProperty(strip, 'clientWidth', { configurable: true, value: clientWidth });
  }

  it.each(['underline', 'pills'])('shows a right chevron on an overflowing labelled %s strip and keeps the caller class on the bar', (variant) => {
    const resize = installResizeObserver();
    const { container } = render(
      <TabPills variant={variant} className="mt-4 -mb-4" tabs={sampleTabs} activeTab="cast" onChange={() => {}} />
    );
    const strip = container.querySelector('[role="tablist"]');
    publishOverflow(strip, { scrollWidth: 800, clientWidth: 300 });
    expect(screen.queryByRole('button', { name: 'Scroll tabs right' })).toBeNull();
    act(() => { for (const cb of resize) cb(); });

    const rightArrow = screen.getByRole('button', { name: 'Scroll tabs right' });
    expect(rightArrow).toHaveClass('min-w-[44px]', 'min-h-[44px]');
    expect(rightArrow).not.toHaveClass('sm:hidden');
    expect(screen.queryByRole('button', { name: 'Scroll tabs left' })).toBeNull();
    expect(within(screen.getByRole('tab', { name: /Cast/ })).getByText('Cast')).not.toHaveClass('max-sm:sr-only');

    const bar = strip.parentElement;
    expect(bar).toHaveClass('mt-4', '-mb-4', 'min-w-0');
    expect(strip).toHaveClass('min-w-0', 'flex-1');
    // Even a hidden leading chevron would indent the first tab on overflow.
    expect(bar.firstElementChild).toBe(strip);
    expect(strip).not.toHaveClass('mt-4');
    if (variant === 'underline') expect(bar).toHaveClass('border-b', 'border-port-border');
    else expect(strip).toHaveClass('bg-port-card');
    vi.unstubAllGlobals();
  });

  it('observes each tab so a wider label can reveal the chevron without the strip box changing', () => {
    const resize = installResizeObserver();
    const shortTabs = [
      { id: 'cast', label: 'Cast' },
      { id: 'places', label: 'Places' },
    ];
    const { container, rerender } = render(
      <TabPills tabs={shortTabs} activeTab="cast" onChange={() => {}} />
    );
    const strip = container.querySelector('[role="tablist"]');
    expect(resize.observed.some((node) => node !== strip && strip.contains(node))).toBe(true);

    publishOverflow(strip, { scrollWidth: 300, clientWidth: 300 });
    act(() => { for (const cb of resize) cb(); });
    expect(screen.queryByRole('button', { name: 'Scroll tabs right' })).toBeNull();

    rerender(
      <TabPills
        tabs={[{ id: 'cast', label: 'Cast and the rest of the row' }, shortTabs[1]]}
        activeTab="cast"
        onChange={() => {}}
      />
    );
    publishOverflow(strip, { scrollWidth: 800, clientWidth: 300 });
    act(() => { for (const cb of resize) cb(); });
    expect(screen.getByRole('button', { name: 'Scroll tabs right' })).toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  it('shows no chevrons when the labelled strip fits', () => {
    const resize = installResizeObserver();
    const { container } = render(
      <TabPills tabs={sampleTabs} activeTab="cast" onChange={() => {}} />
    );
    publishOverflow(container.querySelector('[role="tablist"]'), { scrollWidth: 300, clientWidth: 300 });
    act(() => { for (const cb of resize) cb(); });
    expect(screen.queryByRole('button', { name: 'Scroll tabs right' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Scroll tabs left' })).toBeNull();
    vi.unstubAllGlobals();
  });

  it('scrolls a labelled strip from the chevrons', async () => {
    const resize = installResizeObserver();
    const user = userEvent.setup();
    const { container } = render(
      <TabPills tabs={sampleTabs} activeTab="cast" onChange={() => {}} />
    );
    const strip = container.querySelector('[role="tablist"]');
    publishOverflow(strip, { scrollWidth: 800, clientWidth: 300 });
    const scrollBy = vi.spyOn(strip, 'scrollBy').mockImplementation(() => {});
    act(() => { for (const cb of resize) cb(); });

    await user.click(screen.getByRole('button', { name: 'Scroll tabs right' }));
    expect(scrollBy).toHaveBeenCalledWith({ left: 240, behavior: 'smooth' });

    strip.scrollLeft = 200;
    fireEvent.scroll(strip);
    await user.click(screen.getByRole('button', { name: 'Scroll tabs left' }));
    expect(scrollBy).toHaveBeenLastCalledWith({ left: -240, behavior: 'smooth' });
    vi.unstubAllGlobals();
  });

  it('wraps filter chips without turning their group into a scroll strip', () => {
    const resize = installResizeObserver();
    const { container } = render(
      <TabPills variant="filter" className="mt-2 max-w-full" tabs={sampleTabs} activeTab="cast" onChange={() => {}} ariaLabel="Filter by kind" />
    );
    const group = screen.getByRole('group', { name: 'Filter by kind' });
    expect(group).toBe(container.firstElementChild);
    expect(group).toHaveClass('mt-2', 'max-w-full', 'flex-wrap');
    expect(group).not.toHaveClass('overflow-x-auto', 'scrollbar-hide', 'touch-pan-x');
    publishOverflow(group, { scrollWidth: 800, clientWidth: 300 });
    act(() => { for (const cb of resize) cb(); });
    expect(resize).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Scroll tabs right' })).toBeNull();
    expect(within(group).getAllByRole('button')).toHaveLength(3);
    vi.unstubAllGlobals();
  });
});

describe('TabPills — runningKind', () => {
  it('swaps the icon for a spinner when a tab.runningKind matches the active runningKind', () => {
    const tabs = [
      { id: 'a', label: 'A', icon: Users, runningKind: 'fetch' },
      { id: 'b', label: 'B', icon: MapPin, runningKind: 'render' },
    ];
    const { container } = render(
      <TabPills tabs={tabs} activeTab="a" onChange={() => {}} runningKind="fetch" />
    );
    // Lucide renders an SVG with `lucide-loader-2` class on the spinner.
    expect(container.querySelector('.lucide-loader-2, .lucide-loader-circle')).toBeTruthy();
  });
});

describe('TabPills — trailing slot', () => {
  it('renders t.trailing inside the tab button after the count, in both variants', () => {
    const tabs = [
      { id: 'a', label: 'A', count: 2, trailing: <span data-testid="dot-a" /> },
      { id: 'b', label: 'B', trailing: <span data-testid="dot-b" /> },
    ];
    // underline variant
    const { rerender } = render(<TabPills tabs={tabs} activeTab="a" onChange={() => {}} />);
    const aBtn = screen.getByRole('tab', { name: /A/i });
    expect(within(aBtn).getByTestId('dot-a')).toBeInTheDocument();
    // Count node sits before the trailing node in DOM order so the dot trails it.
    const children = Array.from(aBtn.children);
    const countIdx = children.findIndex((c) => c.textContent === '2');
    const dotIdx = children.findIndex((c) => c.getAttribute('data-testid') === 'dot-a');
    expect(countIdx).toBeGreaterThanOrEqual(0);
    expect(dotIdx).toBeGreaterThan(countIdx);
    // pills variant: same contract
    rerender(<TabPills variant="pills" tabs={tabs} activeTab="a" onChange={() => {}} />);
    expect(within(screen.getByRole('tab', { name: /B/i })).getByTestId('dot-b')).toBeInTheDocument();
  });
});

describe('TabPills — filter variant', () => {
  it('emits toggle-button semantics instead of tab/tablist', () => {
    // A filter chip row narrows rows in place; it never swaps a panel, so
    // promising `role="tab"` (and an aria-controls target that does not exist)
    // misdescribes the control to a screen reader.
    render(<TabPills variant="filter" tabs={sampleTabs} activeTab="cast" onChange={() => {}} ariaLabel="Filter by kind" />);
    expect(screen.queryAllByRole('tab')).toHaveLength(0);
    const group = screen.getByRole('group', { name: 'Filter by kind' });
    expect(within(group).getAllByRole('button')).toHaveLength(3);
    expect(screen.getByRole('button', { name: /Cast/i })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: /Places/i })).toHaveAttribute('aria-pressed', 'false');
  });

  it('keeps the pills styling and count badges, and reports clicks by id', async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<TabPills variant="filter" tabs={sampleTabs} activeTab="cast" onChange={onChange} />);
    expect(screen.getByRole('button', { name: /Cast/i })).toHaveTextContent('3');
    await user.click(screen.getByRole('button', { name: /Objects/i }));
    expect(onChange).toHaveBeenCalledWith('objects');
  });
});

it.each([false, true])('reveals tabs with reduced motion=%s without moving ancestors or stealing draft focus', (reduced) => {
  const changePreference = setMotionPreference(reduced);
  const behavior = reduced ? 'instant' : 'smooth';
  const ancestorScroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');
  const view = (activeTab, tabs) => <><TabPills tabs={tabs} activeTab={activeTab} onChange={vi.fn()} /><input aria-label="Draft" /></>;
  const { rerender } = render(view('cast', []));
  const strip = screen.getByRole('tablist');
  const scroll = vi.spyOn(strip, 'scrollBy').mockImplementation(() => {});
  vi.spyOn(strip, 'getBoundingClientRect').mockReturnValue({ left: 0 });
  Object.defineProperty(strip, 'clientWidth', { configurable: true, value: 200 });
  rerender(view('cast', sampleTabs));
  const places = screen.getByRole('tab', { name: /Places/ });
  vi.spyOn(places, 'getBoundingClientRect').mockReturnValue({ left: 180, right: 260 });
  const draft = screen.getByRole('textbox', { name: 'Draft' });
  draft.focus();
  rerender(view('places', sampleTabs));
  expect(scroll).toHaveBeenLastCalledWith({ left: 60, behavior });
  expect(places).toHaveAttribute('aria-selected', 'true');
  rerender(view('places', sampleTabs.map(tab => ({ ...tab, count: 10 }))));
  expect(scroll).toHaveBeenCalledTimes(1);
  expect(draft).toHaveFocus();
  expect(ancestorScroll).not.toHaveBeenCalled();
  // Selecting a tab clipped at the left edge reveals it in the other direction.
  const cast = screen.getByRole('tab', { name: /Cast/ });
  vi.spyOn(cast, 'getBoundingClientRect').mockReturnValue({ left: -80, right: 20 });
  rerender(view('cast', sampleTabs));
  expect(scroll).toHaveBeenLastCalledWith({ left: -80, behavior });
  changePreference(!reduced);
  expect(scroll).toHaveBeenLastCalledWith({ left: -80, behavior: reduced ? 'smooth' : 'instant' });
  expect(cast).toHaveAttribute('aria-selected', 'true');
  expect(draft).toHaveFocus();
  expect(ancestorScroll).not.toHaveBeenCalled();
  ancestorScroll.mockRestore();
});

describe('TabPills roving tabindex fallback', () => {
  it('falls back to the first enabled tab when activeTab is unmatched or disabled', () => {
    const { rerender } = render(<TabPills tabs={sampleTabs} activeTab="nope" onChange={() => {}} />);
    expect(screen.getAllByRole('tab').map((t) => t.tabIndex)).toEqual([0, -1, -1]);
    const tabs = [{ ...sampleTabs[0], disabled: true }, sampleTabs[1], sampleTabs[2]];
    rerender(<TabPills tabs={tabs} activeTab="cast" onChange={() => {}} />);
    expect(screen.getAllByRole('tab').map((t) => t.tabIndex)).toEqual([-1, 0, -1]);
  });
});

describe('TabPills — fade-aware active-tab reveal and variant exclusions', () => {
  const fourIconTabs = [
    ...sampleTabs,
    { id: 'events', label: 'Events', icon: Users },
  ];
  const fourPlainTabs = [
    { id: 'a', label: 'Alpha' },
    { id: 'b', label: 'Beta' },
    { id: 'c', label: 'Gamma' },
    { id: 'd', label: 'Delta' },
  ];

  it('reveals an overflowing active middle tab with horizontal breathing room away from both edge fades', () => {
    setMotionPreference(true);
    const resize = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb) { resize.push(cb); }
      observe() {}
      disconnect() {}
    });
    const { rerender } = render(
      <TabPills variant="pills" tabs={fourIconTabs} activeTab="cast" onChange={() => {}} />
    );
    const strip = screen.getByRole('tablist');
    Object.defineProperty(strip, 'scrollWidth', { configurable: true, value: 600 });
    Object.defineProperty(strip, 'clientWidth', { configurable: true, value: 300 });
    vi.spyOn(strip, 'getBoundingClientRect').mockReturnValue({ left: 0 });
    const scrollBy = vi.spyOn(strip, 'scrollBy').mockImplementation(() => {});
    act(() => { for (const cb of resize) cb(); });

    expect(CHEVRON_WIDTH).toBe(44);
    expect(FADE_RAMP_WIDTH).toBe(24);
    expect(EDGE_FADE_CLEARANCE).toBe(68);

    // Selecting a middle tab whose right edge sits inside the 68px right fade (290 > 300 - 68 = 232)
    // scrolls by 58px so the fade and chevron never obscure its label.
    const places = screen.getByRole('tab', { name: /Places/ });
    vi.spyOn(places, 'getBoundingClientRect').mockReturnValue({ left: 210, right: 290 });
    rerender(<TabPills variant="pills" tabs={fourIconTabs} activeTab="places" onChange={() => {}} />);
    expect(scrollBy).toHaveBeenLastCalledWith({ left: 58, behavior: 'instant' });
    expect(strip.style.getPropertyValue('--tab-fade-transparent')).toBe('44px');
    expect(strip.style.getPropertyValue('--tab-fade-opaque')).toBe('68px');

    // Selecting a middle tab whose left edge sits inside the 68px left fade (10 < 68) while scrolled
    // scrolls left by -58px so the leading fade and chevron never obscure its label.
    strip.scrollLeft = 120;
    fireEvent.scroll(strip);
    const objects = screen.getByRole('tab', { name: /Objects/ });
    vi.spyOn(objects, 'getBoundingClientRect').mockReturnValue({ left: 10, right: 90 });
    rerender(<TabPills variant="pills" tabs={fourIconTabs} activeTab="objects" onChange={() => {}} />);
    expect(scrollBy).toHaveBeenLastCalledWith({ left: -58, behavior: 'instant' });
    expect(strip).toHaveClass('tab-strip-fade-both');
    expect(strip.style.getPropertyValue('--tab-fade-transparent')).toBe('44px');
    expect(strip.style.getPropertyValue('--tab-fade-opaque')).toBe('68px');

    // On a narrow viewport (180px strip, 80px tab) where 2 * EDGE_FADE_CLEARANCE + tabWidth > clientWidth,
    // both reveal clearance AND the rendered CSS mask ramp shrink together to 50px, leaving the full 80px
    // center [50, 130] opaque while keeping 44px transparent zones behind both chevrons.
    Object.defineProperty(strip, 'clientWidth', { configurable: true, value: 180 });
    vi.spyOn(places, 'getBoundingClientRect').mockReturnValue({ left: 90, right: 170 });
    rerender(<TabPills variant="pills" tabs={fourIconTabs} activeTab="places" onChange={() => {}} />);
    // tabWidth = 80, perEdgeBudget = floor((180 - 80) / 2) = 50, safeRight = 180 - 50 = 130, delta = 170 - 130 = 40
    expect(scrollBy).toHaveBeenLastCalledWith({ left: 40, behavior: 'instant' });
    expect(strip).toHaveClass('tab-strip-fade-both');
    expect(strip.style.getPropertyValue('--tab-fade-transparent')).toBe('44px');
    expect(strip.style.getPropertyValue('--tab-fade-opaque')).toBe('50px');
    expect(screen.getByRole('button', { name: 'Scroll tabs left' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Scroll tabs right' })).toBeInTheDocument();

    // Below 2 * CHEVRON_WIDTH + tabWidth (e.g. 120px strip, 80px tab), overlaid 44px chevrons cannot fit:
    // chevrons are omitted and the fade ramp shrinks to 0..20px so [20, 100] stays 100% opaque without crossing.
    Object.defineProperty(strip, 'clientWidth', { configurable: true, value: 120 });
    vi.spyOn(objects, 'getBoundingClientRect').mockReturnValue({ left: 30, right: 110 });
    rerender(<TabPills variant="pills" tabs={fourIconTabs} activeTab="objects" onChange={() => {}} />);
    expect(scrollBy).toHaveBeenLastCalledWith({ left: 10, behavior: 'instant' });
    expect(screen.queryByRole('button', { name: 'Scroll tabs left' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Scroll tabs right' })).toBeNull();
    expect(strip).toHaveClass('tab-strip-fade-both');
    expect(strip.style.getPropertyValue('--tab-fade-transparent')).toBe('0px');
    expect(strip.style.getPropertyValue('--tab-fade-opaque')).toBe('20px');

    Object.defineProperty(strip, 'clientWidth', { configurable: true, value: 300 });

    // Selecting the last tab scrolls flush to the trailing edge (no extra clearance needed once right fade clears).
    const events = screen.getByRole('tab', { name: /Events/ });
    vi.spyOn(events, 'getBoundingClientRect').mockReturnValue({ left: 260, right: 340 });
    rerender(<TabPills variant="pills" tabs={fourIconTabs} activeTab="events" onChange={() => {}} />);
    expect(scrollBy).toHaveBeenLastCalledWith({ left: 40, behavior: 'instant' });
    vi.unstubAllGlobals();
  });

  it('computeEdgeFadeGeometry couples mask stops and chevron eligibility across all container widths', () => {
    // Wide container: full 44px transparent + 24px ramp = 68px
    expect(computeEdgeFadeGeometry({
      clientWidth: 300, activeTabWidth: 80, hasOverflow: true, showLeft: true, showRight: true,
    })).toEqual({ canOverlayChevrons: true, transparentStop: 44, opaqueStop: 68, clearance: 68 });

    // Medium-narrow (180px strip, 80px tab): fits both 44px chevrons + 6px ramp -> 80px fully opaque center
    expect(computeEdgeFadeGeometry({
      clientWidth: 180, activeTabWidth: 80, hasOverflow: true, showLeft: true, showRight: true,
    })).toEqual({ canOverlayChevrons: true, transparentStop: 44, opaqueStop: 50, clearance: 50 });

    // Exact chevron boundary (168px strip, 80px tab): crisp 44px transparent edge, 0px ramp
    expect(computeEdgeFadeGeometry({
      clientWidth: 168, activeTabWidth: 80, hasOverflow: true, showLeft: true, showRight: true,
    })).toEqual({ canOverlayChevrons: true, transparentStop: 44, opaqueStop: 44, clearance: 44 });

    // Below 136px (120px strip, 80px tab): omits overlaid chevrons, 20px non-crossing ramp -> 80px opaque center
    expect(computeEdgeFadeGeometry({
      clientWidth: 120, activeTabWidth: 80, hasOverflow: true, showLeft: true, showRight: true,
    })).toEqual({ canOverlayChevrons: false, transparentStop: 0, opaqueStop: 20, clearance: 20 });

    // Tab fills entire strip (80px strip, 80px tab): no chevrons, no fade mask
    expect(computeEdgeFadeGeometry({
      clientWidth: 80, activeTabWidth: 80, hasOverflow: true, showLeft: true, showRight: true,
    })).toEqual({ canOverlayChevrons: false, transparentStop: 0, opaqueStop: 0, clearance: 0 });

    // Single active edge on narrow strip (130px strip, 80px tab, right only): fits single 44px chevron + 6px ramp
    expect(computeEdgeFadeGeometry({
      clientWidth: 130, activeTabWidth: 80, hasOverflow: true, showLeft: false, showRight: true,
    })).toEqual({ canOverlayChevrons: true, transparentStop: 44, opaqueStop: 50, clearance: 50 });

    // No overflow: zero stops, no chevrons
    expect(computeEdgeFadeGeometry({
      clientWidth: 300, activeTabWidth: 80, hasOverflow: false, showLeft: true, showRight: true,
    })).toEqual({ canOverlayChevrons: false, transparentStop: 0, opaqueStop: 0, clearance: 0 });
  });

  it.each(['underline', 'pills'])('keeps all labels visible on %s bars with 4+ icon or iconless tabs', (variant) => {
    const { rerender } = render(<TabPills variant={variant} tabs={fourIconTabs} activeTab="cast" onChange={() => {}} />);
    expect(screen.queryByRole('combobox')).toBeNull();
    for (const label of ['Cast', 'Places', 'Objects', 'Events']) {
      const tab = screen.getByRole('tab', { name: new RegExp(label) });
      expect(within(tab).getByText(label)).not.toHaveClass('max-sm:sr-only');
      expect(tab).toHaveClass('max-sm:min-w-[44px]', 'max-sm:min-h-[44px]');
    }

    rerender(<TabPills variant={variant} ariaLabel="Stages" tabs={fourPlainTabs} activeTab="a" onChange={() => {}} />);
    expect(screen.queryByRole('combobox')).toBeNull();
    for (const label of ['Alpha', 'Beta', 'Gamma', 'Delta']) {
      const tab = screen.getByRole('tab', { name: label });
      expect(within(tab).getByText(label)).not.toHaveClass('max-sm:sr-only');
    }
  });

  it('excludes filter and dock variants from scroll cues, edge fades, and mobileSelect', () => {
    const { rerender } = render(
      <TabPills variant="filter" mobileSelect tabs={fourIconTabs} activeTab="cast" onChange={() => {}} ariaLabel="Filter" />,
    );
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getByRole('group', { name: 'Filter' })).not.toHaveAttribute('data-scroll-fade');
    expect(within(screen.getByRole('button', { name: /Places/ })).getByText('Places')).not.toHaveClass('max-sm:sr-only');

    rerender(<TabPills variant="dock" mobileSelect tabs={fourPlainTabs} activeTab="a" onChange={() => {}} ariaLabel="Dock" />);
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getByRole('tablist', { name: 'Dock' })).not.toHaveAttribute('data-scroll-fade');
    expect(screen.getAllByRole('tab')).toHaveLength(4);
  });
});

describe('TabPanel error isolation', () => {
  it('isolates panel errors with variant="panel", recovers on Retry, and resets on tabId change', () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let fail = true;
    function PanelBody() {
      if (fail) throw new Error('Panel crash');
      return <div data-testid="panel-ok">Panel healthy</div>;
    }

    const { rerender } = render(
      <TabPanel prefix="demo" tabId="cast" errorLabel="Cast">
        <PanelBody />
      </TabPanel>,
    );

    const alert = screen.getByRole('alert');
    expect(alert).toHaveAttribute('data-error-variant', 'panel');
    expect(alert).toHaveTextContent('Cast hit an error');
    expect(alert).toHaveTextContent('Panel crash');

    fail = false;
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByTestId('panel-ok')).toBeInTheDocument();

    fail = true;
    rerender(
      <TabPanel prefix="demo" tabId="places" errorLabel="Places">
        <PanelBody />
      </TabPanel>,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Places hit an error');

    fail = false;
    rerender(
      <TabPanel prefix="demo" tabId="objects" errorLabel="Objects">
        <PanelBody />
      </TabPanel>,
    );
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByTestId('panel-ok')).toBeInTheDocument();
    consoleErrorSpy.mockRestore();
  });

  it('allows opting out via isolate={false} and passes through when tabId is null', () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    function Boom() {
      throw new Error('Uncaught panel boom');
    }

    expect(() => render(
      <TabPanel prefix="demo" tabId="cast" isolate={false}>
        <Boom />
      </TabPanel>,
    )).toThrow('Uncaught panel boom');

    render(
      <TabPanel prefix="demo" tabId={null}>
        <div data-testid="plain-div">No tab strip</div>
      </TabPanel>,
    );
    expect(screen.getByTestId('plain-div')).toBeInTheDocument();
    expect(screen.queryByRole('tabpanel')).not.toBeInTheDocument();
    consoleErrorSpy.mockRestore();
  });
});
