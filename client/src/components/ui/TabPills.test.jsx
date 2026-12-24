import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, within, fireEvent, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Users, MapPin, Package } from '../icons';

import TabPills, { TabPanel } from './TabPills';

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

// The preferred phone treatment: the same tab buttons, icons only. A `<select>`
// reads as a form control rather than navigation, so it is reserved for the
// bars that have no icons to show (#7283 made it universal; this reverses that).
describe('TabPills — mobileCompact icon row', () => {
  it.each(['underline', 'pills', 'filter'])('gives compact %s controls a 44px touch target', (variant) => {
    render(<TabPills variant={variant} mobileCompact tabs={sampleTabs} activeTab="cast" onChange={() => {}} />);
    for (const tab of screen.getAllByRole(variant === 'filter' ? 'button' : 'tab')) {
      expect(tab).toHaveClass('max-sm:min-w-[44px]', 'max-sm:min-h-[44px]');
    }
  });

  it('keeps one tablist, shows the active label, and hides inactive labels below `sm` without renaming tabs', () => {
    render(<TabPills mobileCompact tabs={sampleTabs} activeTab="cast" onChange={() => {}} />);

    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getAllByRole('tab')).toHaveLength(3);
    const castBtn = screen.getByRole('tab', { name: /Cast/ });
    expect(castBtn).toHaveAccessibleName('Cast 3');
    expect(within(castBtn).getByText('Cast')).not.toHaveClass('max-sm:sr-only');
    expect(castBtn.querySelector('svg')).toBeTruthy();
    const placesBtn = screen.getByRole('tab', { name: /Places/ });
    expect(within(placesBtn).getByText('Places')).toHaveClass('max-sm:sr-only');
  });

  it.each([['underline', false], ['pills', true]])('scrolls either chevron in the %s variant with reduced motion=%s and live changes', async (variant, reduced) => {
    const changePreference = setMotionPreference(reduced);
    const behavior = reduced ? 'instant' : 'smooth';
    // happy-dom reports every box as 0x0 and ships no ResizeObserver, so both
    // the overflow and the re-measure that publishes it have to be stated. The
    // fake observer is also what proves the split: the scroll path alone never
    // re-reads `scrollWidth`, so without a resize there is nothing to reveal.
    const resize = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb) { resize.push(cb); }
      observe() {}
      disconnect() {}
    });
    const user = userEvent.setup();
    const { container } = render(
      <TabPills variant={variant} mobileCompact tabs={sampleTabs} activeTab="cast" onChange={() => {}} />
    );
    const strip = container.querySelector('[role="tablist"]');
    Object.defineProperty(strip, 'scrollWidth', { configurable: true, value: 800 });
    Object.defineProperty(strip, 'clientWidth', { configurable: true, value: 300 });
    const scrollBy = vi.spyOn(strip, 'scrollBy').mockImplementation(() => {});

    expect(screen.queryByRole('button', { name: 'Scroll tabs right' })).toBeNull();
    act(() => { for (const cb of resize) cb(); });
    expect(screen.queryByRole('button', { name: 'Scroll tabs left' })).toBeNull();

    const rightArrow = screen.getByRole('button', { name: 'Scroll tabs right' });
    expect(rightArrow).toHaveClass('min-w-[44px]', 'min-h-[44px]');
    expect(rightArrow).not.toHaveClass('sm:hidden');
    expect(rightArrow).toHaveAttribute('tabindex', '-1');
    await user.click(rightArrow);
    expect(scrollBy).toHaveBeenCalledWith({ left: 240, behavior });

    strip.scrollLeft = 200;
    fireEvent.scroll(strip);
    const leftArrow = screen.getByRole('button', { name: 'Scroll tabs left' });
    expect(leftArrow).toHaveClass('min-w-[44px]', 'min-h-[44px]');
    await user.click(leftArrow);
    expect(scrollBy).toHaveBeenLastCalledWith({ left: -240, behavior });
    changePreference(!reduced);
    await user.click(screen.getByRole('button', { name: 'Scroll tabs right' }));
    expect(scrollBy).toHaveBeenLastCalledWith({ left: 240, behavior: reduced ? 'smooth' : 'instant' });
    await user.click(screen.getByRole('button', { name: 'Scroll tabs left' }));
    expect(scrollBy).toHaveBeenLastCalledWith({ left: -240, behavior: reduced ? 'smooth' : 'instant' });
    vi.unstubAllGlobals();
  });

  it('falls back to the labelled <select> when any tab has no icon to show', () => {
    const tabs = [...sampleTabs.slice(0, 2), { id: 'objects', label: 'Objects' }];
    render(
      <TabPills
        variant="pills"
        mobileCompact
        mobileSelectId="ub-tab-select"
        tabs={tabs}
        activeTab="cast"
        onChange={() => {}}
      />
    );
    const select = screen.getByRole('combobox');
    expect(select).toHaveAttribute('id', 'ub-tab-select');
    expect(select.value).toBe('cast');
    expect(screen.queryByRole('button', { name: 'Scroll tabs right' })).toBeNull();
    // Count appears in option text when present
    expect(within(select).getByRole('option', { name: /Cast \(3\)/i })).toBeInTheDocument();
    expect(within(select).getByRole('option', { name: 'Objects' })).toBeInTheDocument();
  });

  it('mobile <select> falls back to aria-label when mobileSelectId is omitted', () => {
    render(
      <TabPills
        variant="pills"
        mobileCompact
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

// A labelled strip (no mobileCompact) overflows the same way the icon row does.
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

describe('TabPills — automatic mobileCompact default', () => {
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

  it.each(['underline', 'pills'])('auto-compacts %s bars with 4 or more icon tabs into an icon row', (variant) => {
    render(<TabPills variant={variant} tabs={fourIconTabs} activeTab="cast" onChange={() => {}} />);
    expect(screen.queryByRole('combobox')).toBeNull();
    const castBtn = screen.getByRole('tab', { name: /Cast/ });
    const placesBtn = screen.getByRole('tab', { name: /Places/ });
    expect(within(castBtn).getByText('Cast')).not.toHaveClass('max-sm:sr-only');
    expect(within(placesBtn).getByText('Places')).toHaveClass('max-sm:sr-only');
    expect(placesBtn).toHaveClass('max-sm:min-w-[44px]', 'max-sm:min-h-[44px]');
  });

  it('auto-compacts 4+ iconless tabs into a labelled select with a deterministic useId fallback', () => {
    render(<TabPills ariaLabel="Stages" tabs={fourPlainTabs} activeTab="a" onChange={() => {}} />);
    const select = screen.getByRole('combobox', { name: 'Stages' });
    expect(select.id).toBeTruthy();
    expect(select.id).toMatch(/-select$/);
    expect(select).not.toHaveAttribute('aria-label');
    const label = document.querySelector(`label[for="${CSS.escape(select.id)}"]`);
    expect(label).toBeTruthy();
    expect(label).toHaveTextContent('Stages');
    expect(select).toHaveClass('min-h-[44px]');
  });

  it('leaves bars below 4 tabs uncompacted until they overflow', () => {
    const resize = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb) { resize.push(cb); }
      observe() {}
      disconnect() {}
    });
    const { container } = render(<TabPills tabs={sampleTabs} activeTab="cast" onChange={() => {}} />);
    const placesBtn = screen.getByRole('tab', { name: /Places/ });
    expect(within(placesBtn).getByText('Places')).not.toHaveClass('max-sm:sr-only');

    const strip = container.querySelector('[role="tablist"]');
    Object.defineProperty(strip, 'scrollWidth', { configurable: true, value: 600 });
    Object.defineProperty(strip, 'clientWidth', { configurable: true, value: 300 });
    act(() => { for (const cb of resize) cb(); });

    expect(within(placesBtn).getByText('Places')).toHaveClass('max-sm:sr-only');
    expect(placesBtn).toHaveClass('max-sm:min-w-[44px]', 'max-sm:min-h-[44px]');
    vi.unstubAllGlobals();
  });

  it('excludes filter and dock variants from automatic compaction even with 4+ tabs', () => {
    const { rerender } = render(
      <TabPills variant="filter" tabs={fourIconTabs} activeTab="cast" onChange={() => {}} ariaLabel="Filter" />,
    );
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(within(screen.getByRole('button', { name: /Places/ })).getByText('Places')).not.toHaveClass('max-sm:sr-only');

    rerender(<TabPills variant="dock" tabs={fourPlainTabs} activeTab="a" onChange={() => {}} ariaLabel="Dock" />);
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getAllByRole('tab')).toHaveLength(4);
  });

  it('honors explicit mobileCompact={false} override even with 4+ tabs', () => {
    render(<TabPills mobileCompact={false} tabs={fourIconTabs} activeTab="cast" onChange={() => {}} />);
    const placesBtn = screen.getByRole('tab', { name: /Places/ });
    expect(within(placesBtn).getByText('Places')).not.toHaveClass('max-sm:sr-only');
    expect(placesBtn).not.toHaveClass('max-sm:min-w-[44px]');
  });

  it('stays stably compacted after 3 overflowing icon tabs shrink to fit, and uncompacts when widened past the uncompressed width', () => {
    const resize = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb) { resize.push(cb); }
      observe() {}
      disconnect() {}
    });
    const { container } = render(<TabPills tabs={sampleTabs} activeTab="cast" onChange={() => {}} />);
    const strip = container.querySelector('[role="tablist"]');
    const placesLabel = within(screen.getByRole('tab', { name: /Places/ })).getByText('Places');

    // Uncompressed strip overflows 300px container (scrollWidth 600 > 300) -> compacts to icon row
    Object.defineProperty(strip, 'scrollWidth', { configurable: true, value: 600 });
    Object.defineProperty(strip, 'clientWidth', { configurable: true, value: 300 });
    act(() => { for (const cb of resize) cb(); });
    expect(placesLabel).toHaveClass('max-sm:sr-only');

    // Compacted icon row now fits (scrollWidth 200 <= 300) -> chevrons disappear, compaction stays latched
    Object.defineProperty(strip, 'scrollWidth', { configurable: true, value: 200 });
    Object.defineProperty(strip, 'clientWidth', { configurable: true, value: 300 });
    act(() => { for (const cb of resize) cb(); });
    expect(placesLabel).toHaveClass('max-sm:sr-only');
    expect(screen.queryByRole('button', { name: 'Scroll tabs right' })).toBeNull();

    // Widening container past latched uncompressed width (640 >= 600) -> uncompacts cleanly
    Object.defineProperty(strip, 'clientWidth', { configurable: true, value: 640 });
    act(() => { for (const cb of resize) cb(); });
    expect(placesLabel).not.toHaveClass('max-sm:sr-only');
    vi.unstubAllGlobals();
  });

  it('preserves disabled semantics on mobile select options and blocks selecting disabled tabs', () => {
    const onChange = vi.fn();
    const tabsWithDisabled = [
      { id: 'a', label: 'Alpha' },
      { id: 'b', label: 'Beta', disabled: true },
      { id: 'c', label: 'Gamma' },
      { id: 'd', label: 'Delta' },
    ];
    render(<TabPills ariaLabel="Stages" tabs={tabsWithDisabled} activeTab="a" onChange={onChange} />);
    const select = screen.getByRole('combobox', { name: 'Stages' });
    const betaOption = within(select).getByRole('option', { name: 'Beta' });
    const gammaOption = within(select).getByRole('option', { name: 'Gamma' });
    expect(betaOption).toBeDisabled();
    expect(gammaOption).not.toBeDisabled();

    fireEvent.change(select, { target: { value: 'b' } });
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.change(select, { target: { value: 'c' } });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('c');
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
