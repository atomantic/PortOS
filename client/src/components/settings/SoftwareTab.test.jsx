import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SoftwareTab from './SoftwareTab';
import {
  getSoftwareHistory,
  getSoftwareInventory,
  installFfmpeg,
  installGhCli,
  installManagedBlender,
  repairPm2BootPrivacy,
  updateNodeRuntime,
  updatePm2Runtime,
} from '../../services/apiSystem.js';
import { controlManagedInklingRuntime, upgradeLocalLlmBackend } from '../../services/apiLocalLlm.js';
import { runHarnessAction } from '../../services/apiHarnesses.js';
import { updateYtDlp } from '../../services/apiVideoDownload.js';
import { probeCodeAnimationExecution } from '../../services/apiCodeAnimation.js';

const listeners = vi.hoisted(() => new Map());
vi.mock('../../services/socket', () => ({ default: {
  on: vi.fn((name, handler) => listeners.set(name, [...(listeners.get(name) || []), handler])),
  off: vi.fn(), connected: true,
} }));
const fire = (name, payload) => (listeners.get(name) || []).forEach((handler) => handler(payload));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('../ui/Toast', () => ({ default: toast }));
const brewRefresh = vi.hoisted(() => vi.fn());
vi.mock('../../services/apiSystem.js', () => ({
  getSoftwareInventory: vi.fn(),
  getSoftwareHistory: vi.fn(),
  getBrowserUpdatePreflight: vi.fn(),
  restartBrowser: vi.fn(),
  updateNodeRuntime: vi.fn(),
  updatePm2Runtime: vi.fn(),
  repairPm2BootPrivacy: vi.fn(),
  installManagedBlender: vi.fn(),
  installFfmpeg: vi.fn(),
  installGhCli: vi.fn(),
}));
vi.mock('../../services/apiCodeAnimation.js', () => ({ probeCodeAnimationExecution: vi.fn() }));
vi.mock('../../services/apiHarnesses.js', () => ({ runHarnessAction: vi.fn() }));
vi.mock('./HomebrewUpgrades', () => ({ default: ({ refreshNonce }) => { brewRefresh(refreshNonce); return null; } }));
vi.mock('./SoftwareAutoMaintenancePanel', () => ({ default: () => null }));
vi.mock('../../services/apiVideoDownload.js', () => ({
  updateYtDlp: vi.fn(),
  installYtDlp: vi.fn(),
}));
vi.mock('../../services/apiLocalLlm.js', () => ({
  upgradeLocalLlmBackend: vi.fn(),
  controlManagedInklingRuntime: vi.fn(),
}));
const captureBaseline = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../../hooks/usePortosRestartWatch', () => ({ usePortosRestartWatch: () => ({ captureBaseline }) }));

const inventory = {
  groups: ['Runtime', 'Agent harnesses', 'Media tools'],
  checkedAt: '2026-11-03T21:00:00Z',
  components: [
    { id: 'node', name: 'Node.js', group: 'Runtime', state: 'security', version: 'v26.12.1', latest: 'v26.13.0',
      usedBy: 'PortOS server',
      home: { path: '/apps/portos/update', label: 'PortOS update' },
      action: { kind: 'node-update', label: 'Update to v26.13.0', version: 'v26.13.0', restarts: true } },
    { id: 'yt-dlp', name: 'yt-dlp', group: 'Media tools', state: 'update', version: '2026.01.01', latest: '2026.02.01',
      home: { path: '/devtools/video-download', label: 'Video download' }, action: { kind: 'ytdlp-update', label: 'Update to 2026.02.01', restarts: false } },
    { id: 'pm2', name: 'pm2', group: 'Runtime', state: 'attention', version: '7.0.0', latest: '7.1.0',
      action: { kind: 'pm2-sync', label: 'Sync terminal pm2', restarts: false } },
    { id: 'blender', name: 'Blender', group: 'Media tools', state: 'attention', version: '4.3.2', latest: '5.2.3',
      action: { kind: 'blender-install', label: 'Install Blender 5.2.3', restarts: false } },
    { id: 'harness:codex', name: 'Codex CLI', group: 'Agent harnesses', state: 'missing', home: { path: '/ai/harnesses', label: 'Harnesses' } },
  ],
};

const renderTab = (path = '/settings/software') => render(<MemoryRouter initialEntries={[path]}><SoftwareTab /></MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks(); listeners.clear();
  getSoftwareInventory.mockResolvedValue(inventory);
  getSoftwareHistory.mockResolvedValue({ runs: [] });
});

describe('Settings › Software', () => {
  const ffmpeg = (fields) => ({ groups: ['Media tools'], components: [
    { id: 'ffmpeg', name: 'FFmpeg', group: 'Media tools', state: 'missing', required: true, ...fields },
  ] });

  it('lists a missing FFmpeg without expanding hidden rows and installs it', async () => {
    getSoftwareInventory.mockResolvedValue(ffmpeg({ action: { kind: 'ffmpeg-install', label: 'Install FFmpeg' } }));
    installFfmpeg.mockResolvedValue({ started: true, jobId: 'job-example' });
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: 'Install FFmpeg' }));
    await waitFor(() => expect(installFfmpeg).toHaveBeenCalled());
    await act(async () => fire('software:ffmpeg', { kind: 'ffmpeg-install', jobId: 'job-example', event: 'error', message: 'FFmpeg is still missing' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('still missing')));
  });

  it('calls a first install an install, not an update', async () => {
    getSoftwareInventory.mockResolvedValue(ffmpeg({ action: { kind: 'ffmpeg-install', label: 'Install FFmpeg' } }));
    installFfmpeg.mockResolvedValue({ started: true, jobId: 'job-example' });
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: 'Install FFmpeg' }));
    await waitFor(() => expect(installFfmpeg).toHaveBeenCalled());
    await act(async () => fire('software:ffmpeg', { kind: 'ffmpeg-install', jobId: 'job-example', event: 'error', message: 'brew failed' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('FFmpeg install failed: brew failed'));

    fireEvent.click(screen.getByRole('button', { name: 'Install FFmpeg' }));
    await waitFor(() => expect(installFfmpeg).toHaveBeenCalledTimes(2));
    await act(async () => fire('software:ffmpeg', { kind: 'ffmpeg-install', jobId: 'job-example', event: 'complete' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('FFmpeg installed'));
  });

  it('installs a missing GitHub CLI and reports the outcome', async () => {
    getSoftwareInventory.mockResolvedValue({ groups: ['Runtime'], components: [
      { id: 'gh', name: 'GitHub CLI', group: 'Runtime', state: 'missing', required: true, action: { kind: 'gh-install', label: 'Install GitHub CLI' } },
    ] });
    installGhCli.mockResolvedValue({ started: true, jobId: 'job-gh' });
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: 'Install GitHub CLI' }));
    await waitFor(() => expect(installGhCli).toHaveBeenCalled());
    await act(async () => fire('software:gh', { kind: 'gh-install', jobId: 'job-gh', event: 'complete', message: 'GitHub CLI installed (2.83.0)' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(expect.stringContaining('GitHub CLI installed')));
  });

  it('says why FFmpeg cannot be installed and offers no button', async () => {
    getSoftwareInventory.mockResolvedValue(ffmpeg({ summary: 'Install Homebrew first.' }));
    renderTab();
    expect(await screen.findByText('Install Homebrew first.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Install FFmpeg' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /not installed/ })).not.toBeInTheDocument();
  });

  it('groups installed components with versions and home links, hiding not-installed rows until asked', async () => {
    renderTab();
    expect(await screen.findByText('Node.js')).toBeInTheDocument();
    expect(screen.getByText('Security update')).toBeInTheDocument();
    expect(screen.getByText('Used by: PortOS server')).toBeInTheDocument();
    expect(screen.getByText('1 actionable')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Video download/ })).toHaveAttribute('href', '/devtools/video-download');
    expect(screen.queryByText('Codex CLI')).not.toBeInTheDocument();
    const toggle = screen.getByRole('button', { name: 'Show 1 not installed' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(await screen.findByText('Codex CLI')).toBeInTheDocument();
  });

  it('does not point a current row at an older cached latest', async () => {
    getSoftwareInventory.mockResolvedValue({ groups: ['Local AI'], checkedAt: null, components: [
      { id: 'ollama', name: 'Ollama', group: 'Local AI', state: 'current', version: '0.40.15', latest: '0.40.14' },
    ] });
    renderTab();
    expect(await screen.findByText('0.40.15')).toBeInTheDocument();
    expect(screen.queryByText('0.40.14')).toBeNull();
  });

  it('runs updates through the component homes, arming the restart watch only for restarting ones', async () => {
    updateYtDlp.mockResolvedValue({ success: true, version: '2026.02.01' });
    updateNodeRuntime.mockResolvedValue({ started: true });
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: /Update to 2026.02.01/ }));
    await waitFor(() => expect(updateYtDlp).toHaveBeenCalled());
    expect(captureBaseline).not.toHaveBeenCalled();
    const updateNode = screen.getByRole('button', { name: /Update to v26.13.0/ });
    await waitFor(() => expect(updateNode).toBeEnabled());
    fireEvent.click(updateNode);
    await waitFor(() => expect(updateNodeRuntime).toHaveBeenCalledWith('v26.13.0', { silent: true, acknowledgeBusy: false }));
    expect(captureBaseline).toHaveBeenCalled();
    expect(await screen.findByText(/PortOS restarts to finish/)).toBeInTheDocument();
  });

  it('refreshes the Software snapshot after the harness updater sees a newer version already installed', async () => {
    const cachedRow = { id: 'harness:codex', name: 'Codex CLI', group: 'Agent harnesses',
      state: 'update', version: '0.175.0', latest: '0.177.1',
      action: { kind: 'harness-update', runtime: 'codex', label: 'Update to 0.177.1', restarts: false } };
    const cached = { groups: ['Agent harnesses'], components: [cachedRow] };
    getSoftwareInventory.mockImplementation(async ({ fresh }) => fresh
      ? { ...cached, components: [{ ...cachedRow, state: 'current', version: '0.177.1', action: null }] }
      : cached);
    const message = 'Codex CLI updater finished; PortOS still observes version 0.177.1.';
    runHarnessAction.mockImplementationOnce(async (_runtime, _action, { onProgress }) => {
      onProgress(message);
      return { type: 'complete', message };
    });
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: 'Update to 0.177.1' }));
    expect(await screen.findByText('Current')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Update to 0.177.1' })).not.toBeInTheDocument();
    expect(screen.queryByText('Update available')).not.toBeInTheDocument();
    expect(getSoftwareInventory).toHaveBeenCalledWith({ fresh: true, silent: true });
    expect(toast.success).not.toHaveBeenCalledWith('Codex CLI updated');
  });

  it('reports a background pm2 job only when it finishes, and its failure instead of success', async () => {
    updatePm2Runtime.mockResolvedValue({ started: true, jobId: 'pm2-job', restart: false });
    renderTab();
    const sync = await screen.findByRole('button', { name: /Sync terminal pm2/ });
    fireEvent.click(sync);
    await waitFor(() => expect(updatePm2Runtime).toHaveBeenCalled());
    await waitFor(() => expect(sync).toBeDisabled());
    expect(toast.success).not.toHaveBeenCalled();
    await act(async () => fire('portos:node-runtime:changed', { reason: 'pm2-cli' }));
    expect(toast.success).not.toHaveBeenCalled();
    await act(async () => fire('portos:update:step', { event: 'complete', jobId: 'pm2-job', kind: 'pm2-update' }));
    expect(toast.success).toHaveBeenCalledWith('pm2 updated');
    await waitFor(() => expect(sync).not.toBeDisabled());

    fireEvent.click(sync);
    await waitFor(() => expect(sync).toBeDisabled());
    await act(async () => fire('portos:update:step', { event: 'error', jobId: 'pm2-job', kind: 'pm2-update', message: 'npm failed' }));
    expect(toast.error).toHaveBeenCalledWith('pm2 update failed: npm failed');
    expect(toast.success).toHaveBeenCalledTimes(1);
  });

  it('repairs boot privacy without arming the restart watch and explicitly opts in to daemon privacy repair', async () => {
    getSoftwareInventory.mockResolvedValue({ groups: ['Runtime'], components: [
      { id: 'pm2', name: 'pm2', group: 'Runtime', state: 'attention', version: '7.1.0',
        detail: 'Restarting the PM2 daemon restarts every app it manages, including apps outside PortOS.',
        action: { kind: 'pm2-sync', label: 'Apply privacy settings and restart', applyPrivacy: true, restarts: true } },
      { id: 'pm2-boot-privacy', name: 'PM2 boot privacy', group: 'Runtime', state: 'attention',
        action: { kind: 'pm2-boot-privacy', label: 'Repair boot service' } },
    ] });
    repairPm2BootPrivacy.mockResolvedValue({ fixed: true });
    updatePm2Runtime.mockResolvedValue({ started: true, jobId: 'pm2-restart', restart: true });
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: 'Repair boot service' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('PM2 boot privacy updated'));
    expect(repairPm2BootPrivacy).toHaveBeenCalledWith({ silent: true });
    expect(captureBaseline).not.toHaveBeenCalled();
    expect(screen.getByText(/including apps outside PortOS/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Apply privacy settings and restart' }));
    await waitFor(() => expect(updatePm2Runtime).toHaveBeenCalledWith({ silent: true, acknowledgeBusy: false, applyPrivacy: true }));
    expect(captureBaseline).toHaveBeenCalledOnce();
  });

  it('settles a pm2 job whose failure arrives before the start response', async () => {
    let respond;
    updatePm2Runtime.mockReturnValue(new Promise((resolve) => { respond = resolve; }));
    renderTab();
    const sync = await screen.findByRole('button', { name: /Sync terminal pm2/ });
    fireEvent.click(sync);
    await waitFor(() => expect(updatePm2Runtime).toHaveBeenCalled());
    await act(async () => fire('portos:update:step', { event: 'error', jobId: 'pm2-job', kind: 'pm2-update', message: 'npm failed' }));
    expect(toast.error).not.toHaveBeenCalled();
    await act(async () => respond({ started: true, jobId: 'pm2-job', restart: false }));
    expect(toast.error).toHaveBeenCalledWith('pm2 update failed: npm failed');
    expect(toast.success).not.toHaveBeenCalled();
    await waitFor(() => expect(sync).not.toBeDisabled());
  });

  it('ignores unrelated update errors and clears a job whose events were lost once the inventory shows it idle', async () => {
    updatePm2Runtime.mockResolvedValue({ started: true, jobId: 'pm2-job', restart: false });
    const busy = { ...inventory, components: inventory.components.map((row) => (row.id === 'pm2' ? { ...row, busy: 'pm2 update running' } : row)) };
    renderTab();
    const sync = await screen.findByRole('button', { name: /Sync terminal pm2/ });
    getSoftwareInventory.mockResolvedValue(busy);
    fireEvent.click(sync);
    await waitFor(() => expect(screen.getByText('pm2 update running')).toBeInTheDocument());
    await act(async () => fire('portos:update:step', { event: 'error', kind: 'self-update', message: 'git pull failed', step: 'git-pull' }));
    expect(toast.error).not.toHaveBeenCalled();
    getSoftwareInventory.mockResolvedValue(inventory);
    await act(async () => fire('review:queue:changed'));
    await waitFor(() => expect(screen.getByRole('button', { name: /Sync terminal pm2/ })).not.toBeDisabled());
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each(['node', 'pm2'])('shows a previous %s failure on reload', async (id) => {
    getSoftwareInventory.mockResolvedValue({
      groups: ['Runtime'],
      components: [{ id, name: id, group: 'Runtime', state: 'attention', recentJobLines: [{
        kind: `${id}-update`, jobId: 'earlier-job', event: 'error', sequence: 1, message: 'Runtime install failed',
      }] }],
    });
    renderTab();
    expect(await screen.findByText('Runtime install failed')).toHaveClass('text-port-error');
  });

  it('forwards the owner acknowledgement on an Ollama retry', async () => {
    getSoftwareInventory.mockResolvedValue({ groups: ['Local AI'], components: [
      { id: 'ollama', name: 'Ollama', group: 'Local AI', state: 'update',
        action: { kind: 'ollama-upgrade', label: 'Update Ollama', restarts: false } },
    ] });
    upgradeLocalLlmBackend
      .mockRejectedValueOnce(Object.assign(new Error('PortOS is busy (1 LLM run).'), { code: 'SYSTEM_BUSY' }))
      .mockResolvedValueOnce({ started: true, jobId: 'ollama-upgrade-1' })
      .mockResolvedValueOnce({ started: true, jobId: 'ollama-upgrade-2' });
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: 'Update Ollama' }));
    expect(await screen.findByText('PortOS is busy (1 LLM run).')).toBeInTheDocument();
    expect(upgradeLocalLlmBackend).toHaveBeenLastCalledWith('ollama', { silent: true, acknowledgeBusy: false });
    // While the override prompt is open, it is the only way to start the update.
    expect(screen.getByRole('button', { name: 'Update Ollama' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Update anyway' }));
    await waitFor(() => expect(upgradeLocalLlmBackend).toHaveBeenLastCalledWith('ollama', { silent: true, acknowledgeBusy: true }));
    await act(async () => fire('localLlm:progress', {
      event: 'error', code: 'SYSTEM_BUSY', jobId: 'ollama-upgrade-1', kind: 'ollama-upgrade', message: 'More work started before the restart.',
    }));
    const retry = await screen.findByRole('button', { name: 'Update anyway' });
    expect(retry.parentElement.parentElement).toHaveTextContent('More work started before the restart.');
    fireEvent.click(retry);
    await waitFor(() => expect(upgradeLocalLlmBackend).toHaveBeenCalledTimes(3));
  });

  it('offers the owner override when PortOS is busy, and shows Blender install progress until it finishes', async () => {
    installManagedBlender
      .mockRejectedValueOnce(Object.assign(new Error('PortOS is busy (1 video render).'), { code: 'SYSTEM_BUSY' }))
      .mockResolvedValueOnce({ started: true, version: '5.2.3', jobId: 'blender-job' });
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: /Install Blender 5.2.3/ }));
    expect(await screen.findByText('PortOS is busy (1 video render).')).toBeInTheDocument();
    expect(toast.error).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Update anyway' }));
    await waitFor(() => expect(installManagedBlender).toHaveBeenLastCalledWith({ silent: true, acknowledgeBusy: true }));
    await act(async () => fire('software:blender', { jobId: 'blender-job', kind: 'blender-install', event: 'progress', step: 'download', status: 'running', message: 'Downloading Blender… 40%' }));
    expect(screen.getByText('Downloading Blender… 40%')).toBeInTheDocument();
    await act(async () => fire('software:blender', { jobId: 'blender-job', kind: 'blender-install', event: 'complete', step: 'complete', status: 'done', message: 'done' }));
    getSoftwareInventory.mockResolvedValue({ ...inventory, components: inventory.components.map((row) => row.id === 'blender' ? { ...row, state: 'current', action: null } : row) });
    await act(async () => fire('software:changed', { reason: 'blender' }));
    expect(toast.success).toHaveBeenCalledWith('done');
  });

  it('runs the Blender execution check in place and shows the fresh result', async () => {
    const unchecked = { id: 'blender', name: 'Blender', group: 'Media tools', state: 'attention', version: '5.2.5',
      summary: 'Run the execution check.', hint: 'Blender 5.3 is out; PortOS is checked against 5.2.',
      action: { kind: 'blender-check', label: 'Run check', restarts: false } };
    getSoftwareInventory.mockResolvedValue({ ...inventory, components: [unchecked] });
    probeCodeAnimationExecution
      .mockResolvedValueOnce({ lanes: { blender: { ready: false, checkable: true, reason: 'Blender did not render the supported test scene.' } } })
      .mockResolvedValueOnce({ lanes: { blender: { ready: true, reason: null } } });
    renderTab();
    expect(await screen.findByText('Blender 5.3 is out; PortOS is checked against 5.2.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Run check/ }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Blender did not render the supported test scene.'));
    getSoftwareInventory.mockResolvedValue({ ...inventory, components: [{ ...unchecked, state: 'current', summary: 'Renders in contained mode.', action: null }] });
    fireEvent.click(screen.getByRole('button', { name: /Run check/ }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Blender passed the execution check'));
    expect(getSoftwareInventory).toHaveBeenCalledWith({ fresh: true, silent: true });
    expect(await screen.findByText('Renders in contained mode.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Run check/ })).not.toBeInTheDocument();
  });

  it('updates every non-restarting row from one button and says which restarts it skips', async () => {
    upgradeLocalLlmBackend.mockResolvedValue({ success: true });
    updateYtDlp.mockResolvedValue({ success: true, version: '2026.02.01' });
    getSoftwareInventory.mockResolvedValue({
      ...inventory,
      groups: [...inventory.groups, 'Local AI'],
      components: [...inventory.components, {
        id: 'ollama', name: 'Ollama', group: 'Local AI', state: 'update', version: '1', latest: '2',
        action: { kind: 'ollama-upgrade', label: 'Update to 2', restarts: false },
      }],
    });
    renderTab();
    expect(await screen.findByText(/Update all safe skips Node.js/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Update all safe' }));
    await waitFor(() => expect(updateYtDlp).toHaveBeenCalled());
    await waitFor(() => expect(upgradeLocalLlmBackend).toHaveBeenCalledWith('ollama', expect.objectContaining({ silent: true })));
    expect(upgradeLocalLlmBackend.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
    expect(updateNodeRuntime).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith('Updated 2 components');
  });

  it('stops the safe batch when cancelled and does not start the next update', async () => {
    updateYtDlp.mockResolvedValue({ started: true, jobId: 'yt-job' });
    getSoftwareInventory.mockResolvedValue({
      ...inventory,
      groups: [...inventory.groups, 'Local AI'],
      components: [...inventory.components, {
        id: 'ollama', name: 'Ollama', group: 'Local AI', state: 'update',
        action: { kind: 'ollama-upgrade', label: 'Update to 2', restarts: false },
      }],
    });
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: 'Update all safe' }));
    expect(await screen.findByText(/Updating 1 of 2: yt-dlp/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByText('Stopping after yt-dlp finishes…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    expect(upgradeLocalLlmBackend).not.toHaveBeenCalled();
    await act(async () => fire('ytdlp:update', { kind: 'ytdlp-update', jobId: 'yt-job', event: 'complete', message: 'done' }));
    await waitFor(() => expect(screen.queryByText(/Stopping after yt-dlp finishes/)).not.toBeInTheDocument());
    expect(upgradeLocalLlmBackend).not.toHaveBeenCalled();
  });

  it('checks software and Homebrew together, filters the full list, and shows saved runs', async () => {
    getSoftwareHistory.mockResolvedValue({ runs: [{ at: '2026-11-03T21:00:00Z', component: 'yt-dlp', kind: 'ytdlp-update', before: '1', after: '2', error: 'brew refused' }, { at: '2026-11-02T21:00:00Z', component: 'Codex CLI', kind: 'harness-update', before: '1.0.0', after: '1.1.0', note: 'updated, updater complained' }] });
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: 'Check now' }));
    await waitFor(() => expect(getSoftwareInventory).toHaveBeenCalledWith({ fresh: true }));
    expect(brewRefresh).toHaveBeenCalledWith(1);
    fireEvent.click(screen.getByRole('button', { name: 'Show 1 not installed' }));
    fireEvent.change(screen.getByLabelText('Filter software'), { target: { value: 'codex' } });
    expect(screen.getByText('Codex CLI')).toBeInTheDocument();
    expect(screen.queryByText('Node.js')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Recent activity'));
    expect(screen.getByText(/brew refused/)).toBeInTheDocument();
    expect(screen.getByText('updated, updater complained')).toBeInTheDocument();
  });

  it.each([
    ['yt-dlp', 'ytdlp-update', 'ytdlp:update', updateYtDlp],
    ['ollama', 'ollama-upgrade', 'localLlm:progress', upgradeLocalLlmBackend],
  ])('tracks the %s launch and ignores a different job’s completion', async (id, kind, event, launch) => {
    const row = { id, name: id, group: 'Runtime', state: 'update', action: { kind, label: 'Apply update' } };
    const snapshot = (component) => ({ groups: ['Runtime'], components: [component] });
    const first = { kind, jobId: 'upgrade-job', startedAt: '2026-11-03T21:00:00Z', sequence: 1, event: 'progress', message: 'Downloading update' };
    getSoftwareInventory.mockResolvedValue(snapshot(row));
    launch.mockImplementationOnce(async () => {
      getSoftwareInventory.mockResolvedValue(snapshot({ ...row, busy: 'Updating software', activeJobId: first.jobId, activeJobLines: [first] }));
      return { started: true, jobId: first.jobId };
    });
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: 'Apply update' }));
    expect(await screen.findByText(first.message)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Apply update/ })).toBeDisabled();
    expect(toast.success).not.toHaveBeenCalled();

    await act(async () => fire(event, { ...first, sequence: 2, event: 'complete', jobId: 'old-job', startedAt: '2026-11-02T21:00:00Z', message: 'Old completion' }));
    expect(toast.success).not.toHaveBeenCalled();
    await act(async () => fire(event, { ...first, sequence: 2, message: 'Installing now' }));
    expect(screen.getByText('Installing now')).toBeInTheDocument();

    const done = { ...first, sequence: 3, event: 'complete', message: 'Upgrade finished' };
    getSoftwareInventory.mockResolvedValue(snapshot({ ...row, state: 'current', action: null, recentJobLines: [first, done] }));
    await act(async () => {
      fire(event, done);
      fire('software:changed', { reason: id });
    });
    expect(toast.success).toHaveBeenCalledWith(done.message);
    expect(screen.queryByText('Updating software')).not.toBeInTheDocument();
  });

  it('restores a first-time Blender install while missing tools are hidden', async () => {
    const line = { jobId: 'blender-job', startedAt: '2026-11-03T21:00:00Z', sequence: 1, message: 'Downloading Blender… 40%' };
    getSoftwareInventory.mockResolvedValue({
      groups: ['Media tools'],
      components: [{ id: 'blender', name: 'Blender', group: 'Media tools', state: 'missing', busy: 'Installing Blender', activeJobLines: [line] }],
    });
    renderTab();
    expect(await screen.findByText('Installing Blender')).toBeInTheDocument();
    expect(screen.getByText(line.message)).toBeInTheDocument();
  });

  it('shows a retryable failure instead of an empty page', async () => {
    getSoftwareInventory.mockRejectedValue(new Error('down'));
    renderTab();
    expect(await screen.findByText('Could not read installed software')).toBeInTheDocument();
  });
});

it.each([['splash', 'Splash'], ['omlx', 'oMLX']])('uses the %s upgrade route and reports completion only for that runtime', async (runtime, name) => {
  const row = { id: runtime, name, group: 'Local AI', state: 'update', version: '1.2.2', latest: '1.2.3',
    action: { kind: 'managed-local-runtime', runtime, verb: 'upgrade', label: 'Update runtime', restarts: false } };
  const snapshot = (component) => ({ groups: ['Local AI'], components: [component] });
  getSoftwareInventory.mockResolvedValue(snapshot(row));
  controlManagedInklingRuntime.mockImplementationOnce(async () => {
    getSoftwareInventory.mockResolvedValue(snapshot({ ...row, busy: 'Updating', action: null }));
    return { operation: { id: 'install-job', action: 'upgrade' } };
  });
  renderTab();
  fireEvent.click(await screen.findByRole('button', { name: 'Update runtime' }));
  await waitFor(() => expect(controlManagedInklingRuntime).toHaveBeenCalledWith(runtime, 'upgrade', { silent: true, acknowledgeBusy: false }));
  await screen.findByText('Updating');
  await act(async () => fire('localLlm:progress', { runtime: 'mkserve', event: 'complete' }));
  expect(toast.success).not.toHaveBeenCalled();
  await act(async () => fire('localLlm:progress', { runtime, event: 'complete' }));
  expect(toast.success).toHaveBeenCalledWith(`${name} updated`);
});
