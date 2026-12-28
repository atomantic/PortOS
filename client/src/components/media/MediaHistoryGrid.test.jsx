import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import MediaHistoryGrid from './MediaHistoryGrid';

let columns;
let width;
let observers;
let measureCard;
let cardHeight;
const items = Array.from({ length: 1200 }, (_, n) => ({ key: `image:${n}` }));
const rect = (top, height, rectWidth) => ({ top, bottom: top + height, left: 0, right: rectWidth, width: rectWidth, height, x: 0, y: top });
beforeEach(() => {
  columns = 5; width = 1000; observers = []; cardHeight = () => 200;
  measureCard = vi.fn(() => rect(0, 200, width));
  const computed = window.getComputedStyle.bind(window);
  vi.spyOn(window, 'getComputedStyle').mockImplementation(element => element.hasAttribute('data-media-history-grid')
    ? { gridTemplateColumns: Array(columns).fill(`${width / columns}px`).join(' ') } : computed(element));
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
    if (this.hasAttribute('data-media-history-grid')) return rect(100 - this.parentElement.scrollTop, 10000, width);
    if (this.hasAttribute('data-media-row')) return measureCard();
    return rect(0, 600, width);
  });
  vi.stubGlobal('ResizeObserver', vi.fn(function (callback) {
    const targets = new Set();
    this.observe = vi.fn(element => targets.add(element));
    this.unobserve = element => targets.delete(element);
    this.disconnect = vi.fn(() => targets.clear());
    observers.push({ observer: this, targets, notify: () => callback([...targets].map(target => ({
      target, borderBoxSize: [{ blockSize: cardHeight(target.dataset.mediaKey) }], contentRect: { height: 180 },
    }))) });
  }));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const notify = () => act(() => { for (const { notify } of observers) notify(); });
const card = item => <><button type="button">{item.key}</button><input aria-label={`Draft ${item.key}`} /></>;

it('bounds mounted rows across a long scroll, pins keyboard focus, and returns to the first row', async () => {
  const { container, unmount } = render(<main style={{ overflowY: 'auto' }}><MediaHistoryGrid items={items}>{card}</MediaHistoryGrid></main>);
  const main = container.firstChild;
  Object.defineProperty(main, 'clientHeight', { configurable: true, value: 600 });
  notify();
  expect(container.querySelector('[data-media-row="1"]').style.top).toBe('212px');
  expect(screen.getAllByRole('button').length).toBeLessThanOrEqual(60);
  act(() => screen.getByText('image:0').focus());
  main.scrollTop = 50000;
  fireEvent.scroll(main);
  await waitFor(() => expect(container.querySelector('[data-media-row="0"]')).toBeInTheDocument());
  await waitFor(() => expect(Number(container.querySelector('[data-media-history-grid]').dataset.windowStart)).toBeGreaterThan(50));
  notify();
  expect(observers).toHaveLength(1);
  const [{ observer, targets }] = observers;
  expect(new Set([...targets].filter(target => target.dataset.mediaKey))).toEqual(
    new Set(container.querySelectorAll('[data-media-key]')),
  );
  expect(observer.observe.mock.calls.filter(([target]) => target.dataset.mediaKey === 'image:0')).toHaveLength(1);
  expect(measureCard).not.toHaveBeenCalled();
  expect(document.activeElement).toHaveTextContent('image:0');
  expect(screen.getAllByRole('button').length).toBeLessThanOrEqual(60);
  act(() => document.activeElement.blur());
  await waitFor(() => expect(screen.queryByText('image:0')).toBeNull());
  main.scrollTop = 0;
  fireEvent.scroll(main);
  await screen.findByText('image:0');
  expect(screen.getAllByRole('button').length).toBeLessThanOrEqual(60);
  unmount();
  expect(observer.disconnect).toHaveBeenCalledOnce();
});

it('keeps the visible anchor through responsive regrouping and earlier-record deletion', async () => {
  const view = rows => <main style={{ overflowY: 'auto' }}><MediaHistoryGrid items={rows}>{card}</MediaHistoryGrid></main>;
  const { container, rerender } = render(view(items));
  const main = container.firstChild;
  Object.defineProperty(main, 'clientHeight', { configurable: true, value: 600 });
  notify();
  main.scrollTop = 10000;
  fireEvent.scroll(main);
  await waitFor(() => expect(Number(container.querySelector('[data-media-history-grid]').dataset.windowStart)).toBeGreaterThan(10));
  const before = Number(container.querySelector('[data-media-history-grid]').dataset.windowStart) * 5;
  columns = 2; width = 500;
  fireEvent(window, new Event('resize'));
  await waitFor(() => expect(container.querySelector('[data-media-history-grid]').dataset.columns).toBe('2'));
  await waitFor(() => expect(container.querySelector(`[data-media-key="image:${before}"]`)).toBeInTheDocument());
  expect(screen.getAllByRole('button').length).toBeLessThanOrEqual(24);
  rerender(view(items.slice(1)));
  await waitFor(() => expect(container.querySelector(`[data-media-key="image:${before}"]`)).toBeInTheDocument());
});

it('returns to the same row when maximizing and restoring a scrolled grid', async () => {
  const { container } = render(<main style={{ overflowY: 'auto' }}>
    <MediaHistoryGrid items={items} gridClassName="dock-grid">{card}</MediaHistoryGrid>
  </main>);
  const main = container.firstChild;
  Object.defineProperty(main, 'clientHeight', { configurable: true, value: 600 });
  const grid = main.querySelector('[data-media-history-grid]');
  notify();
  main.scrollTop = 10000;
  fireEvent.scroll(main);
  await waitFor(() => expect(grid.dataset.windowStart).toBe('46'));
  // The first file on the old row is midway through a row in the wider layout.
  columns = 7; width = 1340; cardHeight = () => 155.25;
  fireEvent(window, new Event('resize'));
  await waitFor(() => expect(grid.dataset.columns).toBe('7'));
  notify();
  expect(grid.dataset.windowStart).toBe('32');
  columns = 5; width = 1000; cardHeight = () => 200;
  fireEvent(window, new Event('resize'));
  await waitFor(() => expect(grid.dataset.columns).toBe('5'));
  notify();
  expect(grid.dataset.windowStart).toBe('46');
  expect(main.scrollTop).toBeCloseTo(10000);
});

it('retains a focused boundary card across a prepend and does not reclaim deliberately moved focus', () => {
  const view = rows => <><MediaHistoryGrid items={rows}>{card}</MediaHistoryGrid><button type="button">Outside</button></>;
  const { rerender } = render(view(items));
  fireEvent.change(screen.getByLabelText('Draft image:4'), { target: { value: 'Unsaved collection' } });
  act(() => screen.getByText('image:4').focus());
  rerender(view([{ key: 'image:new' }, ...items]));
  expect(document.activeElement).toHaveTextContent('image:4');
  expect(screen.getByLabelText('Draft image:4')).toHaveValue('Unsaved collection');
  act(() => screen.getByText('Outside').focus());
  rerender(view(items));
  expect(document.activeElement).toHaveTextContent('Outside');
});

it('scrolls to a revealed card that is not mounted and focuses it, once', async () => {
  const view = reveal => <main style={{ overflowY: 'auto' }}><MediaHistoryGrid items={items} reveal={reveal}>{card}</MediaHistoryGrid></main>;
  const { container, rerender } = render(view(null));
  const main = container.firstChild;
  Object.defineProperty(main, 'clientHeight', { configurable: true, value: 600 });
  main.scrollBy = (_x, y) => { main.scrollTop += y; main.dispatchEvent(new Event('scroll')); };
  const frame = () => act(async () => { await new Promise(requestAnimationFrame); });
  fireEvent(window, new Event('resize'));
  await frame();
  notify();
  expect(screen.queryByText('image:700')).toBeNull();
  const reveal = { key: 'image:700' };
  rerender(view(reveal));
  await frame();
  expect(screen.getByText('image:700')).toHaveFocus();
  // The grid starts 100px down the page, and the row is 200px high in a 600px view.
  const top = 100 + Number.parseFloat(container.querySelector('[data-media-key="image:700"]').style.top);
  expect(main.scrollTop).toBeGreaterThan(top - 400);
  expect(main.scrollTop).toBeLessThan(top);
  act(() => screen.getByText('image:700').blur());
  rerender(view(reveal));
  expect(document.body).toHaveFocus();
});

it('keeps the measured heights of a layout while it is unmounted, and only of that layout', () => {
  const mount = () => render(<main style={{ overflowY: 'auto' }}><MediaHistoryGrid items={items} gridClassName="grid-cols-5 remount-example">{card}</MediaHistoryGrid></main>);
  const rowTop = (container, row) => container.querySelector(`[data-media-row="${row}"]`).style.top;
  cardHeight = key => (key === 'image:0' ? 350 : 150);
  const first = mount();
  notify();
  expect(rowTop(first.container, 1)).toBe('362px');
  expect(rowTop(first.container, 2)).toBe('524px');
  first.unmount();

  // Before anything is measured again, the rows are where they were.
  const again = mount();
  expect(rowTop(again.container, 1)).toBe('362px');
  expect(rowTop(again.container, 2)).toBe('524px');
  // A card that changed meanwhile is measured again.
  cardHeight = () => 150;
  notify();
  expect(rowTop(again.container, 1)).toBe('162px');
  again.unmount();

  columns = 2;
  const other = mount();
  // (1000 - 12) / 2 wide, plus the first estimate of 270, plus the gap.
  expect(rowTop(other.container, 1)).toBe('776px');
});

it('estimates cards it has not drawn by the average of the measured ones', () => {
  const { container } = render(<main style={{ overflowY: 'auto' }}><MediaHistoryGrid items={items} gridClassName="grid-cols-5 estimate-example">{card}</MediaHistoryGrid></main>);
  notify();
  // 240 rows of 200, each with a gap of 12 but the last.
  expect(container.querySelector('[data-media-history-grid]').style.height).toBe('50868px');
});
