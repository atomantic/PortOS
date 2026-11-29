import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../../lib/router/index.js';

vi.mock('../../../services/apiAgents.js', () => ({
  getCosConfig: vi.fn(),
}));
vi.mock('../../../services/apiMemory.js', () => ({
  getMemories: vi.fn(),
  getMemoryStats: vi.fn(),
  getEmbeddingStatus: vi.fn(),
  getMemoryBackendStatus: vi.fn(),
  deleteMemory: vi.fn(),
}));

vi.mock('../../../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() } }));
vi.mock('../../ui/Toast');
vi.mock('../../../hooks/useProviderModels', () => ({
  default: () => ({
    providers: [], availableModels: [], setSelectedProviderId: vi.fn(),
    setSelectedModel: vi.fn(), selectedProviderId: '', selectedModel: '',
  }),
}));
vi.mock('./MemoryTimeline', () => ({ default: () => null }));
vi.mock('./MemoryEditModal', () => ({ default: () => null }));

import { getCosConfig } from '../../../services/apiAgents.js';
import {
  getMemories,
  getMemoryStats,
  getEmbeddingStatus,
  getMemoryBackendStatus,
  deleteMemory,
} from '../../../services/apiMemory.js';
import MemoryTab from './MemoryTab';
import toast from '../../ui/Toast';

const memory = {
  id: 'synthetic-memory-1',
  content: 'A synthetic test memory',
  type: 'fact',
  status: 'active',
  createdAt: '2026-10-01T12:00:00.000Z',
};

function renderTab() {
  return render(
    <MemoryRouter initialEntries={['/cos/memory']}>
      <MemoryTab apps={[]} />
    </MemoryRouter>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  getCosConfig.mockResolvedValue({});
  getMemories.mockResolvedValue({ memories: [memory], total: 1 });
  getMemoryStats.mockResolvedValue({ active: 1, pendingApproval: 0 });
  getEmbeddingStatus.mockResolvedValue({ available: false });
  getMemoryBackendStatus.mockResolvedValue({ backend: 'postgres' });
  deleteMemory.mockResolvedValue({ success: true });
});

describe('MemoryTab archive confirmation', () => {
  it('explains retained content, lets Cancel avoid mutation, and archives through the existing API intent', async () => {
    const user = userEvent.setup();
    renderTab();

    await screen.findAllByText('A synthetic test memory');
    const trigger = screen.getByRole('button', { name: 'Archive memory: A synthetic test memory' });
    trigger.focus();
    await user.keyboard('{Enter}');

    expect(screen.getByText('Archive this memory? It will be hidden from active memory and search. Its contents remain stored.')).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Confirm archive memory A synthetic test memory' })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('button', { name: 'Archive' })).toHaveFocus();
    await user.tab();
    await user.keyboard('{Enter}');
    expect(trigger).toHaveFocus();
    expect(deleteMemory).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Archive memory: A synthetic test memory' }));
    await user.click(screen.getByRole('button', { name: 'Archive' }));
    await waitFor(() => expect(deleteMemory).toHaveBeenCalledWith(memory.id, false, { silent: true }));
    await waitFor(() => expect(trigger).not.toBeInTheDocument());
    expect(getMemories).toHaveBeenCalledTimes(2);
    expect(getMemoryStats).toHaveBeenCalledTimes(1);
  });

  it('reports an archive rejection once and keeps the row without refetching', async () => {
    deleteMemory.mockRejectedValueOnce(new Error('Synthetic archive failure'));
    const user = userEvent.setup();
    renderTab();

    const trigger = await screen.findByRole('button', { name: 'Archive memory: A synthetic test memory' });
    await user.click(trigger);
    await user.click(screen.getByRole('button', { name: 'Archive' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledExactlyOnceWith('Synthetic archive failure'));
    expect(trigger).toBeInTheDocument();
    expect(getMemories).toHaveBeenCalledTimes(2);
  });
});
