import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../../services/apiSyncReview.js', () => ({
  listConflicts: vi.fn(),
  getConflict: vi.fn(),
  resolveConflict: vi.fn(),
  deleteConflict: vi.fn(),
}));
vi.mock('../ui/Toast');
import toast from '../ui/Toast';
vi.mock('../ui/InlineDiff', () => ({ default: ({ oldText, newText }) => <div data-testid="diff">{oldText}|{newText}</div> }));

import { listConflicts, getConflict, resolveConflict } from '../../services/apiSyncReview.js';
import ConflictsTab from './ConflictsTab';

const entry = {
  id: 'entry-1',
  recordKind: 'universe',
  recordId: 'u-123456789012',
  detectedAt: '2026-05-25T10:00:00Z',
  source: { via: 'push', peerId: 'peer-abc' },
  diffSummary: [
    { field: 'starterPrompt', localValue: 'my local', remoteValue: 'their remote', changed: 'both' },
    { field: 'logline', localValue: 'mine', remoteValue: 'theirs', changed: 'both' },
  ],
  status: 'pending',
};

// The list endpoint returns a compact projection; the full entry loads on expand.
const compact = (e) => ({ ...e, diffSummary: e.diffSummary.map(({ field, changed }) => ({ field, changed })) });

beforeEach(() => {
  vi.clearAllMocks();
  listConflicts.mockResolvedValue({ conflicts: [compact(entry)] });
  getConflict.mockResolvedValue(entry);
});

describe('ConflictsTab', () => {
  it('shows a retryable load failure and does not claim the queue is empty', async () => {
    listConflicts.mockRejectedValueOnce(new Error('journal unavailable'));
    const user = userEvent.setup();
    render(<ConflictsTab />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load pending conflicts.');
    expect(screen.queryByText(/No pending conflicts/)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(/2 field\(s\)/)).toBeInTheDocument();
    expect(listConflicts).toHaveBeenCalledTimes(2);
  });

  it('says why another device may not read the conflicts', async () => {
    listConflicts.mockRejectedValue(Object.assign(new Error('Host control requires an operator session.'), { code: 'HOST_CONTROL_FORBIDDEN' }));
    render(<ConflictsTab />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Host control requires an operator session.');
    expect(screen.queryByText(/No pending conflicts/)).not.toBeInTheDocument();
  });

  it('shows the existing empty copy after a successful empty response', async () => {
    listConflicts.mockResolvedValue({ conflicts: [] });
    render(<ConflictsTab />);
    expect(await screen.findByText(/No pending conflicts/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('treats a malformed successful payload as a load failure', async () => {
    listConflicts.mockResolvedValue({});
    render(<ConflictsTab />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load pending conflicts.');
    expect(screen.queryByText(/No pending conflicts/)).not.toBeInTheDocument();
  });

  it('shows the degraded-detection banner when the base-hash store is latched (#7260)', async () => {
    listConflicts.mockResolvedValue({
      conflicts: [],
      conflictDetection: { degraded: true, reason: 'sync_base_hashes.json is present but unreadable — repair or delete it and restart' },
    });
    render(<ConflictsTab />);
    expect(await screen.findByText(/Conflict detection is degraded/)).toBeInTheDocument();
    expect(screen.getByText(/sync_base_hashes\.json/)).toBeInTheDocument();
    // The empty list still renders beneath the warning.
    expect(screen.getByText(/No pending conflicts/)).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/Conflict detection is degraded/);
  });

  it('announces loading as a status and exposes the row disclosure state', async () => {
    const user = userEvent.setup();
    render(<ConflictsTab />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading conflicts');
    const toggle = await screen.findByRole('button', { name: /universe/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    // The panel is unmounted while collapsed, so no IDREF may point at it.
    expect(toggle).not.toHaveAttribute('aria-controls');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(toggle).toHaveAttribute('aria-controls', 'conflict-detail-entry-1');
    expect(document.getElementById('conflict-detail-entry-1')).not.toBeNull();
  });

  it('lists pending conflicts', async () => {
    render(<ConflictsTab />);
    await waitFor(() => expect(screen.getByText(/2 field\(s\)/)).toBeInTheDocument());
    expect(screen.getByText(/via push/)).toBeInTheDocument();
  });

  it('fetches the full diff once on first expand and shows no values before that', async () => {
    const user = userEvent.setup();
    render(<ConflictsTab />);
    await waitFor(() => expect(screen.getByText(/2 field\(s\)/)).toBeInTheDocument());
    expect(getConflict).not.toHaveBeenCalled();
    expect(screen.queryByTestId('diff')).not.toBeInTheDocument();

    await user.click(screen.getByText(/u-123456789012/));
    expect(await screen.findAllByTestId('diff')).toHaveLength(2);
    expect(getConflict).toHaveBeenCalledWith('entry-1', expect.anything());

    await user.click(screen.getByText(/u-123456789012/)); // collapse
    await user.click(screen.getByText(/u-123456789012/)); // re-expand: cached
    expect(getConflict).toHaveBeenCalledTimes(1);
  });

  it('removes a resolved row locally without re-listing', async () => {
    resolveConflict.mockResolvedValue({ status: 'resolved' });
    const user = userEvent.setup();
    render(<ConflictsTab />);
    await waitFor(() => expect(screen.getByText(/2 field\(s\)/)).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: /Discard/ }));
    expect(await screen.findByText(/No pending conflicts/)).toBeInTheDocument();
    expect(listConflicts).toHaveBeenCalledTimes(1);
  });

  it('restore-all resolves the whole entry', async () => {
    resolveConflict.mockResolvedValue({ status: 'resolved' });
    const user = userEvent.setup();
    render(<ConflictsTab />);
    await waitFor(() => expect(screen.getByText(/2 field\(s\)/)).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: /Restore mine/ }));
    await waitFor(() => expect(resolveConflict).toHaveBeenCalledWith('entry-1', { action: 'restore-all' }, expect.anything()));
  });

  it('merge-fields sends only the selected fields', async () => {
    resolveConflict.mockResolvedValue({ status: 'resolved' });
    const user = userEvent.setup();
    render(<ConflictsTab />);
    await waitFor(() => expect(screen.getByText(/2 field\(s\)/)).toBeInTheDocument());

    // Expand the entry, select one field, merge.
    await user.click(screen.getByText(/u-123456789012/));
    const checkboxes = await screen.findAllByRole('checkbox');
    await user.click(checkboxes[0]); // starterPrompt
    await user.click(screen.getByRole('button', { name: /Merge 1 selected field/ }));
    await waitFor(() => expect(resolveConflict).toHaveBeenCalledWith('entry-1', { action: 'merge-fields', fields: ['starterPrompt'] }, expect.anything()));
  });

  // The resolve response is the journal entry, plus `restoreEffects` only when there is something to report.
  it.each([
    ['nothing beyond the listed fields', {}, 'Restored your version.'],
    ['storyboard sync stopped', { restoreEffects: { storyboardSyncStopped: true } },
      'Restored your version. Storyboard sync is off for this video, so the board does not overwrite the restored shots.'],
    ['making-of entries left out', { restoreEffects: { makingOfLeftOut: { posts: 1, items: 0 } } },
      'Restored your version. The making-of story is full: 1 unposted thread from your version did not fit beside the posted threads.'],
  ])('confirms a restore that did %s', async (_label, extra, message) => {
    resolveConflict.mockResolvedValue({ ...entry, status: 'resolved', resolution: 'restore-all', ...extra });
    const user = userEvent.setup();
    render(<ConflictsTab />);
    await user.click(await screen.findByRole('button', { name: /Restore mine/ }));
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(toast.success.mock.calls[0][0]).toBe(message);
  });

  it('names what else a field restores beside its checkbox', async () => {
    getConflict.mockResolvedValue({ ...entry, diffSummary: [{ ...entry.diffSummary[0], field: 'audioAnalysis', alsoRestores: ['the song'] }, entry.diffSummary[1]] });
    const user = userEvent.setup();
    render(<ConflictsTab />);
    await user.click(await screen.findByText(/u-123456789012/));
    expect(await screen.findByRole('checkbox', { name: /audioAnalysis .*also restores the song/ })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /logline/ })).not.toHaveAccessibleName(/also restores/);
  });

  it('discard keeps the synced version', async () => {
    resolveConflict.mockResolvedValue({ status: 'resolved' });
    const user = userEvent.setup();
    render(<ConflictsTab />);
    await waitFor(() => expect(screen.getByText(/2 field\(s\)/)).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: /Discard/ }));
    await waitFor(() => expect(resolveConflict).toHaveBeenCalledWith('entry-1', { action: 'discard' }, expect.anything()));
  });

  it('renders per-sub-entry diffs for a field carrying `parts`, and still merges at field granularity', async () => {
    const deepEntry = {
      id: 'entry-2', recordKind: 'universe', recordId: 'u-deep0000000', detectedAt: '2026-05-25T10:00:00Z',
      source: { via: 'sync' },
      diffSummary: [{
        field: 'characters', changed: 'both',
        parts: [
          { path: 'c1', label: 'Alice', changed: 'both', localValue: { bio: 'mine' }, remoteValue: { bio: 'theirs' } },
          { path: 'c2', label: 'Bob', changed: 'local-only', localValue: { bio: 'gone' }, remoteValue: undefined },
        ],
      }],
      status: 'pending',
    };
    listConflicts.mockResolvedValue({ conflicts: [compact(deepEntry)] });
    getConflict.mockResolvedValue(deepEntry);
    resolveConflict.mockResolvedValue({ status: 'resolved' });
    const user = userEvent.setup();
    render(<ConflictsTab />);
    await waitFor(() => expect(screen.getByText(/1 field\(s\)/)).toBeInTheDocument());

    await user.click(screen.getByText(/u-deep0000000/)); // expand
    // Each changed sub-entry is labelled and rendered as its own diff.
    expect(await screen.findByText(/Alice/)).toBeInTheDocument();
    expect(screen.getByText(/Bob/)).toBeInTheDocument();
    expect(screen.getAllByTestId('diff')).toHaveLength(2); // one InlineDiff per part, not one blob

    // Merge still selects the whole field (one checkbox for the field, not per-part).
    const checkboxes = screen.getAllByRole('checkbox');
    expect(checkboxes).toHaveLength(1);
    await user.click(checkboxes[0]);
    await user.click(screen.getByRole('button', { name: /Merge 1 selected field/ }));
    await waitFor(() => expect(resolveConflict).toHaveBeenCalledWith('entry-2', { action: 'merge-fields', fields: ['characters'] }, expect.anything()));
  });

  it('groups one record\'s conflicts newest first and labels a deleted record once', async () => {
    listConflicts.mockResolvedValue({ conflicts: [
      { ...compact(entry), id: 'new', recordMissing: true },
      { ...compact(entry), id: 'other', recordId: 'u-other0000000' },
      { ...compact(entry), id: 'old', recordMissing: true },
    ] });
    render(<ConflictsTab />);
    const group = await screen.findByRole('group', { name: 'universe u-123456789012' });
    expect(within(group).getByText(/2 conflicts, newest first/)).toBeInTheDocument();
    expect(within(group).getAllByRole('button', { name: /Restore mine/ })).toHaveLength(2);
    expect(screen.getAllByRole('group')).toHaveLength(1);
    expect(screen.getAllByText('Record deleted')).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: /Discard all for this record/ })).toHaveLength(1);
  });

  it('labels a lone conflict whose record is deleted', async () => {
    listConflicts.mockResolvedValue({ conflicts: [{ ...compact(entry), recordMissing: true }] });
    render(<ConflictsTab />);
    expect(await screen.findByText('Record deleted')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Discard all/ })).not.toBeInTheDocument();
  });

  it('unflags the remaining rows once a restore brings the deleted record back', async () => {
    listConflicts.mockResolvedValue({ conflicts: ['a', 'b'].map((id) => ({ ...compact(entry), id, recordMissing: true })) });
    resolveConflict.mockResolvedValue({ status: 'resolved' });
    const user = userEvent.setup();
    render(<ConflictsTab />);
    await screen.findByText('Record deleted');
    await user.click(screen.getAllByRole('button', { name: /Restore mine/ })[0]);
    await waitFor(() => expect(screen.queryByText('Record deleted')).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: /Restore mine/ })).toBeEnabled();
  });

  it('discards every entry of a record in one click and keeps a failed one visible with its error', async () => {
    listConflicts.mockResolvedValue({ conflicts: ['a', 'b', 'c'].map((id) => ({ ...compact(entry), id })) });
    resolveConflict.mockImplementation((id) => (id === 'b' ? Promise.reject(new Error('disk full')) : Promise.resolve({})));
    const user = userEvent.setup();
    render(<ConflictsTab />);
    await user.click(await screen.findByRole('button', { name: /Discard all for this record/ }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Discard failed: disk full');
    expect(resolveConflict.mock.calls.map(([id, body]) => [id, body.action]))
      .toEqual([['a', 'discard'], ['b', 'discard'], ['c', 'discard']]);
    expect(screen.getAllByRole('button', { name: /Restore mine/ })).toHaveLength(1);
    expect(screen.getByRole('button', { name: /Restore mine/ })).toBeEnabled();

    // A later action on the surviving row drops the old failure.
    resolveConflict.mockRejectedValue(new Error('still full'));
    await user.click(screen.getByRole('button', { name: /Restore mine/ }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });
});
