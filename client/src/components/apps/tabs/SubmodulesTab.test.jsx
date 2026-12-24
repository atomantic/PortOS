import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const mockToast = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }));
vi.mock('../../ui/Toast', () => ({ default: mockToast }));

const mockGetSubmodules = vi.fn();
const mockUpdateSubmodule = vi.fn();
vi.mock('../../../services/apiGit.js', () => ({
  getSubmodules: (...a) => mockGetSubmodules(...a),
  updateSubmodule: (...a) => mockUpdateSubmodule(...a),
}));

const SubmodulesTab = (await import('./SubmodulesTab')).default;

const REPO = '/Users/me/project';
const BEHIND = { name: 'dep', path: 'lib/dep', currentCommit: 'aaaaaaa', latestCommit: 'bbbbbbb', behind: 3, initialized: true };

describe('SubmodulesTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSubmodules.mockResolvedValue({ submodules: [BEHIND], defaultBranch: 'trunk' });
    mockUpdateSubmodule.mockResolvedValue({
      success: true, newCommit: 'bbbbbbb', committed: true, outOfSync: false,
      commitNote: 'committed on trunk', defaultBranch: 'trunk', currentBranch: 'trunk',
    });
  });

  it('scopes the submodule read to the app repo and names its default branch', async () => {
    render(<SubmodulesTab repoPath={REPO} />);

    expect(await screen.findByText('dep')).toBeInTheDocument();
    expect(mockGetSubmodules).toHaveBeenCalledWith(REPO, { silent: true });
    expect(screen.getByText('trunk')).toBeInTheDocument();
  });

  it('updates without a commit by default while the toggle is off', async () => {
    render(<SubmodulesTab repoPath={REPO} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Update' }));

    await waitFor(() => expect(mockUpdateSubmodule).toHaveBeenCalled());
    expect(mockUpdateSubmodule).toHaveBeenCalledWith('lib/dep', { repoPath: REPO, commit: false });
  });

  it('requests a commit with the update once the toggle is turned on', async () => {
    render(<SubmodulesTab repoPath={REPO} />);
    await screen.findByText('dep');
    fireEvent.click(screen.getByRole('switch'));
    fireEvent.click(screen.getByRole('button', { name: 'Update' }));

    await waitFor(() => expect(mockUpdateSubmodule).toHaveBeenCalled());
    expect(mockUpdateSubmodule).toHaveBeenCalledWith('lib/dep', { repoPath: REPO, commit: true });
    await waitFor(() => expect(mockToast.success).toHaveBeenCalledWith(expect.stringContaining('committed on trunk')));
  });

  it('reports the server outcome, not the toggle, after an update', async () => {
    mockUpdateSubmodule.mockResolvedValue({
      success: true, newCommit: 'bbbbbbb', committed: false, outOfSync: true,
      commitSkipped: 'not-on-default-branch',
      commitNote: 'not committed — repo is on feature/wip, not trunk',
      defaultBranch: 'trunk', currentBranch: 'feature/wip',
    });

    render(<SubmodulesTab repoPath={REPO} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Update' }));

    await waitFor(() => expect(mockToast.success).toHaveBeenCalledWith(expect.stringContaining('not committed — repo is on feature/wip')));
  });

  describe('a pointer staged for commit (#26147)', () => {
    const STAGED = { ...BEHIND, currentCommit: 'bbbbbbb', latestCommit: 'bbbbbbb', behind: 0, fetched: true, outOfSync: false, pointerStaged: true, trackingRef: 'origin/trunk' };

    it('says it is staged, not up to date, and Commit commits the staged pointer', async () => {
      mockGetSubmodules.mockResolvedValue({ submodules: [STAGED], defaultBranch: 'trunk' });
      mockUpdateSubmodule.mockResolvedValueOnce({ success: true, newCommit: 'bbbbbbb', committed: true, outOfSync: false, commitNote: 'committed on trunk' });
      render(<SubmodulesTab repoPath={REPO} />);

      expect(await screen.findByText('Pointer staged, not committed')).toBeInTheDocument();
      expect(screen.queryByText('up to date')).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Commit' }));

      expect(await screen.findByText('up to date')).toBeInTheDocument();
      expect(mockUpdateSubmodule).toHaveBeenLastCalledWith('lib/dep', { repoPath: REPO, commit: true, commitOnly: true });
    });

    it('keeps a behind row behind after Commit, and offers Update for it', async () => {
      const BEHIND_STAGED = { ...STAGED, latestCommit: 'ccccccc', behind: 2, trackingRef: 'origin/trunk' };
      mockGetSubmodules.mockResolvedValue({ submodules: [BEHIND_STAGED], defaultBranch: 'trunk' });
      mockUpdateSubmodule.mockResolvedValueOnce({ success: true, newCommit: 'bbbbbbb', committed: true, outOfSync: false, commitNote: 'committed on trunk' });
      render(<SubmodulesTab repoPath={REPO} />);

      fireEvent.click(await screen.findByRole('button', { name: 'Commit' }));

      expect(await screen.findByText('2 behind')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Update' })).toBeEnabled();
      expect(screen.queryByText('up to date')).not.toBeInTheDocument();
    });

    it('takes the commit-only path for a staged row inside Update All', async () => {
      mockGetSubmodules.mockResolvedValue({ submodules: [STAGED], defaultBranch: 'trunk' });
      mockUpdateSubmodule.mockResolvedValue({ success: true, newCommit: 'bbbbbbb', committed: true, outOfSync: false, commitNote: 'committed on trunk' });
      render(<SubmodulesTab repoPath={REPO} />);
      await screen.findByText('Pointer staged, not committed');
      fireEvent.click(screen.getByRole('switch'));
      fireEvent.click(screen.getByRole('button', { name: /Update All/ }));

      await waitFor(() => expect(mockUpdateSubmodule).toHaveBeenCalledWith('lib/dep', { repoPath: REPO, commit: true, commitOnly: true }));
    });

    it('names the branch the row compares with', async () => {
      mockGetSubmodules.mockResolvedValue({ submodules: [{ ...BEHIND, behind: 0, currentCommit: 'bbbbbbb', latestCommit: 'bbbbbbb', fetched: true, trackingRef: 'origin/feature' }], defaultBranch: 'trunk' });
      render(<SubmodulesTab repoPath={REPO} />);

      expect(await screen.findByText('origin/feature')).toBeInTheDocument();
    });

    it('does not read a configured branch missing on the remote as up to date', async () => {
      mockGetSubmodules.mockResolvedValue({ submodules: [{ ...BEHIND, behind: null, fetched: true, latestCommit: null, trackingRef: null, outOfSync: false, currentCommit: 'aaaaaaa' }], defaultBranch: 'trunk' });
      render(<SubmodulesTab repoPath={REPO} />);

      expect(await screen.findByText('no remote branch')).toBeInTheDocument();
      expect(screen.queryByText('up to date')).not.toBeInTheDocument();
    });
  });

  describe('an update that was not committed (#26053)', () => {
    const UPDATED = { ...BEHIND, currentCommit: 'bbbbbbb', behind: 0, fetched: true, outOfSync: true };

    it('says so before and after a refresh, and Commit commits the pointer', async () => {
      mockUpdateSubmodule.mockResolvedValueOnce({ success: true, newCommit: 'bbbbbbb', committed: false, outOfSync: true });
      render(<SubmodulesTab repoPath={REPO} />);
      fireEvent.click(await screen.findByRole('button', { name: 'Update' }));
      expect(await screen.findByText('update not committed')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Update/ })).not.toBeInTheDocument();

      mockGetSubmodules.mockResolvedValue({ submodules: [UPDATED], defaultBranch: 'trunk' });
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled());
      expect(screen.getByText('update not committed')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Commit' }));
      expect(await screen.findByText('up to date')).toBeInTheDocument();
      expect(mockUpdateSubmodule).toHaveBeenLastCalledWith('lib/dep', { repoPath: REPO, commit: true, commitOnly: true });
      expect(mockToast.success).toHaveBeenLastCalledWith('lib/dep: committed on trunk');
    });

    it('keeps the row and says why when the server skips the commit', async () => {
      mockGetSubmodules.mockResolvedValue({ submodules: [UPDATED], defaultBranch: 'trunk' });
      mockUpdateSubmodule.mockResolvedValue({
        success: true, newCommit: 'bbbbbbb', committed: false, outOfSync: true,
        commitSkipped: 'not-on-default-branch', commitNote: 'not committed — repo is on feature/wip, not trunk',
      });
      render(<SubmodulesTab repoPath={REPO} />);
      fireEvent.click(await screen.findByRole('button', { name: 'Commit' }));
      await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith('lib/dep: not committed — repo is on feature/wip, not trunk'));
      expect(screen.getByRole('button', { name: 'Commit' })).toBeEnabled();
      expect(screen.getByText('update not committed')).toBeInTheDocument();
    });

    it('is part of Update All only while the commit switch is on', async () => {
      const other = { ...BEHIND, name: 'other', path: 'lib/other' };
      mockGetSubmodules.mockResolvedValue({ submodules: [UPDATED, other], defaultBranch: 'trunk' });
      mockUpdateSubmodule.mockResolvedValue({ success: true, newCommit: 'bbbbbbb', committed: false, outOfSync: true });
      render(<SubmodulesTab repoPath={REPO} />);
      fireEvent.click(await screen.findByRole('button', { name: /Update All/ }));
      await waitFor(() => expect(screen.getAllByRole('button', { name: 'Commit' })).toHaveLength(2));
      expect(mockUpdateSubmodule).toHaveBeenCalledExactlyOnceWith('lib/other', { repoPath: REPO, commit: false });
      expect(screen.queryByRole('button', { name: /Update All/ })).not.toBeInTheDocument();

      mockUpdateSubmodule.mockResolvedValue({ success: true, newCommit: 'bbbbbbb', committed: true, outOfSync: false, commitNote: 'committed on trunk' });
      fireEvent.click(screen.getByRole('switch'));
      fireEvent.click(screen.getByRole('button', { name: /Update All/ }));
      await waitFor(() => expect(screen.getAllByText('up to date')).toHaveLength(2));
    });

    it('still offers Update when the remote could not be checked', async () => {
      mockGetSubmodules.mockResolvedValue({ submodules: [{ ...UPDATED, behind: null, fetched: false }], defaultBranch: 'trunk' });
      render(<SubmodulesTab repoPath={REPO} />);
      expect(await screen.findByText('out of sync')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Update' })).toBeEnabled();
    });

    it('offers Update, not Commit, for a checkout with commits of its own', async () => {
      mockGetSubmodules.mockResolvedValue({ submodules: [{ ...UPDATED, currentCommit: 'ccccccc' }], defaultBranch: 'trunk' });
      render(<SubmodulesTab repoPath={REPO} />);
      expect(await screen.findByText('out of sync')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Update' })).toBeEnabled();
      expect(screen.queryByRole('button', { name: 'Commit' })).not.toBeInTheDocument();
    });

    it('does not ask for a commit when a new checkout landed on the committed pointer', async () => {
      mockGetSubmodules.mockResolvedValue({ submodules: [{ ...BEHIND, currentCommit: 'bbbbbbb', behind: 0, initialized: false }], defaultBranch: 'trunk' });
      mockUpdateSubmodule.mockResolvedValue({ success: true, newCommit: 'bbbbbbb', committed: false, outOfSync: false });
      render(<SubmodulesTab repoPath={REPO} />);
      fireEvent.click(await screen.findByRole('button', { name: 'Update' }));
      expect(await screen.findByText('up to date')).toBeInTheDocument();
    });
  });

  it('disables Update for a submodule that is already current', async () => {
    mockGetSubmodules.mockResolvedValue({ submodules: [{ ...BEHIND, behind: 0 }], defaultBranch: 'trunk' });

    render(<SubmodulesTab repoPath={REPO} />);

    expect(await screen.findByRole('button', { name: 'Update' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /Update All/ })).not.toBeInTheDocument();
  });
  it('says a submodule whose remote could not be fetched was not checked', async () => {
    mockGetSubmodules.mockResolvedValue({ submodules: [{ ...BEHIND, fetched: false, behind: null }], defaultBranch: 'trunk' });

    render(<SubmodulesTab repoPath={REPO} />);

    expect(await screen.findByText('not checked')).toBeInTheDocument();
    expect(screen.queryByText('up to date')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Update' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /Update All/ })).not.toBeInTheDocument();
  });

  it('shows a failed read as an error with Retry, not as a repo without submodules', async () => {
    mockGetSubmodules.mockRejectedValueOnce(new Error('git exited 128'));

    render(<SubmodulesTab repoPath={REPO} />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load submodules — git exited 128');
    expect(screen.queryByText(/No git submodules found/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('dep')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps the listed submodules when a refresh fails', async () => {
    render(<SubmodulesTab repoPath={REPO} />);
    await screen.findByText('dep');
    mockGetSubmodules.mockRejectedValueOnce(new Error('timeout'));

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load submodules');
    expect(screen.getByText('dep')).toBeInTheDocument();
  });
  it('does not keep another repo\'s submodules when the read for a new repo path fails', async () => {
    const { rerender } = render(<SubmodulesTab repoPath={REPO} />);
    await screen.findByText('dep');
    mockGetSubmodules.mockRejectedValueOnce(new Error('not a git repo'));

    rerender(<SubmodulesTab repoPath="/Users/me/other" />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load submodules — not a git repo');
    expect(screen.queryByText('dep')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Update' })).not.toBeInTheDocument();
  });
  it('ignores a slower read for the previous repo path once a newer read has answered', async () => {
    let failOldRead;
    const { rerender } = render(<SubmodulesTab repoPath={REPO} />);
    await screen.findByText('dep');
    mockGetSubmodules
      .mockImplementationOnce(() => new Promise((_, reject) => { failOldRead = reject; }))
      .mockResolvedValueOnce({ submodules: [{ ...BEHIND, name: 'other-dep', path: 'lib/other' }], defaultBranch: 'main' });

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    rerender(<SubmodulesTab repoPath="/Users/me/other" />);
    expect(await screen.findByText('other-dep')).toBeInTheDocument();

    failOldRead(new Error('stale refresh failed'));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(screen.getByText('other-dep')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
