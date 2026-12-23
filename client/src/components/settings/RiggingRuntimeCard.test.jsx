import { describe, expect, it, beforeEach, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mock = vi.hoisted(() => ({ getRiggingReadiness: vi.fn(), installRiggingRuntime: vi.fn(), handlers: {} }));
vi.mock('../../services/apiRigging.js', () => ({
  getRiggingReadiness: mock.getRiggingReadiness,
  installRiggingRuntime: mock.installRiggingRuntime,
}));
vi.mock('../../hooks/useSocketEvent', () => ({
  useSocketEvent: (event, handler) => { mock.handlers[event] = handler; },
}));

import RiggingRuntimeCard from './RiggingRuntimeCard';

const READY = {
  ready: true,
  reason: null,
  detail: 'bpy 4.2.0 imports from /opt/conda/envs/rigging/bin/python.',
  interpreter: '/opt/conda/envs/rigging/bin/python',
  module: 'bpy',
  moduleVersion: '4.2.0',
  modulePin: 'bpy==4.2.0',
  installable: false,
  canInstall: false,
  blockedReason: null,
  job: null,
  lastJob: null,
};

const HALF_INSTALLED = {
  ready: false,
  reason: 'module-unimportable',
  detail: '/opt/conda/envs/rigging/bin/python exists, but importing bpy failed: ImportError: bad magic number.',
  interpreter: '/opt/conda/envs/rigging/bin/python',
  module: 'bpy',
  moduleVersion: null,
  modulePin: 'bpy==4.2.0',
  installable: true,
  canInstall: true,
  blockedReason: null,
  job: null,
  lastJob: null,
};

describe('RiggingRuntimeCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mock.getRiggingReadiness.mockResolvedValue(READY);
  });

  it('reports a ready runtime with its interpreter and module version, and offers no remedy', async () => {
    render(<RiggingRuntimeCard />);
    expect(await screen.findByText('Runtime installed')).toBeInTheDocument();
    expect(screen.getByText(READY.interpreter)).toBeInTheDocument();
    expect(screen.getByText('4.2.0')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Install runtime' })).not.toBeInTheDocument();
  });

  // The failure this lane exists to name: an env that resolves but cannot import.
  // Rendering it as ready would be the silent-success bug.
  it('names a half-installed runtime and installs it from PortOS, with no command to copy', async () => {
    mock.getRiggingReadiness.mockResolvedValue(HALF_INSTALLED);
    mock.installRiggingRuntime.mockResolvedValue({ started: true, jobId: 'job-1' });
    render(<RiggingRuntimeCard enabled />);

    expect(await screen.findByText('The rigging runtime is only half installed')).toBeInTheDocument();
    expect(screen.getByText(HALF_INSTALLED.detail)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /copy/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Install runtime' }));
    await waitFor(() => expect(mock.installRiggingRuntime).toHaveBeenCalledTimes(1));
  });

  it('offers no install while the feature is off: the toggle is the control', async () => {
    mock.getRiggingReadiness.mockResolvedValue(HALF_INSTALLED);
    render(<RiggingRuntimeCard />);
    await screen.findByText(HALF_INSTALLED.detail);
    expect(screen.queryByRole('button', { name: 'Install runtime' })).not.toBeInTheDocument();
  });

  it('streams job output and rechecks when the job ends', async () => {
    mock.getRiggingReadiness.mockResolvedValue({ ...HALF_INSTALLED, job: { id: 'job-1', lines: [] } });
    render(<RiggingRuntimeCard enabled />);
    expect(await screen.findByText('Working on the rigging runtime')).toBeInTheDocument();
    const frame = { kind: 'rigging-install', jobId: 'job-1', startedAt: '2026-12-23T00:00:00.000Z' };
    await act(async () => mock.handlers['software:rigging']({ ...frame, event: 'progress', sequence: 1, message: 'Installing the Blender rigging runtime…' }));
    expect(screen.getByText('Installing the Blender rigging runtime…')).toBeInTheDocument();

    mock.getRiggingReadiness.mockResolvedValue(READY);
    await act(async () => mock.handlers['software:rigging']({ ...frame, event: 'complete', sequence: 2, message: 'Rigging runtime installed' }));
    expect(await screen.findByText('Runtime installed')).toBeInTheDocument();
    expect(mock.getRiggingReadiness).toHaveBeenLastCalledWith({ refresh: true, silent: true });
  });

  it('shows why PortOS cannot install here', async () => {
    mock.getRiggingReadiness.mockResolvedValue({ ...HALF_INSTALLED, canInstall: false, blockedReason: 'Install Homebrew first.' });
    render(<RiggingRuntimeCard enabled />);
    expect(await screen.findByText('Install Homebrew first.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Install runtime' })).not.toBeInTheDocument();
  });

  it('probes on mount without a refresh, and forces one only on an explicit recheck', async () => {
    render(<RiggingRuntimeCard />);
    await screen.findByText('Runtime installed');
    expect(mock.getRiggingReadiness).toHaveBeenCalledWith({ refresh: false, silent: true });

    fireEvent.click(screen.getByRole('button', { name: 'Recheck runtime' }));
    await waitFor(() => expect(mock.getRiggingReadiness).toHaveBeenCalledWith({ refresh: true, silent: true }));
  });

  it.each(['success', 'failure'])('ignores stale Retry %s after a newer Retry completes', async (outcome) => {
    const older = Promise.withResolvers();
    const newer = Promise.withResolvers();
    mock.getRiggingReadiness.mockRejectedValueOnce(new Error('readiness unavailable'))
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise);
    render(<RiggingRuntimeCard />);
    const retry = await screen.findByRole('button', { name: 'Retry' });
    fireEvent.click(retry);
    fireEvent.click(retry);

    await act(async () => { newer.resolve(READY); });
    expect(screen.getByText('Runtime installed')).toBeInTheDocument();

    await act(async () => {
      if (outcome === 'success') older.resolve(HALF_INSTALLED);
      else older.reject(new Error('stale error'));
    });
    expect(screen.getByText('Runtime installed')).toBeInTheDocument();
    expect(screen.queryByText(HALF_INSTALLED.detail)).not.toBeInTheDocument();
    expect(screen.queryByText('stale error')).not.toBeInTheDocument();
  });

  it('reports a failed read inline rather than blanking the card', async () => {
    mock.getRiggingReadiness.mockRejectedValue(new Error('readiness unavailable'));
    render(<RiggingRuntimeCard />);
    expect(await screen.findByText('readiness unavailable')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });
});
