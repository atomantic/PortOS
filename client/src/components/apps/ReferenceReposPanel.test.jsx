import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render as baseRender, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate } from '../../lib/router/index.js';

const api = vi.hoisted(() => ({
  listReferenceRepos: vi.fn(),
  getAppWorkTracker: vi.fn(),
  checkReferenceRepo: vi.fn(),
  updateReferenceRepo: vi.fn(),
  deleteReferenceRepo: vi.fn(),
  markReferenceRepoReviewed: vi.fn(),
}));

vi.mock('../../services/apiReferenceRepos.js', () => ({
  listReferenceRepos: api.listReferenceRepos,
  checkReferenceRepo: api.checkReferenceRepo,
  updateReferenceRepo: api.updateReferenceRepo,
  deleteReferenceRepo: api.deleteReferenceRepo,
  markReferenceRepoReviewed: api.markReferenceRepoReviewed,
}));
vi.mock('../../services/apiApps.js', () => ({ getAppWorkTracker: api.getAppWorkTracker }));
vi.mock('../ui/Toast');

import ReferenceReposPanel from './ReferenceReposPanel';
import toast from '../ui/Toast';

const render = (ui) => baseRender(ui, { wrapper: MemoryRouter });

const reference = {
  id: 'ref-1',
  name: 'Example upstream',
  repoUrl: 'https://example.com/upstream.git',
  branch: 'main',
  status: 'stale',
  lastError: 'git fetch failed',
  lastCheckedAt: '2026-08-16T00:00:00.000Z',
  lastReviewedSha: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  api.listReferenceRepos.mockResolvedValue({ referenceRepos: [reference] });
  api.getAppWorkTracker.mockResolvedValue({ resolved: 'github' });
  api.checkReferenceRepo.mockResolvedValue({
    schemaVersion: 1,
    fetchedAt: '2026-08-15T00:00:00.000Z',
    head: 'a'.repeat(40),
    commitCount: 1,
    commits: [{ sha: 'a'.repeat(40), author: 'Alice', date: '2026-08-15T00:00:00.000Z', subject: 'saved commit' }],
    stale: true,
    staleAgeMs: 86_400_000,
    error: { code: 'REFERENCE_REPO_GIT_FAILED', message: 'temporary outage' },
  });
});

afterEach(cleanup);

describe('ReferenceReposPanel stale checks', () => {
  it('renders the stale state and keeps the saved snapshot visibly distinct after a failed check', async () => {
    render(<ReferenceReposPanel appId="app-1" appName="Example App" />);
    expect(await screen.findByText('stale')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /check/i }));

    const notice = await screen.findByRole('status');
    expect(notice).toHaveTextContent(/latest check failed/i);
    expect(notice).toHaveTextContent(/temporary outage/i);
    expect(notice).toHaveTextContent(/1d 0h old/i);
    expect(notice).toHaveTextContent(/retry before marking this reference reviewed/i);
    await waitFor(() => expect(api.checkReferenceRepo).toHaveBeenCalledWith('app-1', 'ref-1', { silent: true }));
  });
});

describe('ReferenceReposPanel unsaved forms', () => {
  const OtherTab = () => {
    const navigate = useNavigate();
    return <button type="button" onClick={() => navigate('/other')}>{useLocation().pathname}</button>;
  };

  it('keeps two open edits apart and asks before another tab drops them', async () => {
    api.listReferenceRepos.mockResolvedValue({ referenceRepos: [reference, { ...reference, id: 'ref-2', name: 'Second upstream' }] });
    render(<><OtherTab /><ReferenceReposPanel appId="app-1" appName="Example App" /></>);
    const [first, second] = await screen.findAllByRole('button', { name: 'Edit reference' });
    fireEvent.click(first);
    fireEvent.change(screen.getByLabelText('Repo notes'), { target: { value: 'Watch the parser' } });
    fireEvent.click(second);
    expect(screen.getAllByLabelText('Repo notes')[0]).toHaveValue('Watch the parser');

    fireEvent.click(screen.getByRole('button', { name: '/' }));
    expect(await screen.findByText('Discard your unsaved reference changes?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(await screen.findByRole('button', { name: '/other' })).toBeInTheDocument();
  });
});

describe('ReferenceReposPanel mutations apply in place', () => {
  it('applies the saved notes record without re-listing', async () => {
    api.updateReferenceRepo.mockResolvedValue({ ...reference, notes: 'Watch the parser' });
    render(<ReferenceReposPanel appId="app-1" appName="Example App" />);
    await screen.findByText('Example upstream');
    fireEvent.click(screen.getByRole('button', { name: 'Edit reference' }));
    fireEvent.change(screen.getByLabelText('Repo notes'), { target: { value: 'Watch the parser' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByLabelText('Repo notes')).toBeNull());
    expect(screen.getByText('Watch the parser')).toBeInTheDocument();
    expect(api.listReferenceRepos).toHaveBeenCalledTimes(1);
  });

  it('keeps a rejected edit open, then saves name, URL and branch', async () => {
    const draft = { name: 'Renamed', repoUrl: 'https://example.com/fixed.git', branch: 'master', notes: '' };
    api.updateReferenceRepo
      .mockRejectedValueOnce(new Error('branch is not a valid git branch name'))
      .mockResolvedValue({ ...reference, ...draft });
    render(<ReferenceReposPanel appId="app-1" appName="Example App" />);
    await screen.findByText('Example upstream');
    fireEvent.click(screen.getByRole('button', { name: 'Edit reference' }));
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: draft.name } });
    fireEvent.change(screen.getByLabelText('Repo URL or local path'), { target: { value: draft.repoUrl } });
    fireEvent.change(screen.getByLabelText('Branch'), { target: { value: draft.branch } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('branch is not a valid git branch name'));
    expect(screen.getByLabelText('Branch')).toHaveValue('master');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByLabelText('Branch')).toBeNull());
    expect(api.updateReferenceRepo).toHaveBeenLastCalledWith('app-1', 'ref-1', draft, { silent: true });
    expect(screen.getByText('Renamed')).toBeInTheDocument();
  });

  it('confirms removal inline, then drops the row without re-listing', async () => {
    api.deleteReferenceRepo.mockResolvedValue({ ok: true });
    render(<ReferenceReposPanel appId="app-1" appName="Example App" />);
    await screen.findByText('Example upstream');
    fireEvent.click(screen.getByRole('button', { name: 'Remove this reference' }));
    expect(api.deleteReferenceRepo).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(api.deleteReferenceRepo).toHaveBeenCalledWith('app-1', 'ref-1', { silent: true }));
    await waitFor(() => expect(screen.queryByText('Example upstream')).toBeNull());
    expect(api.listReferenceRepos).toHaveBeenCalledTimes(1);
  });
});

describe('ReferenceReposPanel saved check results', () => {
  it('offers Mark reviewed from a scheduled check without pressing Check', async () => {
    const head = 'b'.repeat(40);
    const checked = {
      ...reference,
      status: 'ok',
      lastKnownGoodSnapshot: {
        fetchedAt: '2026-08-15T00:00:00.000Z', head, commitCount: 1,
        commits: [{ sha: head, author: 'Alice', date: '2026-08-15T00:00:00.000Z', subject: 'scheduled commit' }],
      },
    };
    api.listReferenceRepos.mockResolvedValue({ referenceRepos: [checked] });
    api.markReferenceRepoReviewed.mockResolvedValue({ ...checked, lastReviewedSha: head });
    render(<ReferenceReposPanel appId="app-1" appName="Example App" />);

    fireEvent.click(await screen.findByRole('button', { name: /mark reviewed/i }));

    await waitFor(() => expect(screen.queryByRole('button', { name: /mark reviewed/i })).not.toBeInTheDocument());
    expect(screen.queryByText('1 new')).not.toBeInTheDocument();
    expect(api.markReferenceRepoReviewed).toHaveBeenCalledWith('app-1', 'ref-1', head, { silent: true });
    expect(api.checkReferenceRepo).not.toHaveBeenCalled();
  });
});

describe('ReferenceReposPanel batched backlog', () => {
  const head = 'b'.repeat(40);
  const reviewHead = 'c'.repeat(40);
  const saved = (extra) => ({
    ...reference,
    status: 'ok',
    lastKnownGoodSnapshot: {
      fetchedAt: '2026-08-15T00:00:00.000Z', head, commitCount: 200, truncated: true, totalCommitCount: 230,
      commits: [{ sha: reviewHead, author: 'Alice', date: '2026-08-15T00:00:00.000Z', subject: 'batch tip' }],
      ...extra,
    },
  });
  const show = (checked) => {
    api.listReferenceRepos.mockResolvedValue({ referenceRepos: [checked] });
    render(<ReferenceReposPanel appId="app-1" appName="Example App" />);
  };

  it('shows the batch size against the total and pins the listed batch', async () => {
    const checked = saved({ reviewHead });
    api.markReferenceRepoReviewed.mockResolvedValue({ ...checked, lastReviewedSha: reviewHead });
    show(checked);

    expect(await screen.findByText('200 of 230 new')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /mark reviewed/i }));

    await waitFor(() => expect(screen.queryByText('200 of 230 new')).not.toBeInTheDocument());
    expect(api.markReferenceRepoReviewed).toHaveBeenCalledWith('app-1', 'ref-1', reviewHead, { silent: true });
  });

  it('offers no pin for a truncated result saved without a batch head', async () => {
    show(saved());
    expect(await screen.findByText('200 of 230 new')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /mark reviewed/i })).not.toBeInTheDocument();
  });
});

describe('ReferenceReposPanel tracker destination copy', () => {
  it('describes GitHub proposals without PLAN.md slug prefixes', async () => {
    api.getAppWorkTracker.mockResolvedValue({ resolved: 'github' });
    render(<ReferenceReposPanel appId="app-1" appName="Example App" />);
    await screen.findByText('Example upstream');
    const summary = screen.getByText(/Upstream repos Example App watches/);
    expect(summary).toHaveTextContent(/records proposals as GitHub issues \(labeled reference-watch\)/);
    expect(summary).not.toHaveTextContent(/\[ref-watch-…\]/);
  });

  it('describes PLAN.md proposals with one slug-tagged prefix', async () => {
    api.getAppWorkTracker.mockResolvedValue({ resolved: 'plan' });
    render(<ReferenceReposPanel appId="app-1" appName="Example App" />);
    await screen.findByText('Example upstream');
    const summary = screen.getByText(/Upstream repos Example App watches/);
    expect(summary).toHaveTextContent(/records proposals as slug-tagged \[ref-watch-…\] checklist items in PLAN\.md/);
    expect(summary.textContent.match(/\[ref-watch-…\]/g)).toHaveLength(1);
  });

  it('describes JIRA proposals including the PLAN.md fallback', async () => {
    api.getAppWorkTracker.mockResolvedValue({ resolved: 'jira' });
    render(<ReferenceReposPanel appId="app-1" appName="Example App" />);
    await screen.findByText('Example upstream');
    const summary = screen.getByText(/Upstream repos Example App watches/);
    expect(summary).toHaveTextContent(/records proposals as JIRA tickets \(labeled reference-watch\) for the claim-issue-jira flow to pick up, or slug-tagged \[ref-watch-…\] items in PLAN\.md for \/claim \/ plan-task if JIRA credentials are unavailable/);
  });

  it('uses neutral destination wording when the work tracker is unavailable', async () => {
    api.getAppWorkTracker.mockRejectedValueOnce(new Error('offline'));
    render(<ReferenceReposPanel appId="app-1" appName="Example App" />);
    await screen.findByText('Example upstream');
    const summary = screen.getByText(/Upstream repos Example App watches/);
    expect(summary).toHaveTextContent(/records proposals in this app’s configured work tracker/);
    expect(summary).not.toHaveTextContent(/PLAN\.md/);
  });
});
