import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../lib/router/index.js';

const api = vi.hoisted(() => ({
  getSpaceRecovery: vi.fn(), scanSpaceRecovery: vi.fn(), recoverSpace: vi.fn(),
  purgeDataCategory: vi.fn(), runSystemResourceReport: vi.fn(),
}));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('../../services/apiSystem.js', () => api);
vi.mock('../../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn(), emit: vi.fn(), connected: true } }));
vi.mock('../ui/Toast', () => ({ default: toast }));

const SpaceRecoveryPanel = (await import('./SpaceRecoveryPanel.jsx')).default;

const GB = 1024 ** 3;
const cache = (id, label, gb) => ({ id, label, reason: 'Rebuilt.', estimatedBytes: gb * GB, busy: false, action: { type: 'space-recovery', id } });
const simulators = { ...cache('simulators:shutdown:0123456789abcdef', '3 shut-down simulators', 25), kind: 'simulator', confirmPrompt: 'Delete 3 shut-down simulators and all app data?' };
const state = (plan = {}) => ({
  level: 'low', freeBytes: 5 * GB, totalBytes: 900 * GB, lastRecovery: null,
  plan: {
    generatedAt: '2026-01-01T00:00:00.000Z', recommended: [cache('cache:uv', 'uv package cache', 20), cache('cache:npm', 'npm download cache', 10)],
    recommendedBytes: 30 * GB, inUse: [], review: [simulators], unavailable: [], ...plan,
  },
});
const renderPanel = () => render(<MemoryRouter><SpaceRecoveryPanel /></MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  api.getSpaceRecovery.mockResolvedValue(state());
  api.scanSpaceRecovery.mockResolvedValue(state({ review: [] }));
});

describe('SpaceRecoveryPanel', () => {
  it('recovers only the caches left selected and names one that was skipped', async () => {
    api.recoverSpace.mockResolvedValue({
      state: state({ recommended: [] }),
      recovery: { results: [{ id: 'cache:uv', label: 'uv package cache', status: 'skipped', reason: 'Its tool may be running.' }], freeBytesBefore: 1, freeBytesAfter: 1 },
    });
    renderPanel();
    expect(await screen.findByRole('button', { name: /^Recover 30/ })).toBeEnabled();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Include npm download cache' }));
    await userEvent.click(screen.getByRole('button', { name: /^Recover 20/ }));
    expect(api.recoverSpace).toHaveBeenCalledExactlyOnceWith(['cache:uv'], { silent: true });
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('uv package cache: Its tool may be running.'));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('keeps items that need a decision out of the one-click action and confirms each one', async () => {
    api.recoverSpace.mockResolvedValue({ state: state(), recovery: { results: [{ id: simulators.id, label: 'Simulators', status: 'cleared' }] } });
    renderPanel();
    await userEvent.click(await screen.findByRole('button', { name: `Remove ${simulators.label}` }));
    expect(api.recoverSpace).not.toHaveBeenCalled();
    expect(screen.getByText(simulators.confirmPrompt)).toBeInTheDocument();
    const question = screen.getByRole('group', { name: `Confirm removal of ${simulators.label}` });
    await userEvent.click(within(question).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(api.recoverSpace).toHaveBeenCalledExactlyOnceWith([simulators.id], { silent: true }));
    expect(await screen.findByText('Nothing large to review.')).toBeInTheDocument();
  });

  it('never shows an unreadable source as empty', async () => {
    api.getSpaceRecovery.mockResolvedValue(state({ recommended: [], review: [], unavailable: ['caches'] }));
    renderPanel();
    expect(await screen.findByText('Caches could not be read. Scan again to retry.')).toBeInTheDocument();
    expect(screen.queryByText('No large caches found.')).not.toBeInTheDocument();
  });
});
