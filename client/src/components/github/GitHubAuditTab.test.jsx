import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { expectDistinctButtonNames } from '../../test/buttonNames.js';

const api = vi.hoisted(() => ({
  applyGitHubAuditSuggestion: vi.fn(),
  getGitHubAccounts: vi.fn(),
  getGitHubAudit: vi.fn(),
  getGitHubAuditChanges: vi.fn(),
  runGitHubAudit: vi.fn(),
  undoGitHubAuditChange: vi.fn(),
  updateGitHubAccount: vi.fn(),
}));

vi.mock('../../services/apiGithub.js', () => ({
  applyGitHubAuditSuggestion: api.applyGitHubAuditSuggestion,
  getGitHubAccounts: api.getGitHubAccounts,
  getGitHubAudit: api.getGitHubAudit,
  getGitHubAuditChanges: api.getGitHubAuditChanges,
  runGitHubAudit: api.runGitHubAudit,
  undoGitHubAuditChange: api.undoGitHubAuditChange,
  updateGitHubAccount: api.updateGitHubAccount,
}));

const GitHubAuditTab = (await import('./GitHubAuditTab')).default;

const account = { id: 'acct-1', label: 'Work', auditReport: false };
const audit = {
  windowDays: 30, ranAt: new Date().toISOString(), watchedListed: true,
  summary: { total: 12, repos: 3, acted: 4, handled: 2 }, suggestions: [],
};
const change = {
  id: 7, kind: 'unwatch', repo: 'example/noisy', threadCount: null, accountLabel: 'Work', appliedAt: new Date().toISOString(), undone: false,
};

const renderTab = () => render(<MemoryRouter><GitHubAuditTab /></MemoryRouter>);

describe('GitHubAuditTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.getGitHubAccounts.mockResolvedValue([account]);
  });

  it('shows a failed applied-changes read as an error with Retry, keeping Undo reachable', async () => {
    api.getGitHubAudit.mockResolvedValue({ audit: null });
    api.getGitHubAuditChanges.mockRejectedValueOnce(new Error('offline'));
    renderTab();

    expect(await screen.findByText(/Could not load applied changes/)).toBeTruthy();
    expect(screen.queryByText('None yet.')).toBeNull();

    api.getGitHubAuditChanges.mockResolvedValue({ changes: [change] });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByText('example/noisy')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Undo/ })).toBeTruthy();
    expect(screen.queryByText(/Could not load applied changes/)).toBeNull();
  });

  it('shows a failed stored-audit read as an error with Retry, not as "no audit yet"', async () => {
    api.getGitHubAuditChanges.mockResolvedValue({ changes: [] });
    api.getGitHubAudit.mockRejectedValueOnce(new Error('offline'));
    renderTab();

    expect(await screen.findByText(/Could not load the last audit/)).toBeTruthy();
    expect(screen.queryByText(/No audit since PortOS started/)).toBeNull();

    let resolveRetry;
    api.getGitHubAudit.mockReturnValueOnce(new Promise((resolve) => { resolveRetry = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    // An in-flight read is neither an error nor "no audit yet".
    expect(await screen.findByText('Loading the last audit…')).toBeTruthy();
    expect(screen.queryByText(/No audit since PortOS started/)).toBeNull();

    await act(async () => { resolveRetry({ audit }); });
    expect(await screen.findByText(/12 notifications in 3 repos/)).toBeTruthy();
    expect(screen.queryByText(/Could not load the last audit/)).toBeNull();
  });

  it('names every suggestion and change button, and announces a finished audit, an applied suggestion and an undo', async () => {
    const suggestion = (repo) => ({ id: `unwatch:${repo}`, kind: 'unwatch', repo, stats: { total: 4, acted: 0, handled: 0 }, apply: true, applied: false });
    api.getGitHubAudit.mockResolvedValue({ audit: null });
    api.getGitHubAuditChanges.mockResolvedValue({ changes: [change, { ...change, id: 8, kind: 'mute-handled', threadCount: 2 }] });
    api.runGitHubAudit.mockResolvedValue({ audit: { ...audit, suggestions: [suggestion('example/loud'), suggestion('example/busy')] } });
    api.applyGitHubAuditSuggestion.mockResolvedValue({ id: 9 });
    api.undoGitHubAuditChange.mockResolvedValue({ id: 7, undone: true });
    renderTab();
    await screen.findByText(/No audit since PortOS started/);
    const [region] = screen.getAllByRole('status');

    fireEvent.click(screen.getByRole('button', { name: 'Run audit' }));
    expect(await screen.findByRole('heading', { level: 2, name: 'Unwatch example/loud' })).toBeInTheDocument();
    expect(region).toHaveTextContent('Audit finished. Last 30 days: 12 notifications in 3 repos · 4 you acted on · 2 handled by PortOS');
    expect(screen.getByRole('button', { name: 'Skip: Unwatch example/busy' })).toBeInTheDocument();
    expectDistinctButtonNames();

    fireEvent.click(screen.getByRole('button', { name: 'Apply: Unwatch example/loud' }));
    await waitFor(() => expect(region).toHaveTextContent('Applied: Unwatch example/loud'));
    fireEvent.click(await screen.findByRole('button', { name: 'Undo: Unwatched example/noisy' }));
    await waitFor(() => expect(region).toHaveTextContent('Undone: Unwatched example/noisy'));
    expect(api.undoGitHubAuditChange).toHaveBeenCalledWith(7);
  });
});
