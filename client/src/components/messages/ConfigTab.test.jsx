import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, MemoryRouter, RouterProvider } from '../../lib/router/index.js';

const api = vi.hoisted(() => ({
  deleteMessageAccount: vi.fn(),
  getGoogleAuthStatus: vi.fn(),
  getGoogleAuthUrl: vi.fn(),
  getSettings: vi.fn(),
  getSystemCapabilities: vi.fn(),
  updateMessageAccount: vi.fn(),
  patchSettingsSlice: vi.fn(),
  runGoogleAutoConfig: vi.fn(),
  saveGoogleAuthCredentials: vi.fn(),
  startGoogleAutoConfig: vi.fn(),
}));
const toast = vi.hoisted(() => Object.assign(vi.fn(), {
  error: vi.fn(),
  success: vi.fn(),
}));
const providerModels = vi.hoisted(() => ({
  availableModels: [],
  loading: false,
  providers: [],
  selectedModel: '',
  selectedProviderId: '',
  setSelectedModel: vi.fn(),
  setSelectedProviderId: vi.fn(),
}));

vi.mock('../../services/apiMessages.js', () => ({
  deleteMessageAccount: api.deleteMessageAccount,
  updateMessageAccount: api.updateMessageAccount,
}));
vi.mock('../../services/apiCalendar.js', () => ({
  getGoogleAuthStatus: api.getGoogleAuthStatus,
  getGoogleAuthUrl: api.getGoogleAuthUrl,
  runGoogleAutoConfig: api.runGoogleAutoConfig,
  saveGoogleAuthCredentials: api.saveGoogleAuthCredentials,
  startGoogleAutoConfig: api.startGoogleAutoConfig,
}));
vi.mock('../../services/apiSystem.js', () => ({
  getSettings: api.getSettings,
  getSystemCapabilities: api.getSystemCapabilities,
  patchSettingsSlice: api.patchSettingsSlice,
}));
vi.mock('../ui/Toast', () => ({ default: toast }));
vi.mock('../../hooks/useProviderModels', () => ({ default: () => providerModels }));

const ConfigTab = (await import('./ConfigTab')).default;

const gmailAccount = {
  id: '11111111-1111-1111-1111-111111111111',
  name: 'Personal',
  type: 'gmail',
  email: 'owner@example.com',
  enabled: true,
  syncConfig: { ingestSent: true },
};

function renderConfig(setAccounts = vi.fn()) {
  return render(
    <MemoryRouter initialEntries={['/messages/config']}>
      <ConfigTab accounts={[gmailAccount]} setAccounts={setAccounts} />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  api.getSettings.mockResolvedValue({ messages: {} });
  api.getGoogleAuthUrl.mockResolvedValue({ url: 'https://accounts.google.com/o/oauth2/auth?state=messages' });
  api.saveGoogleAuthCredentials.mockResolvedValue({ clientId: 'client-id' });
  vi.spyOn(window, 'open').mockImplementation(() => null);
});

it.each(['darwin', 'linux'])('offers the local iMessage account according to the %s host', async (platform) => {
  api.getSystemCapabilities.mockResolvedValue({ platform });
  api.getGoogleAuthStatus.mockResolvedValue({ hasCredentials: true, hasTokens: true });
  renderConfig();
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Add Account' })));
  const option = screen.queryByRole('option', { name: 'iMessage (Messages on this Mac)' });
  if (platform === 'darwin') expect(option).toBeInTheDocument();
  else expect(option).not.toBeInTheDocument();
});

describe('Messages Gmail OAuth setup', () => {
  // A failed status read must not offer the credential form or automated setup
  // (saving there replaces a working OAuth client) nor badge the account pending.
  it('shows a failed OAuth status read with Retry instead of the setup flow', async () => {
    api.getGoogleAuthStatus
      .mockRejectedValueOnce(new Error('Synthetic status failure'))
      .mockResolvedValueOnce({ hasCredentials: true, hasTokens: true, needsScopeUpgrade: false });
    renderConfig();

    expect(await screen.findByText(/Could not load Google OAuth status/)).toBeInTheDocument();
    expect(screen.queryByText('Google OAuth setup required')).not.toBeInTheDocument();
    expect(screen.queryByText('Set up with PortOS Browser')).not.toBeInTheDocument();
    expect(screen.queryByText('Pending authorization')).not.toBeInTheDocument();
    expect(api.getGoogleAuthStatus).toHaveBeenCalledWith({ silent: true });

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Google OAuth authorized')).toBeInTheDocument();
    expect(screen.queryByText(/Could not load Google OAuth status/)).not.toBeInTheDocument();
  });

  it('accepts OAuth credentials in Messages and starts authorization there', async () => {
    api.getGoogleAuthStatus.mockResolvedValue({
      hasCredentials: false,
      hasTokens: false,
      needsScopeUpgrade: true,
    });
    renderConfig();

    expect(await screen.findByText('Google OAuth setup required')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Manual setup (paste credentials)'));
    fireEvent.change(screen.getByLabelText('Google OAuth Client ID'), { target: { value: 'client-id' } });
    fireEvent.change(screen.getByLabelText('Google OAuth Client Secret'), { target: { value: 'client-secret' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save & Authorize' }));

    await waitFor(() => expect(api.saveGoogleAuthCredentials).toHaveBeenCalledWith(
      { clientId: 'client-id', clientSecret: 'client-secret' },
      { silent: true },
    ));
    await waitFor(() => expect(api.getGoogleAuthUrl).toHaveBeenCalledWith({ returnTo: 'messages', silent: true }));
    expect(window.open).toHaveBeenCalledWith(
      'https://accounts.google.com/o/oauth2/auth?state=messages',
      '_blank',
      'noopener,noreferrer',
    );
  });

  it('shows an enabled Gmail account as pending until Gmail OAuth is authorized', async () => {
    api.getGoogleAuthStatus.mockResolvedValue({
      hasCredentials: true,
      hasTokens: false,
      needsScopeUpgrade: true,
    });
    renderConfig();

    expect(await screen.findByText('Google OAuth authorization pending')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pending authorization' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Enabled' })).not.toBeInTheDocument();
  });

  it('keeps the account pending when existing Google tokens lack the Gmail scope', async () => {
    api.getGoogleAuthStatus.mockResolvedValue({
      hasCredentials: true,
      hasTokens: true,
      needsScopeUpgrade: true,
    });
    renderConfig();

    expect(await screen.findByText('Google OAuth needs Gmail permission')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pending authorization' })).toBeInTheDocument();
  });
});


describe('Messages account deletion', () => {
  it('retains the account without a success toast on cleanup failure, then allows retry', async () => {
    api.getGoogleAuthStatus.mockResolvedValue({ hasCredentials: true, hasTokens: true });
    api.deleteMessageAccount.mockRejectedValueOnce(new Error('Cleanup failed')).mockResolvedValueOnce(undefined);
    const setAccounts = vi.fn();
    renderConfig(setAccounts);
    await screen.findByRole('button', { name: 'Enabled' });

    fireEvent.click(screen.getByTitle('Delete account'));
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete account' }).at(-1));
    await waitFor(() => expect(api.deleteMessageAccount).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTitle('Delete account')).not.toBeDisabled());
    expect(setAccounts).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(screen.getByText('Personal')).toBeInTheDocument();

    fireEvent.click(screen.getByTitle('Delete account'));
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete account' }).at(-1));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Account deleted'));
    expect(setAccounts.mock.calls[0][0]([gmailAccount])).toEqual([]);
  });
});

describe('Messages prompt template settings', () => {
  const noAuth = { hasCredentials: true, hasTokens: true, needsScopeUpgrade: false };

  async function editReplyAndSave() {
    api.getGoogleAuthStatus.mockResolvedValue(noAuth);
    api.patchSettingsSlice.mockResolvedValue({ ok: true });
    renderConfig();
    const reply = await screen.findByLabelText('Reply Template');
    fireEvent.change(reply, { target: { value: 'Custom reply' } });
    fireEvent.click(screen.getByRole('button', { name: /Save Config/ }));
    await waitFor(() => expect(api.patchSettingsSlice).toHaveBeenCalled());
    return api.patchSettingsSlice.mock.calls[0][1];
  }

  it('offers no Forward Template editor and writes no default for it', async () => {
    const messages = await editReplyAndSave();
    expect(screen.queryByLabelText('Forward Template')).not.toBeInTheDocument();
    expect(messages.replyTemplate).toBe('Custom reply');
    expect(Object.hasOwn(messages, 'forwardTemplate')).toBe(false);
  });

  it('round-trips an existing stored forwardTemplate unchanged', async () => {
    api.getSettings.mockResolvedValue({ messages: { forwardTemplate: '' } });
    const messages = await editReplyAndSave();
    expect(messages.forwardTemplate).toBe('');
  });

  it('keeps Save shut after a failed settings read so defaults never overwrite the stored config', async () => {
    api.getGoogleAuthStatus.mockResolvedValue(noAuth);
    api.patchSettingsSlice.mockResolvedValue({ ok: true });
    api.getSettings.mockRejectedValueOnce(new Error('Synthetic settings failure'));
    renderConfig();

    expect(await screen.findByText(/Could not load saved message settings/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Reply Template')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Save Config/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Disabled' })).toBeDisabled();

    api.getSettings.mockResolvedValueOnce({ messages: { replyTemplate: 'Stored reply' } });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByLabelText('Reply Template')).toHaveValue('Stored reply');
    expect(screen.queryByText(/Could not load saved message settings/)).not.toBeInTheDocument();
    expect(api.patchSettingsSlice).not.toHaveBeenCalled();
  });
});

it('only suggests adding an account after a successful empty read', async () => {
  api.getGoogleAuthStatus.mockResolvedValue({ hasCredentials: false, hasTokens: false });
  const setAccounts = vi.fn();
  const panel = (accounts, accountsUnavailable = false) => (
    <MemoryRouter>
      <ConfigTab accounts={accounts} accountsUnavailable={accountsUnavailable} setAccounts={setAccounts} />
    </MemoryRouter>
  );
  const { rerender } = render(panel([], true));
  await act(async () => {});
  expect(screen.queryByText('No accounts configured')).not.toBeInTheDocument();

  rerender(panel([]));
  expect(screen.getByText('No accounts configured')).toBeInTheDocument();

  await act(async () => { rerender(panel([gmailAccount])); });
  expect(screen.getByText(gmailAccount.name)).toBeInTheDocument();
  expect(screen.queryByText('No accounts configured')).not.toBeInTheDocument();
});

it('guards account toggle against double-clicks and preserves dirty config edits during save', async () => {
  api.getGoogleAuthStatus.mockResolvedValue({ hasCredentials: true, hasTokens: true, needsScopeUpgrade: false });
  let resolveToggle;
  api.updateMessageAccount.mockReturnValueOnce(new Promise((resolve) => { resolveToggle = resolve; }));
  let resolveSave;
  api.patchSettingsSlice.mockReturnValueOnce(new Promise((resolve) => { resolveSave = resolve; }));

  const setAccounts = vi.fn();
  renderConfig(setAccounts);

  const toggleBtn = await screen.findByRole('button', { name: 'Enabled' });
  fireEvent.click(toggleBtn);
  fireEvent.click(toggleBtn);
  expect(api.updateMessageAccount).toHaveBeenCalledTimes(1);
  expect(toggleBtn).toBeDisabled();

  await act(async () => {
    resolveToggle({ ...gmailAccount, enabled: false });
  });
  expect(setAccounts).toHaveBeenCalledTimes(1);
  const updater = setAccounts.mock.calls[0][0];
  expect(updater([gmailAccount])[0].enabled).toBe(false);

  const reply = await screen.findByLabelText('Reply Template');
  fireEvent.change(reply, { target: { value: 'First edit' } });
  const saveBtn = screen.getByRole('button', { name: /Save Config/ });
  fireEvent.click(saveBtn);
  fireEvent.click(saveBtn);
  expect(api.patchSettingsSlice).toHaveBeenCalledTimes(1);
  expect(saveBtn).toBeDisabled();

  fireEvent.change(reply, { target: { value: 'Second edit while saving' } });
  await act(async () => {
    resolveSave({ ok: true });
  });
  expect(screen.getByRole('button', { name: /Save Config/ })).not.toBeDisabled();
  expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
});

describe('Messages config unsaved changes guard (#24351)', () => {
  const renderGuarded = () => {
    api.getGoogleAuthStatus.mockResolvedValue({ hasCredentials: true, hasTokens: true });
    const router = createMemoryRouter([
      { path: '/messages/config', element: <ConfigTab accounts={[gmailAccount]} setAccounts={vi.fn()} /> },
      { path: '/messages/inbox', element: <div>Inbox screen</div> },
    ], { initialEntries: ['/messages/config'] });
    render(<RouterProvider router={router} />);
    return router;
  };

  it('asks before leaving with an edited reply template, keeps it on Keep editing and leaves on Discard', async () => {
    const router = renderGuarded();
    const template = await screen.findByLabelText('Reply Template');
    fireEvent.change(template, { target: { value: 'Edited template' } });

    await act(async () => { await router.navigate('/messages/inbox'); });
    expect(screen.getByText('Discard your unsaved message config changes?')).toBeInTheDocument();
    expect(screen.queryByText('Inbox screen')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByLabelText('Reply Template')).toHaveValue('Edited template');

    await act(async () => { await router.navigate('/messages/inbox'); });
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(await screen.findByText('Inbox screen')).toBeInTheDocument();
    expect(api.patchSettingsSlice).not.toHaveBeenCalled();
  });

  it('leaves without a prompt when nothing was edited', async () => {
    const router = renderGuarded();
    await screen.findByLabelText('Reply Template');
    await act(async () => { await router.navigate('/messages/inbox'); });
    expect(await screen.findByText('Inbox screen')).toBeInTheDocument();
  });

  it('leaves without a prompt once the edit has been saved', async () => {
    api.patchSettingsSlice.mockResolvedValue({});
    const router = renderGuarded();
    fireEvent.change(await screen.findByLabelText('Reply Template'), { target: { value: 'Edited template' } });
    fireEvent.click(screen.getByRole('button', { name: /Save Config/ }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Message config saved'));
    await act(async () => { await router.navigate('/messages/inbox'); });
    expect(await screen.findByText('Inbox screen')).toBeInTheDocument();
  });
});
