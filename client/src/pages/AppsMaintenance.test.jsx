import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from '../lib/router/index.js';

const APPS = [
  { id: 'app-alpha', name: 'Alpha' },
  { id: 'app-beta', name: 'Beta' },
  { id: 'app-gamma', name: 'Gamma' },
  { id: 'app-delta', name: 'Delta' },
];

const appsState = vi.hoisted(() => ({ current: null }));
vi.mock('../hooks/useSidebarApps', () => ({ useSidebarAppsState: () => appsState.current }));

const api = vi.hoisted(() => ({
  getAppIssues: vi.fn(),
  getAppPullRequests: vi.fn(),
}));
vi.mock('../services/apiApps.js', () => api);

const { default: AppsMaintenance } = await import('./AppsMaintenance.jsx');

const issue = (number, title, extra = {}) => ({
  number, title, url: `https://example.com/issues/${number}`, labels: [], assignees: [], author: 'someone',
  updatedAt: '2026-01-01T00:00:00Z', ...extra,
});

function renderAt(path) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/apps/issues" element={<AppsMaintenance />} />
        <Route path="/apps/pull-requests" element={<AppsMaintenance />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  appsState.current = { apps: APPS, loaded: true, error: null, refetch: vi.fn() };
  api.getAppIssues.mockReset().mockImplementation((id) => {
    if (id === 'app-alpha') return Promise.resolve({ forge: 'github', reason: 'ok', transient: false, issues: [issue(1, 'Older bug'), issue(2, 'Newer bug', { updatedAt: '2026-02-01T00:00:00Z', labels: [{ name: 'bug' }] })] });
    if (id === 'app-beta') return Promise.resolve({ forge: 'github', reason: 'gh-unauthenticated', transient: true, headline: 'GitHub CLI is not signed in', remedy: 'run gh auth login', issues: [] });
    if (id === 'app-gamma') return Promise.resolve({ forge: null, reason: 'no-repo-path', transient: false, issues: [] });
    return Promise.reject(new Error('Server unavailable'));
  });
  api.getAppPullRequests.mockReset().mockImplementation((id) => Promise.resolve(id === 'app-beta'
    ? { forge: 'gitlab', reason: 'ok', transient: false, pullRequests: [{ number: 7, title: 'Add widget', url: 'https://example.com/mr/7', isDraft: true, checks: [{ status: 'FAILURE' }], author: 'dev' }] }
    : { forge: 'github', reason: 'no-open-pull-requests', transient: false, pullRequests: [] }));
});

describe('AppsMaintenance', () => {
  it('lists every app’s open issues, newest first, with failures and forge-less apps kept apart', async () => {
    renderAt('/apps/issues');

    const alpha = await screen.findByRole('region', { name: 'Alpha' });
    const titles = within(alpha).getAllByRole('link').map(link => link.textContent);
    expect(titles).toEqual(['Alpha2', 'Newer bug', 'Older bug']);
    expect(within(alpha).getByRole('link', { name: /^Alpha/ })).toHaveAttribute('href', '/apps/app-alpha/issues');
    expect(within(alpha).getByText('bug')).toBeInTheDocument();

    expect(await screen.findByText(/GitHub CLI is not signed in — run gh auth login/)).toBeInTheDocument();
    expect(screen.getByText(/Server unavailable/)).toBeInTheDocument();
    expect(screen.getByText(/Not listed: Gamma \(no repo\)/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('tab', { name: /Pull Requests/ })).toHaveTextContent('1'));
  });

  it('retries one failed app without reloading the rest', async () => {
    renderAt('/apps/issues');
    await screen.findByText(/Server unavailable/);
    const callsBefore = api.getAppIssues.mock.calls.length;
    api.getAppIssues.mockImplementationOnce(() => Promise.resolve({ forge: 'github', reason: 'ok', transient: false, issues: [issue(9, 'Recovered')] }));

    const deltaRow = screen.getByText(/Server unavailable/).closest('div.flex');
    await userEvent.click(within(deltaRow).getByRole('button', { name: 'Retry' }));

    expect(await screen.findByRole('region', { name: 'Delta' })).toHaveTextContent('Recovered');
    expect(api.getAppIssues.mock.calls.slice(callsBefore).map(([id]) => id)).toEqual(['app-delta']);
  });

  it('shows open PRs/MRs with draft and check status, and filters by search', async () => {
    renderAt('/apps/pull-requests');
    const beta = await screen.findByRole('region', { name: 'Beta' });
    expect(within(beta).getByRole('link', { name: /^Beta/ })).toHaveAttribute('href', '/apps/app-beta/pull-requests');
    expect(within(beta).getByText('Draft')).toBeInTheDocument();
    expect(within(beta).getByText('Checks failing')).toBeInTheDocument();

    await userEvent.type(screen.getByRole('searchbox', { name: /Search pull requests/ }), 'nothing-matches');
    expect(screen.queryByRole('region', { name: 'Beta' })).not.toBeInTheDocument();
    expect(screen.getByText(/No pull requests match/)).toBeInTheDocument();
  });

  it('waits for the app list instead of claiming there are no apps', () => {
    appsState.current = { apps: [], loaded: false, error: null, refetch: vi.fn() };
    renderAt('/apps/issues');
    expect(screen.getAllByText('Loading apps').length).toBeGreaterThan(0);
    expect(screen.queryByText(/No managed apps/)).not.toBeInTheDocument();
    expect(screen.queryByText(/No open issues/)).not.toBeInTheDocument();
  });
});
