import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from '../../lib/router/index.js';
import AppOnboardingCard from './AppOnboardingCard';
import {
  previewAppOnboarding, configureAppOnboarding, verifyAppOnboarding, disableAppOnboarding, prepareAppOnboardingPr,
} from '../../services/apiApps.js';

vi.mock('../../services/apiApps.js', () => ({
  previewAppOnboarding: vi.fn(),
  configureAppOnboarding: vi.fn(),
  verifyAppOnboarding: vi.fn(),
  disableAppOnboarding: vi.fn(),
  prepareAppOnboardingPr: vi.fn(),
}));

const app = { id: 'example-app', overallStatus: 'online', contributionMode: 'upstream' };
const plan = { status: 'ready', token: 'fixture-token', host: '100.64.0.50', url: 'http://100.64.0.50:5701/', message: 'Ready' };

function renderCard(props) {
  const result = render(
    <MemoryRouter>
      <AppOnboardingCard {...props} />
    </MemoryRouter>,
  );
  return {
    ...result,
    rerenderCard: (nextProps) => result.rerender(
      <MemoryRouter>
        <AppOnboardingCard {...nextProps} />
      </MemoryRouter>,
    ),
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  previewAppOnboarding.mockResolvedValue(plan);
  configureAppOnboarding.mockResolvedValue({ ...plan, status: 'configured' });
  verifyAppOnboarding.mockResolvedValue({ ...plan, status: 'configured', reachable: true });
  disableAppOnboarding.mockResolvedValue({ ok: true });
  prepareAppOnboardingPr.mockResolvedValue({ id: 'fixture-task' });
});

describe('standard onboarding UI', () => {
  it('requires explicit review before enabling private access, and verifies separately from running', async () => {
    const refresh = vi.fn();
    const props = { app, onRefresh: refresh, onStandardize: vi.fn() };
    const { rerenderCard } = renderCard(props);
    fireEvent.click(screen.getByRole('button', { name: 'Open onboarding' }));
    const configure = await screen.findByRole('button', { name: 'Save private launch setting' });
    expect(configure).toBeDisabled();
    expect(screen.queryByRole('link', { name: 'Open verified private endpoint' })).not.toBeInTheDocument();
    const details = screen.getByText('Technical details & isolation caveats').closest('details');
    expect(details).toBeInTheDocument();
    expect(details).not.toHaveAttribute('open');
    const credentialWarning = screen.getByText(/Do not sign into PortOS using that IP/i);
    expect(credentialWarning).toBeVisible();
    expect(details.contains(credentialWarning)).toBe(false);
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(configure);
    await waitFor(() => expect(configureAppOnboarding).toHaveBeenCalledWith(app.id, plan.token, { silent: true }));
    fireEvent.click(await screen.findByRole('button', { name: 'Verify private launch' }));
    await waitFor(() => expect(verifyAppOnboarding).toHaveBeenCalled());
    expect(screen.queryByRole('link', { name: 'Open verified private endpoint' })).not.toBeInTheDocument();
    rerenderCard({ ...props, app: { ...app, privateLaunchHost: plan.host, uiPort: 5701 } });
    expect(await screen.findByRole('link', { name: 'Open verified private endpoint' })).toHaveAttribute('href', plan.url);
    expect(screen.getByText(/Do not sign into PortOS using that IP/i)).toBeVisible();
    rerenderCard({ ...props, app: { ...app, privateLaunchHost: null, uiPort: 5701 } });
    expect(screen.queryByRole('link', { name: 'Open verified private endpoint' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Do not sign into PortOS using that IP/i)).not.toBeInTheDocument();
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('creates only missing configs, auto-reinspects on completion, and links queued PR tasks', async () => {
    previewAppOnboarding
      .mockResolvedValueOnce({ status: 'needs-pm2', message: 'Missing' })
      .mockResolvedValueOnce(plan);
    prepareAppOnboardingPr
      .mockResolvedValueOnce({ id: 'task/with spaces' })
      .mockResolvedValueOnce({});
    const start = vi.fn();
    const baseProps = { app, onRefresh: vi.fn(), onStandardize: start, isOperating: false, completed: false };
    const { rerenderCard } = renderCard(baseProps);
    fireEvent.click(screen.getByRole('button', { name: 'Open onboarding' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Create missing PM2 configuration' }));
    expect(start).toHaveBeenCalledWith({ onlyIfMissing: true });

    rerenderCard({ ...baseProps, isOperating: true, completed: false });
    expect(screen.getByText('Creating missing PM2 configuration…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Creating PM2 configuration…' })).toBeDisabled();

    rerenderCard({ ...baseProps, isOperating: false, completed: true });
    await waitFor(() => expect(previewAppOnboarding).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole('button', { name: 'Save private launch setting' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Prepare PR to upstream' }));
    await waitFor(() => expect(prepareAppOnboardingPr).toHaveBeenCalledWith(app.id, 'upstream', { silent: true }));
    expect(await screen.findByRole('link', { name: 'Open task in Chief of Staff' }))
      .toHaveAttribute('href', '/cos/tasks?task=task%2Fwith%20spaces&source=user');

    fireEvent.click(screen.getByRole('button', { name: 'Prepare PR to fork' }));
    await waitFor(() => expect(prepareAppOnboardingPr).toHaveBeenCalledWith(app.id, 'origin', { silent: true }));
    expect(await screen.findByText(/Follow the task in Chief of Staff\./)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open task in Chief of Staff' })).not.toBeInTheDocument();
  });

  it('renders inline errors with defined port-error theme tokens', async () => {
    previewAppOnboarding.mockRejectedValueOnce(new Error('Inspection failed on host'));
    renderCard({ app, onRefresh: vi.fn(), onStandardize: vi.fn() });
    fireEvent.click(screen.getByRole('button', { name: 'Open onboarding' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Inspection failed on host');
    expect(alert.className).toContain('text-port-error-text');
    expect(alert.className).toContain('border-port-error');
    expect(alert.className).not.toContain('text-port-danger');
  });

  it('shows spinners and action-specific busy labels across all async onboarding actions', async () => {
    const previewDeferred = Promise.withResolvers();
    const configureDeferred = Promise.withResolvers();
    const verifyDeferred = Promise.withResolvers();
    const disableDeferred = Promise.withResolvers();
    const forkPrDeferred = Promise.withResolvers();
    const upstreamPrDeferred = Promise.withResolvers();

    previewAppOnboarding.mockReturnValueOnce(previewDeferred.promise);
    configureAppOnboarding.mockReturnValueOnce(configureDeferred.promise);
    verifyAppOnboarding.mockReturnValueOnce(verifyDeferred.promise);
    disableAppOnboarding.mockReturnValueOnce(disableDeferred.promise);
    prepareAppOnboardingPr
      .mockReturnValueOnce(forkPrDeferred.promise)
      .mockReturnValueOnce(upstreamPrDeferred.promise);

    renderCard({ app, onRefresh: vi.fn(), onStandardize: vi.fn() });
    fireEvent.click(screen.getByRole('button', { name: 'Open onboarding' }));

    // 1. Preview busy state
    const inspectStatus = await screen.findByText('Inspecting configuration…');
    expect(inspectStatus.querySelector('.animate-spin')).toBeInTheDocument();
    previewDeferred.resolve(plan);
    const saveBtn = await screen.findByRole('button', { name: 'Save private launch setting' });

    // 2. Configure busy state
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(saveBtn);
    const savingBtn = await screen.findByRole('button', { name: 'Saving private launch setting…' });
    expect(savingBtn).toBeDisabled();
    expect(savingBtn.querySelector('.animate-spin')).toBeInTheDocument();
    configureDeferred.resolve({ ...plan, status: 'configured' });

    // 3. Verify busy state
    const verifyBtn = await screen.findByRole('button', { name: 'Verify private launch' });
    fireEvent.click(verifyBtn);
    const verifyingBtn = await screen.findByRole('button', { name: 'Verifying private launch…' });
    expect(verifyingBtn).toBeDisabled();
    expect(verifyingBtn.querySelector('.animate-spin')).toBeInTheDocument();
    verifyDeferred.resolve({ ...plan, status: 'configured', reachable: true });
    await screen.findByRole('button', { name: 'Verify private launch' });

    // 4. Disable busy state
    const disableBtn = screen.getByRole('button', { name: 'Stop and disable private launch' });
    fireEvent.click(disableBtn);
    const disablingBtn = await screen.findByRole('button', { name: 'Disabling private launch…' });
    expect(disablingBtn).toBeDisabled();
    expect(disablingBtn.querySelector('.animate-spin')).toBeInTheDocument();
    disableDeferred.resolve({ ok: true });
    await screen.findByRole('button', { name: 'Inspect startup and private launch' });

    // 5a. PR to fork busy state (only fork button shows busy label)
    fireEvent.click(screen.getByRole('button', { name: 'Prepare PR to fork' }));
    const forkBusyBtn = await screen.findByRole('button', { name: 'Preparing PR to fork…' });
    expect(forkBusyBtn).toBeDisabled();
    expect(forkBusyBtn.querySelector('.animate-spin')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Prepare PR to upstream' })).toBeDisabled();
    forkPrDeferred.resolve({ id: 'fork-task' });
    await screen.findByRole('link', { name: 'Open task in Chief of Staff' });

    // 5b. PR to upstream busy state (only upstream button shows busy label)
    fireEvent.click(screen.getByRole('button', { name: 'Prepare PR to upstream' }));
    const upstreamBusyBtn = await screen.findByRole('button', { name: 'Preparing PR to upstream…' });
    expect(upstreamBusyBtn).toBeDisabled();
    expect(upstreamBusyBtn.querySelector('.animate-spin')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Prepare PR to fork' })).toBeDisabled();
    upstreamPrDeferred.resolve({ id: 'upstream-task' });
    expect(await screen.findByRole('link', { name: 'Open task in Chief of Staff' }))
      .toHaveAttribute('href', '/cos/tasks?task=upstream-task&source=user');
  });
});
