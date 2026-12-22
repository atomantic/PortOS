import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { reciprocatePeer, getPeerFullSyncCoverage, updatePeer } from '../../services/apiInstances.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SyncCategoriesPanel from './SyncCategoriesPanel';

import toast from '../ui/Toast';

vi.mock('../../services/apiInstances.js', () => ({
  updatePeer: vi.fn(),
  reciprocatePeer: vi.fn(),
  getPeerFullSyncCoverage: vi.fn(),
}));
vi.mock('../ui/Toast', () => ({
  default: { success: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

describe('SyncCategoriesPanel reciprocation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getPeerFullSyncCoverage.mockResolvedValue({ fullyMirrored: true, total: 0, confirmed: 0, pending: 0 });
    updatePeer.mockResolvedValue({});
  });

  it.each([
    [true, 'success', 'Example peer now syncs the same categories back'],
    [false, 'info', 'The peer already matched or did not apply the changes. Check Example peer.'],
    [undefined, 'info', 'The peer already matched or did not apply the changes. Check Example peer.'],
  ])('shows the confirmed result when applied is %s', async (applied, variant, message) => {
    reciprocatePeer.mockResolvedValue({ ok: true, applied });
    render(<SyncCategoriesPanel peer={{ id: 'peer-1', name: 'Example peer', instanceId: 'remote-id' }} onRefresh={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: /Sync Categories/ }));
    fireEvent.click(screen.getByRole('button', { name: /Make mutual/i }));

    await waitFor(() => expect(toast[variant]).toHaveBeenCalledWith(message));
    if (applied !== true) expect(toast.success).not.toHaveBeenCalled();
  });

  it('shows the server error message when reciprocation fails', async () => {
    reciprocatePeer.mockResolvedValue({ error: 'Peer is not ready to reciprocate sync categories' });
    render(<SyncCategoriesPanel peer={{ id: 'peer-1', name: 'Example peer', instanceId: 'remote-id' }} onRefresh={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: /Sync Categories/ }));
    fireEvent.click(screen.getByRole('button', { name: /Make mutual|sync back|mutual/i }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Peer is not ready to reciprocate sync categories'));
  });
});

describe('SyncCategoriesPanel peer task grant', () => {
  const peer = { id: 'peer-1', name: 'Example peer', instanceId: 'remote-id' };
  const label = /Run this peer's Chief of Staff tasks on this machine/;
  const open = (fields) => {
    render(<SyncCategoriesPanel peer={{ ...peer, ...fields }} onRefresh={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Sync Categories/ }));
  };

  beforeEach(() => {
    vi.clearAllMocks();
    getPeerFullSyncCoverage.mockResolvedValue({ fullyMirrored: true, total: 0, confirmed: 0, pending: 0 });
    updatePeer.mockResolvedValue({});
  });

  it('is offered only under full mirror', () => {
    open({ fullSync: false });
    expect(screen.queryByRole('checkbox', { name: label })).not.toBeInTheDocument();
  });

  it.each([[undefined, true], [true, false]])('from %s saves %s', async (runsPeerTasks, next) => {
    open({ fullSync: true, runsPeerTasks });
    const checkbox = screen.getByRole('checkbox', { name: label });
    expect(checkbox.checked).toBe(runsPeerTasks === true);
    fireEvent.click(checkbox);
    await waitFor(() => expect(updatePeer).toHaveBeenCalledWith('peer-1', { runsPeerTasks: next }));
  });
});
