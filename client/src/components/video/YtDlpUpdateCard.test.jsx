import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import YtDlpUpdateCard from './YtDlpUpdateCard';

vi.mock('../../services/apiVideoDownload.js', () => ({
  getYtDlpStatus: vi.fn(),
  installYtDlp: vi.fn(),
  updateYtDlp: vi.fn(),
}));
vi.mock('../ui/Toast');

const handlers = vi.hoisted(() => new Map());
vi.mock('../../services/socket', () => ({
  default: {
    connected: true,
    on: (event, fn) => handlers.set(event, fn),
    off: (event) => handlers.delete(event),
  },
}));

import { getYtDlpStatus, installYtDlp, updateYtDlp } from '../../services/apiVideoDownload.js';
import toast from '../ui/Toast';

const STALE = {
  installed: true, version: '2026.07.04', latestVersion: '2026.08.19',
  updateAvailable: true, canUpdate: true, method: 'brew', methodLabel: 'Homebrew',
  blockedReason: null, downloadUrl: 'https://example.com/install',
};

describe('YtDlpUpdateCard', () => {
  beforeEach(() => { vi.clearAllMocks(); handlers.clear(); });

  it('names the installed and available versions when yt-dlp is stale', async () => {
    getYtDlpStatus.mockResolvedValue(STALE);
    render(<YtDlpUpdateCard />);
    expect(await screen.findByText(/yt-dlp 2026\.07\.04 — 2026\.08\.19 is available/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /update yt-dlp/i })).toBeInTheDocument();
  });

  it('restores an active update and refreshes the installed version after socket completion', async () => {
    const frame = { jobId: 'update-job', startedAt: '2026-11-03T21:00:00Z', sequence: 1, event: 'progress', message: 'Updating from Homebrew' };
    getYtDlpStatus.mockResolvedValue({ ...STALE, job: { id: frame.jobId, lines: [frame] } });
    render(<YtDlpUpdateCard />);
    expect(await screen.findByText(frame.message)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Updating…' })).toBeDisabled();
    expect(toast.success).not.toHaveBeenCalled();

    const terminal = { ...frame, sequence: 2, event: 'complete', message: 'yt-dlp update completed' };
    getYtDlpStatus.mockResolvedValue({ ...STALE, version: '2026.08.19', updateAvailable: false, job: null, lastJob: { id: frame.jobId, lines: [frame, terminal] } });
    await act(async () => {
      handlers.get('ytdlp:update')(terminal);
      handlers.get('software:changed')({ reason: 'yt-dlp' });
    });
    expect(toast.success).toHaveBeenCalledWith(terminal.message);
    expect(await screen.findByText('yt-dlp 2026.08.19')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /update yt-dlp/i })).toBeEnabled();
  });

  it('stays busy after 202 and reports a later refusal from the job', async () => {
    getYtDlpStatus.mockResolvedValue(STALE);
    updateYtDlp.mockImplementation(async () => {
      getYtDlpStatus.mockResolvedValue({ ...STALE, job: { id: 'update-job', lines: [] } });
      return { started: true, jobId: 'update-job' };
    });

    render(<YtDlpUpdateCard />);
    await userEvent.click(await screen.findByRole('button', { name: /update yt-dlp/i }));
    expect(await screen.findByRole('button', { name: 'Updating…' })).toBeDisabled();
    expect(toast.success).not.toHaveBeenCalled();
    const message = 'yt-dlp is pinned in Homebrew.';
    getYtDlpStatus.mockResolvedValue({ ...STALE, job: null });
    await act(async () => {
      handlers.get('ytdlp:update')({ jobId: 'update-job', sequence: 1, event: 'error', message });
      handlers.get('software:changed')({ reason: 'yt-dlp' });
    });
    expect(toast.error).toHaveBeenCalledWith(message);
    expect(await screen.findByRole('button', { name: /update yt-dlp/i })).toBeEnabled();
  });

  // A blocked install (pinned formula, unlinked keg) must not offer a button
  // that cannot work — the reason replaces it.
  it('shows the blocking reason and no update button when PortOS may not update', async () => {
    getYtDlpStatus.mockResolvedValue({ ...STALE, canUpdate: false, blockedReason: 'yt-dlp is pinned in Homebrew.' });
    render(<YtDlpUpdateCard />);
    expect(await screen.findByText('yt-dlp is pinned in Homebrew.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /update yt-dlp/i })).not.toBeInTheDocument();
  });

  it('installs on click and shows the installed version without a page reload', async () => {
    getYtDlpStatus
      .mockResolvedValueOnce({ installed: false, canInstall: true })
      .mockResolvedValue({ ...STALE, version: '2026.08.19', updateAvailable: false });
    installYtDlp.mockResolvedValue({ started: true, jobId: 'install-job' });

    render(<YtDlpUpdateCard />);
    await userEvent.click(await screen.findByRole('button', { name: 'Install yt-dlp' }));

    expect(await screen.findByText('yt-dlp 2026.08.19')).toBeInTheDocument();
    expect(installYtDlp).toHaveBeenCalledExactlyOnceWith({ silent: true });
    expect(updateYtDlp).not.toHaveBeenCalled();
  });

  it('points at install instructions when yt-dlp is missing entirely', async () => {
    getYtDlpStatus.mockResolvedValue({
      installed: false, version: null, canUpdate: false,
      blockedReason: 'yt-dlp is not on PATH.', downloadUrl: 'https://example.com/install',
    });
    render(<YtDlpUpdateCard />);
    expect(await screen.findByText(/yt-dlp is not installed/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /install instructions/i })).toHaveAttribute('href', 'https://example.com/install');
  });

  it('renders nothing while the status is unknown rather than claiming yt-dlp is missing', async () => {
    getYtDlpStatus.mockRejectedValue(new Error('offline'));
    const { container } = render(<YtDlpUpdateCard />);
    await waitFor(() => expect(getYtDlpStatus).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });
});
