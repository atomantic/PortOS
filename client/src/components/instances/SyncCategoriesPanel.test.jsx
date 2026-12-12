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
