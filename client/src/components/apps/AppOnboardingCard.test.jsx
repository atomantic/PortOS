import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AppOnboardingCard from './AppOnboardingCard';
import { previewAppOnboarding, configureAppOnboarding, verifyAppOnboarding, prepareAppOnboardingPr } from '../../services/apiApps.js';

vi.mock('../../services/apiApps.js', () => ({
  previewAppOnboarding: vi.fn(),
  configureAppOnboarding: vi.fn(),
  verifyAppOnboarding: vi.fn(),
  disableAppOnboarding: vi.fn(),
  prepareAppOnboardingPr: vi.fn(),
}));

const app = { id: 'example-app', overallStatus: 'online', contributionMode: 'upstream' };
const plan = { status: 'ready', token: 'fixture-token', host: '100.64.0.50', url: 'http://100.64.0.50:5701/', message: 'Ready' };

beforeEach(() => {
  vi.resetAllMocks();
  previewAppOnboarding.mockResolvedValue(plan);
  configureAppOnboarding.mockResolvedValue({ ...plan, status: 'configured' });
  verifyAppOnboarding.mockResolvedValue({ ...plan, status: 'configured', reachable: true });
  prepareAppOnboardingPr.mockResolvedValue({ id: 'fixture-task' });
});

describe('standard onboarding UI', () => {
  it('requires explicit review before enabling private access, and verifies separately from running', async () => {
    const refresh = vi.fn();
    const props = { app, onRefresh: refresh, onStandardize: vi.fn() };
    const { rerender } = render(<AppOnboardingCard {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open onboarding' }));
    const configure = await screen.findByRole('button', { name: 'Save private launch setting' });
    expect(configure).toBeDisabled();
    expect(screen.queryByRole('link', { name: 'Open verified private endpoint' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(configure);
    await waitFor(() => expect(configureAppOnboarding).toHaveBeenCalledWith(app.id, plan.token, { silent: true }));
    fireEvent.click(await screen.findByRole('button', { name: 'Verify private launch' }));
    await waitFor(() => expect(verifyAppOnboarding).toHaveBeenCalled());
    expect(screen.queryByRole('link', { name: 'Open verified private endpoint' })).not.toBeInTheDocument();
    rerender(<AppOnboardingCard {...props} app={{ ...app, privateLaunchHost: plan.host, uiPort: 5701 }} />);
    expect(await screen.findByRole('link', { name: 'Open verified private endpoint' })).toHaveAttribute('href', plan.url);
    rerender(<AppOnboardingCard {...props} app={{ ...app, privateLaunchHost: null, uiPort: 5701 }} />);
    expect(screen.queryByRole('link', { name: 'Open verified private endpoint' })).not.toBeInTheDocument();
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('creates only missing configs and distinguishes PR destinations', async () => {
    previewAppOnboarding.mockResolvedValue({ status: 'needs-pm2', message: 'Missing' });
    const start = vi.fn();
    render(<AppOnboardingCard app={app} onRefresh={vi.fn()} onStandardize={start} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open onboarding' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Create missing PM2 configuration' }));
    expect(start).toHaveBeenCalledWith({ onlyIfMissing: true });
    fireEvent.click(screen.getByRole('button', { name: 'Prepare PR to upstream' }));
    await waitFor(() => expect(prepareAppOnboardingPr).toHaveBeenCalledWith(app.id, 'upstream', { silent: true }));
    fireEvent.click(await screen.findByRole('button', { name: 'Prepare PR to fork' }));
    await waitFor(() => expect(prepareAppOnboardingPr).toHaveBeenCalledWith(app.id, 'origin', { silent: true }));
  });
});
