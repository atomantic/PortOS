import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from '../lib/router/index.js';

const api = {
  getXAccounts: vi.fn(),
  getXSaved: vi.fn(),
  updateXSavedWatch: vi.fn(),
  getXPosts: vi.fn(),
  getXGrowth: vi.fn(),
  addXObservation: vi.fn(),
  getXDrafts: vi.fn(),
  createXAccount: vi.fn(),
  updateXAccount: vi.fn(),
  deleteXAccount: vi.fn(),
  syncXAccount: vi.fn(),
  openXAccountDestination: vi.fn(),
  createXDraft: vi.fn(),
  updateXDraft: vi.fn(),
  linkXDraft: vi.fn(),
  deleteXDraft: vi.fn(),
  reviewXDraft: vi.fn(),
  openXDraft: vi.fn(),
};
vi.mock('../services/apiX.js', () => ({
  getXAccounts: api.getXAccounts,
  getXSaved: api.getXSaved,
  updateXSavedWatch: api.updateXSavedWatch,
  getXPosts: api.getXPosts,
  getXGrowth: api.getXGrowth,
  addXObservation: api.addXObservation,
  getXDrafts: api.getXDrafts,
  createXAccount: api.createXAccount,
  updateXAccount: api.updateXAccount,
  deleteXAccount: api.deleteXAccount,
  syncXAccount: api.syncXAccount,
  openXAccountDestination: api.openXAccountDestination,
  createXDraft: api.createXDraft,
  updateXDraft: api.updateXDraft,
  linkXDraft: api.linkXDraft,
  deleteXDraft: api.deleteXDraft,
  reviewXDraft: api.reviewXDraft,
  openXDraft: api.openXDraft,
}));

vi.mock('../services/apiMoodBoard.js', () => ({ listMoodBoardNames: vi.fn().mockResolvedValue([]) }));

const socket = vi.hoisted(() => ({ on: vi.fn(), off: vi.fn() }));
vi.mock('../services/socket', () => ({ default: socket }));

const { default: XPage } = await import('./X.jsx');

const account = {
  id: '00000000-0000-4000-8000-000000000001',
  label: 'Personal X',
  username: 'example_user',
  enabled: true,
  notes: '',
  profileSnapshot: {
    profile: { followers: 1296, following: 1777, postCount: 7473 },
    diagnostics: {
      profilePublic: true,
      appearsInPeopleSearch: true,
      recentPostsInLatestSearch: true,
      latestSearchPostCount: 2,
    },
  },
  lastSyncAt: '2026-08-05T12:00:00.000Z',
  lastError: '',
};

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{`${location.pathname}${location.search}`}</div>;
}

function renderPage(path) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/x" element={<XPage />} />
        <Route path="/x/:accountId/:tab" element={<XPage />} />
      </Routes>
      <LocationProbe />
    </MemoryRouter>,
  );
}

const emptyGrowth = {
  accountId: account.id,
  originalsCount: 0,
  medianImpressions: null,
  breakouts: [],
  followerSnapshots: [],
  followerDelta: null,
  batchReview: {
    batchSize: 30,
    totalOriginals: 0,
    completedBatches: 0,
    nextBatchProgress: { count: 0, target: 30 },
    batches: [],
  },
  tagSuggestions: { pillars: [], formats: [], hookTypes: [] },
};

describe('X page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.getXAccounts.mockResolvedValue({ accounts: [account] });
    api.getXPosts.mockResolvedValue({ posts: [] });
    api.getXGrowth.mockResolvedValue(emptyGrowth);
    api.getXDrafts.mockResolvedValue({ drafts: [] });
    api.getXSaved.mockResolvedValue({ watch: { enabled: false, sources: ['like'], intervalMinutes: 30, triage: 'manual' }, posts: [] });
  });

  it('deep-links to an account and reports verified reach checks without claiming recommendation status', async () => {
    renderPage(`/x/${account.id}/health`);
    expect(await screen.findByRole('heading', { name: 'Reach diagnostics for @example_user' })).toBeInTheDocument();
    expect(screen.getByText('Public profile reachable')).toBeInTheDocument();
    expect(screen.getByText('Exact account search')).toBeInTheDocument();
    expect(screen.getByText('Recommendation eligibility')).toBeInTheDocument();
    expect(screen.getByText('Unknown')).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent(`/x/${account.id}/health`);
  });

  it('renders a failed profile read as Unknown rather than a negative verdict', async () => {
    api.getXAccounts.mockResolvedValue({ accounts: [{
      ...account,
      profileSnapshot: {
        profile: {},
        diagnostics: {
          profilePublic: null,
          appearsInPeopleSearch: null,
          recentPostsInLatestSearch: null,
          latestSearchPostCount: null,
        },
      },
      lastError: 'Could not read the X profile page, account search, Latest search — those checks are unknown, not negative. Retry the diagnostic.',
    }] });
    renderPage(`/x/${account.id}/health`);
    await screen.findByRole('heading', { name: 'Reach diagnostics for @example_user' });
    expect(screen.getAllByText('Unknown')).toHaveLength(4);
    expect(screen.queryByText('Not observed')).not.toBeInTheDocument();
    expect(screen.getByText(/Could not read the X profile page/)).toBeInTheDocument();
  });

  it('explains each unknown check by its own page rather than blaming the profile read', async () => {
    api.getXAccounts.mockResolvedValue({ accounts: [{
      ...account,
      profileSnapshot: {
        profile: { followers: 1 },
        diagnostics: { profilePublic: true, appearsInPeopleSearch: null, recentPostsInLatestSearch: null, latestSearchPostCount: null },
      },
    }] });
    renderPage(`/x/${account.id}/health`);
    await screen.findByRole('heading', { name: 'Reach diagnostics for @example_user' });
    expect(screen.getByText('The profile page returned the configured handle.')).toBeInTheDocument();
    expect(screen.getByText(/The account search did not render/)).toBeInTheDocument();
    expect(screen.getByText(/The Latest search did not render/)).toBeInTheDocument();
  });

  it('runs a manual diagnostic and keeps publishing out of the page workflow', async () => {
    const user = userEvent.setup();
    api.syncXAccount.mockResolvedValue({ account: { ...account, lastSyncAt: '2026-08-05T13:00:00.000Z' }, posts: [], ingested: 2 });
    renderPage(`/x/${account.id}/health`);
    await screen.findByRole('heading', { name: 'Reach diagnostics for @example_user' });
    await user.click(screen.getByRole('button', { name: 'Run diagnostic' }));
    await waitFor(() => expect(api.syncXAccount).toHaveBeenCalledWith(account.id, { silent: true }));
    expect(screen.queryByRole('button', { name: /publish/i })).not.toBeInTheDocument();
    expect(screen.getByText(/Diagnostic complete/)).toBeInTheDocument();
  });

  it('links the tab to sign in on when the diagnostic finds X signed out', async () => {
    const user = userEvent.setup();
    api.syncXAccount.mockRejectedValue(Object.assign(new Error('Sign in to X in the PortOS browser'), { context: { livePath: '/browser/live/TAB1' } }));
    renderPage(`/x/${account.id}/health`);
    await user.click(await screen.findByRole('button', { name: 'Run diagnostic' }));
    expect(await screen.findByText(/Sign in to X in the PortOS browser/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open the tab' })).toHaveAttribute('href', '/browser/live/TAB1');
  });

  it('opens the account editor from the accounts index with an id-backed URL', async () => {
    const user = userEvent.setup();
    renderPage('/x');
    await user.click(await screen.findByRole('tab', { name: 'Accounts & safety' }));
    expect(await screen.findByRole('heading', { name: 'Settings for @example_user' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    expect(await screen.findByRole('heading', { name: 'Edit X account' })).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent(`/x/${account.id}/accounts?xAccount=edit`);
  });

  it('offers one Add account control when no accounts exist and the header switcher once they do', async () => {
    api.getXAccounts.mockResolvedValueOnce({ accounts: [] });
    const first = renderPage('/x');
    await screen.findByRole('heading', { name: 'X accounts' });
    expect(screen.getAllByRole('button', { name: 'Add account' })).toHaveLength(1);
    expect(screen.queryByLabelText('X account in scope')).not.toBeInTheDocument();
    first.unmount();

    renderPage('/x');
    await screen.findByRole('heading', { name: 'Reach diagnostics for @example_user' });
    expect(screen.queryByRole('button', { name: 'Add account' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('X account in scope')).toHaveValue(account.id);
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(`/x/${account.id}/health`));
  });

  it('prefers the enabled account on /x and opens Likes & bookmarks without a preliminary switch', async () => {
    const user = userEvent.setup();
    const disabled = { ...account, id: 'disabled-account', username: 'disabled_user', enabled: false };
    api.getXAccounts.mockResolvedValue({ accounts: [disabled, account] });
    renderPage('/x');
    await screen.findByRole('heading', { name: 'Reach diagnostics for @example_user' });
    expect(screen.getByLabelText('X account in scope')).toHaveValue(account.id);
    expect(screen.getByText(/does not sign you into a different X account/)).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'Likes & bookmarks' }));
    expect(await screen.findByRole('heading', { name: /Act on what @example_user likes/ })).toBeInTheDocument();
    expect(api.getXSaved).toHaveBeenCalledExactlyOnceWith(account.id, { state: 'pending' }, { silent: true, signal: expect.any(AbortSignal) });
    expect(api.getXPosts).not.toHaveBeenCalledWith(disabled.id, expect.anything());
  });

  it('preserves the saved tab across account switches and writes only the selected account watch', async () => {
    const user = userEvent.setup();
    const second = { ...account, id: 'second', username: 'second_user', label: 'Other X' };
    const watch = { enabled: false, sources: ['like'], intervalMinutes: 30, triage: 'manual' };
    api.getXAccounts.mockResolvedValue({ accounts: [account, second] });
    api.getXSaved.mockImplementation(async (id) => ({ watch: { ...watch, enabled: id === account.id }, posts: [] }));
    api.updateXSavedWatch.mockResolvedValue({ ...watch, enabled: true });
    renderPage(`/x/${account.id}/saved`);
    expect(await screen.findByRole('checkbox', { name: 'Watch automatically' })).toBeChecked();
    await user.selectOptions(screen.getByLabelText('X account in scope'), second.id);
    expect(await screen.findByRole('heading', { name: /Act on what @second_user likes/ })).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('/x/second/saved');
    expect(screen.getByRole('checkbox', { name: 'Watch automatically' })).not.toBeChecked();
    await user.click(screen.getByRole('checkbox', { name: 'Watch automatically' }));
    expect(api.updateXSavedWatch).toHaveBeenCalledExactlyOnceWith(second.id, { enabled: true }, { silent: true });
    expect(api.openXAccountDestination).not.toHaveBeenCalled();
  });

  it('renders a not-found fallback for stale account URLs', async () => {
    renderPage('/x/00000000-0000-4000-8000-000000000099/health');
    expect(await screen.findByText(/This X account was not found/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Return to accounts.' })).toBeInTheDocument();
  });

  it('offers re-submit instead of compose for an approval older than 24h, and compose for a fresh one', async () => {
    const hoursAgo = (h) => new Date(Date.now() - h * 3600_000).toISOString();
    const base = { accountId: account.id, updatedAt: hoursAgo(1), state: 'approved' };
    api.getXDrafts.mockResolvedValue({ drafts: [
      { ...base, id: 'stale', body: 'stale body', approvedAt: hoursAgo(25) },
      { ...base, id: 'fresh', body: 'fresh body', approvedAt: hoursAgo(1) },
    ] });
    api.reviewXDraft.mockResolvedValue({ draft: { ...base, id: 'stale', body: 'stale body', state: 'pending_review', approvedAt: null } });

    renderPage(`/x/${account.id}/drafts`);
    await screen.findByText('stale body');

    expect(screen.getAllByRole('button', { name: /Open compose in X/ })).toHaveLength(1);
    expect(screen.getByText('Approval expired')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Re-submit for review' }));
    expect(api.reviewXDraft).toHaveBeenCalledWith('stale', { state: 'pending_review' }, { silent: true });
  });

  it.each(['draft', 'rejected'])('edits a %s draft inline and submits the saved revision for review', async (state) => {
    const user = userEvent.setup();
    const draft = { id: 'draft-one', accountId: account.id, body: 'Original text', state, reviewNote: 'Please revise.' };
    const revised = { ...draft, body: 'Revised text', state: 'draft', reviewNote: '' };
    api.getXDrafts.mockResolvedValue({ drafts: [draft] });
    api.updateXDraft.mockResolvedValueOnce(revised);
    api.reviewXDraft.mockResolvedValueOnce({ ...revised, state: 'pending_review' });

    renderPage(`/x/${account.id}/drafts`);
    await screen.findByText('Original text');
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    const editor = screen.getByRole('textbox', { name: 'Edit draft text' });
    expect(editor).toHaveValue('Original text');
    await user.clear(editor);
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
    await user.type(editor, 'Revised text');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    expect(api.updateXDraft).toHaveBeenCalledWith(draft.id, { body: 'Revised text' }, { silent: true });
    expect(await screen.findByText('Revised text')).toBeInTheDocument();
    expect(screen.queryByText('Please revise.')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Submit for review' }));
    expect(api.reviewXDraft).toHaveBeenCalledWith(draft.id, { state: 'pending_review' }, { silent: true });
    expect(await screen.findByText('Awaiting review')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();
  });

  it('cancels deletion locally, then removes only the confirmed draft', async () => {
    const user = userEvent.setup();
    api.getXDrafts.mockResolvedValue({ drafts: [
      { id: 'draft-one', accountId: account.id, body: 'Delete me', state: 'draft' },
      { id: 'draft-two', accountId: account.id, body: 'Keep me', state: 'draft' },
    ] });
    api.deleteXDraft.mockResolvedValueOnce(undefined);

    renderPage(`/x/${account.id}/drafts`);
    const card = within((await screen.findByText('Delete me')).closest('article'));
    await user.click(card.getByRole('button', { name: 'Delete' }));
    const confirmation = card.getByRole('group', { name: 'Delete this local draft?' });
    await user.click(within(confirmation).getByRole('button', { name: 'Cancel' }));
    expect(api.deleteXDraft).not.toHaveBeenCalled();
    expect(card.getByText('Delete me')).toBeInTheDocument();

    await user.click(card.getByRole('button', { name: 'Delete' }));
    await user.click(within(card.getByRole('group', { name: 'Delete this local draft?' })).getByRole('button', { name: 'Delete' }));
    expect(api.deleteXDraft).toHaveBeenCalledWith('draft-one', { silent: true });
    await waitFor(() => expect(screen.queryByText('Delete me')).not.toBeInTheDocument());
    expect(screen.getByText('Keep me')).toBeInTheDocument();
    expect(api.getXDrafts).toHaveBeenCalledTimes(1);
  });

  it('keeps the card mounted when a deletion socket update arrives before its response', async () => {
    const draft = { id: 'draft-one', accountId: account.id, body: 'Keep until confirmed', state: 'rejected' };
    api.getXDrafts.mockResolvedValueOnce({ drafts: [draft] }).mockResolvedValueOnce({ drafts: [] });
    let finishDelete;
    api.deleteXDraft.mockReturnValueOnce(new Promise((resolve) => { finishDelete = resolve; }));

    renderPage(`/x/${account.id}/drafts`);
    await screen.findByText(draft.body);
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await userEvent.click(within(screen.getByRole('group', { name: 'Delete this local draft?' })).getByRole('button', { name: 'Delete' }));

    const onChanged = socket.on.mock.calls.find(([event]) => event === 'x:changed')[1];
    await act(async () => { onChanged({ accountId: account.id }); });
    expect(screen.getByText(draft.body)).toBeInTheDocument();
    await act(async () => { finishDelete(); });
    await waitFor(() => expect(screen.queryByText(draft.body)).not.toBeInTheDocument());
    expect(screen.getByText(`No drafts for @${account.username}.`)).toBeInTheDocument();
  });

  it('displays a loading spinner in the draft queue while drafts are loading', async () => {
    let resolveDrafts;
    const draftsPromise = new Promise((resolve) => {
      resolveDrafts = resolve;
    });
    api.getXDrafts.mockReturnValueOnce(draftsPromise);

    renderPage(`/x/${account.id}/drafts`);
    await screen.findByRole('heading', { name: 'Draft queue' });

    expect(screen.getByLabelText('Loading drafts…')).toBeInTheDocument();
    expect(screen.queryByText(`No drafts for @${account.username}.`)).not.toBeInTheDocument();

    await act(async () => { resolveDrafts({ drafts: [] }); });

    expect(await screen.findByText(`No drafts for @${account.username}.`)).toBeInTheDocument();
    expect(screen.queryByLabelText('Loading drafts…')).not.toBeInTheDocument();
  });
  it('retries account reads without showing an empty or missing account', async () => {
    const user = userEvent.setup();
    api.getXAccounts.mockRejectedValueOnce(new Error('Accounts unavailable'));
    renderPage(`/x/${account.id}/health`);
    expect(await screen.findByRole('alert')).toHaveTextContent('Accounts unavailable');
    expect(screen.queryByText(/This X account was not found/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Add an X account to begin/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry accounts' }));
    expect(await screen.findByRole('heading', { name: 'Reach diagnostics for @example_user' })).toBeInTheDocument();
  });

  it('keeps failed posts distinct from zero and retries only posts after an unrelated action', async () => {
    const user = userEvent.setup();
    api.getXPosts.mockRejectedValueOnce(new Error('Posts unavailable')).mockResolvedValue({ posts: [{ id: 'post-one', body: 'Recovered captured post' }] });
    api.openXAccountDestination.mockResolvedValue({});
    renderPage(`/x/${account.id}/health`);
    await screen.findByRole('heading', { name: 'Reach diagnostics for @example_user' });
    await waitFor(() => expect(api.getXPosts).toHaveBeenCalledTimes(1));
    expect(screen.getByText('Captured posts').parentElement).toHaveTextContent('—');
    await user.click(screen.getByRole('tab', { name: 'Posts' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Posts unavailable');
    expect(screen.queryByText(/No captured posts yet/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'Reach & health' }));
    await user.click(screen.getByRole('button', { name: 'Open profile' }));
    await screen.findByText(/Opened the requested X page/);
    await user.click(screen.getByRole('tab', { name: 'Posts' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Posts unavailable');
    await user.click(screen.getByRole('button', { name: 'Retry posts' }));
    expect(await screen.findByText('Recovered captured post')).toBeInTheDocument();
    expect(api.getXDrafts).toHaveBeenCalledTimes(1);
    expect(api.syncXAccount).not.toHaveBeenCalled();
  });

  it('reloads accounts always and the selected drafts only for a matching or omitted x:changed accountId', async () => {
    const { unmount } = renderPage(`/x/${account.id}/drafts`);
    expect(await screen.findByText(/No drafts for/)).toBeInTheDocument();
    const [, onChanged] = socket.on.mock.calls.find(([name]) => name === 'x:changed');
    api.getXDrafts.mockResolvedValue({ drafts: [{ id: 'submitted', body: 'Submitted from another tab', state: 'pending_review' }] });

    await act(async () => onChanged({ accountId: 'some-other-account' }));
    expect(api.getXAccounts).toHaveBeenCalledTimes(2);
    expect(api.getXDrafts).toHaveBeenCalledTimes(1);

    await act(async () => onChanged({ accountId: account.id }));
    expect(await screen.findByText('Submitted from another tab')).toBeInTheDocument();
    expect(api.getXDrafts).toHaveBeenCalledTimes(2);
    expect(api.getXDrafts).toHaveBeenLastCalledWith(account.id, { silent: true });

    api.getXDrafts.mockResolvedValue({ drafts: [] });
    api.getXSaved.mockResolvedValue({ watch: { enabled: false, sources: ['like'], intervalMinutes: 30, triage: 'manual' }, posts: [] });
    await act(async () => onChanged());
    await waitFor(() => expect(screen.queryByText('Submitted from another tab')).not.toBeInTheDocument());
    expect(api.getXDrafts).toHaveBeenCalledTimes(3);

    unmount();
    expect(socket.off).toHaveBeenCalledWith('x:changed', onChanged);
  });

  it('keeps the accounts read error until a silent refresh succeeds and drops a superseded accounts response', async () => {
    const secondAccount = { ...account, id: 'second-account', label: 'Second X', username: 'second_user' };
    let resolveStale;
    api.getXAccounts.mockRejectedValueOnce(new Error('Accounts unavailable'));
    renderPage('/x');
    expect(await screen.findByRole('alert')).toHaveTextContent('Accounts unavailable');
    const [, onChanged] = socket.on.mock.calls.find(([name]) => name === 'x:changed');
    api.getXAccounts.mockImplementationOnce(() => new Promise((resolve) => { resolveStale = resolve; }))
      .mockResolvedValueOnce({ accounts: [secondAccount] });
    await act(async () => onChanged());
    expect(screen.getByRole('alert')).toHaveTextContent('Accounts unavailable');
    expect(screen.queryByText(/Add an X account to begin/)).not.toBeInTheDocument();
    await act(async () => onChanged());
    expect(await screen.findByRole('heading', { name: 'Reach diagnostics for @second_user' })).toBeInTheDocument();
    await act(async () => { resolveStale({ accounts: [account] }); });
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Reach diagnostics for @example_user' })).not.toBeInTheDocument());
    expect(screen.getByRole('heading', { name: 'Reach diagnostics for @second_user' })).toBeInTheDocument();
  });

  it('keeps loaded drafts on screen when a silent x:changed reload fails', async () => {
    api.getXDrafts.mockResolvedValueOnce({ drafts: [{ id: 'kept', body: 'Already loaded draft', state: 'draft' }] });
    renderPage(`/x/${account.id}/drafts`);
    expect(await screen.findByText('Already loaded draft')).toBeInTheDocument();
    const [, onChanged] = socket.on.mock.calls.find(([name]) => name === 'x:changed');
    api.getXDrafts.mockRejectedValueOnce(new Error('Drafts blip'));
    await act(async () => onChanged({ accountId: account.id }));
    expect(api.getXDrafts).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Already loaded draft')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps loaded accounts on screen when a silent x:changed accounts reload fails', async () => {
    renderPage('/x');
    expect(await screen.findByRole('heading', { name: 'Reach diagnostics for @example_user' })).toBeInTheDocument();
    const [, onChanged] = socket.on.mock.calls.find(([name]) => name === 'x:changed');
    api.getXAccounts.mockRejectedValueOnce(new Error('Accounts blip'));
    await act(async () => onChanged());
    expect(api.getXAccounts).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('heading', { name: 'Reach diagnostics for @example_user' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('drops a pending x:changed drafts reload that resolves after the account was switched', async () => {
    const user = userEvent.setup();
    const secondAccount = { ...account, id: 'second-account', username: 'second_user' };
    let resolveStale;
    api.getXAccounts.mockResolvedValue({ accounts: [account, secondAccount] });
    renderPage(`/x/${account.id}/drafts`);
    await screen.findByText(/No drafts for/);
    const [, onChanged] = socket.on.mock.calls.find(([name]) => name === 'x:changed');
    api.getXDrafts.mockImplementationOnce(() => new Promise((resolve) => { resolveStale = resolve; }))
      .mockResolvedValueOnce({ drafts: [{ id: 'second-draft', body: 'Second account draft', state: 'draft' }] });
    await act(async () => onChanged({ accountId: account.id }));
    await user.selectOptions(screen.getByLabelText('X account in scope'), secondAccount.id);
    expect(await screen.findByText('Second account draft')).toBeInTheDocument();
    await act(async () => { resolveStale({ drafts: [{ id: 'stale-draft', body: 'Stale first account draft', state: 'draft' }] }); });
    await waitFor(() => expect(screen.queryByText('Stale first account draft')).not.toBeInTheDocument());
    expect(screen.getByText('Second account draft')).toBeInTheDocument();
  });

  it('retries failed drafts independently and drops a retry superseded by an account switch', async () => {
    const user = userEvent.setup();
    const secondAccount = { ...account, id: 'second-account', username: 'second_user' };
    let resolveRetry;
    api.getXAccounts.mockResolvedValue({ accounts: [account, secondAccount] });
    api.getXDrafts.mockRejectedValueOnce(new Error('Drafts unavailable'))
      .mockResolvedValueOnce({ drafts: [{ id: 'draft-one', body: 'Recovered draft', state: 'draft' }] });
    renderPage(`/x/${account.id}/drafts`);
    expect(await screen.findByRole('alert')).toHaveTextContent('Drafts unavailable');
    expect(screen.queryByText(/No drafts for/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry drafts' }));
    expect(await screen.findByText('Recovered draft')).toBeInTheDocument();
    expect(api.getXPosts).toHaveBeenCalledTimes(1);
    // A fresh failed read on another account can be retried while navigating away.
    api.getXDrafts.mockRejectedValueOnce(new Error('Second drafts unavailable'));
    await user.selectOptions(screen.getByLabelText('X account in scope'), secondAccount.id);
    await screen.findByText('Second drafts unavailable');
    api.getXDrafts.mockImplementationOnce(() => new Promise((resolve) => { resolveRetry = resolve; }))
      .mockResolvedValueOnce({ drafts: [{ id: 'current-draft', body: 'Current account draft', state: 'draft' }] });
    await user.click(screen.getByRole('button', { name: 'Retry drafts' }));
    await user.selectOptions(screen.getByLabelText('X account in scope'), account.id);
    expect(await screen.findByText('Current account draft')).toBeInTheDocument();
    await act(async () => { resolveRetry({ drafts: [{ id: 'stale-draft', body: 'Stale other account draft', state: 'draft' }] }); });
    await waitFor(() => expect(screen.queryByText('Stale other account draft')).not.toBeInTheDocument());
    expect(screen.getByText('Current account draft')).toBeInTheDocument();
  });

  it('keeps a completed diagnostic authoritative over an older pending posts retry', async () => {
    const user = userEvent.setup();
    let rejectRetry;
    api.getXPosts.mockRejectedValueOnce(new Error('Posts unavailable'))
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRetry = reject; }));
    api.syncXAccount.mockResolvedValue({ account, posts: [{ id: 'new-post', body: 'New diagnostic post' }], ingested: 1 });
    renderPage(`/x/${account.id}/posts`);
    await screen.findByText('Posts unavailable');
    await user.click(screen.getByRole('button', { name: 'Retry posts' }));
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('New diagnostic post')).toBeInTheDocument();
    await act(async () => { rejectRetry(new Error('Older read failed')); });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('New diagnostic post')).toBeInTheDocument();
  });

  it('previews, reorders, removes, and discards unsaved draft attachment edits on Cancel', async () => {
    const user = userEvent.setup();
    const img1 = {
      kind: 'image', ref: 'one.png', mediaKey: 'image:one.png', filename: 'one.png',
      mimeType: 'image/png', mediaUrl: '/data/images/one.png', previewUrl: '/data/images/one.png',
      width: 800, height: 600, durationSec: null, fileSizeBytes: 1200, missing: false,
    };
    const img2 = {
      kind: 'image', ref: 'two.png', mediaKey: 'image:two.png', filename: 'two.png',
      mimeType: 'image/png', mediaUrl: '/data/images/two.png', previewUrl: '/data/images/two.png',
      width: 640, height: 480, durationSec: null, fileSizeBytes: 900, missing: false,
    };
    const draft = { id: 'draft-media', accountId: account.id, body: 'Look at these', attachments: [img1, img2], state: 'draft' };
    api.getXDrafts.mockResolvedValue({ drafts: [draft] });
    api.updateXDraft.mockResolvedValueOnce({ ...draft, attachments: [img2, img1] });

    renderPage(`/x/${account.id}/drafts`);
    await screen.findByText('Look at these');
    expect(screen.getByRole('img', { name: 'one.png' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'two.png' })).toBeInTheDocument();

    // Remove and cancel — unsaved change is discarded.
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    await user.click(screen.getByRole('button', { name: 'Remove one.png' }));
    expect(screen.queryByRole('img', { name: 'one.png' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(api.updateXDraft).not.toHaveBeenCalled();
    expect(screen.getByRole('img', { name: 'one.png' })).toBeInTheDocument();

    // Reorder and save — sends ordered attachment refs.
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    await user.click(screen.getByRole('button', { name: 'Move two.png earlier' }));
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(api.updateXDraft).toHaveBeenCalledWith(
      'draft-media',
      { body: 'Look at these', attachments: [{ kind: 'image', ref: 'two.png' }, { kind: 'image', ref: 'one.png' }] },
      { silent: true },
    );
  });

  it('shows manual media attachment instructions and download access on approved draft handoff', async () => {
    const user = userEvent.setup();
    const video = {
      kind: 'video', ref: 'vid-1', mediaKey: 'video:vid-1', filename: 'launch.mp4',
      mimeType: 'video/mp4', mediaUrl: '/data/videos/launch.mp4', previewUrl: null,
      width: 1280, height: 720, durationSec: 8, fileSizeBytes: 50_000, missing: false,
    };
    const draft = {
      id: 'draft-approved', accountId: account.id, body: 'Watch the cut',
      attachments: [video], state: 'approved', approvedAt: new Date().toISOString(),
    };
    api.getXDrafts.mockResolvedValue({ drafts: [draft] });
    api.openXDraft.mockResolvedValueOnce({ ...draft, state: 'opened' });

    renderPage(`/x/${account.id}/drafts`);
    await screen.findByText('Watch the cut');
    expect(screen.getByText(/Manual media step:/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Download file/ })).toHaveAttribute('href', '/data/videos/launch.mp4');

    await user.click(screen.getByRole('button', { name: /Open compose in X/ }));
    expect(api.openXDraft).toHaveBeenCalledWith('draft-approved', { silent: true });
    expect(await screen.findByText(/Manually attach the 1 approved media file/)).toBeInTheDocument();
  });

  it('surfaces breakout posts, follower history, and 30-original batch review on Reach & health and drafts follow-ups', async () => {
    const user = userEvent.setup();
    api.getXGrowth.mockResolvedValue({
      accountId: account.id,
      originalsCount: 32,
      medianImpressions: 200,
      breakouts: [{
        postId: 'p-breakout',
        remoteId: '1750000000000000999',
        body: 'Fresh breakout post about local-first dev tools',
        sourceUrl: 'https://x.com/example_user/status/1750000000000000999',
        remoteCreatedAt: '2026-08-10T06:00:00.000Z',
        impressions: 1400,
        multiplier: 7,
        ageHours: 6,
        draft: { id: 'd-1', pillar: 'shipping', format: 'demo', hookType: 'metric' },
      }],
      followerSnapshots: [
        { date: '2026-08-10', followers: 1320, following: 500, postCount: 120, capturedAt: '2026-08-10T10:00:00.000Z' },
        { date: '2026-08-09', followers: 1300, following: 498, postCount: 118, capturedAt: '2026-08-09T10:00:00.000Z' },
      ],
      followerDelta: { followers: 20, following: 2, postCount: 2, sinceDate: '2026-08-09', previousFollowersDelta: 20 },
      batchReview: {
        batchSize: 30,
        totalOriginals: 32,
        completedBatches: 1,
        nextBatchProgress: { count: 2, target: 30 },
        batches: [{
          batchNumber: 1,
          postCount: 30,
          impressionsCount: 30,
          from: '2026-07-01T00:00:00.000Z',
          to: '2026-08-08T00:00:00.000Z',
          medianImpressions: 200,
          taggedCount: 4,
          outliers: [{
            postId: 'p-out',
            remoteId: '1750000000000000500',
            body: 'Standout batch post',
            sourceUrl: 'https://x.com/example_user/status/1750000000000000500',
            impressions: 1200,
            multiplier: 6,
            isBreakout: true,
            draft: { id: 'd-out', pillar: 'shipping', format: 'thread', hookType: null },
          }],
          byPillar: [{ tag: 'shipping', count: 3, medianImpressions: 600, avgImpressions: 650, maxImpressions: 1200 }],
          byFormat: [{ tag: 'thread', count: 2, medianImpressions: 700, avgImpressions: 700, maxImpressions: 1200 }],
          byHookType: [],
        }],
      },
      tagSuggestions: { pillars: ['shipping'], formats: ['demo', 'thread'], hookTypes: ['metric'] },
    });

    renderPage(`/x/${account.id}/health`);
    expect(await screen.findByText('Fresh breakout post about local-first dev tools')).toBeInTheDocument();
    expect(screen.getByText('7× median')).toBeInTheDocument();
    expect(screen.getByText('+20 followers since 2026-08-09')).toBeInTheDocument();
    expect(screen.getByText('Batch #1')).toBeInTheDocument();
    expect(screen.getByText('Standout batch post')).toBeInTheDocument();
    expect(screen.getByText('By pillar')).toBeInTheDocument();
    expect(screen.getByText('By format')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Draft follow-up' }));
    expect(await screen.findByRole('heading', { name: 'Draft a post for review' })).toBeInTheDocument();
    expect(screen.getByLabelText('Pillar (optional)')).toHaveValue('shipping');
    expect(screen.getByLabelText('Format (optional)')).toHaveValue('demo');
  });

  it('creates a draft with optional tags and manually links/unlinks an opened draft to a published post', async () => {
    const user = userEvent.setup();
    const openedDraft = {
      id: 'draft-opened',
      accountId: account.id,
      username: account.username,
      body: 'Already opened in X',
      pillar: 'shipping',
      format: 'demo',
      hookType: 'metric',
      publishedRemoteId: null,
      state: 'opened',
      updatedAt: '2026-08-10T10:00:00.000Z',
    };
    api.getXDrafts.mockResolvedValue({ drafts: [openedDraft] });
    api.getXPosts.mockResolvedValue({
      posts: [{ id: 'p1', remoteId: '1750000000000000777', kind: 'post', body: 'Already opened in X', impressions: 450 }],
    });
    api.createXDraft.mockResolvedValueOnce({
      id: 'draft-new',
      accountId: account.id,
      body: 'New tagged draft',
      pillar: 'growth',
      format: 'thread',
      hookType: 'contrarian',
      publishedRemoteId: null,
      state: 'draft',
    });
    api.linkXDraft
      .mockResolvedValueOnce({ ...openedDraft, publishedRemoteId: '1750000000000000777' })
      .mockResolvedValueOnce({ ...openedDraft, publishedRemoteId: null });

    renderPage(`/x/${account.id}/drafts`);
    await screen.findByText('Already opened in X');

    await user.type(screen.getByLabelText('X draft text'), 'New tagged draft');
    await user.type(screen.getByLabelText('Pillar (optional)'), 'growth');
    await user.type(screen.getByLabelText('Format (optional)'), 'thread');
    await user.type(screen.getByLabelText('Hook type (optional)'), 'contrarian');
    await user.click(screen.getByRole('button', { name: 'Save draft' }));

    expect(api.createXDraft).toHaveBeenCalledWith(
      { accountId: account.id, body: 'New tagged draft', pillar: 'growth', format: 'thread', hookType: 'contrarian' },
      { silent: true },
    );

    await user.click(screen.getByRole('button', { name: /Link to post/ }));
    await user.selectOptions(screen.getByLabelText('Pick a captured post'), '1750000000000000777');
    await user.click(screen.getByRole('button', { name: 'Save link' }));

    expect(api.linkXDraft).toHaveBeenCalledWith('draft-opened', '1750000000000000777', { silent: true });
    expect(await screen.findByRole('link', { name: '#1750000000000000777' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Unlink' }));
    expect(api.linkXDraft).toHaveBeenCalledWith('draft-opened', null, { silent: true });
    await waitFor(() => expect(screen.queryByRole('link', { name: '#1750000000000000777' })).not.toBeInTheDocument());
  });

  it('isolates exceptions thrown inside tab render helpers and resets on same-tab account switch', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const user = userEvent.setup();
    const secondAccount = {
      ...account,
      id: '00000000-0000-4000-8000-000000000002',
      label: 'Studio X',
      username: 'studio_user',
    };
    api.getXAccounts.mockResolvedValue({ accounts: [account, secondAccount] });
    api.getXPosts.mockImplementation((id) => (
      id === account.id
        ? Promise.resolve({ posts: [null] })
        : Promise.resolve({ posts: [{ id: 'p2', remoteId: '200', kind: 'post', body: 'Healthy studio post', impressions: 42 }] })
    ));

    try {
      renderPage(`/x/${account.id}/posts`);

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveAttribute('data-error-variant', 'panel');
      expect(alert).toHaveTextContent('Posts hit an error');
      expect(screen.getByRole('heading', { name: 'X' })).toBeInTheDocument();

      await user.selectOptions(screen.getByLabelText('X account in scope'), secondAccount.id);

      expect(await screen.findByText('Healthy studio post')).toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('surfaces post-save growth refresh failure with retry while keeping socket refreshes silent', async () => {
    const user = userEvent.setup();
    const initialObservation = {
      id: 'obs-1',
      remoteId: '123',
      source: 'manual',
      ageHours: 1,
      observedAt: '2026-01-01T01:00:00.000Z',
      impressions: 100,
      bookmarks: 2,
      replies: 1,
      reposts: 0,
    };
    const growthWithAge = {
      ...emptyGrowth,
      ageGrowth: {
        postLimit: 100,
        posts: [{ remoteId: '123', remoteCreatedAt: '2026-01-01T00:00:00.000Z', body: 'Captured post', sourceUrl: 'https://x.com/example_user/status/123' }],
        cohorts: [{
          source: 'manual',
          targetHours: 1,
          toleranceHours: 0.5,
          sampleCount: 1,
          impressionsCount: 1,
          medianImpressions: 100,
          rates: { bookmarks: { median: 2, count: 1 }, replies: { median: 1, count: 1 }, reposts: { median: 0, count: 1 } },
          samples: [initialObservation],
        }],
        recent: [initialObservation],
      },
    };
    api.getXGrowth
      .mockResolvedValueOnce(growthWithAge)
      .mockRejectedValueOnce(new Error('Growth reload failed'))
      .mockResolvedValueOnce({
        ...growthWithAge,
        ageGrowth: {
          ...growthWithAge.ageGrowth,
          cohorts: [{ ...growthWithAge.ageGrowth.cohorts[0], sampleCount: 2, impressionsCount: 2, medianImpressions: 250 }],
        },
      })
      .mockRejectedValueOnce(new Error('Transient socket blip'));
    api.addXObservation.mockResolvedValueOnce({
      ...initialObservation,
      id: 'obs-2',
      observedAt: '2026-01-02T12:00:00.000Z',
      impressions: 400,
    });

    renderPage(`/x/${account.id}/health`);
    expect(await screen.findByText('1h ± 0.5h · Manual analytics')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Record analytics' }));
    await user.selectOptions(screen.getByLabelText('Original post'), '123');
    fireEvent.change(screen.getByLabelText('Observed at (local time)'), { target: { value: '2026-01-02T12:00:00' } });
    await user.type(screen.getByLabelText('Impressions'), '400');
    await user.click(screen.getByRole('button', { name: 'Record observation' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/Observation saved for .+, but growth metrics failed to refresh \(Growth reload failed\)/);
    expect(screen.getByText('1h ± 0.5h · Manual analytics')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Retry refresh' }));
    expect(await screen.findByText(/2 post\(s\) · median impressions 250/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    const [, onChanged] = socket.on.mock.calls.find(([name]) => name === 'x:changed');
    await act(async () => onChanged({ accountId: account.id }));
    expect(screen.getByText(/2 post\(s\) · median impressions 250/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows breakout reference context on Drafts, protects unsaved draft tags, and clears on dismiss, save, or account switch', async () => {
    const user = userEvent.setup();
    const secondAccount = { ...account, id: '00000000-0000-4000-8000-000000000002', label: 'Studio X', username: 'studio_user' };
    const breakoutGrowth = {
      ...emptyGrowth,
      originalsCount: 10,
      medianImpressions: 200,
      breakouts: [{
        postId: 'p-breakout',
        remoteId: '1750000000000000999',
        body: 'Fresh breakout post about local-first dev tools',
        sourceUrl: 'https://x.com/example_user/status/1750000000000000999',
        remoteCreatedAt: '2026-08-10T06:00:00.000Z',
        impressions: 1400,
        multiplier: 7,
        ageHours: 6,
        draft: { id: 'd-1', pillar: 'shipping', format: 'demo', hookType: 'metric' },
      }],
    };
    api.getXAccounts.mockResolvedValue({ accounts: [account, secondAccount] });
    api.getXGrowth.mockResolvedValue(breakoutGrowth);
    api.createXDraft.mockResolvedValue({
      id: 'draft-saved',
      accountId: account.id,
      body: 'Unsaved composer draft',
      pillar: 'shipping',
      format: 'demo',
      hookType: 'story',
      state: 'draft',
    });

    renderPage(`/x/${account.id}/drafts`);
    await screen.findByRole('heading', { name: 'Draft a post for review' });
    await user.type(screen.getByLabelText('X draft text'), 'Unsaved composer draft');
    await user.type(screen.getByLabelText('Pillar (optional)'), 'personal');
    await user.type(screen.getByLabelText('Format (optional)'), 'essay');
    await user.type(screen.getByLabelText('Hook type (optional)'), 'story');

    await user.click(screen.getByRole('tab', { name: 'Reach & health' }));
    await screen.findByText('Fresh breakout post about local-first dev tools');
    await user.click(screen.getByRole('button', { name: 'Draft follow-up' }));

    const reference = await screen.findByRole('complementary', { name: 'Breakout post follow-up reference' });
    expect(within(reference).getByText('Fresh breakout post about local-first dev tools')).toBeInTheDocument();
    expect(within(reference).getByRole('link', { name: /Open on X/ })).toHaveAttribute('href', 'https://x.com/example_user/status/1750000000000000999');
    expect(screen.getByLabelText('X draft text')).toHaveValue('Unsaved composer draft');
    expect(screen.getByLabelText('Pillar (optional)')).toHaveValue('personal');
    expect(screen.getByLabelText('Format (optional)')).toHaveValue('essay');
    expect(screen.getByLabelText('Hook type (optional)')).toHaveValue('story');

    await user.click(within(reference).getByRole('button', { name: 'Keep current tags' }));
    expect(screen.getByLabelText('Pillar (optional)')).toHaveValue('personal');
    expect(screen.getByLabelText('Format (optional)')).toHaveValue('essay');
    expect(within(reference).queryByRole('button', { name: 'Apply breakout tags' })).not.toBeInTheDocument();

    await user.click(within(reference).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('complementary', { name: 'Breakout post follow-up reference' })).not.toBeInTheDocument();

    // Trigger follow-up again and confirm Apply breakout tags updates pillar/format while keeping hookType, then saving clears the card.
    await user.click(screen.getByRole('tab', { name: 'Reach & health' }));
    await user.click(screen.getByRole('button', { name: 'Draft follow-up' }));
    const secondRef = await screen.findByRole('complementary', { name: 'Breakout post follow-up reference' });
    await user.click(within(secondRef).getByRole('button', { name: 'Apply breakout tags' }));
    expect(screen.getByLabelText('Pillar (optional)')).toHaveValue('shipping');
    expect(screen.getByLabelText('Format (optional)')).toHaveValue('demo');
    expect(screen.getByLabelText('Hook type (optional)')).toHaveValue('story');

    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Breakout post follow-up reference' })).not.toBeInTheDocument());

    // Trigger follow-up on empty composer and verify switching accounts clears the card.
    await user.click(screen.getByRole('tab', { name: 'Reach & health' }));
    await user.click(screen.getByRole('button', { name: 'Draft follow-up' }));
    expect(await screen.findByRole('complementary', { name: 'Breakout post follow-up reference' })).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('X account in scope'), secondAccount.id);
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Breakout post follow-up reference' })).not.toBeInTheDocument());
  });

  it('keeps retry warning when a socket x:changed refresh supersedes a post-save reload and both fail, then clears when a superseding refresh succeeds', async () => {
    const user = userEvent.setup();
    const initialObservation = {
      id: 'obs-1',
      remoteId: '123',
      source: 'manual',
      ageHours: 1,
      observedAt: '2026-01-01T01:00:00.000Z',
      impressions: 100,
      bookmarks: 2,
      replies: 1,
      reposts: 0,
    };
    const growthWithAge = {
      ...emptyGrowth,
      ageGrowth: {
        postLimit: 100,
        posts: [{ remoteId: '123', remoteCreatedAt: '2026-01-01T00:00:00.000Z', body: 'Captured post', sourceUrl: 'https://x.com/example_user/status/123' }],
        cohorts: [{
          source: 'manual',
          targetHours: 1,
          toleranceHours: 0.5,
          sampleCount: 1,
          impressionsCount: 1,
          medianImpressions: 100,
          rates: { bookmarks: { median: 2, count: 1 }, replies: { median: 1, count: 1 }, reposts: { median: 0, count: 1 } },
          samples: [initialObservation],
        }],
        recent: [initialObservation],
      },
    };
    const updatedGrowth = {
      ...growthWithAge,
      ageGrowth: {
        ...growthWithAge.ageGrowth,
        cohorts: [{ ...growthWithAge.ageGrowth.cohorts[0], sampleCount: 2, impressionsCount: 2, medianImpressions: 250 }],
      },
    };
    let rejectExplicit;
    let rejectSocket;
    let rejectRetryExplicit;
    let resolveRetrySocket;
    api.getXGrowth
      .mockResolvedValueOnce(growthWithAge)
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectExplicit = reject; }))
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectSocket = reject; }))
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRetryExplicit = reject; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRetrySocket = resolve; }));
    api.addXObservation.mockResolvedValueOnce({
      ...initialObservation,
      id: 'obs-2',
      observedAt: '2026-01-02T12:00:00.000Z',
      impressions: 400,
    });

    renderPage(`/x/${account.id}/health`);
    expect(await screen.findByText(/1 post\(s\) · median impressions 100/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Record analytics' }));
    await user.selectOptions(screen.getByLabelText('Original post'), '123');
    fireEvent.change(screen.getByLabelText('Observed at (local time)'), { target: { value: '2026-01-02T12:00:00' } });
    await user.type(screen.getByLabelText('Impressions'), '400');
    await user.click(screen.getByRole('button', { name: 'Record observation' }));

    await waitFor(() => expect(api.getXGrowth).toHaveBeenCalledTimes(2));
    const [, onChanged] = socket.on.mock.calls.find(([name]) => name === 'x:changed');
    await act(async () => { onChanged({ accountId: account.id }); });
    await waitFor(() => expect(api.getXGrowth).toHaveBeenCalledTimes(3));

    await act(async () => { rejectExplicit(new Error('Explicit refresh failed')); });
    await act(async () => { rejectSocket(new Error('Socket refresh failed')); });

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(/Observation saved for .+, but growth metrics failed to refresh \(Socket refresh failed\)/);
    expect(screen.getByRole('button', { name: 'Retry refresh' })).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByText(/1 post\(s\) · median impressions 100/)).toBeInTheDocument();

    // When a retry is superseded by an x:changed refresh that succeeds, wait for it and clear the warning.
    await user.click(screen.getByRole('button', { name: 'Retry refresh' }));
    await waitFor(() => expect(api.getXGrowth).toHaveBeenCalledTimes(4));
    await act(async () => { onChanged({ accountId: account.id }); });
    await waitFor(() => expect(api.getXGrowth).toHaveBeenCalledTimes(5));

    await act(async () => { rejectRetryExplicit(new Error('Superseded retry failed')); });
    await act(async () => { resolveRetrySocket(updatedGrowth); });

    expect(screen.getByText(/2 post\(s\) · median impressions 250/)).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Observation saved');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('does not leave a newly selected account stuck loading when an older account observation POST settles after switching', async () => {
    const user = userEvent.setup();
    const secondAccount = {
      ...account,
      id: '00000000-0000-4000-8000-000000000002',
      label: 'Studio X',
      username: 'studio_user',
    };
    const obsA = {
      id: 'obs-a',
      remoteId: '123',
      source: 'manual',
      ageHours: 1,
      observedAt: '2026-01-01T01:00:00.000Z',
      impressions: 100,
      bookmarks: 2,
      replies: 1,
      reposts: 0,
    };
    const growthA = {
      ...emptyGrowth,
      accountId: account.id,
      ageGrowth: {
        postLimit: 100,
        posts: [{ remoteId: '123', remoteCreatedAt: '2026-01-01T00:00:00.000Z', body: 'Account A post', sourceUrl: 'https://x.com/example_user/status/123' }],
        cohorts: [{
          source: 'manual',
          targetHours: 1,
          toleranceHours: 0.5,
          sampleCount: 1,
          impressionsCount: 1,
          medianImpressions: 100,
          rates: { bookmarks: { median: 2, count: 1 }, replies: { median: 1, count: 1 }, reposts: { median: 0, count: 1 } },
          samples: [obsA],
        }],
        recent: [obsA],
      },
    };
    const growthB = {
      ...emptyGrowth,
      accountId: secondAccount.id,
      originalsCount: 5,
      medianImpressions: 350,
      ageGrowth: {
        postLimit: 100,
        posts: [{ remoteId: '999', remoteCreatedAt: '2026-01-01T00:00:00.000Z', body: 'Account B post', sourceUrl: 'https://x.com/studio_user/status/999' }],
        cohorts: [{
          source: 'manual',
          targetHours: 1,
          toleranceHours: 0.5,
          sampleCount: 1,
          impressionsCount: 1,
          medianImpressions: 350,
          rates: { bookmarks: { median: 1, count: 1 }, replies: { median: 0, count: 1 }, reposts: { median: 0, count: 1 } },
          samples: [{ ...obsA, id: 'obs-b', remoteId: '999', impressions: 350 }],
        }],
        recent: [{ ...obsA, id: 'obs-b', remoteId: '999', impressions: 350 }],
      },
    };
    let resolvePostA;
    let resolveGrowthB;
    api.getXAccounts.mockResolvedValue({ accounts: [account, secondAccount] });
    api.getXGrowth
      .mockResolvedValueOnce(growthA)
      .mockImplementationOnce(() => new Promise((resolve) => { resolveGrowthB = resolve; }));
    api.addXObservation.mockImplementationOnce(() => new Promise((resolve) => { resolvePostA = resolve; }));

    renderPage(`/x/${account.id}/health`);
    expect(await screen.findByText(/1 post\(s\) · median impressions 100/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Record analytics' }));
    await user.selectOptions(screen.getByLabelText('Original post'), '123');
    fireEvent.change(screen.getByLabelText('Observed at (local time)'), { target: { value: '2026-01-02T12:00:00' } });
    await user.type(screen.getByLabelText('Impressions'), '200');
    await user.click(screen.getByRole('button', { name: 'Record observation' }));
    await waitFor(() => expect(api.addXObservation).toHaveBeenCalledTimes(1));

    // Switch to account B while account A's observation POST is still pending.
    await user.selectOptions(screen.getByLabelText('X account in scope'), secondAccount.id);
    expect(await screen.findByLabelText('Loading growth metrics…')).toBeInTheDocument();

    // Account A's POST now resolves; its stale onSaved callback must not invalidate account B's pending load.
    await act(async () => { resolvePostA({ ...obsA, id: 'obs-a-2', observedAt: '2026-01-02T12:00:00.000Z', impressions: 200 }); });
    expect(api.getXGrowth).toHaveBeenCalledTimes(2);

    // Resolving account B's growth load renders B's metrics instead of staying stuck loading.
    await act(async () => { resolveGrowthB(growthB); });
    expect(screen.getByText(/1 post\(s\) · median impressions 350/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Loading growth metrics…')).not.toBeInTheDocument();
  });

});
