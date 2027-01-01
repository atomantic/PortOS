import { useContext } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Link, MemoryRouter } from '../lib/router/index.js';
import PasswordRiskWarning, { HostSecurityStatus, PasswordRiskBlocksWelcome } from './PasswordRiskWarning.jsx';
import Drawer from './Drawer.jsx';
import { getAuthStatus, getPasswordRiskStatus } from '../services/apiAuth.js';
import socket from '../services/socket.js';

vi.mock('../services/apiAuth.js', () => ({ getAuthStatus: vi.fn(), getPasswordRiskStatus: vi.fn() }));
vi.mock('../services/socket.js', () => ({
  default: { on: vi.fn(), off: vi.fn(), emit: vi.fn(), connected: true },
}));
const fireSocketEvent = (event, payload = {}) => {
  for (const [name, handler] of socket.on.mock.calls) if (name === event) handler(payload);
};

const renderWarning = () => render(<MemoryRouter><PasswordRiskWarning /><Link to="/">Home</Link><Link to="/apps">Apps</Link></MemoryRouter>);
beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  getAuthStatus.mockResolvedValue({ enabled: false });
  getPasswordRiskStatus.mockResolvedValue({ enabled: false, revision: 'initial' });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('password risk warning', () => {
  it('requires explicit consent saved in this browser and survives remount', async () => {
    renderWarning();
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('compromised machine');
    expect(dialog).toHaveTextContent('Cloudflare');
    const dismiss = screen.getByRole('button', { name: 'Accept risk and dismiss' });
    expect(dismiss).toBeDisabled();
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.click(dialog.parentElement);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox'));
    const write = vi.spyOn(window.localStorage, 'setItem').mockImplementationOnce(() => { throw new Error('storage blocked'); });
    fireEvent.click(dismiss);
    expect(screen.getByRole('alert')).toHaveTextContent('could not be saved in this browser');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    write.mockRestore();
    fireEvent.click(dismiss);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    cleanup();
    renderWarning();
    await waitFor(() => expect(getPasswordRiskStatus).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // A different browser has its own empty storage: another browser's consent
    // (or a server-side acknowledgement field) cannot suppress this warning.
    cleanup();
    localStorage.clear();
    getPasswordRiskStatus.mockResolvedValue({ enabled: false, revision: 'initial', acknowledgementRequired: false });
    renderWarning();
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it('keeps keyboard ownership when a route drawer opens behind it', async () => {
    const closeDrawer = vi.fn();
    const shell = open => (
      <MemoryRouter>
        <PasswordRiskWarning>
          <Drawer open={open} title="Route drawer" onClose={closeDrawer} />
        </PasswordRiskWarning>
      </MemoryRouter>
    );
    const { rerender } = render(shell(false));
    const checkbox = await screen.findByRole('checkbox');
    expect(checkbox).toHaveFocus();
    rerender(shell(true));
    expect(checkbox).toHaveFocus();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(closeDrawer).not.toHaveBeenCalled();

    fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole('button', { name: 'Accept risk and dismiss' }));
    expect(screen.getByRole('button', { name: 'Close Route drawer' })).toHaveFocus();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(closeDrawer).toHaveBeenCalledOnce();
  });

  it('invalidates an offline browser acknowledgement when the password revision changes', async () => {
    renderWarning();
    fireEvent.click(await screen.findByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Accept risk and dismiss' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    cleanup();
    getPasswordRiskStatus.mockResolvedValue({ enabled: false, revision: 'after-password-removal' });
    renderWarning();
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it('leaves password settings accessible but warns again if setup was abandoned', async () => {
    renderWarning();
    fireEvent.click(await screen.findByRole('link', { name: 'Set a PortOS password' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('link', { name: 'Home' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    getPasswordRiskStatus.mockResolvedValue({ enabled: true, revision: 'password-set' });
    fireEvent(window, new Event('portos:auth-changed'));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('does not warn an instance with a password', async () => {
    getPasswordRiskStatus.mockResolvedValue({ enabled: true, revision: 'password-set' });
    renderWarning();
    await waitFor(() => expect(getPasswordRiskStatus).toHaveBeenCalled());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('rechecks a password removal broadcast and applies the protected posture without a racing read', async () => {
    getPasswordRiskStatus.mockResolvedValue({ enabled: true, revision: 'password-set' });
    renderWarning();
    await act(async () => {});
    getPasswordRiskStatus.mockResolvedValue({ enabled: false, revision: 'rotated-on-removal' });
    act(() => fireSocketEvent('auth:password-risk:changed', { enabled: false }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(getPasswordRiskStatus).toHaveBeenCalledTimes(2);

    act(() => fireSocketEvent('auth:password-risk:changed', { enabled: true }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(getPasswordRiskStatus).toHaveBeenCalledTimes(2);
  });

  it('uses public auth status when the risk endpoint is unavailable on a protected instance', async () => {
    getPasswordRiskStatus.mockRejectedValue(new Error('unavailable'));
    getAuthStatus.mockResolvedValue({ enabled: true });
    renderWarning();
    await waitFor(() => expect(getAuthStatus).toHaveBeenCalledWith({ silent: true }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('persists check-error dismissal across focus, navigation and remount without accepting known risk', async () => {
    getPasswordRiskStatus.mockResolvedValue({ unexpected: true });
    renderWarning();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
    expect(sessionStorage.getItem('portos-password-check-dismissed-v1')).toBe('true');
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(getAuthStatus).toHaveBeenCalledTimes(2));
    await act(async () => fireEvent.click(screen.getByRole('link', { name: 'Apps' })));
    expect(getAuthStatus).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    cleanup();
    renderWarning();
    await waitFor(() => expect(getAuthStatus).toHaveBeenCalledTimes(3));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    getPasswordRiskStatus.mockResolvedValue({ enabled: false, revision: 'initial' });
    fireEvent(window, new Event('portos:auth-changed'));
    expect(await screen.findByRole('checkbox')).toBeInTheDocument();
  });

  it('shows a recoverable status error without offering risk acceptance on an unknown status', async () => {
    getPasswordRiskStatus.mockRejectedValueOnce(new Error('offline'));
    renderWarning();
    expect(await screen.findByRole('alert')).toHaveTextContent('could not confirm');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Security settings' })).toHaveAttribute('href', '/settings/security');
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('checkbox')).toBeInTheDocument();
  });

  it('does not show password warning when server is unreachable', async () => {
    const unreachableErr = Object.assign(new Error('Server unreachable — check your connection and try again'), {
      code: 'SERVER_UNREACHABLE',
    });
    getPasswordRiskStatus.mockRejectedValue(unreachableErr);
    getAuthStatus.mockRejectedValue(unreachableErr);
    renderWarning();
    await waitFor(() => expect(getPasswordRiskStatus).toHaveBeenCalled());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('preserves protected status and avoids warning during server restart, then recovers on reconnect', async () => {
    // Initially protected
    getPasswordRiskStatus.mockResolvedValue({ enabled: true, revision: 'pw-1' });
    renderWarning();
    await waitFor(() => expect(getPasswordRiskStatus).toHaveBeenCalled());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Server goes down (restart during update)
    const unreachableErr = Object.assign(new Error('Server unreachable — check your connection and try again'), {
      code: 'SERVER_UNREACHABLE',
    });
    getPasswordRiskStatus.mockRejectedValue(unreachableErr);
    getAuthStatus.mockRejectedValue(unreachableErr);

    await act(async () => fireEvent(window, new Event('focus')));
    expect(getPasswordRiskStatus).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    // Reconnects after restart still protected
    getPasswordRiskStatus.mockResolvedValue({ enabled: true, revision: 'pw-1' });
    fireSocketEvent('connect');
    await waitFor(() => expect(getPasswordRiskStatus).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('shows password risk warning when server reconnects without a password', async () => {
    // Initial unreachable state (e.g. fresh reload while server is updating)
    const unreachableErr = Object.assign(new Error('Server unreachable — check your connection and try again'), {
      code: 'SERVER_UNREACHABLE',
    });
    getPasswordRiskStatus.mockRejectedValue(unreachableErr);
    getAuthStatus.mockRejectedValue(unreachableErr);
    renderWarning();
    await waitFor(() => expect(getPasswordRiskStatus).toHaveBeenCalled());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Server comes back online and reports no password set
    getPasswordRiskStatus.mockResolvedValue({ enabled: false, revision: 'unprotected-rev' });
    fireSocketEvent('connect');
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(screen.getByRole('checkbox')).toBeInTheDocument();
  });

  it('exposes HostSecurityStatus across checking, unprotected, risk_accepted, protected, and unknown while keeping PasswordRiskBlocksWelcome unchanged', async () => {
    function SecurityProbe() {
      const blocks = useContext(PasswordRiskBlocksWelcome);
      const status = useContext(HostSecurityStatus);
      return (
        <>
          <output data-testid="blocks">{String(blocks)}</output>
          <output data-testid="security-status">{status}</output>
        </>
      );
    }

    let resolveCheck;
    getPasswordRiskStatus.mockReturnValueOnce(new Promise((resolve) => { resolveCheck = resolve; }));
    render(
      <MemoryRouter>
        <PasswordRiskWarning>
          <SecurityProbe />
        </PasswordRiskWarning>
      </MemoryRouter>,
    );

    expect(screen.getByTestId('blocks')).toHaveTextContent('null');
    expect(screen.getByTestId('security-status')).toHaveTextContent('checking');

    await act(async () => {
      resolveCheck({ enabled: false, revision: 'rev-1' });
    });
    expect(screen.getByTestId('blocks')).toHaveTextContent('true');
    expect(screen.getByTestId('security-status')).toHaveTextContent('unprotected');

    fireEvent.click(await screen.findByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Accept risk and dismiss' }));
    expect(screen.getByTestId('blocks')).toHaveTextContent('false');
    expect(screen.getByTestId('security-status')).toHaveTextContent('risk_accepted');

    act(() => fireSocketEvent('auth:password-risk:changed', { enabled: true }));
    expect(screen.getByTestId('blocks')).toHaveTextContent('false');
    expect(screen.getByTestId('security-status')).toHaveTextContent('protected');

    cleanup();
    getPasswordRiskStatus.mockRejectedValueOnce(new Error('failed'));
    getAuthStatus.mockResolvedValueOnce({ enabled: false });
    render(
      <MemoryRouter>
        <PasswordRiskWarning>
          <SecurityProbe />
        </PasswordRiskWarning>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByTestId('security-status')).toHaveTextContent('unknown'));
    expect(screen.getByTestId('blocks')).toHaveTextContent('false');
  });

  it('invalidates protected posture on an explicit disable event when the refresh fails, then recovers on reconnect', async () => {
    function SecurityProbe() {
      const blocks = useContext(PasswordRiskBlocksWelcome);
      const status = useContext(HostSecurityStatus);
      return (
        <>
          <output data-testid="blocks">{String(blocks)}</output>
          <output data-testid="security-status">{status}</output>
        </>
      );
    }

    getPasswordRiskStatus.mockResolvedValueOnce({ enabled: true, revision: 'pw-1' });
    render(
      <MemoryRouter>
        <PasswordRiskWarning>
          <SecurityProbe />
        </PasswordRiskWarning>
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByTestId('security-status')).toHaveTextContent('protected'));
    expect(screen.getByTestId('blocks')).toHaveTextContent('false');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Another browser disables the password, but the follow-up status read is unreachable.
    const unreachableErr = Object.assign(new Error('Server unreachable — check your connection and try again'), {
      code: 'SERVER_UNREACHABLE',
    });
    getPasswordRiskStatus.mockRejectedValueOnce(unreachableErr);
    getAuthStatus.mockRejectedValueOnce(unreachableErr);

    await act(async () => {
      fireSocketEvent('auth:password-risk:changed', { enabled: false });
    });

    await waitFor(() => expect(getPasswordRiskStatus).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('security-status')).toHaveTextContent('unknown');
    expect(screen.getByTestId('blocks')).toHaveTextContent('false');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    // Server recovers on reconnect and confirms the new unacknowledged revision.
    getPasswordRiskStatus.mockResolvedValueOnce({ enabled: false, revision: 'rotated-on-removal' });
    fireSocketEvent('connect');

    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(screen.getByTestId('security-status')).toHaveTextContent('unprotected');
    expect(screen.getByTestId('blocks')).toHaveTextContent('true');

    // Accepting risk still works normally once the revision is verified.
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Accept risk and dismiss' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByTestId('security-status')).toHaveTextContent('risk_accepted');
    expect(screen.getByTestId('blocks')).toHaveTextContent('false');
  });
});
