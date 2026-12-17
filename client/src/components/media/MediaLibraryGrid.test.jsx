vi.mock('./MediaCard', () => ({ default: ({ item, onClick, onDelete, hideActions }) => <div>
  <button type="button" onClick={() => onClick?.(item)}>{item.key}</button>
  {!hideActions && onDelete && <button type="button" onClick={() => onDelete(item)}>Delete {item.key}</button>}
</div> }));
vi.mock('./MediaGalleryTile', () => ({ default: ({ item }) => <span>Tile {item.key}</span> }));
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import MediaLibraryGrid from './MediaLibraryGrid';

const rect = (top, height, width) => ({ top, bottom: top + height, left: 0, right: width, width, height, x: 0, y: top });
let intersect;
beforeEach(() => {
  const computed = window.getComputedStyle.bind(window);
  vi.spyOn(window, 'getComputedStyle').mockImplementation(element => element.hasAttribute('data-media-history-grid')
    ? { gridTemplateColumns: '200px 200px 200px 200px 200px' } : computed(element));
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
    return this.hasAttribute('data-media-history-grid') ? rect(100 - this.parentElement.scrollTop, 20000, 1000) : rect(0, 600, 1000);
  });
  vi.stubGlobal('ResizeObserver', vi.fn(function () {
    this.observe = vi.fn();
    this.unobserve = vi.fn();
    this.disconnect = vi.fn();
  }));
  vi.stubGlobal('IntersectionObserver', vi.fn(function (callback) {
    intersect = () => callback([{ isIntersecting: true }]);
    this.observe = vi.fn();
    this.disconnect = vi.fn();
  }));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const items = Array.from({ length: 300 }, (_, n) => ({ key: `image:${n}.png`, kind: 'image', filename: `${n}.png` }));
const actions = { cardActions: { onDelete: vi.fn() }, pendingPeerNames: {} };
// The last 20 items stand in for a collection's peer-hosted stubs, which are not server rows.
const page = { items: items.slice(0, 280), hasMore: true, loading: false, error: null, total: 900, loadMore: vi.fn(), retry: vi.fn() };
const view = props => <main style={{ overflowY: 'auto' }}>
  <MediaLibraryGrid items={items} page={page} actions={actions} getCardProps={() => ({})} {...props} />
</main>;

it('mounts only the rows near the viewport of a 300-item collection and loads more on scroll', () => {
  const { container } = render(view({ renderOverlay: item => <span>Cover {item.key}</span> }));
  Object.defineProperty(container.firstChild, 'clientHeight', { configurable: true, value: 600 });
  fireEvent.scroll(container.firstChild);
  const mounted = container.querySelectorAll('[data-media-key]').length;
  expect(mounted).toBeGreaterThan(0);
  expect(mounted).toBeLessThanOrEqual(30);
  expect(screen.getByText('Cover image:0.png')).toBeInTheDocument();
  expect(screen.queryByText('image:299.png')).toBeNull();
  act(() => intersect());
  expect(page.loadMore).toHaveBeenCalledOnce();
  expect(screen.getByRole('button', { name: 'Show more (620 remaining)' })).toBeInTheDocument();
});

it('swaps every card action for the selection click while selecting', () => {
  const onClick = vi.fn();
  render(view({ selecting: true, itemProps: () => ({ onClick }) }));
  expect(screen.queryByRole('button', { name: 'Delete image:0.png' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'image:0.png' }));
  expect(onClick).toHaveBeenCalledWith(items[0]);
});

it('renders gallery tiles in the gallery view', () => {
  render(view({ galleryView: true, density: { gridClassName: 'grid-cols-5', gap: 6 } }));
  expect(screen.getByText('Tile image:0.png')).toBeInTheDocument();
});
