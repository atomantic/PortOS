import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import CollectionPrimaryControl from './CollectionPrimaryControl.jsx';

const state = vi.hoisted(() => ({ status: null, refetch: vi.fn(), cancel: vi.fn() }));

vi.mock('../../hooks/useSocketResource', () => ({
  useSocketResource: () => ({ data: state.status, error: null, refetch: state.refetch }),
}));
vi.mock('../../services/apiImageVideo.js', () => ({
  getMediaCollectionPrimary: vi.fn(),
  setMediaCollectionPrimary: vi.fn(),
  cancelMediaCollectionPrimary: (...args) => state.cancel(...args),
}));

const run = (over = {}) => ({
  runId: 'run-1', running: true, cancelling: false, total: 4, completed: 1, released: 0, pending: 0, kept: 0, failed: 0, details: [], ...over,
});
const status = (over) => ({ instanceId: 'm1', machines: [{ instanceId: 'm1', name: 'Studio' }], run: run(over) });

beforeEach(() => {
  state.cancel.mockReset().mockResolvedValue({ ok: true });
  state.refetch.mockReset();
});

describe('CollectionPrimaryControl cancel', () => {
  it('cancels the active run by id and disables the button while canceling', async () => {
    state.status = status();
    render(<CollectionPrimaryControl collectionId="col-1" />);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel consolidation' }));
    expect(state.cancel).toHaveBeenCalledWith('col-1', 'run-1', { silent: true });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Canceling…' })).toBeDisabled());
  });

  it('shows the canceling state rehydrated from the server and offers no Cancel when idle', () => {
    state.status = status({ cancelling: true });
    const { rerender } = render(<CollectionPrimaryControl collectionId="col-1" />);
    expect(screen.getByRole('button', { name: 'Canceling…' })).toBeDisabled();
    state.status = status({ running: false });
    rerender(<CollectionPrimaryControl collectionId="col-1" />);
    expect(screen.queryByRole('button', { name: /Cancel/ })).toBeNull();
  });
});
