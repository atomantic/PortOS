import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import DevelopedFromLinks from './DevelopedFromLinks';
import { listThreads } from '../../services/apiBrainThreads.js';
import { listCatalogIngredientsByIds } from '../../services/apiCatalog.js';

vi.mock('../../services/apiBrainThreads.js', () => ({ listThreads: vi.fn() }));
vi.mock('../../services/apiCatalog.js', () => ({ listCatalogIngredientsByIds: vi.fn() }));
const { socketMock } = vi.hoisted(() => ({ socketMock: { on: vi.fn(), off: vi.fn(), emit: vi.fn() } }));
vi.mock('../../services/socket', () => ({ default: socketMock }));

const wrap = (ui) => render(<MemoryRouter>{ui}</MemoryRouter>);

describe('DevelopedFromLinks', () => {
  beforeEach(() => vi.clearAllMocks());

  it('links the idea a project was developed from, even when its thread is done', async () => {
    listThreads.mockResolvedValue({ threads: [{ id: 't', status: 'done', refs: [
      { kind: 'music-video', id: 'm1', label: 'Lighthouse MV' },
      { kind: 'brain.idea', id: 'idea-1', label: 'Lighthouse idea' },
    ] }] });
    wrap(<DevelopedFromLinks kind="music-video" id="m1" />);
    expect(await screen.findByRole('link', { name: 'Lighthouse idea' })).toHaveAttribute('href', '/brain/ideas/ideas/idea-1');
    expect(listThreads).toHaveBeenCalledWith({ refKind: 'music-video', refId: 'm1', resolve: 'links' }, { silent: true });
  });

  it('links the conversation a work was opened from, and does not call it the source of a Music Video', async () => {
    listThreads.mockResolvedValue({ threads: [{ id: 't', refs: [
      { kind: 'brain.memory', id: 'mem-1', label: 'Story: The Salt Clock' },
      { kind: 'work', id: 'w1', label: 'The Salt Clock' },
      { kind: 'brain.idea', id: 'idea-1', label: 'Clock idea' },
    ] }] });
    const { unmount } = wrap(<DevelopedFromLinks kind="work" id="w1" />);
    expect(await screen.findByRole('link', { name: 'Story: The Salt Clock' })).toHaveAttribute('href', '/brain/memory/memories/mem-1');
    unmount();
    wrap(<DevelopedFromLinks kind="music-video" id="m1" />);
    expect(await screen.findByRole('link', { name: 'Clock idea' })).toBeTruthy();
    expect(screen.queryByText('Story: The Salt Clock')).toBeNull();
  });

  it('links the Catalog idea a project was developed from', async () => {
    listThreads.mockResolvedValue({ threads: [{ id: 't', refs: [
      { kind: 'work', id: 'w1', label: 'Film' },
      { kind: 'catalog.ingredient', id: 'ing-1', label: 'Catalog idea' },
    ] }] });
    listCatalogIngredientsByIds.mockResolvedValue([{ id: 'ing-1', type: 'idea' }]);
    wrap(<DevelopedFromLinks kind="work" id="w1" />);
    expect(await screen.findByRole('link', { name: 'Catalog idea' })).toHaveAttribute('href', '/catalog/idea/ing-1');
  });

  it('ignores Catalog characters, places and objects on the same thread', async () => {
    listThreads.mockResolvedValue({ threads: [{ id: 't', refs: [
      { kind: 'work', id: 'w1', label: 'Film' },
      { kind: 'catalog.ingredient', id: 'ing-1', label: 'Catalog idea' },
      { kind: 'catalog.ingredient', id: 'ing-2', label: 'Aunt Mae' },
      { kind: 'catalog.ingredient', id: 'ing-3', label: 'Old Lighthouse' },
    ] }] });
    listCatalogIngredientsByIds.mockResolvedValue([
      { id: 'ing-1', type: 'idea' }, { id: 'ing-2', type: 'character' }, { id: 'ing-3', type: 'place' },
    ]);
    wrap(<DevelopedFromLinks kind="work" id="w1" />);
    expect(await screen.findByRole('link', { name: 'Catalog idea' })).toBeTruthy();
    expect(screen.queryByText('Aunt Mae')).toBeNull();
    expect(screen.queryByText('Old Lighthouse')).toBeNull();
    expect(listCatalogIngredientsByIds).toHaveBeenCalledTimes(1);
    expect(listCatalogIngredientsByIds).toHaveBeenCalledWith(['ing-1', 'ing-2', 'ing-3'], { silent: true });
  });

  it('renders nothing when no thread names an idea', async () => {
    listThreads.mockResolvedValue({ threads: [{ id: 't', refs: [{ kind: 'work', id: 'w1', label: 'Other' }] }] });
    const { container } = wrap(<DevelopedFromLinks kind="work" id="w1" />);
    await act(async () => {});
    expect(listThreads).toHaveBeenCalled();
    expect(screen.queryByText(/Developed from/)).toBeNull();
    expect(container.textContent).toBe('');
  });

  it('shows the current idea name and drops an idea that was deleted', async () => {
    listThreads.mockResolvedValue({ threads: [{ id: 't', refs: [
      { kind: 'work', id: 'w1', label: 'Film' },
      { kind: 'brain.idea', id: 'idea-1', label: 'Old name' },
      { kind: 'brain.idea', id: 'idea-2', label: 'Gone idea' },
    ], resolvedRefs: [
      { kind: 'work', id: 'w1', label: 'Film', resolved: true },
      { kind: 'brain.idea', id: 'idea-1', label: 'New name', resolved: true },
      { kind: 'brain.idea', id: 'idea-2', label: 'Gone idea', resolved: false, reason: 'missing-target' },
    ] }] });
    wrap(<DevelopedFromLinks kind="work" id="w1" />);
    expect(await screen.findByRole('link', { name: 'New name' })).toBeTruthy();
    expect(screen.queryByText('Old name')).toBeNull();
    expect(screen.queryByText('Gone idea')).toBeNull();
  });
});
