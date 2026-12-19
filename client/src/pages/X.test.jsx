import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from '../lib/router/index.js';

const api = {
  getXAccounts: vi.fn(),
  getXSaved: vi.fn(),
  updateXSavedWatch: vi.fn(),
  getXPosts: vi.fn(),
  getXDrafts: vi.fn(),
  createXAccount: vi.fn(),
  updateXAccount: vi.fn(),
  deleteXAccount: vi.fn(),
  syncXAccount: vi.fn(),
  openXAccountDestination: vi.fn(),
  createXDraft: vi.fn(),
  updateXDraft: vi.fn(),
  deleteXDraft: vi.fn(),
  reviewXDraft: vi.fn(),
  openXDraft: vi.fn(),
};
vi.mock('../services/apiX.js', () => ({
  getXAccounts: api.getXAccounts,
  getXSaved: api.getXSaved,
  updateXSavedWatch: api.updateXSavedWatch,
  getXPosts: api.getXPosts,
  getXDrafts: api.getXDrafts,
  createXAccount: api.createXAccount,
  updateXAccount: api.updateXAccount,
  deleteXAccount: api.deleteXAccount,
  syncXAccount: api.syncXAccount,
  openXAccountDestination: api.openXAccountDestination,
  createXDraft: api.createXDraft,
  updateXDraft: api.updateXDraft,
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

describe('X page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.getXAccounts.mockResolvedValue({ accounts: [account] });
    api.getXPosts.mockResolvedValue({ posts: [] });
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

});
