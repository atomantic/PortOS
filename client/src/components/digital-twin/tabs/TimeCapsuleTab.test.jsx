import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../../../services/apiDigitalTwin.js', async (importOriginal) => ({
  ...await importOriginal(),
  listTimeCapsuleSnapshots: vi.fn(),
  createTimeCapsuleSnapshot: vi.fn(),
}));

vi.mock('../../ui/Toast');

import toast from '../../ui/Toast';
import TimeCapsuleTab from './TimeCapsuleTab';
import { listTimeCapsuleSnapshots, createTimeCapsuleSnapshot } from '../../../services/apiDigitalTwin.js';

beforeEach(() => vi.clearAllMocks());

describe('TimeCapsuleTab failed reads stay distinct from an empty archive (#12783)', () => {
  it('shows a retryable error, not "No snapshots yet", when the list read fails', async () => {
    const user = userEvent.setup();
    listTimeCapsuleSnapshots
      .mockRejectedValueOnce(new Error('archive offline'))
      .mockResolvedValueOnce([{ id: 's1', label: 'Example Snapshot', createdAt: '2026-01-01T00:00:00.000Z', sizeBytes: 10, counts: {} }]);
    render(<TimeCapsuleTab />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load time capsule snapshots — archive offline');
    expect(screen.queryByText('No snapshots yet')).not.toBeInTheDocument();
    expect(screen.queryByText(/snapshots? archived/)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('1 snapshot archived')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows the server error once when opening snapshot details fails', async () => {
    const user = userEvent.setup();
    listTimeCapsuleSnapshots.mockResolvedValue([{ id: 's1', label: 'Example Snapshot', createdAt: '2026-01-01T00:00:00.000Z', sizeBytes: 10, counts: {} }]);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: 'Snapshot file is unavailable' }), { status: 404 })));
    try {
      render(<TimeCapsuleTab />);
      await user.click(await screen.findByRole('button', { name: 'View details' }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledExactlyOnceWith('Snapshot file is unavailable'));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps the empty copy for a genuinely empty archive', async () => {
    listTimeCapsuleSnapshots.mockResolvedValue([]);
    render(<TimeCapsuleTab />);

    expect(await screen.findByText('No snapshots yet')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('creates one snapshot when Enter is held or repeated during a create', async () => {
    const user = userEvent.setup();
    listTimeCapsuleSnapshots.mockResolvedValue([]);
    let finish;
    createTimeCapsuleSnapshot.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    render(<TimeCapsuleTab />);
    await user.click(await screen.findByRole('button', { name: /New Snapshot/ }));
    const input = screen.getByPlaceholderText(/Snapshot label/);
    await user.type(input, 'Example');

    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyDown(input, { key: 'Enter', repeat: true });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(createTimeCapsuleSnapshot).toHaveBeenCalledTimes(1);

    finish({ id: 's1', label: 'Example', createdAt: '2026-01-01T00:00:00.000Z', sizeBytes: 10, summary: {} });
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
  });
});
