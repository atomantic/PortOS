import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

vi.mock('../../services/apiDigitalTwin.js', () => ({
  getTwinEvidence: vi.fn(),
  recomputeTwinEvidence: vi.fn(),
}));
vi.mock('../ui/Toast');
import { getTwinEvidence } from '../../services/apiDigitalTwin.js';
import ObservedTasteEvidence from './ObservedTasteEvidence';

const EVIDENCE = { taste: { windows: { month: { listen: { total: 3, topArtists: [{ name: 'Example Artist', count: 3 }] } }, week: {} } } };

describe('ObservedTasteEvidence failed reads', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows an error with Retry, not "No observed evidence yet", when the evidence read fails', async () => {
    getTwinEvidence.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(EVIDENCE);
    render(<ObservedTasteEvidence />);

    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not load observed evidence.*offline/i);
    expect(screen.queryByText(/No observed evidence yet/i)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(await screen.findByText('Example Artist')).toBeInTheDocument();
  });

  it('keeps the empty copy for a genuinely empty evidence profile', async () => {
    getTwinEvidence.mockResolvedValue({});
    render(<ObservedTasteEvidence />);
    expect(await screen.findByText(/No observed evidence yet/i)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
