import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDisclosure } from '../../test/openDisclosure';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const api = vi.hoisted(() => ({ status: vi.fn(), agreement: vi.fn(), install: vi.fn(), cancel: vi.fn(), remove: vi.fn() }));
vi.mock('../../services/apiLocalLlm.js', () => ({
  getGuardCandidateStatus: api.status,
  getGuardCandidateAgreement: api.agreement,
  installGuardCandidate: api.install,
  cancelGuardCandidateInstall: api.cancel,
  removeGuardCandidate: api.remove,
}));
vi.mock('../../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});

import socket from '../../services/socket';
import toast, { Toaster } from '../ui/Toast';
import GuardCandidateCard from './GuardCandidateCard';

const stages = (ready) => [
  { id: 'python', label: 'Host Python', description: 'Python 3.11 or newer.', ready: true },
  { id: 'venv', label: 'Dedicated candidate runtime', description: 'A private virtualenv.', ready },
  { id: 'packages', label: 'Classifier packages', description: 'Pinned classifier packages.', ready },
  { id: 'model', label: 'Pinned model files', description: 'Five files at their pinned hashes.', ready },
];
const absent = {
  id: 'prompt-injection-guard-base', name: 'Example Injection Guard (base)', params: '308M', contextTokens: 8192, license: 'Apache-2.0',
  release: 'v2.3', revision: 'd5d8ba88141092774af5f18d645a07ffb4585bfa', sourceUrl: 'https://example.com/model-card',
  downloadBytes: 1_264_578_627, runtimeBytes: 750_000_000, residentMemoryBytes: 1_300_000_000, idleUnloadMs: 300_000,
  ready: false, installing: false, setupState: 'not-installed', pythonAvailable: true, resident: false, lastInstallFailure: null, stages: stages(false),
};
const installed = { ...absent, ready: true, setupState: 'ready', stages: stages(true) };
const zero = { bothPass: 0, bothBlock: 0, onlyCurrentBlocks: 0, onlyCandidateBlocks: 0, candidateUnavailable: 0, candidateTimeout: 0 };
const noCounts = { sources: [], totals: { ...zero, compared: 0, agreementRate: null } };

beforeEach(() => {
  vi.clearAllMocks();
  api.status.mockResolvedValue(absent);
  api.agreement.mockResolvedValue(noCounts);
  api.install.mockResolvedValue({ ok: true, ...installed });
  api.cancel.mockResolvedValue({ cancelled: true });
  api.remove.mockResolvedValue({ ok: true, ...absent });
});
afterEach(() => { act(() => toast.dismiss()); cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

const confirmation = () => screen.queryByRole('group', { name: /Remove the candidate’s runtime and model files/ });
const renderCard = async () => {
  render(<><GuardCandidateCard /><Toaster /></>);
  await screen.findByTestId('guard-candidate-cost');
  expect(screen.getByTestId('guard-candidate-card')).not.toHaveAttribute('open');
  await openDisclosure('Shadow candidate');
};

describe('GuardCandidateCard', () => {
  it('says what installing costs and that the candidate never acts, and installs nothing by itself', async () => {
    await renderCard();
    expect(screen.getByText('Shadow candidate').closest('summary')).toBeInTheDocument();
    expect(screen.getByText('Not installed')).toBeInTheDocument();
    expect(screen.getByTestId('guard-candidate-cost')).toHaveTextContent(
      'Downloads about 1.2 GB of weights and 715.3 MB of Python packages. Uses about 1.2 GB of memory and CPU time after each scan. Unloads after 5 idle minutes. No Hugging Face account or token needed.',
    );
    expect(screen.getByText(/It never delays or blocks a scan. Only Prompt Guard decides/)).toBeInTheDocument();
    expect(screen.getByText('No screens have been compared yet.')).toBeInTheDocument();
    expect(api.install).not.toHaveBeenCalled();
    // Install and nothing else: no toggle, mode or threshold makes the candidate act.
    expect(screen.getAllByRole('button').map((button) => button.textContent.trim())).toEqual(['Install shadow candidate']);
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  });

  it('installs on the explicit action and shows the installed state from the result', async () => {
    await renderCard();
    api.status.mockResolvedValue(installed);
    fireEvent.click(screen.getByRole('button', { name: 'Install shadow candidate' }));
    expect(api.install).toHaveBeenCalledExactlyOnceWith({ silent: true });
    expect(await screen.findByText('Installed · not loaded')).toBeInTheDocument();
    expect(await screen.findByText('Shadow candidate installed; every screen is now also scored in shadow')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Install shadow candidate|Repair shadow candidate/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove shadow candidate' })).toBeEnabled();
  });

  it('shows the running stage from install progress and can cancel', async () => {
    let finish;
    api.install.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    await renderCard();
    fireEvent.click(screen.getByRole('button', { name: 'Install shadow candidate' }));
    await act(async () => {
      socket.emit('localLlm:progress', { scope: 'security-guard', stage: 'packages', event: 'stage', message: 'Another installer' });
      socket.emit('localLlm:progress', { scope: 'security-guard-candidate', stage: 'model', event: 'progress', message: 'Downloading model.safetensors: 40%' });
    });
    expect(within(screen.getByTestId('guard-candidate-stage-model')).getByText('Downloading model.safetensors: 40%')).toBeInTheDocument();
    expect(screen.queryByText('Another installer')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(api.cancel).toHaveBeenCalledExactlyOnceWith({ silent: true }));
    await act(async () => { finish({ ok: false }); });
  });

  it('reports a failed install with its stage, and offers Repair and Remove for the leftovers', async () => {
    api.install.mockRejectedValue(new Error('The candidate model download failed. Check internet access and free disk space, then retry.'));
    await renderCard();
    api.status.mockResolvedValue({
      ...absent, setupState: 'incomplete',
      lastInstallFailure: { stage: 'model', code: 'model-download-failed', message: 'The model files could not be downloaded.', action: 'Retry the install.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Install shadow candidate' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The candidate model download failed. Check internet access and free disk space, then retry.');
    await waitFor(() => expect(alert).toHaveTextContent('The model files could not be downloaded. Retry the install.'));
    const details = within(alert).getByText('Technical details').closest('details');
    expect(details).not.toHaveAttribute('open');
    expect(details).toHaveTextContent('model: model-download-failed');
    expect(screen.getByText('Setup incomplete')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Repair shadow candidate' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Remove shadow candidate' })).toBeEnabled();
  });

  it('removes only after an inline confirmation that says the counts are kept', async () => {
    api.status.mockResolvedValue(installed);
    await renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove shadow candidate' }));
    expect(api.remove).not.toHaveBeenCalled();
    const confirm = confirmation();
    expect(confirm).toHaveTextContent('Shadow scoring stops. The agreement counts are kept.');
    fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    expect(confirmation()).not.toBeInTheDocument();
    expect(api.remove).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Remove shadow candidate' }));
    api.status.mockResolvedValue(absent);
    fireEvent.click(within(confirmation()).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(api.remove).toHaveBeenCalledExactlyOnceWith({ silent: true }));
    expect(await screen.findByText('Shadow candidate removed')).toBeInTheDocument();
    expect(await screen.findByText('Not installed')).toBeInTheDocument();
    expect(confirmation()).not.toBeInTheDocument();
  });

  it('keeps the confirmation open and explains a refused removal', async () => {
    api.status.mockResolvedValue(installed);
    api.remove.mockRejectedValue(new Error('The candidate is being installed. Cancel the install before removing it.'));
    await renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove shadow candidate' }));
    fireEvent.click(within(confirmation()).getByRole('button', { name: 'Remove' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The candidate is being installed. Cancel the install before removing it.');
    expect(confirmation()).toBeInTheDocument();
  });

  it('names the missing Python beside the blocked install', async () => {
    api.status.mockResolvedValue({ ...absent, pythonAvailable: false });
    await renderCard();
    expect(screen.getByRole('button', { name: 'Install shadow candidate' })).toBeDisabled();
    expect(screen.getByText(/Install Python 3\.11 or newer on this machine first/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Get Python' })).toHaveAttribute('href', 'https://www.python.org/downloads/');
  });

  it('says why a server that does not own the runtimes cannot install', async () => {
    api.status.mockResolvedValue({ ...absent, available: false, reason: 'This isolated server does not run the installation’s model workers.' });
    await renderCard();
    expect(screen.getByText('This isolated server does not run the installation’s model workers.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Install shadow candidate' })).toBeDisabled();
  });

  it('shows the six cells per source with totals, and an unmeasured rate as a dash', async () => {
    api.status.mockResolvedValue({ ...installed, resident: true });
    api.agreement.mockResolvedValue({
      sources: [
        { source: 'github-pr', ...zero, bothPass: 1200, bothBlock: 3, onlyCurrentBlocks: 40, onlyCandidateBlocks: 7, candidateTimeout: 2, compared: 1250, agreementRate: 0.9624 },
        { source: 'other', ...zero, candidateUnavailable: 4, compared: 0, agreementRate: null },
      ],
      totals: { ...zero, bothPass: 1200, bothBlock: 3, onlyCurrentBlocks: 40, onlyCandidateBlocks: 7, candidateUnavailable: 4, candidateTimeout: 2, compared: 1250, agreementRate: 0.9624 },
    });
    await renderCard();
    expect(await screen.findByText('Installed · loaded')).toBeInTheDocument();
    const table = await screen.findByTestId('guard-candidate-agreement');
    expect(within(table).getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual([
      'Source', 'Both pass', 'Both block', 'Only Prompt Guard blocks', 'Only the candidate blocks', 'Candidate unavailable', 'Candidate timed out', 'Agreed',
    ]);
    const cells = (name) => within(within(table).getByRole('row', { name: new RegExp(`^${name}`) })).getAllByRole('cell').map((cell) => cell.textContent);
    expect(cells('GitHub pull requests')).toEqual(['1,200', '3', '40', '7', '0', '2', '96.2% of 1,250']);
    expect(cells('Manual checks and other callers')).toEqual(['0', '0', '0', '0', '4', '0', '— of 0']);
    expect(cells('All sources')).toEqual(['1,200', '3', '40', '7', '4', '2', '96.2% of 1,250']);
  });

  it('rereads status and counts from their own events, with no timer', async () => {
    vi.useFakeTimers();
    render(<GuardCandidateCard />);
    await act(async () => {});
    expect(api.status).toHaveBeenCalledTimes(1);
    expect(api.agreement).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(api.status).toHaveBeenCalledTimes(1);
    expect(api.agreement).toHaveBeenCalledTimes(1);

    api.agreement.mockResolvedValue({ sources: [{ source: 'email', ...zero, bothPass: 1, compared: 1, agreementRate: 1 }], totals: { ...zero, bothPass: 1, compared: 1, agreementRate: 1 } });
    await act(async () => { socket.emit('guard-candidate:agreement', {}); });
    expect(api.agreement).toHaveBeenCalledTimes(2);
    expect(api.status).toHaveBeenCalledTimes(1);
    await openDisclosure('Shadow candidate');
    expect(screen.getByRole('row', { name: /^Email/ })).toBeInTheDocument();

    api.status.mockResolvedValue({ ...installed, resident: true });
    await act(async () => { socket.emit('guard-candidate:status', {}); });
    expect(api.status).toHaveBeenCalledTimes(2);
    expect(api.agreement).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Installed · loaded')).toBeInTheDocument();
  });

  it('says when status or counts cannot be read instead of showing an empty state', async () => {
    api.status.mockRejectedValue(new Error('offline'));
    api.agreement.mockRejectedValue(new Error('offline'));
    render(<GuardCandidateCard />);
    expect(await screen.findByText('Status unavailable')).toBeInTheDocument();
    await openDisclosure('Shadow candidate');
    const failedStatus = screen.getByRole('status');
    expect(failedStatus).toHaveTextContent('Could not read candidate status.');
    expect(await screen.findByRole('alert')).toHaveTextContent('Agreement counts could not be read');
    expect(screen.queryByText('No screens have been compared yet.')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Install shadow candidate' })).toBeDisabled();

    api.status.mockResolvedValue(absent);
    fireEvent.click(within(failedStatus).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Not installed')).toBeInTheDocument();
    expect(failedStatus).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Install shadow candidate' })).toBeEnabled();
    expect(api.agreement).toHaveBeenCalledTimes(1);
  });
});
