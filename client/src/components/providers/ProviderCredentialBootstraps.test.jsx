import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getProviderBootstraps, saveProviderBootstraps } from '../../services/apiProviders.js';
import ProviderCredentialBootstraps from './ProviderCredentialBootstraps';

vi.mock('../../services/apiProviders.js', () => ({
  getProviderBootstraps: vi.fn(),
  saveProviderBootstraps: vi.fn(),
}));
vi.mock('../../hooks/useProviderCatalog', () => ({
  invalidateProviderCatalog: vi.fn(),
}));
vi.mock('../ui/Toast');

const CORP_AUTH = {
  label: 'Corp auth wrapper',
  command: 'corp-auth',
  args: ['run'],
  argsSeparator: '--',
};

const toggleButton = () => screen.getByRole('button', { name: /Credential bootstraps/ });

describe('ProviderCredentialBootstraps', () => {
  beforeEach(() => vi.resetAllMocks());

  it('shows a loading state instead of a read warning while the initial fetch is pending', async () => {
    let resolveFetch;
    getProviderBootstraps.mockReturnValueOnce(new Promise((resolve) => { resolveFetch = resolve; }));

    render(<ProviderCredentialBootstraps />);

    expect(within(toggleButton()).getByText('Loading…')).toBeVisible();
    expect(screen.queryByText('None configured')).not.toBeInTheDocument();

    fireEvent.click(toggleButton());

    expect(screen.getByRole('status')).toHaveTextContent('Loading credential bootstraps…');
    expect(screen.queryByText(/Could not read the configured bootstraps/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add bootstrap' })).toBeDisabled();

    // Resolving with an empty table after the user expanded the section must not collapse it.
    await act(async () => { resolveFetch({ bootstraps: {} }); });

    expect(toggleButton()).toHaveAttribute('aria-expanded', 'true');
    expect(screen.queryByText('Loading credential bootstraps…')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add bootstrap' })).toBeEnabled();
  });

  it('shows a warning banner with Retry on failure, keeps Add bootstrap disabled, and recovers on Retry', async () => {
    getProviderBootstraps
      .mockRejectedValueOnce(new Error('Host control offline'))
      .mockResolvedValueOnce({ bootstraps: { 'corp-auth': CORP_AUTH } });

    render(<ProviderCredentialBootstraps />);

    expect(await within(toggleButton()).findByText('Not available')).toBeVisible();

    fireEvent.click(toggleButton());

    const banner = screen.getByRole('status');
    expect(banner).toHaveTextContent('Could not read the configured bootstraps. Host control offline');
    expect(screen.getByRole('button', { name: 'Add bootstrap' })).toBeDisabled();

    fireEvent.click(within(banner).getByRole('button', { name: 'Retry' }));

    expect(await screen.findByText('Corp auth wrapper')).toBeVisible();
    expect(screen.queryByText(/Could not read the configured bootstraps/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add bootstrap' })).toBeEnabled();
    expect(getProviderBootstraps).toHaveBeenCalledTimes(2);
    expect(getProviderBootstraps).toHaveBeenNthCalledWith(2, { silent: true, hostControlOptional: true });
  });

  it('ignores late responses after unmount', async () => {
    let resolveFetch;
    getProviderBootstraps.mockReturnValueOnce(new Promise((resolve) => { resolveFetch = resolve; }));

    const { unmount } = render(<ProviderCredentialBootstraps />);
    unmount();

    await act(async () => { resolveFetch({ bootstraps: { 'corp-auth': CORP_AUTH } }); });
    expect(saveProviderBootstraps).not.toHaveBeenCalled();
  });
});
