import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render as renderView, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../../../services/apiDigitalTwin.js', () => ({
  getSocialAccounts: vi.fn(),
  getSocialAccountPlatforms: vi.fn(),
  getSocialAccountStats: vi.fn(),
  createSocialAccount: vi.fn(),
  updateSocialAccount: vi.fn(),
  deleteSocialAccount: vi.fn(),
}));
vi.mock('../../../services/apiPrivacy.js', () => ({
  getSocialAccountOrgLinks: vi.fn(),
  createPrivacyOrg: vi.fn(),
}));

vi.mock('../../ui/Toast');
vi.mock('../../../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});
import socket from '../../../services/socket';

import toast from '../../ui/Toast';
import AccountsTab from './AccountsTab';
import {
  getSocialAccounts,
  getSocialAccountPlatforms,
  getSocialAccountStats,
  createSocialAccount,
  updateSocialAccount,
  deleteSocialAccount,
} from '../../../services/apiDigitalTwin.js';
import { createPrivacyOrg, getSocialAccountOrgLinks } from '../../../services/apiPrivacy.js';
import useBusyControlFocus from '../../../hooks/useBusyControlFocus.js';
import { pressControl } from '../../../test/pressControl.js';
import { Link, MemoryRouter, Route, Routes } from '../../../lib/router/index.js';

const render = (ui) => renderView(ui, { wrapper: MemoryRouter });

const MOCK_PLATFORMS = {
  platforms: [
    { id: 'github', label: 'GitHub', category: 'developer', urlTemplate: 'https://github.com/{username}' },
    { id: 'x', label: 'X (Twitter)', category: 'social', urlTemplate: 'https://x.com/{username}' }
  ]
};

const MOCK_STATS = {
  total: 2,
  ingestionEnabled: 1,
  byCategory: { developer: 1, social: 1 },
  byPlatform: { github: 1, x: 1 }
};

const MOCK_ACCOUNTS = {
  accounts: [
    {
      id: 'acc-1',
      platform: 'github',
      username: 'octocat',
      displayName: 'The Octocat',
      url: 'https://github.com/octocat',
      bio: 'Mona Lisa Octocat',
      notes: 'Work account',
      ingestionEnabled: true
    },
    {
      id: 'acc-2',
      platform: 'x',
      username: 'octo_x',
      displayName: 'Octo X',
      url: 'https://x.com/octo_x',
      bio: '',
      notes: '',
      ingestionEnabled: false
    }
  ]
};

beforeEach(() => {
  vi.clearAllMocks();
  getSocialAccounts.mockResolvedValue(MOCK_ACCOUNTS);
  getSocialAccountPlatforms.mockResolvedValue(MOCK_PLATFORMS);
  getSocialAccountStats.mockResolvedValue(MOCK_STATS);
  getSocialAccountOrgLinks.mockResolvedValue([]);
  createSocialAccount.mockResolvedValue({ id: 'acc-3', platform: 'github', username: 'newuser' });
  updateSocialAccount.mockResolvedValue({ id: 'acc-1', platform: 'github', username: 'octocat' });
});

describe('AccountsTab', () => {
  it('keeps the accounts and the keyboard in place while Refresh loads, also when the platforms fail', async () => {
    const user = userEvent.setup();
    render(<AccountsTab />);
    await screen.findByText('The Octocat');
    let fail;
    getSocialAccountPlatforms.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    await pressControl(user, screen.getByRole('button', { name: 'Refresh' }));
    expect(screen.getByRole('button', { name: 'Refresh' })).toHaveFocus();
    expect(screen.getByText('The Octocat')).toBeInTheDocument();
    await act(async () => fail(new Error('offline')));
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load social platforms — offline');
    expect(screen.getByRole('button', { name: 'Edit GitHub @octocat' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Refresh' })).toHaveFocus();
  });

  it('says that Refresh is done, once all lists are read, and only for the button', async () => {
    const user = userEvent.setup();
    render(<AccountsTab />);
    await screen.findByText('The Octocat');
    await act(async () => { socket.emit('digital-twin:changed', {}); });
    expect(toast.success).not.toHaveBeenCalled();
    let answer;
    getSocialAccounts.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(toast.success).not.toHaveBeenCalled();
    await act(async () => answer(MOCK_ACCOUNTS));
    expect(toast.success).toHaveBeenCalledExactlyOnceWith('Social accounts refreshed');

    getSocialAccounts.mockRejectedValueOnce(new Error('offline'));
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(toast.success).toHaveBeenCalledTimes(1);
  });

  it('renders directory/profile reference text and hides ingestion metric and badge', async () => {
    render(<AccountsTab />);

    expect(await screen.findByText('Social Accounts')).toBeInTheDocument();
    expect(screen.getByText('Your online presence directory and profile reference')).toBeInTheDocument();

    // Stats tiles: Total, Categories, Platforms are shown, Ingestion Enabled is NOT
    expect(screen.getByText('Total Accounts')).toBeInTheDocument();
    expect(screen.getByText('Categories')).toBeInTheDocument();
    expect(screen.getByText('Platforms')).toBeInTheDocument();
    expect(screen.queryByText(/Ingestion Enabled/i)).not.toBeInTheDocument();

    // Ingestion badge must not appear even though acc-1 has ingestionEnabled: true
    expect(screen.queryByText('ingestion')).not.toBeInTheDocument();
    expect(screen.getByText('@octocat')).toBeInTheDocument();
  });

  it.each(['javascript:placeholder', 'data:,placeholder'])('renders profile URL %s as text', async (url) => {
    getSocialAccounts.mockResolvedValueOnce({
      accounts: [MOCK_ACCOUNTS.accounts[0], { ...MOCK_ACCOUNTS.accounts[1], url }],
    });
    render(<AccountsTab />);

    expect((await screen.findByText(url)).closest('a')).toBeNull();
    expect(screen.getByRole('link', { name: 'github.com/octocat' })).toHaveAttribute('href', MOCK_ACCOUNTS.accounts[0].url);
  });

  it('omits ingestionEnabled when creating a new account and does not render switch', async () => {
    const user = userEvent.setup();
    render(<AccountsTab />);
    await screen.findByText('Social Accounts');

    // Open add account form
    await user.click(screen.getByRole('button', { name: /add account/i }));

    // Verify no ingestion toggle/switch exists
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/ingestion/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/content ingestion/i)).not.toBeInTheDocument();

    // Select platform and fill form
    await user.click(screen.getByRole('button', { name: 'GitHub' }));
    await user.type(screen.getByPlaceholderText(/Your GitHub username/i), 'newuser');
    await user.type(screen.getByPlaceholderText(/Optional display name/i), 'New User');
    await user.type(screen.getByPlaceholderText(/What you use this account for/i), 'Coding samples');
    await user.type(screen.getByPlaceholderText(/Private notes about this account/i), 'Secret notes');

    // Submit form: find the button inside the form actions (second "Add Account" button)
    const addButtons = screen.getAllByRole('button', { name: /^add account$/i });
    const submitBtn = addButtons[addButtons.length - 1];
    await user.click(submitBtn);

    await waitFor(() => expect(createSocialAccount).toHaveBeenCalledOnce());
    const submittedPayload = createSocialAccount.mock.calls[0][0];

    expect(submittedPayload.platform).toBe('github');
    expect(submittedPayload.username).toBe('newuser');
    expect(submittedPayload.displayName).toBe('New User');
    expect(submittedPayload.bio).toBe('Coding samples');
    expect(submittedPayload.notes).toBe('Secret notes');
    expect(submittedPayload.ingestionEnabled).toBeUndefined();
    expect('ingestionEnabled' in submittedPayload).toBe(false);
  });

  it('omits ingestionEnabled on edit and does not render switch for legacy account', async () => {
    const user = userEvent.setup();
    render(<AccountsTab />);
    await screen.findByText('Social Accounts');

    // Click edit on the first account (which has legacy ingestionEnabled: true)
    const editButtons = screen.getAllByRole('button', { name: /^Edit/ });
    await user.click(editButtons[0]);

    // Verify edit form header and absence of ingestion switch
    expect(screen.getByText('Edit Account')).toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(screen.queryByText(/content ingestion/i)).not.toBeInTheDocument();

    // Update display name
    const displayNameInput = screen.getByPlaceholderText(/Optional display name/i);
    expect(displayNameInput).toHaveValue('The Octocat');
    await user.clear(displayNameInput);
    await user.type(displayNameInput, 'Updated Octocat');

    // Submit update
    const updateBtn = screen.getByRole('button', { name: /^update$/i });
    await user.click(updateBtn);

    await waitFor(() => expect(updateSocialAccount).toHaveBeenCalledOnce());
    const [id, submittedPayload] = updateSocialAccount.mock.calls[0];

    expect(id).toBe('acc-1');
    expect(submittedPayload.displayName).toBe('Updated Octocat');
    expect(submittedPayload.platform).toBe('github');
    expect(submittedPayload.username).toBe('octocat');
    expect(submittedPayload.ingestionEnabled).toBeUndefined();
    expect('ingestionEnabled' in submittedPayload).toBe(false);
  });

  it('renders updated empty state without content-learning claims', async () => {
    getSocialAccounts.mockResolvedValue({ accounts: [] });
    getSocialAccountStats.mockResolvedValue({ total: 0, ingestionEnabled: 0 });

    render(<AccountsTab />);
    expect(await screen.findByText('No social accounts yet')).toBeInTheDocument();
    expect(screen.getByText(/Add your social media accounts to build your digital identity profile and reference your profiles across platforms\./i)).toBeInTheDocument();
    expect(screen.queryByText(/content learning/i)).not.toBeInTheDocument();
  });

  it('fails into a retry instead of "No social accounts yet" when the account read fails', async () => {
    getSocialAccounts.mockRejectedValueOnce(new Error('boom'));
    const user = userEvent.setup();
    render(<AccountsTab />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load social accounts');
    expect(screen.queryByText('No social accounts yet')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('@octocat')).toBeInTheDocument();
  });

  it('fails into a retry when the platform list read fails', async () => {
    getSocialAccountPlatforms.mockRejectedValueOnce(new Error('boom'));
    render(<AccountsTab />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load social platforms');
  });

  it('withholds "Add to org registry" while the link read is failed, so an already-linked account is not duplicated', async () => {
    getSocialAccountOrgLinks.mockRejectedValueOnce(new Error('privacy down'));
    const user = userEvent.setup();
    render(<AccountsTab />);

    expect(await screen.findByText('@octocat')).toBeInTheDocument();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load org registry links');
    expect(screen.queryByRole('button', { name: /Add to org registry/ })).not.toBeInTheDocument();

    getSocialAccountOrgLinks.mockResolvedValueOnce([{ socialAccountId: 'acc-1', orgId: 'org-1', orgName: 'Example Org' }]);
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('In org registry')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /Add to org registry/ })).toHaveLength(1);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps the form open with the draft intact when creating an account fails', async () => {
    createSocialAccount.mockRejectedValueOnce(new Error('server down'));
    const user = userEvent.setup();
    render(<AccountsTab />);
    await screen.findByText('Social Accounts');

    await user.click(screen.getByRole('button', { name: /add account/i }));
    await user.click(screen.getByRole('button', { name: 'GitHub' }));
    await user.type(screen.getByPlaceholderText(/Your GitHub username/i), 'newuser');
    const addButtons = screen.getAllByRole('button', { name: /^add account$/i });
    await user.click(addButtons[addButtons.length - 1]);

    await waitFor(() => expect(createSocialAccount).toHaveBeenCalledOnce());
    expect(screen.getByPlaceholderText(/Your GitHub username/i)).toHaveValue('newuser');
    expect(getSocialAccountStats).toHaveBeenCalledTimes(1);
  });

  it('re-reads accounts, org links and stats when digital-twin:changed arrives', async () => {
    render(<AccountsTab />);
    expect(await screen.findByText('@octocat')).toBeInTheDocument();
    getSocialAccounts.mockResolvedValue({ accounts: [{ ...MOCK_ACCOUNTS.accounts[0], id: 'acc-9', username: 'synced_peer' }] });
    getSocialAccountStats.mockClear();
    getSocialAccountOrgLinks.mockClear();

    await act(async () => { socket.emit('digital-twin:changed', {}); });

    expect(await screen.findByText('@synced_peer')).toBeInTheDocument();
    expect(getSocialAccountStats).toHaveBeenCalledTimes(1);
    expect(getSocialAccountOrgLinks).toHaveBeenCalledTimes(1);
  });

  it('keeps the directory on screen when a re-read after a sync fails', async () => {
    render(<AccountsTab />);
    expect(await screen.findByText('@octocat')).toBeInTheDocument();
    getSocialAccounts.mockRejectedValue(new Error('offline'));

    await act(async () => { socket.emit('digital-twin:changed', {}); });

    await waitFor(() => expect(getSocialAccounts).toHaveBeenCalledTimes(2));
    expect(screen.getByText('@octocat')).toBeInTheDocument();
  });
});

describe('AccountsTab keyboard focus', () => {
  const button = (name, index = 0) => screen.getAllByRole('button', { name })[index];
  const platform = () => screen.getByRole('group', { name: 'Platform' });

  it('opens the form on its first field and returns to the button that opened it', async () => {
    const user = userEvent.setup();
    render(<AccountsTab />);
    await screen.findByText('The Octocat');
    await pressControl(user, button('Add Account'));
    expect(platform()).toHaveFocus();
    await pressControl(user, button('Cancel'));
    expect(button('Add Account')).toHaveFocus();

    await pressControl(user, button(/^Edit/, 1));
    expect(platform()).toHaveFocus();
    expect(button('X (Twitter)')).toHaveAttribute('aria-pressed', 'true');
    expect(button('GitHub')).toHaveAttribute('aria-pressed', 'false');
    updateSocialAccount.mockRejectedValueOnce(new Error('offline'));
    await pressControl(user, button('Update'));
    expect(button('Update')).toHaveFocus();
    updateSocialAccount.mockResolvedValueOnce(MOCK_ACCOUNTS.accounts[1]);
    await user.keyboard('{Enter}');
    expect(button(/^Edit/, 1)).toHaveFocus();
  });

  it('goes to the label after Add to org registry and to the list after Disconnect', async () => {
    createPrivacyOrg.mockResolvedValue({ id: 'org-1', name: 'The Octocat' });
    deleteSocialAccount.mockResolvedValue({});
    const user = userEvent.setup();
    render(<AccountsTab />);
    await screen.findByText('The Octocat');
    await pressControl(user, button(/^Add to org registry/));
    expect(screen.getByText('In org registry')).toHaveFocus();
    await pressControl(user, button(/^Remove/));
    await pressControl(user, button('Disconnect'));
    expect(screen.queryByText('The Octocat')).toBeNull();
    expect(screen.getByRole('group', { name: 'Social accounts' })).toHaveFocus();
  });

  it('keeps every Add to org registry in place, disabled, and the keyboard on it while the links are read again', async () => {
    // `App` mounts `useBusyControlFocus` for every page.
    const Page = () => { useBusyControlFocus(); return <AccountsTab />; };
    render(<Page />);
    await screen.findByText('The Octocat');
    const add = () => screen.getAllByRole('button', { name: /^Add to org registry/ });
    await waitFor(() => expect(add()).toHaveLength(2));
    const pressed = add()[1];
    act(() => pressed.focus());

    let finish;
    getSocialAccountOrgLinks.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    await act(async () => { socket.emit('digital-twin:changed', {}); });
    expect(add()).toHaveLength(2);
    for (const control of add()) expect(control).toBeDisabled();

    await act(async () => finish([]));
    await waitFor(() => expect(pressed).toBeEnabled());
    expect(pressed).toHaveFocus();
  });

  it('leaves focus on the pressed button after a mouse click', async () => {
    const user = userEvent.setup();
    render(<AccountsTab />);
    await screen.findByText('The Octocat');
    await user.click(button('Add Account'));
    expect(button('Add Account')).toHaveFocus();
  });
});

it('asks before another account or another page drops the typed form, also after a failed re-read', async () => {
  getSocialAccounts.mockResolvedValue({ accounts: [] });
  const user = userEvent.setup();
  renderView(
    <MemoryRouter initialEntries={['/digital-twin/accounts']}>
      <Link to="/other">Leave</Link>
      <Routes>
        <Route path="/digital-twin/accounts" element={<AccountsTab />} />
        <Route path="/other" element={<p>Other page</p>} />
      </Routes>
    </MemoryRouter>,
  );
  const add = () => screen.getAllByRole('button', { name: 'Add Account' })[0];
  await screen.findByText('No social accounts yet');
  await user.click(add());
  await user.type(screen.getByLabelText('Notes'), 'A long note');

  getSocialAccounts.mockRejectedValueOnce(new Error('offline'));
  await act(async () => { socket.emit('digital-twin:changed', {}); });
  expect(await screen.findByRole('alert')).toHaveTextContent('offline');

  for (const control of [add, () => screen.getByRole('link', { name: 'Leave' })]) {
    await user.click(control());
    await user.click(await screen.findByRole('button', { name: 'Keep editing' }));
    expect(screen.getByLabelText('Notes')).toHaveValue('A long note');
  }
  await user.click(add());
  await user.click(await screen.findByRole('button', { name: 'Discard' }));
  expect(screen.getByLabelText('Notes')).toHaveValue('');
  // Nothing typed, so nothing is asked.
  await user.click(screen.getByRole('link', { name: 'Leave' }));
  expect(await screen.findByText('Other page')).toBeInTheDocument();
});
