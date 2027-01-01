import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../../services/apiSystem.js', () => ({
  getRetiredFeatureData: vi.fn(),
  removeRetiredFeatureData: vi.fn(),
}));
vi.mock('../ui/Toast', () => ({ default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

const { getRetiredFeatureData, removeRetiredFeatureData } = await import('../../services/apiSystem.js');
const { default: RetiredFeatureDataSection } = await import('./RetiredFeatureDataSection.jsx');

const beeper = {
  id: 'beeper', label: 'Beeper', retiredIn: 'v3.0.0', description: 'Mirrored conversations and messages.', present: true,
  dirs: [{ name: 'beeper', path: 'data/beeper', size: 2048, fileCount: 2 }],
  tables: [{ name: 'beeper_messages', rows: 40 }, { name: 'tribe_identities', rows: 2 }],
};
const agents = { id: 'social-agents', label: 'Social Agents (Moltbook, Moltworld)', retiredIn: 'v3.0.0', description: 'Agent data.', present: false, dirs: [], tables: [] };

beforeEach(() => {
  vi.clearAllMocks();
});

describe('RetiredFeatureDataSection', () => {
  it('lists only features with data left, with what each still holds', async () => {
    getRetiredFeatureData.mockResolvedValue({ features: [beeper, agents] });
    render(<RetiredFeatureDataSection />);

    expect(await screen.findByRole('heading', { name: 'Retired feature data' })).toBeTruthy();
    expect(screen.getByText(/data\/beeper: 2 KB, 2 files · 2 database tables, 42 rows/)).toBeTruthy();
    expect(screen.queryByText(/Social Agents/)).toBeNull();
  });

  it('deletes only after the inline confirmation, then hides the feature and refreshes the page', async () => {
    getRetiredFeatureData.mockResolvedValue({ features: [beeper] });
    removeRetiredFeatureData.mockResolvedValue({ featureId: 'beeper', dirsRemoved: 1, tablesDropped: 2, auditRowsRemoved: 0 });
    const onRemoved = vi.fn();
    render(<RetiredFeatureDataSection onRemoved={onRemoved} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Delete Beeper data' }));
    expect(removeRetiredFeatureData).not.toHaveBeenCalled();
    expect(screen.getByText(/Delete all retired Beeper data\?/)).toBeTruthy();
    fireEvent.click(screen.getByTitle('Confirm deleting Beeper data'));

    await waitFor(() => expect(removeRetiredFeatureData).toHaveBeenCalledWith('beeper', { silent: true }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Retired feature data' })).toBeNull());
    expect(onRemoved).toHaveBeenCalledOnce();
  });

  it('keeps the data when the confirmation is cancelled', async () => {
    getRetiredFeatureData.mockResolvedValue({ features: [beeper] });
    render(<RetiredFeatureDataSection />);

    fireEvent.click(await screen.findByRole('button', { name: 'Delete Beeper data' }));
    fireEvent.click(screen.getByTitle('Keep the data'));
    expect(removeRetiredFeatureData).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Delete Beeper data' })).toBeTruthy();
  });

  it('shows a Retry instead of silently hiding the section when the read fails', async () => {
    getRetiredFeatureData.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ features: [beeper] });
    render(<RetiredFeatureDataSection />);

    expect(await screen.findByRole('alert')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('heading', { name: 'Retired feature data' })).toBeTruthy();
  });
});
