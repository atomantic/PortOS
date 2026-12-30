import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render as renderView, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';

const render = (ui) => renderView(ui, { wrapper: MemoryRouter });

vi.mock('./UntrustedContentPolicyPanel.jsx', () => ({
  default: ({ onActorPresetsSaved, onSaved }) => <button type="button" onClick={() => { onActorPresetsSaved(['reply-draft']); onSaved(); }}>Content safety policies</button>,
}));
vi.mock('./ManagedUntrustedCredentialsCard.jsx', () => ({
  default: ({ savedPresetIds }) => <div data-testid="credentials-presets">{savedPresetIds === null ? 'own read' : savedPresetIds.join(',')}</div>,
}));

vi.mock('./GuardCandidateCard.jsx', () => ({ default: () => <div data-testid="guard-candidate-card" /> }));

vi.mock('../../services/apiLocalLlm.js', () => ({
  getModelAbuseGuardStatus: vi.fn(),
  installModelAbuseGuard: vi.fn(),
  cancelModelAbuseGuardInstall: vi.fn(),
  scanModelAbuseContent: vi.fn(),
}));
vi.mock('../../services/apiImageVideo.js', () => ({
  getHfTokenStatus: vi.fn(),
}));
vi.mock('../../services/socket', () => ({
  default: { on: vi.fn(), off: vi.fn() },
}));

import {
  cancelModelAbuseGuardInstall,
  getModelAbuseGuardStatus,
  installModelAbuseGuard,
  scanModelAbuseContent,
} from '../../services/apiLocalLlm.js';
import { getHfTokenStatus } from '../../services/apiImageVideo.js';
import socket from '../../services/socket';
import toast, { Toaster } from '../ui/Toast';
import ModelAbuseGuardPanel from './ModelAbuseGuardPanel';

const STAGES = [
  { id: 'huggingface-token', label: 'Hugging Face access token', description: 'A read token plus gated-model approval.', ready: true },
  { id: 'python', label: 'Host Python', description: 'A Python interpreter for the dedicated runtime.', ready: true },
  { id: 'venv', label: 'Dedicated Prompt Guard runtime', description: 'A private virtualenv.', ready: false },
  { id: 'packages', label: 'Classifier packages', description: 'Pinned classifier imports.', ready: false },
  { id: 'model', label: 'Pinned model snapshot', description: 'The five required Prompt Guard files.', ready: false },
];

beforeEach(() => {
  vi.clearAllMocks();
  getModelAbuseGuardStatus.mockResolvedValue({
    id: 'llama-prompt-guard-2-86m',
    name: 'Llama Prompt Guard 2 86M',
    sourceUrl: 'https://huggingface.co/meta-llama/Llama-Prompt-Guard-2-86M',
    ready: false,
    modelCached: false,
    runtimeReady: false,
    pythonAvailable: true,
    venvReady: false,
    stages: STAGES,
  });
  getHfTokenStatus.mockResolvedValue({ hfTokenPresent: true, source: 'stored' });
  installModelAbuseGuard.mockResolvedValue({ ok: true, ready: true });
  cancelModelAbuseGuardInstall.mockResolvedValue({ cancelled: true });
});

afterEach(() => { act(() => toast.dismiss()); });

const renderPanel = async () => {
  render(<><ModelAbuseGuardPanel /><Toaster /></>);
  const heading = await screen.findByRole('heading', { name: 'Local screening' });
  expect(heading).toBeInTheDocument();
  expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', heading.id);
  await waitFor(() => expect(screen.queryByText('Checking status…')).toBeNull());
};

describe('ModelAbuseGuardPanel', () => {
  it('hands the actor presets the policy panel stored to the credentials card', async () => {
    await renderPanel();
    expect(screen.getByTestId('credentials-presets')).toHaveTextContent('own read');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Content safety policies' })); });
    expect(screen.getByTestId('credentials-presets')).toHaveTextContent('reply-draft');
  });

  it('updates GitHub readiness on a policy save without losing a scan draft or running a scan', async () => {
    getModelAbuseGuardStatus.mockResolvedValueOnce({ ready: true, contributionAssessment: { ready: false, code: 'untrusted-content-model-required' } })
      .mockResolvedValue({ ready: true, contributionAssessment: { ready: true } });
    await renderPanel();
    expect(screen.getByText('Not ready')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Edit shared defaults' })).toHaveAttribute('href', '/?source=defaults#abuse-policy-source');
    fireEvent.click(screen.getByRole('button', { name: 'Scan text' }));
    const field = screen.getByLabelText('Text to check');
    expect(field).toHaveFocus();
    fireEvent.change(field, { target: { value: 'Draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Content safety policies' }));
    await waitFor(() => expect(screen.getAllByText('Ready')).toHaveLength(2));
    expect(screen.queryByText('Not ready')).not.toBeInTheDocument();
    expect(getModelAbuseGuardStatus).toHaveBeenCalledTimes(2);
    expect(field).toHaveValue('Draft');
    expect(scanModelAbuseContent).not.toHaveBeenCalled();
  });

  it('keeps a stale reading on refresh failure and recovers on retry', async () => {
    getModelAbuseGuardStatus.mockResolvedValueOnce({ ready: true }).mockRejectedValueOnce(new Error('offline'));
    await renderPanel();
    expect(screen.getByText('Unknown')).toBeInTheDocument();
    const refresh = screen.getByRole('button', { name: 'Refresh status' });
    fireEvent.click(refresh);
    expect(await screen.findByRole('alert')).toHaveTextContent('Showing the last reading.');
    expect(screen.getByText('Ready')).toBeInTheDocument();
    fireEvent.click(refresh);
    expect(await screen.findByText('Not installed')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows the shadow candidate on the page, below the acting guard', async () => {
    await renderPanel();
    const candidate = screen.getByTestId('guard-candidate-card');
    expect(screen.getByRole('heading', { name: 'Check content' }).compareDocumentPosition(candidate) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('keeps checking while the token read is pending', async () => {
    getHfTokenStatus.mockReturnValueOnce(new Promise(() => {}));
    await renderPanel();

    expect(await screen.findByText('Checking Hugging Face token status…')).toBeInTheDocument();
    expect(screen.queryByText(/Could not load Hugging Face token status/)).toBeNull();
  });

  it('retries a failed Hugging Face token read', async () => {
    getHfTokenStatus.mockRejectedValueOnce(new Error('Token status offline'));
    await renderPanel();

    expect(await screen.findByText(/Could not load Hugging Face token status.*offline/)).toBeInTheDocument();
    expect(screen.queryByText('Checking Hugging Face token status…')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByText(/Hugging Face token configured/)).toBeInTheDocument();
    expect(getHfTokenStatus).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/Could not load Hugging Face token status/)).toBeNull();
  });

  it('checks only text the owner selects and clears an old result when the text changes', async () => {
    scanModelAbuseContent.mockResolvedValueOnce({ safe: false, findings: [{ category: 'injection', reason: 'Suspicious instructions' }] });
    await renderPanel();
    expect(scanModelAbuseContent).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Text to check'), { target: { value: 'Example content' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check content' }));
    expect(await screen.findByText('Content flagged by the abuse guard')).toBeInTheDocument();
    expect(scanModelAbuseContent).toHaveBeenCalledWith('Example content', { silent: true });
    expect(screen.getByText('Suspicious instructions')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Text to check'), { target: { value: 'Changed content' } });
    expect(screen.queryByText('Content flagged by the abuse guard')).not.toBeInTheDocument();
  });

  it('keeps an oversized selection intact and refuses to scan a partial input', async () => {
    await renderPanel();
    const content = 'x'.repeat(2_000_001);
    const field = screen.getByLabelText('Text to check');
    fireEvent.change(field, { target: { value: content } });
    expect(field.value).toHaveLength(content.length);
    expect(screen.getByText(/shorten the text before checking/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check content' })).toBeDisabled();
    expect(scanModelAbuseContent).not.toHaveBeenCalled();
  });

  it('shows scan failures without claiming content is safe', async () => {
    scanModelAbuseContent.mockRejectedValueOnce(new Error('Guard unavailable'));
    await renderPanel();
    fireEvent.change(screen.getByLabelText('Text to check'), { target: { value: 'Example' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check content' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Guard unavailable');
    expect(screen.queryByText('No abuse detected')).not.toBeInTheDocument();
  });

  it('warns when a ready classifier cannot back GitHub contribution assessment', async () => {
    getModelAbuseGuardStatus.mockResolvedValue({ ready: true, stages: STAGES.map(stage => ({ ...stage, ready: true })),
      contributionAssessment: { ready: false, code: 'untrusted-content-model-required',
        sources: { 'github-pr': { ready: true }, 'github-issue': { ready: false } } } });
    await renderPanel();
    expect(screen.getByText('Ready')).toBeInTheDocument();
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('Automatic merges paused. Pick a provider and model.');
    expect(screen.getByRole('link', { name: 'Edit GitHub issues' })).toHaveAttribute('href', '/?source=github-issue#abuse-policy-source');
    expect(screen.queryByRole('link', { name: 'Edit GitHub pull requests' })).not.toBeInTheDocument();
    expect(screen.getByText('Not ready').className).toContain('text-port-warning');
    const summary = screen.getByText('Technical details');
    const details = summary.closest('details');
    expect(details).not.toHaveAttribute('open');
    expect(details).toHaveTextContent('untrusted-content-model-required');
  });

  it('names a non-model assessment failure without blaming a missing default model', async () => {
    getModelAbuseGuardStatus.mockResolvedValue({ ready: true, stages: STAGES.map(stage => ({ ...stage, ready: true })),
      contributionAssessment: { ready: false, code: 'untrusted-content-settings-unreadable' } });
    await renderPanel();
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('Automatic merges paused. Check GitHub assessment settings.');
    expect(screen.queryByText(/no eligible API provider resolves a model/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Pick a provider and model/)).not.toBeInTheDocument();
    const details = screen.getByText('Technical details').closest('details');
    expect(details).not.toHaveAttribute('open');
    expect(details).toHaveTextContent('untrusted-content-settings-unreadable');
  });

  it('offers repair for partial setup and disables installation without Python', async () => {
    getModelAbuseGuardStatus.mockResolvedValueOnce({
      ready: false, setupState: 'incomplete', venvReady: true, pythonAvailable: false, stages: STAGES,
    });
    await renderPanel();
    expect(screen.getByText('Setup incomplete')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Repair Prompt Guard' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Refresh status' })).toBeEnabled();
    expect(screen.getByRole('status')).toHaveTextContent('A partial or failed installation blocks screening');
  });

  it('offers repair without a token when the pinned model is already cached', async () => {
    getModelAbuseGuardStatus.mockResolvedValueOnce({
      ready: false, setupState: 'incomplete', modelCached: true, pythonAvailable: true,
    });
    getHfTokenStatus.mockResolvedValueOnce({ hfTokenPresent: false, source: 'none' });
    await renderPanel();
    const repairButton = screen.getByRole('button', { name: 'Repair Prompt Guard' });
    expect(repairButton).toBeEnabled();
    expect(repairButton).toHaveAttribute('aria-describedby', 'guard-install-note');
    expect(repairButton).toHaveAccessibleDescription(/Reuses cached weights/);
    expect(screen.getByText(/Reuses cached weights/)).toBeInTheDocument();
    expect(screen.queryByText(/Save a Hugging Face read token below before installing/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Downloads Python packages and model weights/)).not.toBeInTheDocument();
  });

  it('shows a missing-token reason on the disabled install button via aria-describedby', async () => {
    getHfTokenStatus.mockResolvedValueOnce({ hfTokenPresent: false, source: 'none' });
    await renderPanel();
    const missingButton = screen.getByRole('button', { name: 'Install Prompt Guard' });
    expect(missingButton).toBeDisabled();
    expect(missingButton).toHaveAttribute('aria-describedby', 'guard-install-note');
    expect(missingButton).toHaveAccessibleDescription(/Save a Hugging Face read token below before installing\./);
  });

  it('shows a checking reason on the disabled install button while token status is loading', async () => {
    getHfTokenStatus.mockReturnValueOnce(new Promise(() => {}));
    await renderPanel();
    const installButton = screen.getByRole('button', { name: 'Install Prompt Guard' });
    expect(installButton).toBeDisabled();
    expect(installButton).toHaveAttribute('aria-describedby', 'guard-install-note');
    expect(installButton).toHaveAccessibleDescription(/Checking Hugging Face token status before enabling installation\./);
    expect(screen.queryByText(/Save a Hugging Face read token below before installing/)).not.toBeInTheDocument();
  });

  it('shows a verification error reason on the disabled install button when token lookup fails', async () => {
    getHfTokenStatus.mockRejectedValueOnce(new Error('Token status offline'));
    await renderPanel();
    const installButton = screen.getByRole('button', { name: 'Install Prompt Guard' });
    expect(installButton).toBeDisabled();
    expect(installButton).toHaveAttribute('aria-describedby', 'guard-install-note');
    expect(installButton).toHaveAccessibleDescription(/Could not verify Hugging Face token status\. Retry below before installing\./);
  });

  it('tracks each install stage separately from the chat catalog', async () => {
    await renderPanel();

    const setup = screen.getByRole('button', { name: /Setup 2\/5 checks/ });
    expect(setup).toHaveTextContent('Setup 2/5 checks');
    expect(setup).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('list', { name: 'Abuse guard setup stages' })).not.toBeInTheDocument();
    fireEvent.click(setup);
    expect(setup).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Required by default · local classifier')).toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Abuse guard setup stages' })).toBeInTheDocument();
    expect(screen.getByTestId('abuse-guard-stage-huggingface-token')).toHaveAttribute('data-ready', 'true');
    expect(screen.getByTestId('abuse-guard-stage-python')).toHaveAttribute('data-ready', 'true');
    expect(screen.getByTestId('abuse-guard-stage-venv')).toHaveAttribute('data-ready', 'false');
    expect(screen.getByTestId('abuse-guard-stage-packages')).toHaveAttribute('data-ready', 'false');
    expect(screen.getByTestId('abuse-guard-stage-model')).toHaveAttribute('data-ready', 'false');
    expect(screen.queryByText('Recommended for Security Scan')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Install Prompt Guard' })).toBeInTheDocument();
  });

  it('shows a failed cancellation while the installation is still running', async () => {
    let finishInstall;
    installModelAbuseGuard.mockReturnValue(new Promise((resolve) => { finishInstall = resolve; }));
    cancelModelAbuseGuardInstall.mockRejectedValueOnce(new Error('Could not reach the installer'));
    await renderPanel();

    const installButton = screen.getByRole('button', { name: 'Install Prompt Guard' });
    await waitFor(() => expect(installButton).toBeEnabled());
    fireEvent.click(installButton);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel' })); });

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not reach the installer');
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();

    await act(async () => { finishInstall({ ok: true, ready: true }); });
  });

  it('marks the live install stage from security-guard progress events', async () => {
    let finishTokenLookup;
    getHfTokenStatus.mockReturnValueOnce(new Promise((resolve) => { finishTokenLookup = resolve; }));
    let deferred;
    installModelAbuseGuard.mockImplementation(() => new Promise((resolve) => { deferred = resolve; }));
    await renderPanel();

    const installButton = screen.getByRole('button', { name: 'Install Prompt Guard' });
    expect(installButton).toBeDisabled();
    await act(async () => { finishTokenLookup({ hfTokenPresent: true, source: 'stored' }); });
    await waitFor(() => expect(installButton).toBeEnabled());
    fireEvent.click(installButton);
    await waitFor(() => expect(installModelAbuseGuard).toHaveBeenCalled());
    await act(async () => {});

    const handler = socket.on.mock.calls.find((call) => call[0] === 'localLlm:progress')?.[1];
    expect(handler).toEqual(expect.any(Function));
    act(() => {
      handler({ scope: 'security-guard', event: 'stage', stage: 'venv', message: 'Preparing the dedicated Prompt Guard runtime…' });
    });
    expect(screen.getByTestId('abuse-guard-stage-venv').textContent).toMatch(/Installing/);
    expect(screen.getByText('Preparing the dedicated Prompt Guard runtime…')).toBeInTheDocument();

    await act(async () => { deferred({ ok: true, ready: true }); });
  });
});

it('keeps a failed installation actionable after refresh and remount', async () => {
  getModelAbuseGuardStatus.mockResolvedValue({ ready: false, pythonAvailable: true, venvReady: true, setupState: 'incomplete', stages: STAGES, lastInstallFailure: { stage: 'packages', code: 'network-failed', exitCode: 1, message: 'Package server unreachable.', action: 'Check the Python package index connection.' } });
  await renderPanel();
  const failureAlert = await screen.findByRole('alert');
  expect(failureAlert.querySelector('p')).toHaveTextContent('Package server unreachable. Check the Python package index connection.');
  expect(failureAlert.querySelector('p')).not.toHaveTextContent('packages: network-failed');
  const details = screen.getByText('Technical details').closest('details');
  expect(details).not.toHaveAttribute('open');
  expect(details).toHaveTextContent('packages: network-failed (exit 1)');
  fireEvent.click(screen.getByRole('button', { name: 'Refresh status' }));
  await waitFor(() => expect(getModelAbuseGuardStatus).toHaveBeenCalledTimes(2));
  expect(screen.getByRole('alert')).toHaveTextContent('Package server unreachable.');
});

it('says that the guard status could not be read instead of listing every check as not ready', async () => {
  getModelAbuseGuardStatus.mockRejectedValueOnce(new Error('offline'));
  await renderPanel();
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not read the guard status');
  expect(screen.queryByRole('button', { name: /Setup/ })).toBeNull();
  expect(screen.queryByRole('button', { name: /Install Prompt Guard/ })).toBeNull();
});

it('links to Model Library by its current navigation label', async () => {
  await renderPanel();
  const summary = screen.getByText('How screening works and its limits');
  const details = summary.closest('details');
  expect(details).not.toHaveAttribute('open');
  fireEvent.click(summary);
  expect(details).toHaveAttribute('open');
  const link = screen.getByRole('link', { name: 'Model Library' });
  expect(link).toHaveAttribute('href', '/models/llms?source=recommended');
});
