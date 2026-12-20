import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import DevelopedFromLinks from './DevelopedFromLinks';
import { listThreads } from '../../services/apiBrainThreads.js';

vi.mock('../../services/apiBrainThreads.js', () => ({ listThreads: vi.fn() }));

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
    expect(listThreads).toHaveBeenCalledWith({ refKind: 'music-video', refId: 'm1' }, { silent: true });
  });

  it('links the Catalog idea a project was developed from', async () => {
    listThreads.mockResolvedValue({ threads: [{ id: 't', refs: [
      { kind: 'work', id: 'w1', label: 'Film' },
      { kind: 'catalog.ingredient', id: 'ing-1', label: 'Catalog idea' },
    ] }] });
    wrap(<DevelopedFromLinks kind="work" id="w1" />);
    expect(await screen.findByRole('link', { name: 'Catalog idea' })).toHaveAttribute('href', '/catalog/idea/ing-1');
  });

  it('renders nothing when no thread names an idea', async () => {
    listThreads.mockResolvedValue({ threads: [{ id: 't', refs: [{ kind: 'work', id: 'w1', label: 'Other' }] }] });
    const { container } = wrap(<DevelopedFromLinks kind="work" id="w1" />);
    await act(async () => {});
    expect(listThreads).toHaveBeenCalled();
    expect(screen.queryByText(/Developed from/)).toBeNull();
    expect(container.textContent).toBe('');
  });
});
