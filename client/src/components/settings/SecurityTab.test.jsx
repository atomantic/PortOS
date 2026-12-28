import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { pressControl } from '../../test/pressControl.js';
import { SecurityTab } from './SecurityTab';
import {
  clearAuthPassword,
  listAuthSessions,
  getAgentKeyStatus,
  getAuthStatus,
  setAgentKeyEnabled,
  revokeAuthSession,
  revokeAllAgentSessions,
  setAuthPassword,
} from '../../services/apiAuth.js';

vi.mock('../../services/apiAuth.js', () => ({
  getAuthStatus: vi.fn(),
  setAuthPassword: vi.fn(),
  clearAuthPassword: vi.fn(),
  listAuthSessions: vi.fn(),
  revokeAuthSession: vi.fn(),
  revokeAllAgentSessions: vi.fn(),
  getAgentKeyStatus: vi.fn(),
  setAgentKeyEnabled: vi.fn(),
  rotateAgentKey: vi.fn(),
}));

vi.mock('../ui/Toast');

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
};

describe('SecurityTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Most tests don't exercise the sessions panel — default to an empty list
    // so the effect that fetches it doesn't reject unhandled in every test.
    listAuthSessions.mockResolvedValue({ sessions: [] });
    getAgentKeyStatus.mockResolvedValue({ enabled: false, authEnabled: true, path: '~/.portos/agent-key.json', active: false, expiresAt: null });
  });

  it('turns the agent API key on and off from the Security tab', async () => {
    getAuthStatus.mockResolvedValue({ enabled: true });
    setAgentKeyEnabled.mockImplementation(async (on) => ({
      enabled: on, authEnabled: true, path: '~/.portos/agent-key.json', active: on, expiresAt: on ? Date.now() + 86_400_000 : null,
    }));

    render(<SecurityTab />);

    fireEvent.click(await screen.findByRole('button', { name: 'Turn on' }));
    expect(await screen.findByText('Agent API key on')).toBeInTheDocument();
    expect(screen.getByText('~/.portos/agent-key.json')).toBeInTheDocument();
    expect(setAgentKeyEnabled).toHaveBeenCalledWith(true);

    fireEvent.click(screen.getByRole('button', { name: 'Turn off and revoke' }));
    expect(await screen.findByText('Agent API key off')).toBeInTheDocument();
    expect(setAgentKeyEnabled).toHaveBeenLastCalledWith(false);
  });

  it('hides the agent API key card while no password is set', async () => {
    getAuthStatus.mockResolvedValue({ enabled: false });

    render(<SecurityTab />);

    expect(await screen.findByText('Login password disabled')).toBeInTheDocument();
    expect(screen.queryByText(/Agent API key/)).not.toBeInTheDocument();
    expect(getAgentKeyStatus).not.toHaveBeenCalled();
  });

  afterEach(() => {
    cleanup();
  });

  it('renders the enabled password controls after a valid status response', async () => {
    getAuthStatus.mockResolvedValue({ enabled: true });

    render(<SecurityTab />);

    expect(await screen.findByText('Login password enabled')).toBeInTheDocument();
    expect(screen.getByText('Change password')).toBeInTheDocument();
    expect(screen.getByLabelText('Current password')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Disable login' })).toBeInTheDocument();
    expect(screen.queryByText('Set a password')).not.toBeInTheDocument();
    expect(getAuthStatus).toHaveBeenCalledWith({ silent: true });
  });

  it('renders the disabled password controls after a valid status response', async () => {
    getAuthStatus.mockResolvedValue({ enabled: false });

    render(<SecurityTab />);

    expect(await screen.findByText('Login password disabled')).toBeInTheDocument();
    expect(screen.getByText(/host control stays restricted to loopback/i)).toBeInTheDocument();
    expect(screen.getByText(/First-time setup requires a loopback URL/i)).toBeInTheDocument();
    expect(screen.getByText('Set a password')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Enable login' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Current password')).not.toBeInTheDocument();
    const newPassword = screen.getByLabelText('New password');
    expect(newPassword).toHaveAttribute('aria-describedby', 'security-new-hint');
    expect(document.getElementById(newPassword.getAttribute('aria-describedby'))).toHaveTextContent('Minimum 8 characters.');
  });

  it('keeps both password flows hidden when the status request rejects', async () => {
    getAuthStatus.mockRejectedValue(new Error('Server unavailable'));

    render(<SecurityTab />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Authentication status unknown');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByText('Login password disabled')).not.toBeInTheDocument();
    expect(screen.queryByText('Set a password')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Enable login' })).not.toBeInTheDocument();
  });

  it('treats a malformed success payload as an unknown status', async () => {
    getAuthStatus.mockResolvedValue({ enabled: 'false' });

    render(<SecurityTab />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Authentication status unknown');
    expect(screen.queryByText('Login password disabled')).not.toBeInTheDocument();
    expect(screen.queryByText('Set a password')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Enable login' })).not.toBeInTheDocument();
  });

  it('retries a failed status load and restores the matching controls', async () => {
    getAuthStatus
      .mockRejectedValueOnce(new Error('Server unavailable'))
      .mockResolvedValueOnce({ enabled: true });

    render(<SecurityTab />);

    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));

    expect(await screen.findByText('Login password enabled')).toBeInTheDocument();
    expect(screen.getByText('Change password')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await waitFor(() => expect(getAuthStatus).toHaveBeenCalledTimes(2));
  });

  it('shows an agent session with a revoke button that does not touch the password form', async () => {
    getAuthStatus.mockResolvedValue({ enabled: true });
    listAuthSessions.mockResolvedValue({
      sessions: [
        { id: 'agent-1', label: 'agent', expiresAt: Date.parse('2026-10-01T00:00:00Z') },
        { id: 'browser-1', label: null, expiresAt: Date.parse('2026-10-01T00:00:00Z') },
      ],
    });

    render(<SecurityTab />);

    expect(await screen.findByText('1 agent session')).toBeInTheDocument();
    expect(screen.getByText(/^Expires /)).toBeInTheDocument();
    // Only the labeled agent session gets a row — not the caller's own browser session.
    expect(screen.getAllByRole('button', { name: /^Revoke agent session 1 \(Expires / })).toHaveLength(1);
  });

  it('revokes an agent session without signing the user out', async () => {
    getAuthStatus.mockResolvedValue({ enabled: true });
    listAuthSessions.mockResolvedValue({
      sessions: [{ id: 'agent-1', label: 'agent', current: true, createdAt: Date.parse('2026-09-30T00:00:00Z'), expiresAt: Date.parse('2026-10-01T00:00:00Z') }],
    });
    revokeAuthSession.mockResolvedValue({ ok: true });

    render(<SecurityTab />);

    fireEvent.click(await screen.findByRole('button', { name: /^Revoke current agent session 1 \(Started / }));

    await waitFor(() => expect(revokeAuthSession).toHaveBeenCalledWith('agent-1'));
    await waitFor(() => expect(screen.queryByText('1 agent session')).not.toBeInTheDocument());
    // Revoking is scoped to that one session — the password form stays intact.
    expect(screen.getByText('Login password enabled')).toBeInTheDocument();
  });

  it('dismisses disable-login confirmation with Escape, clears the draft, and returns focus', async () => {
    const user = userEvent.setup();
    getAuthStatus.mockResolvedValue({ enabled: true });
    render(<SecurityTab />);

    const disable = () => screen.getByRole('button', { name: 'Disable login' });
    const password = () => screen.getByLabelText('Enter current password to confirm');
    await pressControl(user, await screen.findByRole('button', { name: 'Disable login' }));
    expect(password()).toHaveFocus();
    await user.type(password(), 'draft-password{Escape}');

    expect(screen.queryByLabelText('Enter current password to confirm')).toBeNull();
    expect(disable()).toHaveFocus();
    expect(clearAuthPassword).not.toHaveBeenCalled();

    await user.keyboard('{Enter}');
    expect(password()).toHaveValue('');
  });

  it('dismisses revoke-all confirmation with Escape and returns focus', async () => {
    const user = userEvent.setup();
    getAuthStatus.mockResolvedValue({ enabled: true });
    listAuthSessions.mockResolvedValue({
      sessions: [{ id: 'agent-1', label: 'agent', expiresAt: Date.parse('2026-10-01T00:00:00Z') }],
    });
    render(<SecurityTab />);

    const trigger = { name: 'Revoke all agent sessions' };
    await pressControl(user, await screen.findByRole('button', trigger));
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await user.keyboard('{Escape}');

    expect(screen.queryByRole('button', { name: 'Confirm revoke all' })).toBeNull();
    expect(screen.getByRole('button', trigger)).toHaveFocus();
    expect(revokeAllAgentSessions).not.toHaveBeenCalled();
  });

  it('revokes all agent sessions only after confirmation', async () => {
    getAuthStatus.mockResolvedValue({ enabled: true });
    listAuthSessions.mockResolvedValue({
      sessions: [
        { id: 'agent-1', label: 'agent', expiresAt: Date.parse('2026-10-01T00:00:00Z') },
        { id: 'agent-2', label: 'agent', expiresAt: Date.parse('2026-10-01T00:00:00Z') },
      ],
    });
    revokeAllAgentSessions.mockResolvedValue({ ok: true, revoked: 2 });

    render(<SecurityTab />);

    fireEvent.click(await screen.findByRole('button', { name: 'Revoke all agent sessions' }));
    // First click only asks for confirmation.
    expect(revokeAllAgentSessions).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm revoke all' }));

    await waitFor(() => expect(revokeAllAgentSessions).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByText('2 agent sessions')).not.toBeInTheDocument());
    expect(screen.getByText('Login password enabled')).toBeInTheDocument();
  });

  it('shows the newest five sessions, keeping the current one, until Show all is pressed', async () => {
    getAuthStatus.mockResolvedValue({ enabled: true });
    const day = (n) => Date.parse(`2026-10-${String(n).padStart(2, '0')}T12:00:00Z`);
    listAuthSessions.mockResolvedValue({
      sessions: [1, 2, 3, 4, 5, 6, 7].map((n) => ({
        id: `agent-${n}`,
        label: 'agent',
        expiresAt: day(n + 10),
        // The oldest is the one in use, and one record predates `createdAt`.
        ...(n === 7 ? {} : { createdAt: day(n) }),
        ...(n === 1 ? { current: true } : {}),
      })),
    });

    render(<SecurityTab />);

    const list = await screen.findByRole('list', { name: 'Agent sessions' });
    const rows = () => within(list).getAllByRole('listitem').map((li) => li.textContent);
    expect(rows()).toHaveLength(5);
    expect(rows()[0]).toMatch(/^Expires /);
    expect(rows()[1]).toMatch(/^Started .*, expires /);
    expect(rows()[4]).toContain('Given to new agents');
    expect(rows().filter((row) => row.includes('Given to new agents'))).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'Show all 7' }));
    expect(rows()).toHaveLength(7);
  });

  it('refreshes agent sessions when password is changed', async () => {
    getAuthStatus.mockResolvedValue({ enabled: true });
    listAuthSessions
      .mockResolvedValueOnce({
        sessions: [{ id: 'agent-1', label: 'agent', expiresAt: Date.parse('2026-10-01T00:00:00Z') }],
      })
      .mockResolvedValueOnce({
        sessions: [],
      });
    setAuthPassword.mockResolvedValue({ enabled: true });

    render(<SecurityTab />);

    expect(await screen.findByText('1 agent session')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'old-password' } });
    fireEvent.change(screen.getByLabelText('New password'), { target: { value: 'new-password-123' } });
    fireEvent.change(screen.getByLabelText('Confirm new password'), { target: { value: 'new-password-123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Update password' }));

    await waitFor(() => expect(setAuthPassword).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByText('1 agent session')).not.toBeInTheDocument());
    expect(listAuthSessions).toHaveBeenCalledTimes(2);
  });

  it('reports a failed agent-session read with Retry instead of hiding the revoke panel', async () => {
    getAuthStatus.mockResolvedValue({ enabled: true });
    listAuthSessions
      .mockRejectedValueOnce(new Error('sessions down'))
      .mockResolvedValueOnce({
        sessions: [{ id: 'agent-1', label: 'agent', expiresAt: Date.parse('2026-10-01T00:00:00Z') }],
      });

    render(<SecurityTab />);

    expect(await screen.findByText(/Could not load agent sessions/)).toBeInTheDocument();
    expect(screen.queryByText(/agent session\b/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('1 agent session')).toBeInTheDocument();
    expect(screen.queryByText(/Could not load agent sessions/)).not.toBeInTheDocument();
  });

  it('hides the sessions panel when auth is disabled', async () => {
    getAuthStatus.mockResolvedValue({ enabled: false });

    render(<SecurityTab />);

    expect(await screen.findByText('Login password disabled')).toBeInTheDocument();
    expect(listAuthSessions).not.toHaveBeenCalled();
    expect(screen.queryByText(/agent session/)).not.toBeInTheDocument();
  });

  it('ignores an obsolete failure when a newer StrictMode request succeeds', async () => {
    const firstRequest = deferred();
    const secondRequest = deferred();
    getAuthStatus
      .mockReturnValueOnce(firstRequest.promise)
      .mockReturnValueOnce(secondRequest.promise);

    render(
      <StrictMode>
        <SecurityTab />
      </StrictMode>,
    );

    await waitFor(() => expect(getAuthStatus).toHaveBeenCalledTimes(2));
    await act(async () => firstRequest.reject(new Error('Server unavailable')));
    await act(async () => secondRequest.resolve({ enabled: true }));

    expect(await screen.findByText('Login password enabled')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
