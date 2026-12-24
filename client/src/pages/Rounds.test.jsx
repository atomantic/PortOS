import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from '../lib/router/index.js';

vi.mock('../services/apiRounds.js', () => ({
  listRounds: vi.fn(),
  createRound: vi.fn(),
  deleteRound: vi.fn(),
  generateRound: vi.fn(),
}));
vi.mock('../components/ui/Toast');

import Rounds from './Rounds';
import { listRounds } from '../services/apiRounds.js';

const renderPage = async () => {
  render(<MemoryRouter><Rounds /></MemoryRouter>);
  await act(async () => {});
};

describe('Rounds index', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows the empty copy only for a successful empty read', async () => {
    listRounds.mockResolvedValue({ rounds: [] });
    await renderPage();
    expect(await screen.findByText('No rounds yet — write your first above.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Write a round' }));
    expect(screen.getByLabelText('Title')).toHaveFocus();
  });

  it('shows a Retry instead of the empty copy on a failed read, and recovers on Retry', async () => {
    listRounds.mockRejectedValueOnce(new Error('503 down')).mockResolvedValue({
      rounds: [{ id: 'r1', title: 'Example Round', artist: 'Example Artist', createdAt: '2026-01-01T00:00:00.000Z' }],
    });
    await renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load rounds');
    expect(screen.queryByText(/No rounds yet/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Example Round')).toBeInTheDocument();
  });

  it('displays exact layer counts from summary layerCount without requiring full layers arrays', async () => {
    listRounds.mockResolvedValue({
      rounds: [
        { id: 'r1', title: 'Solo Round', layerCount: 1, createdAt: '2026-01-01T00:00:00.000Z' },
        { id: 'r2', title: 'Four Voice Round', layerCount: 4, createdAt: '2026-01-01T00:00:00.000Z' },
        { id: 'r3', title: 'Empty Layers Round', layerCount: 0, createdAt: '2026-01-01T00:00:00.000Z' },
      ],
    });
    await renderPage();
    expect(await screen.findByText('1 layer')).toBeInTheDocument();
    expect(screen.getByText('4 layers')).toBeInTheDocument();
    expect(screen.queryByText('0 layers')).toBeNull();
  });
});
