import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import ForgeScopeFix from './ForgeScopeFix';
import { startAppForgeRefresh } from '../../services/apiApps.js';
import { getGitHubLogins, switchGitHubAccount } from '../../services/apiGithub.js';

vi.mock('../../services/apiApps.js', () => ({
  startAppForgeRefresh: vi.fn(),
  appForgeRefreshEventsUrl: vi.fn(),
  cancelAppForgeRefresh: vi.fn(),
}));
vi.mock('../../services/apiGithub.js', () => ({ getGitHubLogins: vi.fn(), switchGitHubAccount: vi.fn() }));
vi.mock('../ui/Toast', () => ({ default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn() }) }));

const host = 'github.example.com';
const logins = [{ login: 'other-bot', active: true }, { login: 'release-bot', active: false }];

describe('ForgeScopeFix', () => {
  it("switches the account on the app's own host after a refused refresh, then allows another try", async () => {
    startAppForgeRefresh.mockRejectedValue(Object.assign(new Error(`Switch to release-bot on ${host}, then try again.`), {
      code: 'FORGE_ACCOUNT_NOT_ACTIVE', context: { host, expectedAccount: 'release-bot' },
    }));
    getGitHubLogins.mockResolvedValue({ logins });
    switchGitHubAccount.mockResolvedValue({ login: 'release-bot', logins });
    render(<ForgeScopeFix appId="app-1" failure={{ host, scopes: ['workflow'], refreshable: true, message: 'Missing scope' }} />);
    const authorize = () => screen.getByRole('button', { name: 'Authorize workflow' });

    fireEvent.click(authorize());
    fireEvent.click(await screen.findByRole('button', { name: 'Switch GitHub account' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Use @release-bot' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(getGitHubLogins).toHaveBeenCalledWith(host);
    expect(switchGitHubAccount).toHaveBeenCalledWith(host, 'release-bot');

    fireEvent.click(authorize());
    await waitFor(() => expect(startAppForgeRefresh).toHaveBeenCalledTimes(2));
  });
});
