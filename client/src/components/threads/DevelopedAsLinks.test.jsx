import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import DevelopedAsLinks from './DevelopedAsLinks';
import { listThreads } from '../../services/apiBrainThreads.js';

vi.mock('../../services/apiBrainThreads.js', () => ({ listThreads: vi.fn() }));
const { socketMock } = vi.hoisted(() => ({ socketMock: { on: vi.fn(), off: vi.fn(), emit: vi.fn() } }));
vi.mock('../../services/socket', () => ({ default: socketMock }));

const wrap = (ui) => render(<MemoryRouter>{ui}</MemoryRouter>);

describe('DevelopedAsLinks', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows the renamed title and omits a deleted project', async () => {
    listThreads.mockResolvedValue({ threads: [{ id: 't', refs: [
      { kind: 'brain.idea', id: 'i1', label: 'Idea' },
      { kind: 'work', id: 'w1', label: 'Untitled' },
      { kind: 'music-video', id: 'm1', label: 'Deleted MV' },
    ], resolvedRefs: [
      { kind: 'brain.idea', id: 'i1', label: 'Idea', resolved: true },
      { kind: 'work', id: 'w1', label: 'Lighthouse', resolved: true },
      { kind: 'music-video', id: 'm1', label: 'Deleted MV', resolved: false, reason: 'missing-target' },
    ] }] });
    wrap(<DevelopedAsLinks kind="brain.idea" id="i1" />);
    expect(await screen.findByRole('link', { name: 'Lighthouse' })).toHaveAttribute('href', '/film/w1');
    expect(screen.queryByText('Untitled')).toBeNull();
    expect(screen.queryByText('Deleted MV')).toBeNull();
    expect(listThreads).toHaveBeenCalledWith({ refKind: 'brain.idea', refId: 'i1', resolve: 'links' }, { silent: true });
  });

  it('falls back to the stored label when the server could not resolve the kind', async () => {
    listThreads.mockResolvedValue({ threads: [{ id: 't', refs: [{ kind: 'work', id: 'w1', label: 'Stored' }],
      resolvedRefs: [{ kind: 'work', id: 'w1', label: 'w1', resolved: false, reason: 'unknown-kind' }] }] });
    wrap(<DevelopedAsLinks kind="brain.idea" id="i1" />);
    expect(await screen.findByRole('link', { name: 'Stored' })).toBeTruthy();
  });

  it('links what a sketch became, and no other Catalog record on its thread', async () => {
    const refs = [
      { kind: 'creative.sketch', id: 's1', label: 'Paper boat' },
      { kind: 'mood-board', id: 'mb-1', label: 'Boat board' },
      { kind: 'track', id: 'track-1', label: 'Boat song' },
      { kind: 'catalog.ingredient', id: 'c1', label: 'Boat idea', url: '/catalog/idea/c1' },
      { kind: 'catalog.ingredient', id: 'c2', label: 'The captain', url: '/catalog/character/c2' },
    ];
    listThreads.mockResolvedValue({ threads: [{ id: 't', refs, resolvedRefs: refs.map((ref) => ({ ...ref, resolved: true })) }] });
    wrap(<DevelopedAsLinks kind="creative.sketch" id="s1" />);
    await screen.findByRole('link', { name: 'Boat board' });
    expect(screen.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual(['/mood-boards/mb-1', '/music/tracks/track-1', '/catalog/idea/c1']);
  });
});
