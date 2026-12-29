import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import HomebrewUpgrades from './HomebrewUpgrades';
import { getHomebrewStatus, holdHomebrewPackages, repairHomebrewFallout, setHomebrewIgnored, upgradeHomebrewPackages } from '../../services/apiSystem.js';

const listeners = vi.hoisted(() => new Map());
vi.mock('../../services/socket', () => ({ default: {
  on: vi.fn((name, handler) => listeners.set(name, [...(listeners.get(name) || []), handler])),
  off: vi.fn(), connected: true,
} }));
const fire = (name, payload) => (listeners.get(name) || []).forEach((handler) => handler(payload));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('../ui/Toast', () => ({ default: toast }));
vi.mock('../../services/apiSystem.js', () => ({
  getHomebrewStatus: vi.fn(), setHomebrewIgnored: vi.fn(), upgradeHomebrewPackages: vi.fn(), repairHomebrewFallout: vi.fn(), holdHomebrewPackages: vi.fn(),
}));

const status = {
  supported: true,
  checkedAt: '2026-11-21T18:00:00Z',
  job: null,
  lastRun: null,
  problems: [{ id: 'postgres-extensions', label: 'pgvector does not load in PortOS\'s database', detail: 'could not access file "$libdir/vector"', repair: 'Repair runs the database setup.' }],
  packages: [
    { name: 'pgvector', kind: 'formula', installed: '0.8.1', current: '0.8.7_1', risk: 'breaking', reasons: ['0.8.7_1 no longer supports postgresql@17.'], checks: [] },
    { name: 'ffmpeg', kind: 'formula', installed: '8.0', current: '8.0.1', risk: 'caution', reasons: ['Media features use this ffmpeg.'], checks: [] },
    { name: 'wget', kind: 'formula', installed: '1.24', current: '1.25', risk: 'safe', reasons: [], checks: [] },
  ],
};

beforeEach(() => { vi.clearAllMocks(); listeners.clear(); getHomebrewStatus.mockResolvedValue(status); });

describe('Settings › Software › Homebrew', () => {
  it('renders nothing where Homebrew is unsupported', async () => {
    getHomebrewStatus.mockResolvedValue({ supported: false, reason: 'The Homebrew upgrade manager runs on macOS.' });
    const { container } = render(<HomebrewUpgrades />);
    await waitFor(() => expect(getHomebrewStatus).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it('shows a failed first read and retries into the Homebrew section', async () => {
    getHomebrewStatus
      .mockRejectedValueOnce(Object.assign(new Error('brew info failed: broken tap'), { code: 'HOMEBREW_READ_FAILED' }))
      .mockResolvedValueOnce(status);
    render(<HomebrewUpgrades className="mt-3" />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load Homebrew — brew info failed: broken tap');
    expect(screen.getByRole('alert')).toHaveClass('mt-3');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByLabelText('pgvector')).toBeInTheDocument();
    expect(getHomebrewStatus).toHaveBeenCalledTimes(2);
  });

  it('retries a failed first read when the Software page refreshes', async () => {
    getHomebrewStatus
      .mockRejectedValueOnce(Object.assign(new Error('brew outdated timed out'), { code: 'HOMEBREW_TIMEOUT' }))
      .mockResolvedValueOnce(status);
    const view = render(<HomebrewUpgrades refreshNonce={0} />);

    expect(await screen.findByRole('alert')).toHaveTextContent('brew outdated timed out');
    view.rerender(<HomebrewUpgrades refreshNonce={1} />);

    expect(await screen.findByLabelText('pgvector')).toBeInTheDocument();
    expect(getHomebrewStatus).toHaveBeenCalledTimes(2);
  });

  it('keeps the loaded package list after a failed background read', async () => {
    getHomebrewStatus
      .mockResolvedValueOnce(status)
      .mockRejectedValueOnce(new Error('brew info failed during refresh'));
    render(<HomebrewUpgrades />);

    expect(await screen.findByLabelText('pgvector')).toBeInTheDocument();
    act(() => fire('software:changed', {}));

    await waitFor(() => expect(getHomebrewStatus).toHaveBeenCalledTimes(2));
    expect(screen.getByLabelText('pgvector')).toBeInTheDocument();
    expect(screen.queryByText(/Could not load Homebrew/)).not.toBeInTheDocument();
  });

  it('leaves a breaking upgrade unticked and asks before upgrading it', async () => {
    upgradeHomebrewPackages.mockRejectedValueOnce(Object.assign(new Error('pgvector: drops postgresql@17'), { code: 'HOMEBREW_UPGRADE_RISK' }));
    upgradeHomebrewPackages.mockResolvedValueOnce({ started: true, jobId: 'brew-job', kind: 'upgrade', names: ['pgvector', 'ffmpeg', 'wget'] });
    render(<HomebrewUpgrades />);
    expect(await screen.findByLabelText('pgvector')).not.toBeChecked();
    expect(screen.getByLabelText('ffmpeg')).toBeChecked();
    expect(screen.getByText('Breaks PortOS')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('pgvector'));
    fireEvent.click(screen.getByRole('button', { name: /Upgrade 3/ }));
    expect(await screen.findByText('pgvector: drops postgresql@17')).toHaveAttribute('role', 'alert');
    fireEvent.click(screen.getByRole('button', { name: 'Go ahead anyway' }));
    await waitFor(() => expect(upgradeHomebrewPackages).toHaveBeenLastCalledWith(['pgvector', 'ffmpeg', 'wget'], expect.objectContaining({ acknowledgeRisk: true })));
    act(() => fire('software:homebrew', { jobId: 'brew-job', kind: 'upgrade', event: 'complete', step: 'complete', status: 'done', message: 'Upgraded 3; all checks pass' }));
    expect(toast.success).toHaveBeenCalledWith('Upgraded 3; all checks pass');
    expect(screen.getByText('Upgraded 3; all checks pass')).toBeInTheDocument();
  });

  it('remembers an ignored cask across refresh and remount without pinning it', async () => {
    const cask = { name: 'little-snitch', kind: 'cask', installed: '6.0', current: '7.0', risk: 'safe', reasons: [] };
    let ignored = false;
    getHomebrewStatus.mockImplementation(async () => ({ ...status, packages: [...status.packages, { ...cask, ignored }] }));
    setHomebrewIgnored.mockImplementation(async choice => { ignored = choice.ignored; return choice; });
    upgradeHomebrewPackages.mockResolvedValue({ started: false });
    const first = render(<HomebrewUpgrades />);
    expect(await screen.findByLabelText('little-snitch')).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Ignore little-snitch' }));
    await waitFor(() => expect(screen.getByLabelText('little-snitch')).toBeDisabled());
    expect(screen.getByLabelText('little-snitch')).not.toBeChecked();
    expect(holdHomebrewPackages).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Check Homebrew' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Select safe' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Select safe' }));
    expect(screen.getByLabelText('little-snitch')).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Upgrade 1' }));
    expect(upgradeHomebrewPackages).toHaveBeenCalledWith(['wget'], expect.any(Object));
    first.unmount();
    render(<HomebrewUpgrades />);
    expect(await screen.findByLabelText('little-snitch')).toBeDisabled();
    expect(screen.getByLabelText('little-snitch')).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Stop ignoring little-snitch' }));
    await waitFor(() => expect(screen.getByLabelText('little-snitch')).toBeEnabled());
    expect(screen.getByLabelText('little-snitch')).not.toBeChecked();
  });

  it('offers an acknowledged checkpoint retry only for the same selection', async () => {
    getHomebrewStatus.mockResolvedValue({
      ...status,
      lastRun: {
        checkpointRetry: ['wget', 'ffmpeg'],
        results: [{ id: 'postgres-checkpoint', label: 'Pre-upgrade PostgreSQL checkpoint', ok: false, detail: 'Dump failed.' }],
      },
    });
    upgradeHomebrewPackages.mockResolvedValueOnce({ started: true, jobId: 'brew-job', kind: 'upgrade', names: ['ffmpeg', 'wget'] });
    render(<HomebrewUpgrades />);
    const name = 'Allow upgrade if checkpoint fails';
    expect(await screen.findByRole('button', { name })).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('wget'));
    expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('wget'));
    fireEvent.click(screen.getByRole('button', { name }));
    await waitFor(() => expect(upgradeHomebrewPackages).toHaveBeenCalledWith(['ffmpeg', 'wget'], expect.objectContaining({ acknowledgeRisk: true })));
  });

  it('offers Repair for a problem found now and Hold for a risky formula', async () => {
    repairHomebrewFallout.mockImplementation(async () => {
      getHomebrewStatus.mockResolvedValue({ ...status, job: { id: 'repair-job', kind: 'repair', names: [] } });
      return { started: true, jobId: 'repair-job', kind: 'repair', names: [] };
    });
    holdHomebrewPackages.mockResolvedValue({ names: ['pgvector'], held: true });
    render(<HomebrewUpgrades />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/pgvector does not load/);
    expect(screen.getByRole('button', { name: 'Hold ffmpeg' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Hold pgvector' }));
    await waitFor(() => expect(holdHomebrewPackages).toHaveBeenCalledWith(['pgvector'], true));
    fireEvent.click(screen.getByRole('button', { name: 'Repair' }));
    await waitFor(() => expect(repairHomebrewFallout).toHaveBeenCalled());
    // While the job runs, nothing else can start.
    expect(screen.getByRole('button', { name: /Upgrade 2/ })).toBeDisabled();
  });

  it('names the pinned package on its Release button', async () => {
    getHomebrewStatus.mockResolvedValue({
      ...status,
      packages: [{ ...status.packages[0], risk: 'pinned' }, status.packages[1]],
    });
    render(<HomebrewUpgrades />);
    expect(await screen.findByRole('button', { name: 'Release pgvector' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Hold ffmpeg' })).toBeEnabled();
  });

  it('selects only safe packages, clears them, holds every breaking formula, and expands the log', async () => {
    holdHomebrewPackages.mockResolvedValue({ names: ['pgvector'], held: true });
    render(<HomebrewUpgrades />);
    expect(await screen.findByLabelText('ffmpeg')).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Select safe' }));
    expect(screen.getByLabelText('wget')).toBeChecked();
    expect(screen.getByLabelText('ffmpeg')).not.toBeChecked();
    expect(screen.getByLabelText('pgvector')).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(screen.getByLabelText('wget')).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Hold all breaking' }));
    await waitFor(() => expect(holdHomebrewPackages).toHaveBeenCalledWith(['pgvector'], true));
    for (let line = 1; line <= 7; line += 1) {
      act(() => fire('software:homebrew', {
        jobId: 'brew-log', startedAt: '2026-11-21T18:00:00Z', sequence: line, status: 'running', message: `line ${line}`,
      }));
    }
    expect(screen.queryByText('line 1')).not.toBeInTheDocument();
    const log = screen.getByRole('log', { name: 'Homebrew job log' });
    expect(log).toHaveTextContent('line 7');
    const toggle = screen.getByRole('button', { name: 'Show full log (7 lines)' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(log).toHaveTextContent('line 1');
  });

  it('restores the running job and merges buffered lines with later output', async () => {
    const line = { jobId: 'brew-job', startedAt: '2026-11-21T18:00:00Z', sequence: 1, status: 'running', message: 'Pouring wget' };
    getHomebrewStatus.mockResolvedValue({ ...status, job: { id: line.jobId, kind: 'upgrade', current: 'wget', lines: [line] } });
    render(<HomebrewUpgrades />);
    expect(await screen.findByText('Pouring wget')).toBeInTheDocument();
    expect(screen.getByText('Upgrading wget…')).toHaveAttribute('role', 'status');
    expect(screen.getByRole('button', { name: /Upgrade 2/ })).toBeDisabled();

    act(() => {
      fire('software:homebrew', line);
      fire('software:homebrew', { ...line, sequence: 2, message: 'Checking ffmpeg' });
    });
    expect(screen.getAllByText('Pouring wget')).toHaveLength(1);
    expect(screen.getByText('Checking ffmpeg')).toBeInTheDocument();
  });
});
